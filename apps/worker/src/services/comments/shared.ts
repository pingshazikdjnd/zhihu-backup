import { db, dbContext } from "../../db.js";
import { buildChangeStatement } from "../changes.js";
import { normalizeAvatarUrlForCompare, normalizeForHash, sha256 } from "../../utils/hash.js";
import { getR2TextWithEdgeCache } from "../../utils/r2-cache.js";
import {
  executeRemoteSql,
  executeRemoteSqlBatch,
  listReadableCommentOffloadTargetsWithStatus,
  type ExternalStorageTarget,
  type RemoteSqlStatement
} from "../external-storage/index.js";
import type { IngestChildCommentInput } from "shared";

export const BATCH_SIZE = 100;
export const CHILD_THREAD_CACHE_TTL_SECONDS = 30;
export const D1_MAX_SQL_PARAMS = 90;
export const INACTIVE_REMOTE_PROBE_TIMEOUT_MS = 1500;
export const CHILD_COMMENTS_PREFIX = "childcomments/";
export const ROOT_BATCH_SIZE = 50;
export const MAX_ROOT_COMMENT_OFFSET = 100_000;
export const MAX_MULTI_SOURCE_MERGE_ROWS = 1_000;

export type CommentsRootWriteEnv = {
  BUCKET: R2Bucket;
  DB: D1Database;
  inactiveProbeTimeoutMs?: number;
  cacheOrigins?: string[];
};

export type ExistingRootRow = {
  id: string;
  comment_hash: string;
  is_deleted: number;
  author_name: string | null;
  author_avatar: string | null;
  likes: number;
  time_text: string | null;
  location: string | null;
  is_author: number;
  is_top: number;
  is_featured: number;
  is_collapsed?: number;
  is_reviewing?: number;
  child_count: number;
  content_md?: string | null;
  img_url?: string | null;
  /** 软删根的新鲜度判断用（与 deleted_at 取最大值），随根行一次 SELECT 取回，无额外查询 */
  last_seen_at: string | null;
  deleted_at: string | null;
};

export type ChildCommentRecord = Record<string, unknown> & { id: string; isDeleted?: boolean };

/**
 * R2 旧对象的读取结果三态：
 * - ok：成功读到既有子评论（可参与归档合并）
 * - missing：R2 404，确实没有旧对象，可以放心写入本次数据
 * - error：读取/解析失败，状态未知——绝不能用本次不完整数据覆盖，
 *   否则既有完整楼中楼会被半份数据冲掉（P0）
 */
export type StoredChildThread =
  | { status: "ok"; children: ChildCommentRecord[]; complete: boolean; updatedAt?: string | null }
  | { status: "missing" }
  | { status: "error" };

/** 列表页直接展示的轻量回复预览（前 2 条子评论），前端打开详情前无需读 R2 */
export type PreviewReply = {
  id: string;
  author: string;
  beReplied: string | null;
  content: string;
  likes: number;
  isAuthor: boolean;
  isDeleted?: boolean;
  isCollapsed?: boolean;
  isReviewing?: boolean;
};

/** comment_threads 里已有的线程索引行（快路径判断用） */
export type ExistingThreadRow = {
  root_id: string;
  child_count: number;
  is_complete: number;
  thread_hash: string;
  incoming_hash: string;
  preview_json: string;
  /** 收敛时间：命中「已确认收敛」快路径后按需刷新，防止非活跃库更晚的失败记录反复触发重抓 */
  synced_at: string | null;
};

export type RootCommentRow = {
  id: string;
  content_pk: string;
  author_name: string | null;
  author_avatar: string | null;
  be_replied: string | null;
  content_md: string | null;
  img_url: string | null;
  time_text: string | null;
  location: string | null;
  likes: number;
  is_author: number;
  is_top: number;
  is_featured: number;
  is_deleted: number;
  is_collapsed?: number;
  is_reviewing?: number;
  comment_hash: string;
  first_seen_at: string;
  last_seen_at: string;
  child_count: number;
  is_complete: number;
  thread_synced_at: string | null;
  /** 1 = 已存在线程索引但未完成（0 活回复归档/迁移失败遗留），爬虫据此强制重抓 */
  needs_thread_retry?: number;
  /** 原始预览字符串；对外返回前会转成 preview_replies 数组并去掉该字段 */
  preview_json?: string | null;
  preview_replies: PreviewReply[];
};

export function childCommentsKey(rootId: string) {
  return `${CHILD_COMMENTS_PREFIX}${rootId}.json`;
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** D1 单批语句数上限 50：超过就拆成多次 batch（每次 batch 计 1 个子请求） */
export async function runBatchedStatements(database: D1Database, stmts: any[], size: number) {
  const results: any[] = [];
  for (let i = 0; i < stmts.length; i += size) {
    const batchResults = await database.batch(stmts.slice(i, i + size));
    if (Array.isArray(batchResults)) results.push(...batchResults);
  }
  return results;
}

export function normalizeChildComment(c: IngestChildCommentInput): ChildCommentRecord {
  const img = c.img || c.imageUrl || "";
  return {
    id: c.id,
    parentId: c.parentId,
    author: c.author,
    authorAvatar: c.authorAvatar ?? "",
    beReplied: c.beReplied ?? null,
    content: c.content,
    img,
    // 前端/历史数据只读 img_url，两个字段写同一个字符串，任一字段都能取到图
    img_url: img,
    time: c.time ?? "",
    location: c.location ?? "",
    likes: c.likes,
    isAuthor: c.isAuthor ?? false,
    ...(c.isCollapsed ? { isCollapsed: true } : {}),
    ...(c.isReviewing ? { isReviewing: true } : {}),
    ...(c.isDeleted ? { isDeleted: true } : {})
  };
}

/** 同一 root 的子评论按 id 去重（翻页漂移会产生重复 id），后出现的覆盖先出现的 */
export function normalizeChildren(children: IngestChildCommentInput[]): ChildCommentRecord[] {
  const map = new Map<string, ChildCommentRecord>();
  for (const child of children) {
    if (!child || !child.id) continue;
    map.set(child.id, normalizeChildComment(child));
  }
  return Array.from(map.values());
}

/**
 * 计算根评论内容哈希（不含易变 likes，图片 URL 经 CDN 域名/签名归一化）：
 * 点赞 +1 或知乎图床子域轮换不再打穿 comment_hash 触发无意义全量 UPDATE。
 */
export function computeRootCommentHash(content: string, img: string): Promise<string> {
  return sha256(normalizeForHash(`${content}|${normalizeAvatarUrlForCompare(img)}`));
}

/**
 * 归一化子评论列表用于 incomingHash / threadHash 判重：
 * - 按 id 排序消除知乎内联回复与分页拼接顺序抖动；
 * - 剔除易变 likes，并归一化 authorAvatar / img CDN 子域与查询签名；
 * - 落盘 R2/Turso 的原始 JSON 仍保留完整字段（含 likes 与原 URL）。
 */
export function canonicalizeChildrenForHash(children: ChildCommentRecord[]) {
  return [...children]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(c => ({
      id: c.id,
      parentId: c.parentId ?? null,
      author: typeof c.author === "string" ? c.author : "",
      authorAvatar: normalizeAvatarUrlForCompare(typeof c.authorAvatar === "string" ? c.authorAvatar : ""),
      beReplied: c.beReplied ?? null,
      content: typeof c.content === "string" ? c.content : "",
      img: normalizeAvatarUrlForCompare(
        typeof c.img === "string" && c.img ? c.img : (typeof c.img_url === "string" ? c.img_url : "")
      ),
      time: typeof c.time === "string" ? c.time : "",
      location: typeof c.location === "string" ? c.location : "",
      isAuthor: c.isAuthor === true,
      ...(c.isCollapsed === true ? { isCollapsed: true } : {}),
      ...(c.isReviewing === true ? { isReviewing: true } : {}),
      ...(c.isDeleted === true ? { isDeleted: true } : {})
    }));
}

/**
 * 防删归档合并子评论：
 * - 已有子评论永久保留，绝不物理删除；
 * - 本轮新抓到的子评论按 id 覆盖最新内容并清除 isDeleted 标记；
 * - markMissingDeleted=true（本次抓全）时，原站不再返回的旧子评论标记 isDeleted: true；
 * - markMissingDeleted=false（partial/闭评）时，旧子评论保持原样不误标删除。
 */
export function archiveMergeChildren(
  existing: ChildCommentRecord[],
  incoming: ChildCommentRecord[],
  markMissingDeleted: boolean
): ChildCommentRecord[] {
  const incomingById = new Map<string, ChildCommentRecord>();
  for (const child of incoming) {
    if (child && typeof child.id === "string" && child.id) {
      if (child.isDeleted === true) {
        incomingById.set(child.id, { ...child, isDeleted: true });
      } else {
        const { isDeleted: _omit, ...live } = child;
        incomingById.set(child.id, live as ChildCommentRecord);
      }
    }
  }
  const merged = new Map<string, ChildCommentRecord>();
  for (const prev of existing) {
    if (!prev || typeof prev.id !== "string" || !prev.id) continue;
    const updated = incomingById.get(prev.id);
    if (updated) {
      if (updated.isDeleted === true) {
        // 防删归档：原站返回的 is_delete=true 墓碑通常会把正文/作者抹空或改成「匿名/该评论已删除」，
        // 绝不能覆盖先前已归档的真实评论内容；仅保留 prev 既有非空字段并标记 isDeleted: true。
        const preserved: ChildCommentRecord = {
          ...prev,
          ...(prev.author ? {} : updated.author ? { author: updated.author } : {}),
          ...(prev.authorAvatar ? {} : updated.authorAvatar ? { authorAvatar: updated.authorAvatar } : {}),
          ...(prev.content ? {} : updated.content ? { content: updated.content } : {}),
          ...(prev.img ? {} : updated.img ? { img: updated.img } : {}),
          ...(prev.time ? {} : updated.time ? { time: updated.time } : {}),
          ...(prev.location ? {} : updated.location ? { location: updated.location } : {}),
          ...(Number(prev.likes ?? 0) > 0 ? {} : Number(updated.likes ?? 0) > 0 ? { likes: updated.likes } : {}),
          isDeleted: true
        };
        merged.set(prev.id, preserved);
      } else {
        merged.set(prev.id, updated);
      }
    } else if (markMissingDeleted) {
      merged.set(prev.id, prev.isDeleted === true ? prev : { ...prev, isDeleted: true });
    } else {
      merged.set(prev.id, prev);
    }
  }
  for (const [id, child] of incomingById) {
    if (!merged.has(id)) merged.set(id, child);
  }
  return Array.from(merged.values());
}

/**
 * 合并多份「已落库」的子评论历史列表（迁移/双写过渡期的主库与外部库）。
 *
 * 与 archiveMergeChildren 不同，这里的每一份都是历史快照，没有任何一份代表现网最新状态，
 * 因此只按 id 去重（后面的列表覆盖前面同 ID 记录），原样保留所选记录自身的 isDeleted，
 * 绝不把已删回复洗成存活回复。
 */
export function mergeStoredChildrenLists(...lists: ChildCommentRecord[][]): ChildCommentRecord[] {
  const merged = new Map<string, ChildCommentRecord>();
  for (const list of lists) {
    for (const child of list) {
      if (!child || typeof child.id !== "string" || !child.id) continue;
      merged.set(child.id, child);
    }
  }
  return Array.from(merged.values());
}

export const PREVIEW_REPLY_LIMIT = 2;
export const PREVIEW_CONTENT_LENGTH = 120;

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let text = String(value).trim();
  if (!text) return null;
  text = text.replace(" ", "T");
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) text = `${text}Z`;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

export function maxTimestampMs(...values: unknown[]): number | null {
  let latest: number | null = null;
  for (const value of values) {
    const ms = parseTimestampMs(value);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

export interface IncompleteRootRow {
  id?: string | null;
  root_last_seen_at?: string | null;
  thread_synced_at?: string | null;
  latest_child_seen_at?: string | null;
}

export interface SettledRootRow {
  id?: string | null;
  is_deleted?: number | null;
  deleted_at?: string | null;
  root_last_seen_at?: string | null;
  is_complete?: number | null;
  thread_synced_at?: string | null;
}

export function toPreviewReply(child: Record<string, unknown>): PreviewReply {
  const content = typeof child.content === "string" ? child.content : "";
  const likes = typeof child.likes === "number" ? child.likes : Number(child.likes ?? 0);
  return {
    id: typeof child.id === "string" ? child.id : String(child.id ?? ""),
    author: typeof child.author === "string" ? child.author : "",
    beReplied: typeof child.beReplied === "string" ? child.beReplied : null,
    content: content.slice(0, PREVIEW_CONTENT_LENGTH),
    likes: Number.isFinite(likes) ? likes : 0,
    isAuthor: child.isAuthor === true,
    ...(child.isDeleted === true ? { isDeleted: true } : {}),
    ...(child.isCollapsed === true ? { isCollapsed: true } : {}),
    ...(child.isReviewing === true ? { isReviewing: true } : {})
  };
}

/** 列表页预览：只取前 2 条子评论（优先现存、不足时补已删归档），正文截断到 120 字 */
export function buildPreviewReplies(children: ChildCommentRecord[]): PreviewReply[] {
  const live = children.filter(c => c.isDeleted !== true);
  const archived = children.filter(c => c.isDeleted === true);
  return [...live, ...archived].slice(0, PREVIEW_REPLY_LIMIT).map(toPreviewReply);
}

/** 解析 comment_threads.preview_json；损坏/非数组按空预览处理（走 D1 兜底） */
export function parsePreviewJson(raw: string | null | undefined): PreviewReply[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ChildCommentRecord => !!item && typeof item === "object")
      .map(toPreviewReply)
      .filter(item => item.id !== "");
  } catch {
    return [];
  }
}

export async function readStoredChildThread(
  bucket: R2Bucket,
  rootId: string,
  options: { bypassCache?: boolean; threadHash?: string; cacheOrigin?: string } = {}
): Promise<StoredChildThread> {
  const key = childCommentsKey(rootId);
  try {
    // 写路径必须跳过进程内/边缘缓存直读 R2（强一致），避免跨 isolate 旧缓存覆盖新写入；
    // 读路径若拿到 comment_threads.thread_hash 则使用版本化不可变缓存键，解决跨机房失效问题。
    const expectedThreadHash = options.threadHash;
    const text = options.bypassCache
      ? await bucket.get(key).then(obj => (obj ? obj.text() : null))
      : expectedThreadHash
      ? await getR2TextWithEdgeCache(bucket, key, {
          cacheVersion: expectedThreadHash,
          immutable: true,
          cacheOrigin: options.cacheOrigin,
          validateForCache: async rawText => {
            const parsed = JSON.parse(rawText) as { children?: unknown; complete?: unknown } | null;
            if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.children)) {
              return false;
            }
            const children = parsed.children.filter(
              (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
            );
            const complete = parsed.complete === true;
            const canonicalHash = await sha256(
              JSON.stringify({ children: canonicalizeChildrenForHash(children), complete })
            );
            if (canonicalHash === expectedThreadHash) return true;
            // 向后兼容迁移前未规范化的历史 thread_hash（以及零回复归档格式）
            const legacyHash = await sha256(JSON.stringify({ children, complete }));
            return legacyHash === expectedThreadHash;
          }
        })
      : await getR2TextWithEdgeCache(bucket, key, {
          ttlSeconds: CHILD_THREAD_CACHE_TTL_SECONDS,
          cacheOrigin: options.cacheOrigin
        });
    if (text === null) return { status: "missing" };
    const parsed = JSON.parse(text) as { children?: unknown; complete?: unknown; updatedAt?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.children)) {
      console.warn(`[comments] invalid R2 payload for ${key}`);
      return { status: "error" };
    }
    return {
      status: "ok",
      children: parsed.children.filter(
        (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
      ),
      complete: parsed.complete === true,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
    };
  } catch (err) {
    // 读取/解析失败不能当作「没有旧数据」：调用方必须跳过 PUT，避免覆盖既有楼中楼
    console.warn(`[comments] failed to read R2 ${key}:`, err);
    return { status: "error" };
  }
}

// ---------------------------------------------------------------------------
// 「已确认收敛但命中快路径」的按需刷新
//
// 场景：实际写入库里已有较早的完整快照（is_complete=1, synced_at=T1），非活跃库
// 还残留更晚的失败记录（is_complete=0, synced_at=T2 > T1）。补抓回来的回复若与 T1
// 完全一致，写路径会命中快路径直接跳过，synced_at 停留在 T1，hasIncompleteLiveRoot
// 每轮都会再次判定未收敛 → 无休止全量重抓。
// 因此只在「本轮已确认收敛」的快路径上按需探测非活跃库；若确有更晚的未完成活根
// 时间戳，才在实际写入库执行一条轻量 UPDATE，把 synced_at（或已软删根的
// last_seen_at）推过 T2。平时重复同步仍然 0 写入。
// ---------------------------------------------------------------------------

/** 与 hasIncompleteLiveRoot 完全一致的「未完成活根」判定条件（contentPk 占位符在前） */
export const INCOMPLETE_LIVE_ROOT_WHERE_SQL = `
    FROM comments c
    LEFT JOIN comment_threads t ON t.root_id = c.id
    WHERE c.content_pk = ? AND c.parent_comment_id IS NULL AND c.is_deleted = 0
      AND (
        (t.root_id IS NOT NULL AND COALESCE(t.is_complete, 0) = 0)
        OR (
          t.root_id IS NULL AND (
            COALESCE(c.child_count, 0) > 0
            OR EXISTS (
              SELECT 1 FROM comments ch
              WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id AND ch.is_deleted = 0
            )
          )
        )
      )
  `;

/** 按 contentPk（可选限定候选根 ID）查询未完成活根及其新鲜度时间戳 */
export function buildIncompleteLiveRootProbeSql(contentPk: string, ids: string[]) {
  const useIdFilter = ids.length > 0 && ids.length <= D1_MAX_SQL_PARAMS - 1;
  return {
    sql: `
      SELECT
        c.id AS id,
        c.last_seen_at AS root_last_seen_at,
        t.synced_at AS thread_synced_at,
        (
          SELECT MAX(ch.last_seen_at)
          FROM comments ch
          WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id AND ch.is_deleted = 0
        ) AS latest_child_seen_at
      ${INCOMPLETE_LIVE_ROOT_WHERE_SQL}
      ${useIdFilter ? `AND c.id IN (${ids.map(() => "?").join(", ")})` : ""}
    `,
    params: useIdFilter ? [contentPk, ...ids] : [contentPk]
  };
}

/** 汇总未完成活根；同一根出现在多个非活跃库时取最新状态，任一库时间未知则保持 null */
export function mergeIncompleteRootTimestamps(
  rows: IncompleteRootRow[],
  unresolved: Map<string, number | null>
): void {
  for (const row of rows) {
    const id = row.id == null ? "" : String(row.id);
    if (!id) continue;
    const ts = maxTimestampMs(row.root_last_seen_at, row.thread_synced_at, row.latest_child_seen_at);
    if (!unresolved.has(id)) {
      unresolved.set(id, ts);
      continue;
    }
    const prev = unresolved.get(id) ?? null;
    unresolved.set(id, prev === null || ts === null ? null : Math.max(prev, ts));
  }
}

/** 探测非活跃库（主 D1 / 其他外部库）里的未完成活根；逐库隔离失败，绝不阻断当前写入 */
export async function probeInactiveIncompleteTimestamps(args: {
  contentPk: string;
  ids: string[];
  mainDatabase?: D1Database | null;
  remoteTargets: ExternalStorageTarget[];
  /** 短超时覆盖（单测用）；生产默认 INACTIVE_REMOTE_PROBE_TIMEOUT_MS */
  probeTimeoutMs?: number;
}): Promise<Map<string, number | null>> {
  const inactiveIncomplete = new Map<string, number | null>();
  if (args.ids.length === 0) return inactiveIncomplete;
  const { sql, params } = buildIncompleteLiveRootProbeSql(args.contentPk, args.ids);
  if (args.mainDatabase) {
    try {
      const { results } = await args.mainDatabase.prepare(sql).bind(...params).all<IncompleteRootRow>();
      mergeIncompleteRootTimestamps(results ?? [], inactiveIncomplete);
    } catch (err) {
      console.warn("[comments] inactive incomplete probe failed (main D1):", err);
    }
  }
  if (args.remoteTargets.length > 0) {
    const timeoutMs = args.probeTimeoutMs ?? INACTIVE_REMOTE_PROBE_TIMEOUT_MS;
    // 并发探测：同一批的总等待上限封顶为单次短超时，而不是 N × timeout。
    // 单个目标超时/异常只记 warn 并跳过，绝不阻塞或中断主库/当前活跃库的后续提交。
    const settled = await Promise.allSettled(
      args.remoteTargets.map(target =>
        executeRemoteSql(target, sql, params, { timeoutMs })
      )
    );
    settled.forEach((outcome, index) => {
      const target = args.remoteTargets[index];
      if (outcome.status === "fulfilled") {
        mergeIncompleteRootTimestamps(outcome.value.rows as IncompleteRootRow[], inactiveIncomplete);
      } else {
        console.warn(`[comments] inactive incomplete probe failed (${target.name || target.id}):`, outcome.reason);
      }
    });
  }
  return inactiveIncomplete;
}

export type InactiveRefreshPlan = {
  threadRootIds: string[];
  threadBumpIso: string;
  deletedRootIds: string[];
  deletedBumpIso: string;
};

/**
 * 决定哪些「已确认收敛」的根需要把 synced_at 推过非活跃库的未完成时间戳，
 * 以及哪些已软删根需要刷新 last_seen_at。只有确实更晚的未完成记录才进入计划。
 */
export function planInactiveIncompleteRefreshes(args: {
  now: string;
  confirmedFastPathRoots: Map<string, string | null>;
  alreadyDeletedRoots: ExistingRootRow[];
  inactiveIncomplete: Map<string, number | null>;
}): InactiveRefreshPlan {
  const parsedNow = Date.parse(args.now);
  const baseNowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();

  const threadRootIds: string[] = [];
  let threadBumpMs = baseNowMs;
  for (const [rootId, existingSyncedAt] of args.confirmedFastPathRoots) {
    if (!args.inactiveIncomplete.has(rootId)) continue;
    const incompleteTs = args.inactiveIncomplete.get(rootId) ?? null;
    const existingMs = parseTimestampMs(existingSyncedAt);
    // 与 hasIncompleteLiveRoot 的收敛判定完全对称：已有 synced_at 不旧于未完成记录时无需刷新
    if (existingMs !== null && (incompleteTs === null || existingMs >= incompleteTs)) continue;
    threadRootIds.push(rootId);
    if (incompleteTs !== null) threadBumpMs = Math.max(threadBumpMs, incompleteTs);
  }

  const deletedRootIds: string[] = [];
  let deletedBumpMs = baseNowMs;
  for (const row of args.alreadyDeletedRoots) {
    if (!row.id || !args.inactiveIncomplete.has(row.id)) continue;
    const incompleteTs = args.inactiveIncomplete.get(row.id) ?? null;
    // 软删根的收敛证据是 max(deleted_at, last_seen_at)，刷新时只推进 last_seen_at、保留 deleted_at
    const freshness = maxTimestampMs(row.deleted_at, row.last_seen_at);
    if (freshness !== null && (incompleteTs === null || freshness >= incompleteTs)) continue;
    deletedRootIds.push(row.id);
    if (incompleteTs !== null) deletedBumpMs = Math.max(deletedBumpMs, incompleteTs);
  }

  return {
    threadRootIds,
    threadBumpIso: new Date(threadBumpMs).toISOString(),
    deletedRootIds,
    deletedBumpIso: new Date(deletedBumpMs).toISOString()
  };
}

/** 按 D1 单句绑定参数上限切分 ID 列表（时间戳占 1 个参数） */
export function chunkIdsForUpdate(ids: string[]): string[][] {
  const chunks: string[][] = [];
  const maxIds = D1_MAX_SQL_PARAMS - 1;
  for (let i = 0; i < ids.length; i += maxIds) chunks.push(ids.slice(i, i + maxIds));
  return chunks;
}

/**
 * 判断评论变更是否值得写入 change_events：
 * 仅在「软删复活」「正文实质修改」「配图变更」时记 comment.updated；
 * 单纯点赞数波动照常更新 comments 表，但不再刷屏写入 change_events。
 */
export function isMeaningfulCommentUpdate(
  exists: { content_md?: string | null; img_url?: string | null; is_deleted: number },
  nextContent: string,
  nextImg: string,
  nextDeleted = 0
): boolean {
  if (exists.is_deleted === 1) return nextDeleted === 0;
  if (nextDeleted === 1) return false;
  if (nextContent && normalizeForHash(nextContent) !== normalizeForHash(exists.content_md || "")) {
    return true;
  }
  if (nextImg && normalizeAvatarUrlForCompare(nextImg) !== normalizeAvatarUrlForCompare(exists.img_url || "")) {
    return true;
  }
  return false;
}

export function buildRootChangeStatement(
  database: D1Database,
  eventType: "comment.added" | "comment.updated" | "comment.deleted",
  rootId: string,
  contentPk: string,
  summary: string,
  now: string
) {
  // 与 changes.ts 的评论 payload 裁剪保持一致：只存引用，不复制正文
  return database.prepare(`
    INSERT INTO change_events (
      event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at
    ) VALUES (?, 'comment', ?, ?, ?, ?, ?)
  `).bind(
    eventType,
    rootId,
    contentPk,
    summary,
    JSON.stringify({ commentId: rootId, contentPk }),
    now
  );
}

export type ChildSelectRow = {
  id: string | null;
  parent_comment_id: string | null;
  author_name: string | null;
  author_avatar: string | null;
  be_replied: string | null;
  content_md: string | null;
  img_url: string | null;
  time_text: string | null;
  location: string | null;
  likes: number | null;
  is_author: number | null;
  is_deleted?: number | null;
  last_seen_at?: string | null;
};

export function mapStoredChildRow(row: ChildSelectRow): ChildCommentRecord {
  const img = row.img_url ?? "";
  return {
    id: String(row.id ?? ""),
    parentId: row.parent_comment_id,
    author: row.author_name ?? "",
    authorAvatar: row.author_avatar ?? "",
    beReplied: row.be_replied,
    content: row.content_md ?? "",
    img,
    img_url: img,
    time: row.time_text ?? "",
    location: row.location ?? "",
    likes: Number(row.likes ?? 0) || 0,
    isAuthor: row.is_author === 1,
    ...(row.is_deleted === 1 ? { isDeleted: true } : {})
  };
}

/** 远程 D1/Turso 返回的是任意对象（列值已归一化为 string/number/null），这里只做形状收敛 */
export function mapRemoteChildRow(row: Record<string, any>): ChildCommentRecord {
  return mapStoredChildRow({
    id: row.id == null ? null : String(row.id),
    parent_comment_id: row.parent_comment_id == null ? null : String(row.parent_comment_id),
    author_name: row.author_name == null ? null : String(row.author_name),
    author_avatar: row.author_avatar == null ? null : String(row.author_avatar),
    be_replied: row.be_replied == null ? null : String(row.be_replied),
    content_md: row.content_md == null ? null : String(row.content_md),
    img_url: row.img_url == null ? null : String(row.img_url),
    time_text: row.time_text == null ? null : String(row.time_text),
    location: row.location == null ? null : String(row.location),
    likes: Number(row.likes ?? 0) || 0,
    is_author: Number(row.is_author ?? 0) || 0,
    is_deleted: Number(row.is_deleted ?? 0) || 0
  });
}

export type RemoteLiveRootRow = {
  id: string;
  content_pk: string;
  author_name: string | null;
  author_avatar: string | null;
  be_replied: string | null;
  content_md: string | null;
  img_url: string | null;
  time_text: string | null;
  location: string | null;
  likes: number;
  is_author: number;
  is_top: number;
  is_featured: number;
  is_collapsed: number;
  is_reviewing: number;
  comment_hash: string;
  child_count: number;
  first_seen_at: string;
  last_seen_at: string;
};

type TimestampedChildItem = {
  record: ChildCommentRecord;
  tsMs: number | null;
};

function acceptTimestampedChild(
  merged: Map<string, TimestampedChildItem>,
  candidate: TimestampedChildItem
): void {
  const id = candidate.record?.id;
  if (typeof id !== "string" || !id) return;
  const prev = merged.get(id);
  if (!prev) {
    merged.set(id, candidate);
    return;
  }
  // 严格更新的时间戳胜出；时间戳相等或均缺失时按迭代优先级顺序（后者覆写前者）回退。
  if (candidate.tsMs !== null && prev.tsMs !== null) {
    if (candidate.tsMs >= prev.tsMs) merged.set(id, candidate);
  } else if (candidate.tsMs !== null) {
    merged.set(id, candidate);
  } else if (prev.tsMs === null) {
    merged.set(id, candidate);
  }
}

/**
 * 跨库楼中楼列表按快照更新时间合并：较旧源先入，较新源后入覆写同 ID；
 * 时间戳相同或缺失时保持入参顺序（排在后面的列表胜出，如当前写入目标优先）。
 */
export function mergeChildSourcesByTimestamp(
  sources: Array<{
    children: ChildCommentRecord[];
    tsMs: number | null;
    itemTsById?: ReadonlyMap<string, number | null>;
  }>
): ChildCommentRecord[] {
  const nonEmpty = sources.filter(s => s.children.length > 0);
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length === 1) return mergeStoredChildrenLists(nonEmpty[0].children);
  const merged = new Map<string, TimestampedChildItem>();
  for (const source of nonEmpty) {
    for (const child of source.children) {
      if (!child || typeof child.id !== "string" || !child.id) continue;
      const itemTs = source.itemTsById?.has(child.id)
        ? (source.itemTsById.get(child.id) ?? null)
        : source.tsMs;
      acceptTimestampedChild(merged, { record: child, tsMs: itemTs });
    }
  }
  return Array.from(merged.values(), item => item.record);
}

export type CrossSourceRootFreshness = {
  maxTsMs: number | null;
  maxChildCount: number;
  hasRow: boolean;
};

/**
 * 轻量探测其他源（非当前写入库 / 主 D1）中疑似命中旧快路径的根是否存在更新快照或更大计数，
 * 仅在存在多个历史源且存在快路径候选时调用，单写入源零额外跨库请求。
 */
export async function fetchOtherSourceFreshness(opts: {
  contentPk: string;
  rootIds: string[];
  mainDatabase?: D1Database | null;
  remoteTargets: ExternalStorageTarget[];
  probeTimeoutMs?: number;
  onProbeFailure?: () => void;
}): Promise<Map<string, CrossSourceRootFreshness>> {
  const out = new Map<string, CrossSourceRootFreshness>();
  const uniqueIds = Array.from(new Set(opts.rootIds.filter(Boolean)));
  if (uniqueIds.length === 0) return out;
  const note = (rootId: string, tsMs: number | null, childCount = 0) => {
    if (!rootId) return;
    const prev = out.get(rootId);
    if (!prev) {
      out.set(rootId, { maxTsMs: tsMs, maxChildCount: childCount, hasRow: true });
      return;
    }
    prev.hasRow = true;
    if (childCount > prev.maxChildCount) prev.maxChildCount = childCount;
    if (tsMs !== null && (prev.maxTsMs === null || tsMs > prev.maxTsMs)) {
      prev.maxTsMs = tsMs;
    }
  };
  const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
  const tasks: Array<Promise<void>> = [];

  if (opts.mainDatabase) {
    tasks.push((async () => {
      try {
        for (let i = 0; i < uniqueIds.length; i += maxIdsPerChunk) {
          const chunk = uniqueIds.slice(i, i + maxIdsPerChunk);
          const placeholders = chunk.map(() => "?").join(", ");
          const [tRes, rRes, cRes] = await Promise.all([
            opts.mainDatabase!.prepare(
              `SELECT root_id, synced_at, child_count FROM comment_threads WHERE content_pk = ? AND root_id IN (${placeholders})`
            ).bind(opts.contentPk, ...chunk).all<{ root_id: string; synced_at: string | null; child_count: number | null }>(),
            opts.mainDatabase!.prepare(
              `SELECT id AS root_id, last_seen_at, child_count FROM comments WHERE content_pk = ? AND parent_comment_id IS NULL AND id IN (${placeholders})`
            ).bind(opts.contentPk, ...chunk).all<{ root_id: string; last_seen_at: string | null; child_count: number | null }>(),
            opts.mainDatabase!.prepare(
              `SELECT parent_comment_id AS root_id, MAX(last_seen_at) AS latest_child_seen_at, COUNT(*) AS flat_count
               FROM comments
               WHERE content_pk = ? AND parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
               GROUP BY parent_comment_id`
            ).bind(opts.contentPk, ...chunk).all<{ root_id: string; latest_child_seen_at: string | null; flat_count: number | null }>()
          ]);
          for (const row of tRes.results ?? []) {
            note(String(row.root_id || ""), parseTimestampMs(row.synced_at), Number(row.child_count ?? 0) || 0);
          }
          for (const row of rRes.results ?? []) {
            note(String(row.root_id || ""), parseTimestampMs(row.last_seen_at), Number(row.child_count ?? 0) || 0);
          }
          for (const row of cRes.results ?? []) {
            note(String(row.root_id || ""), parseTimestampMs(row.latest_child_seen_at), Number(row.flat_count ?? 0) || 0);
          }
        }
      } catch (err) {
        opts.onProbeFailure?.();
        console.warn(`[comments] failed to probe main D1 freshness for pk=${opts.contentPk}:`, err);
      }
    })());
  }

  const timeoutMs = opts.probeTimeoutMs ?? INACTIVE_REMOTE_PROBE_TIMEOUT_MS;
  for (const target of opts.remoteTargets) {
    tasks.push((async () => {
      try {
        const stmts: RemoteSqlStatement[] = [];
        for (let i = 0; i < uniqueIds.length; i += maxIdsPerChunk) {
          const chunk = uniqueIds.slice(i, i + maxIdsPerChunk);
          const placeholders = chunk.map(() => "?").join(", ");
          stmts.push(
            {
              sql: `SELECT root_id, synced_at, child_count FROM comment_threads WHERE content_pk = ? AND root_id IN (${placeholders})`,
              params: [opts.contentPk, ...chunk]
            },
            {
              sql: `SELECT root_id, updated_at FROM child_comment_blobs WHERE content_pk = ? AND root_id IN (${placeholders})`,
              params: [opts.contentPk, ...chunk]
            },
            {
              sql: `SELECT parent_comment_id AS root_id, MAX(last_seen_at) AS latest_child_seen_at, COUNT(*) AS flat_count
                    FROM comments
                    WHERE content_pk = ? AND parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
                    GROUP BY parent_comment_id`,
              params: [opts.contentPk, ...chunk]
            }
          );
        }
        const results = await executeRemoteSqlBatch(target, stmts, { timeoutMs });
        for (let i = 0; i < results.length; i += 3) {
          for (const row of results[i]?.rows ?? []) {
            note(String(row?.root_id ?? ""), parseTimestampMs(row?.synced_at), Number(row?.child_count ?? 0) || 0);
          }
          for (const row of results[i + 1]?.rows ?? []) {
            note(String(row?.root_id ?? ""), parseTimestampMs(row?.updated_at), 0);
          }
          for (const row of results[i + 2]?.rows ?? []) {
            note(String(row?.root_id ?? ""), parseTimestampMs(row?.latest_child_seen_at), Number(row?.flat_count ?? 0) || 0);
          }
        }
      } catch (err) {
        opts.onProbeFailure?.();
        console.warn(`[comments] failed to probe cross-source freshness (${target.name || target.id}):`, err);
      }
    })());
  }

  await Promise.all(tasks);
  return out;
}

export function isCrossSourceCandidateStale(
  existingThread: ExistingThreadRow,
  freshness: CrossSourceRootFreshness | undefined
): boolean {
  if (!freshness || !freshness.hasRow) return false;
  const curSyncedMs = parseTimestampMs(existingThread.synced_at);
  if (curSyncedMs === null) return true;
  if (freshness.maxTsMs !== null && freshness.maxTsMs > curSyncedMs) return true;
  if (freshness.maxChildCount > (existingThread.child_count ?? 0)) return true;
  return false;
}

/**
 * 切换目标写入过渡根（无线程或未完整，或跨库切回存在其他历史源）时，批量从其他可读外部评论库捞回既有楼中楼历史，
 * 防止新/旧目标在缺失其他源快照的情况下直接归档或发布 complete=1 遮蔽旧回复。
 */
export async function fetchOtherExternalChildHistory(opts: {
  bucket: R2Bucket | undefined;
  contentPk: string;
  rootIds: string[];
  excludeTargetId?: string;
  failedTargetIds?: Set<string>;
}): Promise<{
  failed: boolean;
  childrenByRoot: Map<string, ChildCommentRecord[]>;
  rootIdsWithData: Set<string>;
  latestTsByRoot: Map<string, number | null>;
  childTsByRoot: Map<string, Map<string, number | null>>;
}> {
  const childrenByRoot = new Map<string, ChildCommentRecord[]>();
  const rootIdsWithData = new Set<string>();
  const latestTsByRoot = new Map<string, number | null>();
  const childTsByRoot = new Map<string, Map<string, number | null>>();
  const uniqueIds = Array.from(new Set(opts.rootIds.filter(Boolean)));
  if (!opts.bucket || uniqueIds.length === 0) {
    return { failed: false, childrenByRoot, rootIdsWithData, latestTsByRoot, childTsByRoot };
  }

  const discovery = await listReadableCommentOffloadTargetsWithStatus(opts.bucket).catch(() => ({
    targets: [] as ExternalStorageTarget[],
    failed: true,
    partialFailure: true
  }));
  let failed = Boolean(discovery.failed || discovery.partialFailure);
  const candidates = discovery.targets.filter(t => t.id !== opts.excludeTargetId);
  const healthyTargets: ExternalStorageTarget[] = [];
  for (const t of candidates) {
    if (opts.failedTargetIds?.has(t.id)) {
      failed = true;
      continue;
    }
    healthyTargets.push(t);
  }
  if (healthyTargets.length === 0) {
    return { failed, childrenByRoot, rootIdsWithData, latestTsByRoot, childTsByRoot };
  }

  const perTargetResults = await Promise.all(
    healthyTargets.map(async target => {
      const targetBlobItems = new Map<string, TimestampedChildItem[]>();
      const targetFlatItems = new Map<string, TimestampedChildItem[]>();
      const targetFoundIds = new Set<string>();
      try {
        const completeBlobRoots = new Set<string>();
        for (let i = 0; i < uniqueIds.length; i += D1_MAX_SQL_PARAMS) {
          const chunk = uniqueIds.slice(i, i + D1_MAX_SQL_PARAMS);
          const placeholders = chunk.map(() => "?").join(", ");
          const res = await executeRemoteSqlBatch(target, [{
            sql: `SELECT root_id, payload_json, complete, updated_at FROM child_comment_blobs WHERE root_id IN (${placeholders})`,
            params: chunk
          }]);
          for (const row of res[0]?.rows ?? []) {
            const rid = row?.root_id == null ? "" : String(row.root_id);
            const raw = row?.payload_json;
            if (!rid || typeof raw !== "string" || !raw) continue;
            const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown; updatedAt?: unknown } | null;
            if (!parsed || !Array.isArray(parsed.children)) {
              throw new Error(`invalid child_comment_blobs payload for ${rid}`);
            }
            const parsedComplete = parsed.complete === true || Number(row?.complete ?? 0) === 1;
            const blobTs = maxTimestampMs(row?.updated_at, parsed.updatedAt);
            const list: TimestampedChildItem[] = parsed.children
              .filter((c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string")
              .map(c => ({
                record: { ...c, img_url: (c as any).img_url || (c as any).img || "" },
                tsMs: blobTs
              }));
            targetFoundIds.add(rid);
            if (list.length > 0) targetBlobItems.set(rid, list);
            if (parsedComplete) completeBlobRoots.add(rid);
          }
        }

        const flatQueryIds = uniqueIds.filter(id => !completeBlobRoots.has(id));
        if (flatQueryIds.length > 0) {
          const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
          for (let i = 0; i < flatQueryIds.length; i += maxIdsPerChunk) {
            const chunk = flatQueryIds.slice(i, i + maxIdsPerChunk);
            const placeholders = chunk.map(() => "?").join(", ");
            const res = await executeRemoteSqlBatch(target, [{
              sql: `SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
                           img_url, time_text, location, likes, is_author, is_deleted, last_seen_at
                    FROM comments
                    WHERE content_pk = ? AND parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
                    ORDER BY first_seen_at ASC`,
              params: [opts.contentPk, ...chunk]
            }]);
            for (const row of res[0]?.rows ?? []) {
              const parentId = row?.parent_comment_id == null ? "" : String(row.parent_comment_id);
              if (!parentId) continue;
              targetFoundIds.add(parentId);
              const item: TimestampedChildItem = {
                record: mapRemoteChildRow(row),
                tsMs: parseTimestampMs(row?.last_seen_at)
              };
              const list = targetFlatItems.get(parentId);
              if (list) list.push(item);
              else targetFlatItems.set(parentId, [item]);
            }
          }
        }
        return { failed: false, targetBlobItems, targetFlatItems, targetFoundIds };
      } catch (err) {
        console.warn(`[comments] failed to read cross-shard child history (${target.name || target.id}):`, err);
        return { failed: true, targetBlobItems, targetFlatItems, targetFoundIds };
      }
    })
  );

  // 同 ID 跨目标及同目标 flat/blob 均保留并集并严格按时间戳择优；
  // 仅当时间相等或均缺时间戳时按 targets 配置顺序（较新配置在 index=0 后入覆写，blob 优先于同目标 flat）回退。
  const mergedItemsByRoot = new Map<string, Map<string, TimestampedChildItem>>();
  for (let i = perTargetResults.length - 1; i >= 0; i--) {
    const res = perTargetResults[i];
    if (res.failed) failed = true;
    for (const rid of res.targetFoundIds) rootIdsWithData.add(rid);
    const rids = new Set<string>([...res.targetFlatItems.keys(), ...res.targetBlobItems.keys()]);
    for (const rid of rids) {
      let byId = mergedItemsByRoot.get(rid);
      if (!byId) {
        byId = new Map<string, TimestampedChildItem>();
        mergedItemsByRoot.set(rid, byId);
      }
      for (const item of res.targetFlatItems.get(rid) ?? []) {
        acceptTimestampedChild(byId, item);
      }
      for (const item of res.targetBlobItems.get(rid) ?? []) {
        acceptTimestampedChild(byId, item);
      }
    }
  }
  for (const [rid, byId] of mergedItemsByRoot) {
    const records: ChildCommentRecord[] = [];
    const perChildTs = new Map<string, number | null>();
    let latestTs: number | null = null;
    for (const [cid, item] of byId) {
      records.push(item.record);
      perChildTs.set(cid, item.tsMs);
      if (item.tsMs !== null && (latestTs === null || item.tsMs > latestTs)) {
        latestTs = item.tsMs;
      }
    }
    childrenByRoot.set(rid, records);
    latestTsByRoot.set(rid, latestTs);
    childTsByRoot.set(rid, perChildTs);
  }

  return { failed, childrenByRoot, rootIdsWithData, latestTsByRoot, childTsByRoot };
}

/**
 * 全量同步（!input.partial）时并发查询其他可读历史写入库（可读外部库 + 可选主 D1）中尚未软删的旧活根，
 * 供当前写入库（保持只读归档库/历史主库不变）为其补写软删墓碑，彻底阻止跨库旧活根复活。
 */
export async function fetchOtherExternalLiveRoots(opts: {
  bucket: R2Bucket | undefined;
  contentPk: string;
  excludeTargetId?: string;
  failedTargetIds?: Set<string>;
  mainDatabase?: D1Database | null;
}): Promise<{ failed: boolean; roots: RemoteLiveRootRow[] }> {
  if (!opts.bucket && !opts.mainDatabase) return { failed: false, roots: [] };
  const discovery = opts.bucket
    ? await listReadableCommentOffloadTargetsWithStatus(opts.bucket).catch(() => ({
        targets: [] as ExternalStorageTarget[],
        failed: true,
        partialFailure: true
      }))
    : { targets: [] as ExternalStorageTarget[], failed: false, partialFailure: false };
  let failed = Boolean(discovery.failed || discovery.partialFailure);
  if (failed) {
    console.warn(`[comments] partial/failed target discovery while scanning stale live roots for pk=${opts.contentPk}`);
  }
  const candidates = discovery.targets.filter(t => t.id !== opts.excludeTargetId);
  const healthyTargets: ExternalStorageTarget[] = [];
  for (const t of candidates) {
    if (opts.failedTargetIds?.has(t.id)) {
      failed = true;
      console.warn(`[comments] skip stale live-root scan on failed target ${t.name || t.id} for pk=${opts.contentPk}`);
      continue;
    }
    healthyTargets.push(t);
  }
  if (healthyTargets.length === 0 && !opts.mainDatabase) return { failed, roots: [] };

  const fullSql = `
    SELECT id, content_pk, author_name, author_avatar, be_replied, content_md,
           img_url, time_text, location, likes, is_author, is_top, is_featured,
           is_collapsed, is_reviewing, comment_hash, child_count, first_seen_at, last_seen_at
    FROM comments
    WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 0
  `;
  const legacySql = `
    SELECT id, content_pk, author_name, author_avatar, be_replied, content_md,
           img_url, time_text, location, likes, is_author, is_top, is_featured,
           comment_hash, child_count, first_seen_at, last_seen_at
    FROM comments
    WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 0
  `;

  type LiveRootQuerySpec = {
    label: string;
    run: () => Promise<Record<string, any>[]>;
  };
  const querySpecs: LiveRootQuerySpec[] = healthyTargets.map(target => ({
    label: target.name || target.id,
    run: async () => {
      try {
        return (await executeRemoteSql(target, fullSql, [opts.contentPk])).rows ?? [];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        if (/no such column/i.test(msg)) {
          return (await executeRemoteSql(target, legacySql, [opts.contentPk])).rows ?? [];
        }
        throw err;
      }
    }
  }));
  if (opts.mainDatabase) {
    const mainDb = opts.mainDatabase;
    querySpecs.push({
      label: "main-d1",
      run: async () => {
        try {
          return (await mainDb.prepare(fullSql).bind(opts.contentPk).all<Record<string, any>>()).results ?? [];
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err ?? "");
          if (/no such column/i.test(msg)) {
            return (await mainDb.prepare(legacySql).bind(opts.contentPk).all<Record<string, any>>()).results ?? [];
          }
          throw err;
        }
      }
    });
  }

  const settled = await Promise.allSettled(querySpecs.map(spec => spec.run()));

  const byId = new Map<string, RemoteLiveRootRow>();
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status !== "fulfilled") {
      failed = true;
      console.warn(
        `[comments] failed to scan stale live roots on ${querySpecs[i].label} for pk=${opts.contentPk}:`,
        outcome.reason
      );
      continue;
    }
    for (const raw of outcome.value) {
      const id = raw?.id == null ? "" : String(raw.id);
      if (!id) continue;
      const row: RemoteLiveRootRow = {
        id,
        content_pk: raw.content_pk == null ? opts.contentPk : String(raw.content_pk),
        author_name: raw.author_name == null ? null : String(raw.author_name),
        author_avatar: raw.author_avatar == null ? null : String(raw.author_avatar),
        be_replied: raw.be_replied == null ? null : String(raw.be_replied),
        content_md: raw.content_md == null ? null : String(raw.content_md),
        img_url: raw.img_url == null ? null : String(raw.img_url),
        time_text: raw.time_text == null ? null : String(raw.time_text),
        location: raw.location == null ? null : String(raw.location),
        likes: Number(raw.likes ?? 0) || 0,
        is_author: Number(raw.is_author ?? 0) || 0,
        is_top: Number(raw.is_top ?? 0) || 0,
        is_featured: Number(raw.is_featured ?? 0) || 0,
        is_collapsed: Number(raw.is_collapsed ?? 0) || 0,
        is_reviewing: Number(raw.is_reviewing ?? 0) || 0,
        comment_hash: raw.comment_hash == null ? "" : String(raw.comment_hash),
        child_count: Number(raw.child_count ?? 0) || 0,
        first_seen_at: raw.first_seen_at == null ? new Date().toISOString() : String(raw.first_seen_at),
        last_seen_at: raw.last_seen_at == null ? new Date().toISOString() : String(raw.last_seen_at)
      };
      const prev = byId.get(id);
      if (!prev) {
        byId.set(id, row);
      } else {
        const prevTs = parseTimestampMs(prev.last_seen_at) ?? 0;
        const curTs = parseTimestampMs(row.last_seen_at) ?? 0;
        if (curTs >= prevTs) byId.set(id, row);
      }
    }
  }
  return { failed, roots: Array.from(byId.values()) };
}
