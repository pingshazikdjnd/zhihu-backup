import { Hono } from "hono";
import { db, dbContext } from "../db.js";
import {
  executeRemoteSql,
  isNoSuchTableError,
  listReadableCommentOffloadTargetsWithStatus,
  type ExternalStorageTarget
} from "../services/external-storage/index.js";
import { authorizeWrite } from "./auth.js";
import type { Bindings } from "../types.js";

export const statsRoutes = new Hono<{ Bindings: Bindings }>();

const STATS_FRESH_MS = 5 * 60_000;
const STATS_STALE_MS = 24 * 60 * 60_000;
const STATS_CLOCK_SKEW_MS = 60_000;
const STATS_FRESH_COOLDOWN_MS = 15_000;
const R2_STATS_CACHE_KEY = "meta/stats_cache.json";

const COMMENTS_RECOUNT_MS = 6 * 60 * 60_000;
const STATS_REMOTE_RETRY_MS = 5 * 60_000;
const STATS_BG_REFRESH_LEASE_MS = 30_000;
const STATS_REMOTE_COUNT_TIMEOUT_MS = 4_000;
const STATS_REMOTE_COUNT_CONCURRENCY = 6;

type StatsCacheEntry = { at: number; startedAt?: number; data: Record<string, unknown>; etag?: string | null };
type ReadStatsResult = { entry: StatsCacheEntry | null; failed: boolean };
type DbStatsState = {
  generation: number;
  publishSeq: number;
  invalidatingCount: number;
  cached: StatsCacheEntry | null;
  bgRefreshBusyUntil: number;
  publicFreshBusyUntil: number;
};

const dbStatsStateMap = new WeakMap<object, DbStatsState>();
const fallbackStatsState: DbStatsState = {
  generation: 0,
  publishSeq: 0,
  invalidatingCount: 0,
  cached: null,
  bgRefreshBusyUntil: 0,
  publicFreshBusyUntil: 0
};

function getStatsState(env: Bindings): DbStatsState {
  const key = env?.DB as object | undefined;
  if (!key) return fallbackStatsState;
  let st = dbStatsStateMap.get(key);
  if (!st) {
    st = {
      generation: 0,
      publishSeq: 0,
      invalidatingCount: 0,
      cached: null,
      bgRefreshBusyUntil: 0,
      publicFreshBusyUntil: 0
    };
    dbStatsStateMap.set(key, st);
  }
  return st;
}

function mergeNewestCommentMeta(
  base: Record<string, unknown> | null,
  ...candidates: Array<Record<string, unknown> | null | undefined>
): Record<string, unknown> | null {
  let out = base ? { ...base } : null;
  for (const src of candidates) {
    if (!src) continue;
    const srcCountedAt = Number(src.comments_counted_at);
    const curCountedAt = Number(out?.comments_counted_at);
    if (
      Number(src.total_comments) > 0 &&
      Number.isFinite(srcCountedAt) &&
      (!out || !Number.isFinite(curCountedAt) || srcCountedAt > curCountedAt)
    ) {
      out = {
        ...(out ?? {}),
        total_comments: src.total_comments,
        main_total_comments: src.main_total_comments,
        comments_counted_at: srcCountedAt,
        remote_comments_retry_at: src.remote_comments_retry_at ?? null
      };
    }
  }
  return out;
}

async function readStatsFromR2Detailed(
  bucket: any,
  state?: DbStatsState,
  readStartGen?: number
): Promise<ReadStatsResult> {
  if (!bucket) return { entry: null, failed: false };
  let obj: any = null;
  try {
    obj = await bucket.get(R2_STATS_CACHE_KEY);
    if (!obj) return { entry: null, failed: false };
    if (state && readStartGen !== undefined && state.generation !== readStartGen) {
      // fire-and-forget 取消流：避免在 tee()/clone() 场景下 await cancel() 造成死锁
      void obj.body?.cancel?.().catch?.(() => {});
      return { entry: null, failed: false };
    }
    const raw = await obj.text();
    if (state && readStartGen !== undefined && state.generation !== readStartGen) {
      return { entry: null, failed: false };
    }
    const parsed = JSON.parse(raw) as { at?: number; startedAt?: number; data?: Record<string, unknown> };
    const at = Number(parsed?.at);
    const startedAtRaw = Number(parsed?.startedAt);
    const startedAt = Number.isFinite(startedAtRaw) && startedAtRaw > 0 ? startedAtRaw : undefined;
    const etag = typeof obj.etag === "string" ? obj.etag : (typeof obj.httpEtag === "string" ? obj.httpEtag : null);
    if (parsed?.data && Number.isFinite(at)) {
      return { entry: { at, ...(startedAt !== undefined ? { startedAt } : {}), data: parsed.data, etag }, failed: false };
    }
    return { entry: null, failed: false };
  } catch {
    if (obj && !obj.bodyUsed) {
      void obj.body?.cancel?.().catch?.(() => {});
    }
    return { entry: null, failed: true };
  }
}

/**
 * 写操作（删除备份 / 移出收藏夹）成功后失效统计缓存。
 * 绝不删除 R2 `meta/stats_cache.json`：stats.ts 与 external-storage/store.ts 均依赖其中的
 * comments_counted_at / total_comments 维持 6 小时近似节流；仅将顶层 at 归零，既强制下次重算
 * 内容/收藏计数，又避免触发 280 万行 comments 全表扫描。
 * 写入 R2 采用读取时 ETag CAS（冲突重读并合并最新 comments_counted_at 后重试），
 * 防止较早的失效写入覆盖较新的评论计数元数据。
 */
export async function invalidateStatsCache(
  env?: Bindings,
  opts?: { preserveCommentMetaFrom?: Record<string, unknown> }
): Promise<void> {
  if (!env) return;
  const st = getStatsState(env);
  st.generation += 1;
  st.publishSeq += 1;
  st.invalidatingCount += 1;
  st.bgRefreshBusyUntil = 0;

  try {
    let dataToKeep: Record<string, unknown> | null = null;
    let writtenEtag: string | undefined = undefined;
    let putOk = false;
    const genBeforeLoop = st.generation;

    if (!env.BUCKET) {
      dataToKeep = mergeNewestCommentMeta(st.cached?.data ?? null, st.cached?.data, opts?.preserveCommentMetaFrom);
      st.cached = dataToKeep ? { at: 0, data: dataToKeep, etag: null } : null;
      putOk = true;
    } else {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        let r2Read = await readStatsFromR2Detailed(env.BUCKET);
        if (r2Read.failed) {
          r2Read = await readStatsFromR2Detailed(env.BUCKET);
        }
        if (r2Read.failed) {
          console.warn("[stats] invalidateStatsCache R2 read failed after retry");
        }
        const baseData = r2Read.entry?.data ?? st.cached?.data ?? null;
        dataToKeep = mergeNewestCommentMeta(
          baseData,
          r2Read.entry?.data,
          st.cached?.data,
          opts?.preserveCommentMetaFrom
        );
        st.cached = dataToKeep
          ? { at: 0, data: dataToKeep, etag: r2Read.failed ? undefined : (r2Read.entry?.etag ?? undefined) }
          : null;
        if (!dataToKeep) {
          putOk = true;
          break;
        }
        if (r2Read.failed) {
          break;
        }
        const invRev = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const payload = JSON.stringify({ at: 0, rev: invRev, data: dataToKeep });
        const onlyIf = r2Read.entry?.etag
          ? { etagMatches: r2Read.entry.etag }
          : { etagDoesNotMatch: "*" };
        try {
          const putRes = await env.BUCKET.put(R2_STATS_CACHE_KEY, payload, {
            httpMetadata: { contentType: "application/json; charset=utf-8" },
            onlyIf
          });
          if (putRes === null) {
            // ETag 冲突：另一个并发失效/重算刚更新了 R2，重读最新快照合并较新的 comments_counted_at 后重试
            continue;
          }
          if (typeof (putRes as any)?.etag === "string") {
            writtenEtag = (putRes as any).etag;
          }
          putOk = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!putOk && lastErr) {
        console.warn("[stats] invalidateStatsCache R2 put failed after retry:", lastErr);
      }
    }
    if (st.generation === genBeforeLoop) {
      // R2 覆写等待期间若有并发读拿到旧快照，再次递增代次阻断旧快照回填内存；
      // 仅当 R2 put 实际成功且返回 ETag 时才缓存 ETag，否则留 undefined 强制下次重读 R2，
      // 绝不把未知状态误写成 null（null 表示对象不存在，会发送 etagDoesNotMatch:"*" 导致必然冲突）。
      st.generation += 1;
      st.publishSeq += 1;
      st.cached = dataToKeep
        ? { at: 0, data: dataToKeep, etag: env.BUCKET ? (putOk ? writtenEtag : undefined) : null }
        : null;
    }
  } finally {
    st.invalidatingCount = Math.max(0, st.invalidatingCount - 1);
  }
}

async function computeAndStoreStatsInner(
  env: Bindings,
  state: DbStatsState,
  prevEntryHint?: StatsCacheEntry | null,
  retriesLeft = 0,
  fresh = false
): Promise<Record<string, unknown>> {
  const startGen = state.generation;
  const startPublishSeq = state.publishSeq;
  const computeStartedAt = Date.now();
  let owner = String(env?.ZHIHU_USERNAME || "").trim();
  if (!owner) {
    try {
      const ownerRow = await db.prepare(
        `SELECT value FROM app_settings WHERE key = 'zhihu_username'`
      ).get<{ value?: string }>();
      owner = String(ownerRow?.value || "").trim();
    } catch { /* ignore */ }
  }

  // 冷启动即使带 ?fresh=1 也先读取 R2 快照里的 comments_counted_at 与当前 ETag（供 CAS 防跨 isolate 覆盖失效）；
  // 若本地已有较新的 comments_counted_at（如上次 R2 put 失败导致 etag=undefined），保留本地较新评论计数元数据。
  let prevEntry = prevEntryHint ?? state.cached ?? null;
  let r2ReadFailed = false;
  if ((!prevEntry || prevEntry.etag === undefined) && env.BUCKET) {
    const r2Read = await readStatsFromR2Detailed(env.BUCKET);
    r2ReadFailed = r2Read.failed;
    if (r2Read.entry) {
      const mergedData = mergeNewestCommentMeta(r2Read.entry.data, prevEntry?.data);
      prevEntry = mergedData ? { ...r2Read.entry, data: mergedData } : r2Read.entry;
    }
  }
  const expectedEtag: string | null | undefined = env.BUCKET
    ? (r2ReadFailed ? undefined : (prevEntry?.etag ?? null))
    : undefined;
  const prev = prevEntry?.data as
    | {
        total_comments?: number;
        main_total_comments?: number;
        comments_counted_at?: number;
        remote_comments_retry_at?: number | null;
      }
    | undefined;
  const commentAgeMs = prev && Number.isFinite(prev.comments_counted_at)
    ? Date.now() - Number(prev.comments_counted_at)
    : Infinity;
  const reuseMainComments =
    !!prev &&
    Number(prev.total_comments) > 0 &&
    commentAgeMs >= -STATS_CLOCK_SKEW_MS &&
    commentAgeMs < COMMENTS_RECOUNT_MS;
  const prevRemoteRetryAt = Number(prev?.remote_comments_retry_at);
  const remoteRetryDue =
    Number.isFinite(prevRemoteRetryAt) && prevRemoteRetryAt > 0 && Date.now() >= prevRemoteRetryAt;
  const reuseRemoteComments = reuseMainComments && !remoteRetryDue;
  // 合并为单次 db.batch() 往返（原实现串行 9 次独立查询）
  const stmts = [
    db.prepare(`SELECT count(*) as c FROM contents WHERE is_deleted = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'answer' AND is_deleted = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'article' AND is_deleted = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM upvotes`).raw(),
    // 评论表 280 万行，COUNT(*) 需全表扫描 ~3s 且会阻塞本地单线程 Worker；
    // 6 小时内复用上次主库结果，远端外库重试到期时也不重扫主库
    reuseMainComments
      ? db.prepare(`SELECT 0 as c`).raw()
      : db.prepare(`SELECT count(*) as c FROM comments`).raw(),
    db.prepare(`SELECT count(*) as c FROM collections`).raw(),
    db.prepare(`SELECT count(*) as c FROM collection_items WHERE is_removed = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM followed_users WHERE is_unfollowed = 0`).raw(),
    db.prepare(`SELECT COALESCE(MAX(rowid), 0) as c FROM comments`).raw(),
    db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'pin' AND is_deleted = 0`).raw()
  ];
  if (owner) {
    stmts.push(
      db.prepare(
        `SELECT count(*) as c FROM contents WHERE (author_name = ? OR author_url_token = ?) AND source_type = 'answer' AND is_deleted = 0`
      ).raw(owner, owner)
    );
  }

  const countRemoteComments = async (): Promise<{ total: number; failed: boolean }> => {
    if (reuseRemoteComments || !env.BUCKET) {
      return { total: 0, failed: false };
    }
    const discovery = await listReadableCommentOffloadTargetsWithStatus(env.BUCKET).catch(() => ({
      targets: [] as ExternalStorageTarget[],
      failed: true,
      partialFailure: true
    }));
    let failed = Boolean(discovery.failed || discovery.partialFailure);
    const targets = discovery.targets;
    if (targets.length === 0) {
      return { total: 0, failed };
    }
    let total = 0;
    for (let i = 0; i < targets.length; i += STATS_REMOTE_COUNT_CONCURRENCY) {
      const slice = targets.slice(i, i + STATS_REMOTE_COUNT_CONCURRENCY);
      const settled = await Promise.allSettled(
        slice.map(target =>
          executeRemoteSql(target, `SELECT count(*) AS c FROM comments`, [], {
            timeoutMs: STATS_REMOTE_COUNT_TIMEOUT_MS
          })
        )
      );
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          const raw = outcome.value.rows?.[0];
          const val = Number(raw?.c ?? (raw ? Object.values(raw)[0] : 0) ?? 0);
          if (Number.isFinite(val) && val > 0) total += val;
        } else if (!isNoSuchTableError(outcome.reason)) {
          failed = true;
        }
      }
    }
    return { total, failed };
  };

  const [results, remoteComments] = await Promise.all([
    db.batch(stmts),
    countRemoteComments()
  ]);
  const countAt = (idx: number) => Number(results[idx]?.results?.[0]?.c ?? 0) || 0;
  const mainCommentsCount = reuseMainComments
    ? Number(prev?.main_total_comments ?? prev?.total_comments) || 0
    : countAt(4);
  const freshTotalComments = mainCommentsCount + remoteComments.total;
  const prevTotalComments = Number(prev?.total_comments) || 0;
  const totalComments = reuseRemoteComments
    ? prevTotalComments
    : (remoteComments.failed && prevTotalComments > freshTotalComments
        ? prevTotalComments
        : freshTotalComments);

  // comments_counted_at 始终记录真实的主库全表计数时间（维持 6h 节流并供 store.ts 复用），
  // 外部评论库失败时仅通过独立字段 remote_comments_retry_at 在 5 分钟后重查远端，不回拨主库计数时间。
  const commentsCountedAt = reuseMainComments
    ? Number(prev!.comments_counted_at)
    : Date.now();
  const remoteCommentsRetryAt = reuseRemoteComments
    ? (Number.isFinite(prevRemoteRetryAt) && prevRemoteRetryAt > 0 ? prevRemoteRetryAt : null)
    : (remoteComments.failed ? Date.now() + STATS_REMOTE_RETRY_MS : null);

  const data = {
    total_contents: countAt(0),
    total_answers: countAt(1),
    total_articles: countAt(2),
    total_pins: countAt(9),
    total_upvotes: countAt(3),
    total_comments: totalComments,
    main_total_comments: mainCommentsCount,
    comments_counted_at: commentsCountedAt,
    remote_comments_retry_at: remoteCommentsRetryAt,
    comments_max_rowid: countAt(8),
    total_collections: countAt(5),
    total_collection_items: countAt(6),
    total_followed_users: countAt(7),
    my_answers_count: owner ? countAt(10) : null
  };

  // 若计算期间发生了本机删除/移出失效（generation 变化），禁止写回旧快照；前台请求最多重试 1 次避免返回旧计数
  if (state.generation !== startGen) {
    if (retriesLeft > 0) {
      return computeAndStoreStatsInner(env, state, null, retriesLeft - 1, fresh);
    }
    return data;
  }

  const now = Date.now();
  let publishedEtag: string | undefined = undefined;
  let putSucceeded = false;
  let casConflict = false;
  if (env.BUCKET) {
    // 只有成功获知先前 ETag 状态时才发布到共享 R2，并用 onlyIf ETag CAS 阻止跨 isolate 迟到旧计算覆盖失效标记
    if (expectedEtag !== undefined) {
      try {
        const onlyIf = expectedEtag ? { etagMatches: expectedEtag } : { etagDoesNotMatch: "*" };
        const putRes = await env.BUCKET.put(
          R2_STATS_CACHE_KEY,
          JSON.stringify({ at: now, startedAt: computeStartedAt, data }),
          { httpMetadata: { contentType: "application/json; charset=utf-8" }, onlyIf }
        );
        if (putRes === null) {
          casConflict = true;
        } else {
          putSucceeded = true;
          if (typeof (putRes as any)?.etag === "string") {
            publishedEtag = (putRes as any).etag;
          }
        }
      } catch { /* R2 缓存写入失败不影响接口返回 */ }
    }
    // put 期间若发生本机失效且本次旧写入实际落盘，补偿覆写 at=0（绝不 delete，保留 comments_counted_at 等节流字段）
    if (state.generation !== startGen) {
      if (putSucceeded) {
        await invalidateStatsCache(env, { preserveCommentMetaFrom: data });
      }
      if (retriesLeft > 0) {
        return computeAndStoreStatsInner(env, state, null, retriesLeft - 1, fresh);
      }
      return data;
    }
  }
  if (casConflict && env.BUCKET && state.generation === startGen && state.invalidatingCount === 0) {
    // 条件写入冲突：仅废弃本次刷新使用的旧缓存版本（避免覆盖并发写入的新缓存），
    // 并立即从 R2 拉取最新快照；仅当 R2 快照确实新鲜（非 ?fresh=1 在 STATS_FRESH_MS 内，
    // 或 ?fresh=1 且写入时间不早于本次计算起点）时才直接复用，严禁用数小时前的旧快照覆盖刚算出的新 D1 结果。
    const isStillStaleEntry =
      state.cached === prevEntry ||
      (state.cached !== null && expectedEtag !== undefined && state.cached.etag === expectedEtag);
    const latestR2 = await readStatsFromR2Detailed(env.BUCKET, state, startGen);
    if (state.generation === startGen && state.invalidatingCount === 0 && isStillStaleEntry) {
      if (latestR2.entry && latestR2.entry.at > 0) {
        const latestAge = Date.now() - latestR2.entry.at;
        // ?fresh=1 仅在远端快照的查询起点 startedAt 不早于本次 computeStartedAt 时才采用，
        // 避免更早读旧 D1、更晚写 R2 的慢请求用写入时间 at 冒充最新数据。
        const canAdoptLatest =
          latestAge >= -STATS_CLOCK_SKEW_MS &&
          latestAge < STATS_FRESH_MS &&
          (!fresh || (latestR2.entry.startedAt !== undefined && latestR2.entry.startedAt >= computeStartedAt));
        if (canAdoptLatest) {
          state.publishSeq += 1;
          state.cached = latestR2.entry;
          return latestR2.entry.data;
        }
      }
      state.publishSeq += 1;
      state.cached = latestR2.entry?.at === 0 ? latestR2.entry : null;
      if (retriesLeft > 0) {
        return computeAndStoreStatsInner(env, state, latestR2.entry ?? null, retriesLeft - 1, fresh);
      }
    }
  } else if (
    !casConflict &&
    state.generation === startGen &&
    state.publishSeq === startPublishSeq &&
    state.invalidatingCount === 0
  ) {
    // R2 put 被跳过/失败时绝不将未知 ETag 强转成 null（null 代表对象不存在，会令下次刷新必然 CAS 冲突）
    state.publishSeq += 1;
    state.cached = {
      at: now,
      startedAt: computeStartedAt,
      data,
      etag: env.BUCKET ? (putSucceeded ? publishedEtag : undefined) : null
    };
  }

  return data;
}

function computeAndStoreStats(
  env: Bindings,
  prevEntryHint?: StatsCacheEntry | null,
  retriesLeft = 1,
  fresh = false
): Promise<Record<string, unknown>> {
  const state = getStatsState(env);
  // 严禁跨请求共享未决 I/O Promise（workerd 会抛 Cannot perform I/O on behalf of a different request）
  return computeAndStoreStatsInner(env, state, prevEntryHint, retriesLeft, fresh);
}

function scheduleBackgroundStatsRefresh(c: any): void {
  if (!c.env?.DB) return;
  const state = getStatsState(c.env);
  const now = Date.now();
  if (now < state.bgRefreshBusyUntil) return;
  const leaseUntil = now + STATS_BG_REFRESH_LEASE_MS;
  state.bgRefreshBusyUntil = leaseUntil;
  const promise = dbContext
    .run(c.env.DB, () => computeAndStoreStatsInner(c.env, state, null, 1, false))
    .catch(() => {})
    .finally(() => {
      if (state.bgRefreshBusyUntil === leaseUntil) {
        state.bgRefreshBusyUntil = 0;
      }
    });
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    void promise;
  }
}

statsRoutes.get("/", async c => {
  const fresh = c.req.query("fresh") === "1";
  const allowHttpCache = c.env.READ_AUTH_REQUIRED !== "true";
  const setCacheHeader = () => {
    if (allowHttpCache && !fresh) {
      c.header("Cache-Control", "private, max-age=30, stale-while-revalidate=300");
    }
  };

  const state = getStatsState(c.env);
  const now = Date.now();

  // 公开只读模式下对未鉴权的 ?fresh=1 增加 15s 冷却节流（已失效快照 at=0 不受冷却拦截，Bearer 鉴权请求放行）
  let isUnauthedPublicFresh = false;
  if (allowHttpCache && fresh) {
    const hasBearer = Boolean(c.req.header("authorization")?.startsWith("Bearer "));
    const isAuthed = hasBearer && (await authorizeWrite(c)).ok;
    isUnauthedPublicFresh = !isAuthed;
    if (isUnauthedPublicFresh && state.invalidatingCount === 0) {
      if (state.cached && state.cached.at > 0) {
        const cachedRawAge = now - state.cached.at;
        const inCooldown =
          (cachedRawAge >= -STATS_CLOCK_SKEW_MS && cachedRawAge < STATS_FRESH_COOLDOWN_MS) ||
          now < state.bgRefreshBusyUntil ||
          now < state.publicFreshBusyUntil;
        if (inCooldown) {
          setCacheHeader();
          return c.json(state.cached.data);
        }
      } else if (now < state.publicFreshBusyUntil) {
        return c.json({ error: "统计正在刷新，请稍后重试" }, 429);
      }
    }
  }

  let r2EntryHint: StatsCacheEntry | null = null;
  if (!fresh && state.invalidatingCount === 0) {
    if (state.cached && state.cached.at > 0) {
      const rawAge = now - state.cached.at;
      if (rawAge >= -STATS_CLOCK_SKEW_MS && rawAge < STATS_FRESH_MS) {
        setCacheHeader();
        return c.json(state.cached.data);
      }
      if (rawAge >= -STATS_CLOCK_SKEW_MS && rawAge < STATS_STALE_MS) {
        scheduleBackgroundStatsRefresh(c);
        setCacheHeader();
        return c.json(state.cached.data);
      }
    }

    // 冷启动未命中内存缓存：优先读 R2 快照（~5-15ms，避免 280 万行 COUNT(*) 堵死首屏）
    const readStartGen = state.generation;
    const { entry: r2Entry } = await readStatsFromR2Detailed(c.env.BUCKET, state, readStartGen);
    if (r2Entry) {
      r2EntryHint = r2Entry;
      // R2 读取完成后再取当前时间，并容忍跨节点 60s 内时钟轻微超前，防止误判刚写入的快照失效
      const rawAge = Date.now() - r2Entry.at;
      if (
        state.generation === readStartGen &&
        state.invalidatingCount === 0 &&
        r2Entry.at > 0 &&
        rawAge >= -STATS_CLOCK_SKEW_MS &&
        rawAge < STATS_STALE_MS
      ) {
        const age = Math.max(0, rawAge);
        state.publishSeq += 1;
        state.cached = r2Entry;
        if (age >= STATS_FRESH_MS) {
          scheduleBackgroundStatsRefresh(c);
        }
        setCacheHeader();
        return c.json(r2Entry.data);
      }
    }
  }

  const freshLeaseUntil = isUnauthedPublicFresh ? Date.now() + STATS_BG_REFRESH_LEASE_MS : 0;
  if (freshLeaseUntil) {
    state.publicFreshBusyUntil = freshLeaseUntil;
  }
  try {
    const data = await computeAndStoreStats(c.env, r2EntryHint, 1, fresh);
    setCacheHeader();
    return c.json(data);
  } finally {
    if (freshLeaseUntil && state.publicFreshBusyUntil === freshLeaseUntil) {
      state.publicFreshBusyUntil = 0;
    }
  }
});
