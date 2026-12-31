/**
 * 平台无关的 Worker HTTP 客户端（纯标准 fetch，零 Node/Playwright/Apify 依赖）。
 * 统一封装熔断保护、在途写入追踪、不确定写入回调、以及全部 /ingest/* 与 /api/* 接口调用。
 */

import type {
  CachedFollowedUser,
  CheckExistingResponse,
  CrawlerStats,
  RootCommentGroup
} from "./types.js";

export interface StoredRootCommentRow {
  id: string;
  content_md?: string | null;
  child_count?: number | null;
  is_complete?: number | null;
  is_deleted?: number | null;
  is_collapsed?: number | null;
  is_reviewing?: number | null;
  thread_synced_at?: string | null;
  needs_thread_retry?: number | null;
}

export interface KnownRootInfo {
  childCount: number;
  complete: boolean;
  needsRetry: boolean;
  contentMd: string | null;
  isCollapsed: boolean;
  isReviewing: boolean;
}

export interface StoredCommentState {
  storedRoots: number;
  hasIncompleteRoot: boolean;
  degraded: boolean;
  hasMore?: boolean;
  knownRootIds: Set<string>;
  knownRootChildCounts: Map<string, number>;
  knownRootInfoById?: Map<string, KnownRootInfo>;
  newestRootId: string | null;
}

export class WorkerHttpError extends Error {
  readonly status: number;
  readonly isSyncLockLost: boolean;
  constructor(message: string, status: number, isSyncLockLost = false) {
    super(message);
    this.name = "WorkerHttpError";
    this.status = status;
    this.isSyncLockLost = isSyncLockLost;
  }
}

export interface WorkerClientHooks {
  isAbortRequested: () => boolean;
  getAbortSignal: () => AbortSignal;
  onSyncLockLost: () => void;
  onUncertainWrite: () => void;
  trackInFlightWrite: (promise: Promise<unknown>) => void;
  untrackInFlightWrite: (promise: Promise<unknown>) => void;
  sanitizeError: (err: unknown) => string;
}

export interface WorkerClientOptions {
  apiUrl: string;
  apiSecret: string;
  syncOwnerId?: string;
  unlimitedLocalWrites?: boolean;
  maxDailyEstimatedWrites?: number;
  stats: CrawlerStats;
  hooks?: Partial<WorkerClientHooks>;
}

const DEFAULT_MAX_DAILY_ESTIMATED_WRITES = 90_000;

export class WorkerClient {
  private readonly baseUrl: string;
  private readonly apiSecret: string;
  private readonly syncOwnerId: string;
  private readonly unlimitedLocalWrites: boolean;
  private readonly maxDailyEstimatedWrites: number;
  private syncLockLost = false;
  readonly stats: CrawlerStats;
  private readonly hooks: WorkerClientHooks;

  constructor(opts: WorkerClientOptions) {
    this.baseUrl = opts.apiUrl.endsWith("/") ? opts.apiUrl.slice(0, -1) : opts.apiUrl;
    this.apiSecret = opts.apiSecret;
    this.syncOwnerId = opts.syncOwnerId || "";
    this.unlimitedLocalWrites = Boolean(opts.unlimitedLocalWrites);
    this.maxDailyEstimatedWrites = opts.maxDailyEstimatedWrites ?? DEFAULT_MAX_DAILY_ESTIMATED_WRITES;
    this.stats = opts.stats;
    const defaultController = new AbortController();
    this.hooks = {
      isAbortRequested: opts.hooks?.isAbortRequested ?? (() => false),
      getAbortSignal: opts.hooks?.getAbortSignal ?? (() => defaultController.signal),
      onSyncLockLost: opts.hooks?.onSyncLockLost ?? (() => {}),
      onUncertainWrite: opts.hooks?.onUncertainWrite ?? (() => {}),
      trackInFlightWrite: opts.hooks?.trackInFlightWrite ?? (() => {}),
      untrackInFlightWrite: opts.hooks?.untrackInFlightWrite ?? (() => {}),
      sanitizeError: opts.hooks?.sanitizeError ?? (e => (e instanceof Error ? e.message : String(e ?? "")))
    };
  }

  private buildHeaders(includeJson = true): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeJson) headers["content-type"] = "application/json";
    if (this.apiSecret) headers["authorization"] = `Bearer ${this.apiSecret}`;
    if (this.syncOwnerId) headers["x-sync-owner"] = this.syncOwnerId;
    return headers;
  }

  async post(
    path: string,
    body: unknown,
    opts?: { countStats?: boolean; isWrite?: boolean; bypassBudgetCircuit?: boolean }
  ): Promise<any> {
    const countStats = opts?.countStats !== false;
    const isIngestPath = path.startsWith("/ingest/");
    const isIngestWrite = opts?.isWrite ?? (isIngestPath && path !== "/ingest/check-existing");

    if (this.hooks.isAbortRequested()) {
      this.stats.circuitBroken = true;
      throw new Error("abort_requested: 进程正在中止，跳过后续写入请求");
    }
    if (this.syncLockLost) {
      this.stats.circuitBroken = true;
      throw new WorkerHttpError("sync_lock_lost: 同步锁已失效，跳过后续请求", 409, true);
    }
    if (this.stats.circuitBroken && !opts?.bypassBudgetCircuit) {
      throw new Error("circuit_open: 已达当日写入预算，跳过后续请求");
    }

    let releaseWriteTrack: (() => void) | undefined;
    let trackedWrite: Promise<void> | undefined;
    if (isIngestWrite) {
      trackedWrite = new Promise<void>(resolve => {
        releaseWriteTrack = resolve;
      });
      this.hooks.trackInFlightWrite(trackedWrite);
    }

    try {
      const baseSignal = this.hooks.getAbortSignal();
      const reqSignal =
        typeof AbortSignal !== "undefined" &&
        typeof AbortSignal.any === "function" &&
        typeof AbortSignal.timeout === "function"
          ? AbortSignal.any([baseSignal, AbortSignal.timeout(30_000)])
          : baseSignal;

      const readWithSignal = async <T>(read: () => Promise<T>, cancelBody?: () => Promise<void>): Promise<T> => {
        if (reqSignal.aborted) {
          if (cancelBody) await cancelBody().catch(() => {});
          throw reqSignal.reason instanceof Error ? reqSignal.reason : new Error("Request aborted");
        }
        const promise = read();
        void promise.catch(() => {});
        return await new Promise<T>((resolve, reject) => {
          const onAbort = () => {
            if (cancelBody) void cancelBody().catch(() => {});
            reject(reqSignal.reason instanceof Error ? reqSignal.reason : new Error("Request aborted"));
          };
          reqSignal.addEventListener("abort", onAbort, { once: true });
          promise.then(
            val => {
              reqSignal.removeEventListener("abort", onAbort);
              resolve(val);
            },
            err => {
              reqSignal.removeEventListener("abort", onAbort);
              reject(err);
            }
          );
        });
      };

      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(body),
          signal: reqSignal
        });
      } catch (e: unknown) {
        if (isIngestWrite) this.hooks.onUncertainWrite();
        if (countStats && !this.hooks.isAbortRequested()) {
          this.stats.failed++;
          this.stats.consecutiveFailures++;
          if (this.stats.consecutiveFailures >= 5) this.stats.circuitBroken = true;
        }
        throw new Error(this.hooks.sanitizeError(e));
      }

      const cancelResBody = () => Promise.resolve(res.body?.cancel?.()).then(() => undefined);
      if (!res.ok) {
        const errText = await readWithSignal(() => res.text(), cancelResBody).catch(() => "");
        // 任何 /ingest/* 路由（包括只读 check-existing）在租约失效时都会返回 409 "sync lock lost"；
        // 但必须排除 FollowedUsersConflictError（409 { conflict: true }），避免把 R2 CAS 冲突误判为失锁。
        let isConflictRetryable = false;
        if (res.status === 409 && errText) {
          try {
            const parsed = JSON.parse(errText);
            if (parsed && parsed.conflict === true) isConflictRetryable = true;
          } catch { /* ignore */ }
        }
        if (isIngestPath && res.status === 409 && !isConflictRetryable) {
          this.syncLockLost = true;
          this.stats.circuitBroken = true;
          this.hooks.onSyncLockLost();
          if (countStats && !this.hooks.isAbortRequested()) {
            this.stats.failed++;
            this.stats.consecutiveFailures++;
          }
          throw new WorkerHttpError(
            this.hooks.sanitizeError(`sync_lock_lost: ${path} -> 409 ${errText}`),
            409,
            true
          );
        }
        if (isIngestWrite && (reqSignal.aborted || res.status >= 500)) {
          this.hooks.onUncertainWrite();
        }
        if (countStats && !this.hooks.isAbortRequested()) {
          this.stats.failed++;
          this.stats.consecutiveFailures++;
          if (this.stats.consecutiveFailures >= 5) this.stats.circuitBroken = true;
        }
        throw new WorkerHttpError(this.hooks.sanitizeError(`${path} -> ${res.status} ${errText}`), res.status);
      }

      let json: any;
      try {
        json = await readWithSignal(() => res.json(), cancelResBody);
      } catch (e: unknown) {
        if (isIngestWrite) this.hooks.onUncertainWrite();
        if (countStats && !this.hooks.isAbortRequested()) {
          this.stats.failed++;
          this.stats.consecutiveFailures++;
          if (this.stats.consecutiveFailures >= 5) this.stats.circuitBroken = true;
        }
        throw e;
      }

      if (countStats) {
        this.stats.saved++;
        this.stats.consecutiveFailures = 0;

        let cost = 1;
        if (path === "/ingest/content") cost = 3;
        else if (path === "/ingest/comments") cost = Math.max(1, ((body as any)?.comments?.length || 1) * 2);
        else if (path === "/ingest/comments-by-root") {
          if (
            json &&
            typeof json === "object" &&
            (typeof json.added === "number" || typeof json.updated === "number" || typeof json.deleted === "number")
          ) {
            const rootWrites = ((Number(json.added) || 0) + (Number(json.updated) || 0) + (Number(json.deleted) || 0)) * 2;
            const threadWrites = typeof json.threadUpserts === "number" ? json.threadUpserts : (Number(json.r2Puts) || 0);
            if (threadWrites > 0) this.stats.r2ThreadWrites += threadWrites;
            cost = rootWrites + threadWrites;
          } else {
            const roots: any[] = Array.isArray((body as any)?.roots) ? (body as any).roots : [];
            cost = roots.length * 2;
          }
        } else if (path === "/ingest/upvote") cost = 2;
        else if (path === "/ingest/collection-snapshot") cost = Math.max(1, (body as any)?.items?.length || 1);
        else if (path === "/ingest/followed-users") cost = Math.max(1, (body as any)?.users?.length || 1);

        this.stats.estimatedWrites += cost;
        if (!this.unlimitedLocalWrites && this.stats.estimatedWrites >= this.maxDailyEstimatedWrites) {
          if (!this.stats.circuitBroken) {
            this.stats.circuitBroken = true;
            console.warn(
              `\n🛑 [D1每日限额保护] 今日预估写入已达 ${this.stats.estimatedWrites} 行。主动安全挂起，已保存断点，等待明日额度刷新后自动续跑！`
            );
          }
        }
      }

      return json;
    } finally {
      if (trackedWrite) {
        this.hooks.untrackInFlightWrite(trackedWrite);
        releaseWriteTrack?.();
      }
    }
  }

  /**
   * 批量预检已入库内容摘要（只读，不计写入统计）。
   * 仅在远端老版本 Worker 返回 HTTP 404 时平滑降级为空映射；
   * 409 sync_lock_lost / abort_requested / circuit_open / 401 / 5xx 必须向上抛出或触发熔断，绝不静默吞错。
   */
  async checkExisting(pks: string[], opts?: { includeUpvotes?: boolean }): Promise<CheckExistingResponse> {
    const clean = Array.from(new Set(pks.filter(Boolean)));
    if (clean.length === 0) return { existing: {}, ...(opts?.includeUpvotes ? { upvotes: {} } : {}) };
    try {
      const res = await this.post(
        "/ingest/check-existing",
        { pks: clean, ...(opts?.includeUpvotes ? { includeUpvotes: true } : {}) },
        { countStats: false, isWrite: false }
      );
      return {
        existing: res?.existing && typeof res.existing === "object" ? res.existing : {},
        ...(opts?.includeUpvotes
          ? { upvotes: res?.upvotes && typeof res.upvotes === "object" ? res.upvotes : {} }
          : {}),
        commentOffloadActive: Boolean(res?.commentOffloadActive)
      };
    } catch (e: unknown) {
      if (e instanceof WorkerHttpError && e.status === 404) {
        console.warn("⚠️ 远端 Worker 尚无 /ingest/check-existing (HTTP 404)，降级为常规提交");
        return { existing: {}, ...(opts?.includeUpvotes ? { upvotes: {} } : {}) };
      }
      throw e;
    }
  }

  sendContent(body: Record<string, unknown>) {
    return this.post("/ingest/content", body);
  }

  sendCollectionSnapshot(body: Record<string, unknown>) {
    return this.post("/ingest/collection-snapshot", body);
  }

  sendUpvote(contentPk: string, upvoteTime: string) {
    return this.post("/ingest/upvote", { contentPk, upvoteTime });
  }

  updateUpvotesCursor(url: string | null) {
    // 写入预算熔断后仍需保存已完成的赞同断点（仍严格受 abortRequested 与 syncLockLost 约束）
    return this.post(
      "/ingest/sync-state",
      { key: "upvotes_cursor", value: url },
      { countStats: false, bypassBudgetCircuit: true }
    ).catch(() => {});
  }

  sendFollowedUsers(users: CachedFollowedUser[], incremental: boolean) {
    return this.post("/ingest/followed-users", { users, incremental });
  }

  reportFollowedUserProgress(
    urlToken: string,
    resumeOffset: number,
    historyDone: boolean,
    lastCheckedAnswerId?: string
  ) {
    // 写入预算熔断后仍需保存已完成的答主翻页断点（仍严格受 abortRequested 与 syncLockLost 约束）
    return this.post(
      "/ingest/followed-user-progress",
      { urlToken, resumeOffset, historyDone, lastCheckedAnswerId },
      { countStats: false, bypassBudgetCircuit: true }
    ).catch(() => {});
  }

  evaluateFollowingWithAI(payload: { sensitivity: string; items: unknown[] }) {
    return this.post("/api/recommend/evaluate-following", payload, { countStats: false, isWrite: false });
  }

  ackRefreshQueue(pks: string[]) {
    if (pks.length === 0) return Promise.resolve({ ok: true, removed: 0, remaining: 0 });
    // 允许在写入预算熔断后仍把已完成条目出队（仍严格受 abortRequested 与 syncLockLost 约束）
    return this.post(
      "/ingest/comment-refresh-queue/ack",
      { pks },
      { countStats: false, bypassBudgetCircuit: true }
    ).catch(() => null);
  }

  /** 按根分组提交评论（每批 ≤20 根） */
  async postCommentsByRoot(
    contentPk: string,
    rootComments: RootCommentGroup[],
    opts: {
      partial?: boolean;
      allRootIds?: string[];
      commentStatus?: "open" | "closed" | "restricted";
      commentStatusText?: string;
    } = {}
  ): Promise<{ batches: number; roots: number; children: number; aborted: boolean; r2PutFailures?: number }> {
    const BATCH = 20;
    const partial = opts.partial ?? true;
    let batches = 0;
    let roots = 0;
    let children = 0;
    let aborted = false;
    let r2PutFailures = 0;

    if (rootComments.length === 0) {
      if (!partial || opts.commentStatus) {
        if (this.stats.circuitBroken || this.hooks.isAbortRequested()) {
          this.stats.circuitBroken = true;
          return { batches, roots, children, aborted: true, r2PutFailures };
        }
        const payload = {
          contentPk,
          roots: [] as RootCommentGroup[],
          partial,
          ...(!partial ? { allRootIds: opts.allRootIds ?? [] } : {}),
          ...(opts.commentStatus ? { commentStatus: opts.commentStatus } : {}),
          ...(opts.commentStatusText !== undefined ? { commentStatusText: opts.commentStatusText } : {})
        };
        const res = await this.post("/ingest/comments-by-root", payload);
        r2PutFailures += Math.max(0, Number(res?.r2PutFailures) || 0);
        batches = 1;
      }
      return { batches, roots, children, aborted, r2PutFailures };
    }

    for (let i = 0; i < rootComments.length; i += BATCH) {
      if (this.stats.circuitBroken || this.stats.riskExhausted || this.hooks.isAbortRequested()) {
        if (this.hooks.isAbortRequested()) this.stats.circuitBroken = true;
        aborted = true;
        break;
      }
      const chunk = rootComments.slice(i, i + BATCH);
      const isLast = i + BATCH >= rootComments.length;
      const chunkPartial = isLast ? partial : true;
      const payload = {
        contentPk,
        roots: chunk,
        partial: chunkPartial,
        ...(isLast && !chunkPartial && opts.allRootIds ? { allRootIds: opts.allRootIds } : {}),
        ...(isLast && opts.commentStatus ? { commentStatus: opts.commentStatus } : {}),
        ...(isLast && opts.commentStatusText !== undefined ? { commentStatusText: opts.commentStatusText } : {})
      };
      const res = await this.post("/ingest/comments-by-root", payload);
      r2PutFailures += Math.max(0, Number(res?.r2PutFailures) || 0);
      batches++;
      roots += chunk.length;
      for (const r of chunk) children += r.children.length;
    }

    return { batches, roots, children, aborted, r2PutFailures };
  }

  /**
   * 拉取已入库的最新根评论水位（sort=latest）：
   * 一次返回最近最多 50 条存活根评论 ID 及其子评论数，供 order_by=ts 轻量增量精确命中即停。
   */
  async fetchStoredCommentState(
    contentPk: string,
    opts?: { sort?: "latest" | "hot"; limit?: number }
  ): Promise<StoredCommentState | null> {
    const sort = opts?.sort ?? "latest";
    const limit = opts?.limit ?? 50;
    const headers: Record<string, string> = {};
    if (this.apiSecret) headers["authorization"] = `Bearer ${this.apiSecret}`;
    const url = `${this.baseUrl}/api/contents/${encodeURIComponent(contentPk)}/root-comments?limit=${limit}&offset=0&live_only=1&sort=${sort}`;
    const baseSignal = this.hooks.getAbortSignal();
    const reqSignal =
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.any === "function" &&
      typeof AbortSignal.timeout === "function"
        ? AbortSignal.any([baseSignal, AbortSignal.timeout(15_000)])
        : baseSignal;
    try {
      const res = await fetch(url, { headers, signal: reqSignal });
      if (!res.ok) return null;
      const json: any = await res.json();
      const degraded = json?.degraded === true;
      const rows: StoredRootCommentRow[] = Array.isArray(json?.data) ? json.data : [];
      const knownRootIds = new Set<string>();
      const knownRootChildCounts = new Map<string, number>();
      const knownRootInfoById = new Map<string, KnownRootInfo>();
      let newestRootId: string | null = null;
      let hasIncompleteOnPage = false;

      for (const row of rows) {
        if (!row || typeof row.id !== "string" || !row.id) continue;
        if (Number(row.is_deleted ?? 0) === 1) continue;
        if (!newestRootId) newestRootId = row.id;
        knownRootIds.add(row.id);
        const childCount = Number(row.child_count ?? 0) || 0;
        const isCompleteVal = Number(row.is_complete ?? 0);
        const needsRetry =
          Number(row.needs_thread_retry ?? 0) === 1 ||
          (Boolean(row.thread_synced_at) && isCompleteVal === 0);
        const complete = (isCompleteVal === 1 || isCompleteVal === 2) && Boolean(row.thread_synced_at);
        knownRootChildCounts.set(row.id, childCount);
        knownRootInfoById.set(row.id, {
          childCount,
          complete,
          needsRetry,
          contentMd: typeof row.content_md === "string" ? row.content_md : null,
          isCollapsed: Number(row.is_collapsed ?? 0) === 1,
          isReviewing: Number(row.is_reviewing ?? 0) === 1
        });
        if (needsRetry || (childCount > 0 && isCompleteVal === 0)) {
          hasIncompleteOnPage = true;
        }
      }

      const hasIncompleteRoot =
        typeof json?.has_incomplete_roots === "boolean"
          ? json.has_incomplete_roots
          : hasIncompleteOnPage;

      const hasMore =
        typeof json?.hasMore === "boolean"
          ? json.hasMore
          : typeof json?.has_more === "boolean"
            ? json.has_more
            : undefined;

      return {
        storedRoots: knownRootIds.size,
        hasIncompleteRoot,
        degraded,
        ...(hasMore !== undefined ? { hasMore } : {}),
        knownRootIds,
        knownRootChildCounts,
        knownRootInfoById,
        newestRootId
      };
    } catch {
      return null;
    }
  }
}
