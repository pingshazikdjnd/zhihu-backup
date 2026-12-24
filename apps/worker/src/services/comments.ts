import { db, dbContext } from "../db.js";
import { buildChangeStatement } from "./changes.js";
import { isAvatarUrlChanged, normalizeForHash, sha256 } from "../utils/hash.js";
import { withKeyLock } from "./lock.js";
import { getR2TextWithEdgeCache, purgeR2EdgeCache } from "../utils/r2-cache.js";
import {
  ensureRemoteCommentSchema,
  executeRemoteSql,
  executeRemoteSqlBatch,
  listReadableCommentOffloadTargets,
  listReadableCommentOffloadTargetsWithStatus,
  resolveActiveOffloadTarget,
  type ExternalStorageTarget,
  type RemoteSqlStatement
} from "../routes/auth.js";
import type {
  IngestCommentsByRootInput,
  IngestChildCommentInput,
  IngestCommentsInput,
  IngestRootCommentInput
} from "shared";

// D1 单次 batch 的语句数不宜过大；100 条一批兼顾往返次数和单批体积
const BATCH_SIZE = 100;
const CHILD_THREAD_CACHE_TTL_SECONDS = 30;
// Cloudflare D1 单条 SQL 绑定参数硬上限为 100，统一封顶 90 留足安全余量
const D1_MAX_SQL_PARAMS = 90;
// 非活跃外部库探测只是收敛判定用的旁路查询：必须短超时，绝不能被闲置外库拖住主库提交
const INACTIVE_REMOTE_PROBE_TIMEOUT_MS = 1500;

/**
 * 评论同步。
 *
 * 原来每条评论按「INSERT comments / INSERT comment_versions / emitChange」逐条 await，
 * 300 条评论 ≈ 900 次 D1 往返，会撞 Workers 子请求上限。
 * 现在先把所有语句按顺序拼好，再分批 batch 提交：
 *   - 每批内部是原子的（D1 batch 语义）
 *   - 往返次数从 O(n) 降到 O(n/100)
 */
export function replaceComments(input: IngestCommentsInput) {
  // 同 pk 写串行化：并发评论同步的对账互相看不见对方刚插入的行，
  // 会产生批量假删除事件（详见 lock.ts）
  return withKeyLock(`comments:${input.contentPk}`, () => replaceCommentsInner(input));
}

async function replaceCommentsInner(input: IngestCommentsInput) {
  const now = new Date().toISOString();

  const existingRows = await db.prepare(`
    SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location, is_author, is_top, is_featured
    FROM comments
    WHERE content_pk = ?
  `).all(input.contentPk) as Array<{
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
  }>;

  const existingMap = new Map(existingRows.map(row => [row.id, row]));
  // 知乎评论按点赞序+offset 分页，抓取期间点赞变化会让同一条评论漂移到
  // 相邻页，payload 里出现重复 id：不去重的话两条同 id INSERT 撞主键，
  // 整批原子失败且重试（同 payload）必然再失败（同 collections 的去重方案）
  const uniqueComments = new Map<string, typeof input.comments[number]>();
  for (const c of input.comments) {
    uniqueComments.set(c.id, c);
  }
  // 图片与 hash 在写语句循环外一次算好：
  // - img 是标准字段，imageUrl 是旧通道兼容字段，标准 img 优先；
  // - hash 输入仍是 `${content}|${img}|${likes}`，同一评论换通道不会因字段名不同而反复产生版本/事件。
  const preparedComments = new Map<string, {
    comment: typeof input.comments[number];
    img: string;
    hash: string;
  }>();
  for (const c of uniqueComments.values()) {
    const img = c.img || c.imageUrl || "";
    const hash = await sha256(normalizeForHash(`${c.content}|${img}|${c.likes}`));
    preparedComments.set(c.id, { comment: c, img, hash });
  }
  // 分批提交时对账基准是 allIds（全量），单发时是本批 comments 的 id
  const incomingIds = new Set(input.allIds ?? input.comments.map(c => c.id));

  let added = 0;
  let updated = 0;
  let deleted = 0;

  // 语句统一收集后按序 batch 提交（不再写 comment_versions）
  const stmts: any[] = [];

  for (const { comment: c, img, hash } of preparedComments.values()) {
    const exists = existingMap.get(c.id);

    if (!exists) {
      stmts.push(db.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
          content_md, img_url, time_text, location, likes, is_author, is_top, is_featured, comment_hash,
          first_seen_at, last_seen_at, is_deleted, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
      `).raw(
        c.id,
        input.contentPk,
        c.parentId ?? null,
        c.author,
        c.authorAvatar,
        c.beReplied ?? null,
        c.content,
        img,
        c.time,
        c.location,
        c.likes,
        c.isAuthor ? 1 : 0,
        c.isTop ? 1 : 0,
        c.isFeatured ? 1 : 0,
        hash,
        now,
        now
      ));

      // 评论快照不再写 comment_versions（D1 写放大主要来源），表保留仅作历史归档
      stmts.push(buildChangeStatement({
        eventType: "comment.added",
        entityType: "comment",
        entityPk: c.id,
        contentPk: input.contentPk,
        summary: `${c.author}: ${c.content.slice(0, 30)}`,
        payload: { commentId: c.id, contentPk: input.contentPk }
      }));

      added++;
      continue;
    }

    if (exists.comment_hash !== hash || exists.is_deleted === 1) {
      // 入参省略徽标字段时保留库内已有值：不能把「没传」当成 false 冲掉已有的答主/置顶/精选标记
      const updateIsAuthor = c.isAuthor !== undefined ? (c.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
      const updateIsTop = c.isTop !== undefined ? (c.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
      const updateIsFeatured = c.isFeatured !== undefined ? (c.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
      stmts.push(db.prepare(`
        UPDATE comments
        SET parent_comment_id = ?,
            author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            be_replied = ?,
            content_md = COALESCE(NULLIF(?, ''), content_md),
            img_url = COALESCE(NULLIF(?, ''), img_url),
            time_text = COALESCE(NULLIF(?, ''), time_text),
            location = COALESCE(NULLIF(?, ''), location),
            likes = ?, is_author = ?, is_top = ?, is_featured = ?, comment_hash = ?, last_seen_at = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `).raw(
        c.parentId ?? null,
        c.author,
        c.authorAvatar,
        c.beReplied ?? null,
        c.content,
        img,
        c.time,
        c.location,
        c.likes,
        updateIsAuthor,
        updateIsTop,
        updateIsFeatured,
        hash,
        now,
        c.id
      ));

      stmts.push(buildChangeStatement({
        eventType: "comment.updated",
        entityType: "comment",
        entityPk: c.id,
        contentPk: input.contentPk,
        summary: `${c.author}: ${c.content.slice(0, 30)}`,
        payload: { commentId: c.id, contentPk: input.contentPk }
      }));

      updated++;
      continue;
    }

    // 内容没变，只在头像/时间/位置确有变化时才刷新；
    // 点赞数已纳入 comment_hash，不再单独判断。删除态复活由上面的更新分支处理。
    // 旧行 time_text/location 可能是 NULL，本次抓取缺失时是空串：二者视为相同，
    // 否则每次同步都会因 NULL !== "" 再发一条刷新 UPDATE。
    const nextAuthor = c.author || "";
    // 入参省略徽标字段时保留库内已有值；显式传 false 仍允许清除为 0
    const nextIsAuthor = c.isAuthor !== undefined ? (c.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
    const nextIsTop = c.isTop !== undefined ? (c.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
    const nextIsFeatured = c.isFeatured !== undefined ? (c.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
    const needsRefresh =
      isAvatarUrlChanged(exists.author_avatar, c.authorAvatar) ||
      (exists.time_text || "") !== (c.time || "") ||
      (exists.location || "") !== (c.location || "") ||
      (nextAuthor !== "" && (exists.author_name || "") !== nextAuthor) ||
      Number(exists.is_author ?? 0) !== nextIsAuthor ||
      Number(exists.is_top ?? 0) !== nextIsTop ||
      Number(exists.is_featured ?? 0) !== nextIsFeatured;

    if (needsRefresh) {
      stmts.push(db.prepare(`
        UPDATE comments
        SET author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            last_seen_at = ?, likes = ?, time_text = ?, location = ?,
            is_author = ?, is_top = ?, is_featured = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `).raw(
        c.author,
        c.authorAvatar,
        now,
        c.likes,
        c.time,
        c.location,
        nextIsAuthor,
        nextIsTop,
        nextIsFeatured,
        c.id
      ));
    }
  }

  // 删除检测：抓取不完整时整段跳过，避免误标
  if (!input.partial) {
    for (const row of existingRows) {
      if (!incomingIds.has(row.id) && row.is_deleted === 0) {
        stmts.push(db.prepare(`
          UPDATE comments
          SET is_deleted = 1, deleted_at = ?, last_seen_at = ?
          WHERE id = ?
        `).raw(now, now, row.id));

        stmts.push(buildChangeStatement({
          eventType: "comment.deleted",
          entityType: "comment",
          entityPk: row.id,
          contentPk: input.contentPk,
          summary: row.id,
          payload: { commentId: row.id }
        }));

        deleted++;
      }
    }
  }

  for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
    await db.batch(stmts.slice(i, i + BATCH_SIZE));
  }

  return { added, updated, deleted };
}

export const MAX_LIST_COMMENTS_LIMIT = 500;

export async function listComments(
  contentPk: string,
  opts: { limit?: number; offset?: number } = {}
) {
  const limit = clampInt(opts.limit, MAX_LIST_COMMENTS_LIMIT, 1, MAX_LIST_COMMENTS_LIMIT);
  const offset = clampInt(opts.offset, 0, 0, MAX_ROOT_COMMENT_OFFSET);
  return await db.prepare(`
    SELECT *
    FROM comments
    WHERE content_pk = ?
    ORDER BY first_seen_at ASC
    LIMIT ? OFFSET ?
  `).all(contentPk, limit, offset);
}

// ---------------------------------------------------------------------------
// 评论双层存储：根评论 → D1 comments；子评论 → R2 childcomments/{rootId}.json
// 同步元数据 → D1 comment_threads。旧 replaceComments 保留给旧爬虫通道。
// ---------------------------------------------------------------------------

const CHILD_COMMENTS_PREFIX = "childcomments/";
// 按根写库时每批最多 50 条 statement，把子请求预算留给每根的 R2 GET/PUT
const ROOT_BATCH_SIZE = 50;

type ExistingRootRow = {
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
  child_count: number;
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
type StoredChildThread =
  | { status: "ok"; children: ChildCommentRecord[]; complete: boolean }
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
};

/** comment_threads 里已有的线程索引行（快路径判断用） */
type ExistingThreadRow = {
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

function childCommentsKey(rootId: string) {
  return `${CHILD_COMMENTS_PREFIX}${rootId}.json`;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** D1 单批语句数上限 50：超过就拆成多次 batch（每次 batch 计 1 个子请求） */
async function runBatchedStatements(database: D1Database, stmts: any[], size: number) {
  for (let i = 0; i < stmts.length; i += size) {
    await database.batch(stmts.slice(i, i + size));
  }
}

function normalizeChildComment(c: IngestChildCommentInput): ChildCommentRecord {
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
    isAuthor: c.isAuthor ?? false
  };
}

/** 同一 root 的子评论按 id 去重（翻页漂移会产生重复 id），后出现的覆盖先出现的 */
function normalizeChildren(children: IngestChildCommentInput[]): ChildCommentRecord[] {
  const map = new Map<string, ChildCommentRecord>();
  for (const child of children) {
    if (!child || !child.id) continue;
    map.set(child.id, normalizeChildComment(child));
  }
  return Array.from(map.values());
}

/**
 * 防删归档合并子评论：
 * - 已有子评论永久保留，绝不物理删除；
 * - 本轮新抓到的子评论按 id 覆盖最新内容并清除 isDeleted 标记；
 * - markMissingDeleted=true（本次抓全）时，原站不再返回的旧子评论标记 isDeleted: true；
 * - markMissingDeleted=false（partial/闭评）时，旧子评论保持原样不误标删除。
 */
function archiveMergeChildren(
  existing: ChildCommentRecord[],
  incoming: ChildCommentRecord[],
  markMissingDeleted: boolean
): ChildCommentRecord[] {
  const incomingById = new Map<string, ChildCommentRecord>();
  for (const child of incoming) {
    if (child && typeof child.id === "string" && child.id) {
      const { isDeleted: _omit, ...live } = child;
      incomingById.set(child.id, live as ChildCommentRecord);
    }
  }
  const merged = new Map<string, ChildCommentRecord>();
  for (const prev of existing) {
    if (!prev || typeof prev.id !== "string" || !prev.id) continue;
    const updated = incomingById.get(prev.id);
    if (updated) {
      merged.set(prev.id, updated);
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
function mergeStoredChildrenLists(...lists: ChildCommentRecord[][]): ChildCommentRecord[] {
  const merged = new Map<string, ChildCommentRecord>();
  for (const list of lists) {
    for (const child of list) {
      if (!child || typeof child.id !== "string" || !child.id) continue;
      merged.set(child.id, child);
    }
  }
  return Array.from(merged.values());
}

const PREVIEW_REPLY_LIMIT = 2;
const PREVIEW_CONTENT_LENGTH = 120;

function toPreviewReply(child: Record<string, unknown>): PreviewReply {
  const content = typeof child.content === "string" ? child.content : "";
  const likes = typeof child.likes === "number" ? child.likes : Number(child.likes ?? 0);
  return {
    id: typeof child.id === "string" ? child.id : String(child.id ?? ""),
    author: typeof child.author === "string" ? child.author : "",
    beReplied: typeof child.beReplied === "string" ? child.beReplied : null,
    content: content.slice(0, PREVIEW_CONTENT_LENGTH),
    likes: Number.isFinite(likes) ? likes : 0,
    isAuthor: child.isAuthor === true,
    ...(child.isDeleted === true ? { isDeleted: true } : {})
  };
}

/** 列表页预览：只取前 2 条子评论（优先现存、不足时补已删归档），正文截断到 120 字 */
function buildPreviewReplies(children: ChildCommentRecord[]): PreviewReply[] {
  const live = children.filter(c => c.isDeleted !== true);
  const archived = children.filter(c => c.isDeleted === true);
  return [...live, ...archived].slice(0, PREVIEW_REPLY_LIMIT).map(toPreviewReply);
}

/** 解析 comment_threads.preview_json；损坏/非数组按空预览处理（走 D1 兜底） */
function parsePreviewJson(raw: string | null | undefined): PreviewReply[] {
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

async function readStoredChildThread(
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
            const actualHash = await sha256(JSON.stringify({ children, complete: parsed.complete === true }));
            return actualHash === expectedThreadHash;
          }
        })
      : await getR2TextWithEdgeCache(bucket, key, {
          ttlSeconds: CHILD_THREAD_CACHE_TTL_SECONDS,
          cacheOrigin: options.cacheOrigin
        });
    if (text === null) return { status: "missing" };
    const parsed = JSON.parse(text) as { children?: unknown; complete?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.children)) {
      console.warn(`[comments] invalid R2 payload for ${key}`);
      return { status: "error" };
    }
    return {
      status: "ok",
      children: parsed.children.filter(
        (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
      ),
      complete: parsed.complete === true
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
const INCOMPLETE_LIVE_ROOT_WHERE_SQL = `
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
              WHERE ch.parent_comment_id = c.id AND ch.is_deleted = 0
            )
          )
        )
      )
  `;

/** 按 contentPk（可选限定候选根 ID）查询未完成活根及其新鲜度时间戳 */
function buildIncompleteLiveRootProbeSql(contentPk: string, ids: string[]) {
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
          WHERE ch.parent_comment_id = c.id AND ch.is_deleted = 0
        ) AS latest_child_seen_at
      ${INCOMPLETE_LIVE_ROOT_WHERE_SQL}
      ${useIdFilter ? `AND c.id IN (${ids.map(() => "?").join(", ")})` : ""}
    `,
    params: useIdFilter ? [contentPk, ...ids] : [contentPk]
  };
}

/** 汇总未完成活根；同一根出现在多个非活跃库时取最新状态，任一库时间未知则保持 null */
function mergeIncompleteRootTimestamps(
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
async function probeInactiveIncompleteTimestamps(args: {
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

type InactiveRefreshPlan = {
  threadRootIds: string[];
  threadBumpIso: string;
  deletedRootIds: string[];
  deletedBumpIso: string;
};

/**
 * 决定哪些「已确认收敛」的根需要把 synced_at 推过非活跃库的未完成时间戳，
 * 以及哪些已软删根需要刷新 last_seen_at。只有确实更晚的未完成记录才进入计划。
 */
function planInactiveIncompleteRefreshes(args: {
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
function chunkIdsForUpdate(ids: string[]): string[][] {
  const chunks: string[][] = [];
  const maxIds = D1_MAX_SQL_PARAMS - 1;
  for (let i = 0; i < ids.length; i += maxIds) chunks.push(ids.slice(i, i + maxIds));
  return chunks;
}

function buildRootChangeStatement(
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

/**
 * 按根同步评论（新爬虫通道）。
 *
 * - 根评论 upsert 进 D1 comments，不写 comment_versions；
 * - 子评论写 R2 childcomments/{rootId}.json（complete 才整体覆盖，否则与旧对象合并）；
 * - comment_threads 记录每根的子评论数/完整性；
 * - 删除对账只针对根评论，D1 里已有的子评论行不碰。
 *
 * 顺序固定为：D1 根评论 → R2 子评论 → D1 comment_threads。
 * R2 与 D1 无法同事务，R2 PUT 失败只把 is_complete 置 0，不回滚已写的根评论。
 */
export function replaceCommentsByRoot(
  input: IngestCommentsByRootInput,
  env: CommentsRootWriteEnv
) {
  return withKeyLock(`comments:${input.contentPk}`, () => replaceCommentsByRootInner(input, env));
}

/** 按根写入评论的 env；inactiveProbeTimeoutMs 仅供单测缩短非活跃外库探测超时 */
type CommentsRootWriteEnv = {
  BUCKET: R2Bucket;
  DB: D1Database;
  inactiveProbeTimeoutMs?: number;
  cacheOrigins?: string[];
};

async function replaceCommentsByRootInner(
  input: IngestCommentsByRootInput,
  env: CommentsRootWriteEnv
) {
  // 扩容分流：命中外部分流库时，整批评论（根评论 + 线程索引 + 楼中楼 JSON）只写外部库，
  // 主 D1 的 comments / comment_threads / change_events 与主 R2 的 childcomments/* 全部跳过。
  const offloadTarget = await resolveActiveOffloadTarget(env.BUCKET, "comments").catch(() => null);
  // 活跃分流库写入失败降级回主 D1 时，本次绝不回头探测该故障外库（探测只会再等一次超时）
  let offloadWriteFailed = false;
  if (offloadTarget && (offloadTarget.provider === "turso" || offloadTarget.provider === "cloudflare_d1")) {
    try {
      return await replaceCommentsByRootOffloaded(input, offloadTarget, env);
    } catch (err) {
      offloadWriteFailed = true;
      console.warn(`[comments] 外部扩容库写入失败 (${offloadTarget.name})，降级写回主库:`, err);
    }
  }

  const now = new Date().toISOString();
  const database = env.DB;

  const existingResult = await database.prepare(`
    SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location,
           is_author, is_top, is_featured, child_count, last_seen_at, deleted_at
    FROM comments
    WHERE content_pk = ? AND parent_comment_id IS NULL
  `).bind(input.contentPk).all<ExistingRootRow>();
  const existingRoots = existingResult.results ?? [];
  const existingMap = new Map(existingRoots.map(row => [row.id, row]));

  // 线程索引现状：1 条 SQL 取全（不是每根 1 次），供「输入未变 → 0 R2 / 0 D1 写」快路径使用
  const threadResult = await database.prepare(`
    SELECT root_id, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
    FROM comment_threads
    WHERE content_pk = ?
  `).bind(input.contentPk).all<ExistingThreadRow>();
  const existingThreads = new Map((threadResult.results ?? []).map(row => [row.root_id, row]));

  // 同一 root 重复出现（翻页漂移）只保留最后一条
  const uniqueRoots = new Map<string, IngestRootCommentInput>();
  for (const root of input.roots) uniqueRoots.set(root.id, root);
  const batchRootIds = Array.from(uniqueRoots.keys());

  // 合并只读 R2 会把迁移前写在 D1 的旧扁平子评论（含已软删历史）弄丢（R2 404 时尤其明显）。
  // 仅按本批提交的根 ID（<=20）走 idx_comments_parent 查询，彻底消除热帖全量扫描。
  const legacyChildrenByRoot = new Map<string, ChildCommentRecord[]>();
  let legacyChildrenReadFailed = false;
  if (batchRootIds.length > 0) {
    try {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
      for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
        const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        const legacyResult = await database.prepare(`
          SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
                 img_url, time_text, location, likes, is_author, is_deleted
          FROM comments
          WHERE content_pk = ? AND parent_comment_id IN (${placeholders})
          ORDER BY first_seen_at ASC
        `).bind(input.contentPk, ...chunk).all<ChildSelectRow>();
        for (const row of legacyResult.results ?? []) {
          const parentId = row.parent_comment_id;
          if (!parentId) continue;
          const child = mapStoredChildRow(row);
          const list = legacyChildrenByRoot.get(parentId);
          if (list) list.push(child);
          else legacyChildrenByRoot.set(parentId, [child]);
        }
      }
    } catch (err) {
      // 旧 D1 子评论状态未知：后续根不能基于半份数据盲写 R2。
      legacyChildrenReadFailed = true;
      console.warn(`[comments] failed to read legacy D1 children for ${input.contentPk}:`, err);
    }
  }

  const prepared: Array<{
    root: IngestRootCommentInput;
    img: string;
    hash: string;
    children: ChildCommentRecord[];
  }> = [];
  for (const root of uniqueRoots.values()) {
    const img = root.img || root.imageUrl || "";
    const hash = await sha256(normalizeForHash(`${root.content}|${img}|${root.likes}`));
    prepared.push({ root, img, hash, children: normalizeChildren(root.children) });
  }

  const incomingRootIds = new Set(input.allRootIds ?? prepared.map(p => p.root.id));

  // 命中「已确认收敛」快路径的根（rootId → 实际写入库现有 synced_at）；
  // 以及全量对账时已经软删、不在本次 incoming 里的根（可能在非活跃库留下更晚的失败记录）。
  const confirmedFastPathRoots = new Map<string, string | null>();
  const alreadyDeletedRoots: ExistingRootRow[] = [];

  let added = 0;
  let updated = 0;
  let deleted = 0;
  let r2Puts = 0;

  // 1) 根评论 upsert + 根级删除对账
  const rootStmts: any[] = [];
  for (const { root, img, hash, children } of prepared) {
    const exists = existingMap.get(root.id);
    const liveChildCount = Math.max(root.childCount, children.length);

    if (!exists) {
      rootStmts.push(database.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
          content_md, img_url, time_text, location, likes, is_author, is_top, is_featured,
          comment_hash, child_count, first_seen_at, last_seen_at, is_deleted, deleted_at
        ) VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
        ON CONFLICT(id) DO UPDATE SET
          content_pk = excluded.content_pk,
          parent_comment_id = NULL,
          author_name = COALESCE(NULLIF(excluded.author_name, ''), comments.author_name),
          author_avatar = COALESCE(NULLIF(excluded.author_avatar, ''), comments.author_avatar),
          be_replied = NULL,
          content_md = COALESCE(NULLIF(excluded.content_md, ''), comments.content_md),
          img_url = COALESCE(NULLIF(excluded.img_url, ''), comments.img_url),
          time_text = COALESCE(NULLIF(excluded.time_text, ''), comments.time_text),
          location = COALESCE(NULLIF(excluded.location, ''), comments.location),
          likes = excluded.likes,
          is_author = excluded.is_author,
          is_top = excluded.is_top,
          is_featured = excluded.is_featured,
          comment_hash = excluded.comment_hash,
          child_count = excluded.child_count,
          last_seen_at = excluded.last_seen_at,
          is_deleted = 0,
          deleted_at = NULL
      `).bind(
        root.id,
        input.contentPk,
        root.author,
        root.authorAvatar ?? "",
        root.content,
        img,
        root.time ?? "",
        root.location ?? "",
        root.likes,
        root.isAuthor ? 1 : 0,
        root.isTop ? 1 : 0,
        root.isFeatured ? 1 : 0,
        hash,
        liveChildCount,
        now,
        now
      ));

      rootStmts.push(buildRootChangeStatement(
        database,
        "comment.added",
        root.id,
        input.contentPk,
        `${root.author}: ${root.content.slice(0, 30)}`,
        now
      ));

      added++;
      continue;
    }

    if (exists.comment_hash !== hash || exists.is_deleted === 1) {
      // 入参省略徽标字段时保留库内已有值：不能把「没传」当成 false 冲掉已有的答主/置顶/精选标记
      const updateIsAuthor = root.isAuthor !== undefined ? (root.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
      const updateIsTop = root.isTop !== undefined ? (root.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
      const updateIsFeatured = root.isFeatured !== undefined ? (root.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
      rootStmts.push(database.prepare(`
        UPDATE comments
        SET parent_comment_id = NULL,
            author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            be_replied = NULL,
            content_md = COALESCE(NULLIF(?, ''), content_md),
            img_url = COALESCE(NULLIF(?, ''), img_url),
            time_text = COALESCE(NULLIF(?, ''), time_text),
            location = COALESCE(NULLIF(?, ''), location),
            likes = ?, is_author = ?, is_top = ?, is_featured = ?,
            comment_hash = ?, child_count = ?, last_seen_at = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `).bind(
        root.author,
        root.authorAvatar ?? "",
        root.content,
        img,
        root.time ?? "",
        root.location ?? "",
        root.likes,
        updateIsAuthor,
        updateIsTop,
        updateIsFeatured,
        hash,
        liveChildCount,
        now,
        root.id
      ));

      rootStmts.push(buildRootChangeStatement(
        database,
        "comment.updated",
        root.id,
        input.contentPk,
        `${root.author}: ${root.content.slice(0, 30)}`,
        now
      ));

      updated++;
      continue;
    }

    // hash 未变：只有头像/时间/位置/子评论数/答主名/置顶/精选/作者标记确有变化才补一条轻量刷新
    // 入参省略徽标字段时保留库内已有值，避免弱数据源把已有的答主/置顶/精选标记刷成 0
    const nextAuthor = root.author || "";
    const nextIsAuthor = root.isAuthor !== undefined ? (root.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
    const nextIsTop = root.isTop !== undefined ? (root.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
    const nextIsFeatured = root.isFeatured !== undefined ? (root.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
    const needsRefresh =
      isAvatarUrlChanged(exists.author_avatar, root.authorAvatar) ||
      (exists.time_text || "") !== (root.time || "") ||
      (exists.location || "") !== (root.location || "") ||
      Number(exists.child_count ?? 0) !== liveChildCount ||
      (nextAuthor !== "" && (exists.author_name || "") !== nextAuthor) ||
      Number(exists.is_author ?? 0) !== nextIsAuthor ||
      Number(exists.is_top ?? 0) !== nextIsTop ||
      Number(exists.is_featured ?? 0) !== nextIsFeatured;

    if (needsRefresh) {
      rootStmts.push(database.prepare(`
        UPDATE comments
        SET author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            last_seen_at = ?, likes = ?, time_text = ?, location = ?, child_count = ?,
            is_author = ?, is_top = ?, is_featured = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `).bind(
        root.author,
        root.authorAvatar ?? "",
        now,
        root.likes,
        root.time ?? "",
        root.location ?? "",
        liveChildCount,
        nextIsAuthor,
        nextIsTop,
        nextIsFeatured,
        root.id
      ));
    }
  }

  // 删除对账只针对根评论：子评论在 R2，由覆盖/合并逻辑处理，不删 D1 里的子评论行
  if (!input.partial) {
    for (const row of existingRoots) {
      if (incomingRootIds.has(row.id)) continue;
      // 已经软删的根不重复写；但若非活跃库残留更晚的失败记录（incompleteTs 更新），
      // 收敛证据 max(deleted_at, last_seen_at) 可能仍更旧，后面需要按需刷新 last_seen_at。
      if (row.is_deleted === 1) {
        alreadyDeletedRoots.push(row);
        continue;
      }
      if (row.is_deleted === 0) {
        rootStmts.push(database.prepare(`
          UPDATE comments
          SET is_deleted = 1, deleted_at = ?, last_seen_at = ?
          WHERE id = ?
        `).bind(now, now, row.id));

        rootStmts.push(buildRootChangeStatement(
          database,
          "comment.deleted",
          row.id,
          input.contentPk,
          row.id,
          now
        ));

        deleted++;
      }
    }
  }

  // 防删归档：原站评论被整体删光时，上面已把全部根评论标成 is_deleted=1 留档；
  // 这里绝不物理删除 R2 楼中楼与 comment_threads 线程索引，而是把 archived_comment_count
  // 单调推高到已归档总数，同时把现网 comment_count 置 0（供爬虫差量比对，避免每轮重复抓空区）。
  if (!input.partial && input.roots.length === 0 && (!input.allRootIds || input.allRootIds.length === 0)) {
    const archivedChildMap = new Map<string, number>();
    for (const row of existingRoots) {
      archivedChildMap.set(
        row.id,
        Math.max(Number(existingThreads.get(row.id)?.child_count ?? 0), Number(row.child_count ?? 0))
      );
    }
    for (const [rootId, th] of existingThreads) {
      if (!archivedChildMap.has(rootId)) {
        archivedChildMap.set(rootId, Number(th.child_count ?? 0));
      }
    }
    let archivedTotal = archivedChildMap.size;
    for (const cCount of archivedChildMap.values()) archivedTotal += cCount;
    rootStmts.push(database.prepare(`
      UPDATE contents
      SET archived_comment_count = MAX(COALESCE(archived_comment_count, 0), comment_count, ?),
          comment_count = 0
      WHERE pk = ?
    `).bind(archivedTotal, input.contentPk));
  }

  await runBatchedStatements(database, rootStmts, ROOT_BATCH_SIZE);

  // 2) 子评论写 R2；3) comment_threads 最后统一 upsert
  const threadStmts: any[] = [];

  for (const { root, children } of prepared) {
    const hasChildren = children.length > 0;
    const childCount = Math.max(root.childCount, children.length);
    const existingThread = existingThreads.get(root.id);
    const isChildrenClosed = Boolean(root.isChildrenClosed);

    // 单个根下的楼中楼在原站被删光：本次抓全且站点确认 childCount = 0。
    // 防删归档模式：先读回已有 R2 / 旧扁平 D1 子评论并全部标为 isDeleted: true 永久归档，
    // 全新 0 回复根则跳过 R2/D1 写入，避免无谓写放大。
    if (!input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete) {
      const key = childCommentsKey(root.id);
      const emptyIncomingHash = await sha256(JSON.stringify({ children: [], childCount: 0, complete: true }));
      const existingChildCount = Number(existingMap.get(root.id)?.child_count ?? 0);
      const legacyList = legacyChildrenByRoot.get(root.id) ?? [];

      // 快路径：上一轮已经是权威 complete 归档且输入未变 → 0 R2 / 0 D1 写
      if (
        existingThread &&
        existingThread.incoming_hash === emptyIncomingHash &&
        existingThread.is_complete === 1 &&
        existingThread.thread_hash !== ""
      ) {
        // 已确认收敛（0 回复 + complete 权威归档）：若非活跃库还有更晚的失败记录，
        // 后面会按需刷新 synced_at，否则 hasIncompleteLiveRoot 会永久反复重抓。
        confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
        continue;
      }

      // 全新 0 回复根（无线程索引、无旧计数、无旧 D1 子评论）→ 0 写跳过
      if (!existingThread && existingChildCount === 0 && legacyList.length === 0 && !legacyChildrenReadFailed) {
        continue;
      }

      let r2Ready = false;
      let archivedChildren: ChildCommentRecord[] = [];
      let nextThreadHash = "";
      let previewJson = "[]";
      const stored = await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
      if (stored.status === "error" || legacyChildrenReadFailed) {
        // 读取失败时状态未知：绝不盲写覆盖可能仍可读的旧对象，下面保留重试状态。
        console.warn(`[comments] skip archive empty put for ${key}: previous object unreadable`);
      } else {
        const prevChildren =
          stored.status === "ok"
            ? (!stored.complete
                ? mergeStoredChildrenLists(legacyList, stored.children)
                : stored.children)
            : legacyList;
        archivedChildren = archiveMergeChildren(prevChildren, [], true);
        if (archivedChildren.length === 0 && !existingThread && existingChildCount === 0) {
          continue;
        }
        nextThreadHash = await sha256(JSON.stringify({ children: archivedChildren, complete: true }));
        previewJson = JSON.stringify(buildPreviewReplies(archivedChildren));
        if (stored.status === "ok" && stored.complete) {
          const storedHash = await sha256(JSON.stringify({ children: stored.children, complete: true }));
          if (storedHash === nextThreadHash) {
            r2Ready = true;
          }
        }
        if (!r2Ready) {
          try {
            await env.BUCKET.put(key, JSON.stringify({ children: archivedChildren, complete: true, updatedAt: now }), {
              httpMetadata: { contentType: "application/json; charset=utf-8" }
            });
            r2Puts++;
            await purgeR2EdgeCache(key, { cacheOrigins: env.cacheOrigins });
            r2Ready = true;
          } catch (err) {
            console.warn(`[comments] R2 put failed for ${key}:`, err);
          }
        }
      }

      if (r2Ready) {
        const archivedCount = Math.max(archivedChildren.length, existingThread?.child_count ?? 0, existingChildCount);
        threadStmts.push(database.prepare(`
          INSERT INTO comment_threads (
            root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
          ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
          ON CONFLICT(root_id) DO UPDATE SET
            content_pk = excluded.content_pk,
            r2_key = excluded.r2_key,
            child_count = excluded.child_count,
            is_complete = 1,
            thread_hash = excluded.thread_hash,
            incoming_hash = excluded.incoming_hash,
            preview_json = excluded.preview_json,
            synced_at = excluded.synced_at
        `).bind(root.id, input.contentPk, key, archivedCount, nextThreadHash, emptyIncomingHash, previewJson, now));
      } else {
        // 归档失败：严禁写空快照/is_complete=1，但必须留下待重试索引行（needs_thread_retry=1），
        // 否则「活根回复被删光 + 首轮归档失败」的根会永久停在 child_count=0 的新根状态而不被爬虫重抓。
        const hasArchiveHistory =
          Boolean(existingThread) ||
          existingChildCount > 0 ||
          legacyList.length > 0 ||
          legacyChildrenReadFailed;
        if (!hasArchiveHistory) continue;
        const fallbackThreadHash = existingThread?.thread_hash ?? "";
        const retryChildCount = Math.max(
          existingThread?.child_count ?? 0,
          existingChildCount,
          legacyList.length
        );
        const retryPreviewJson = existingThread
          ? (existingThread.preview_json ?? "[]")
          : (legacyList.length > 0 ? JSON.stringify(buildPreviewReplies(legacyList)) : "[]");
        if (
          existingThread &&
          existingThread.is_complete === 0 &&
          existingThread.incoming_hash === "" &&
          existingThread.thread_hash === fallbackThreadHash &&
          existingThread.child_count === retryChildCount &&
          (existingThread.preview_json ?? "[]") === retryPreviewJson
        ) {
          continue;
        }
        threadStmts.push(database.prepare(`
          INSERT INTO comment_threads (
            root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
          ) VALUES (?, ?, ?, ?, 0, ?, '', ?, ?)
          ON CONFLICT(root_id) DO UPDATE SET
            content_pk = excluded.content_pk,
            r2_key = excluded.r2_key,
            child_count = excluded.child_count,
            is_complete = excluded.is_complete,
            thread_hash = excluded.thread_hash,
            incoming_hash = excluded.incoming_hash,
            preview_json = excluded.preview_json,
            synced_at = excluded.synced_at
        `).bind(root.id, input.contentPk, key, retryChildCount, fallbackThreadHash, retryPreviewJson, now));
      }
      continue;
    }

    // 没有子评论且站点也没报告子评论数：无需线程索引
    if (!hasChildren && childCount === 0) continue;
    const incomingHash = await sha256(JSON.stringify({
      children,
      childCount,
      complete: root.isChildrenComplete,
      ...(isChildrenClosed ? { closed: true } : {})
    }));

    // 快路径：输入与上次完全一致，且上次 R2 已成功落盘 → 0 GET / 0 PUT / 0 条 comment_threads 写入。
    if (
      existingThread &&
      existingThread.incoming_hash === incomingHash &&
      existingThread.child_count >= childCount &&
      (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
      (!hasChildren || existingThread.thread_hash !== "")
    ) {
      // 只有「本次确实抓全/闭评」且写入库已是完整态才算确认收敛；
      // hot/未抓全的 partial 同步绝不能刷新 synced_at，否则会把非活跃库的待重试根误洗白。
      if (
        !legacyChildrenReadFailed &&
        ((root.isChildrenComplete && existingThread.is_complete === 1) ||
          (isChildrenClosed && existingThread.is_complete === 2))
      ) {
        confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
      }
      continue;
    }

    // hasChildren=false 且 childCount>0：子评论尚未抓取（或页 0 遇闭评），保留已有 R2 哈希/预览与归档计数
    if (!hasChildren) {
      const desiredComplete = isChildrenClosed ? 2 : (existingThread?.is_complete ?? 0);
      const effectiveChildCount = Math.max(childCount, existingThread?.child_count ?? 0);
      if (
        existingThread &&
        existingThread.child_count === effectiveChildCount &&
        existingThread.is_complete === desiredComplete
      ) {
        // 闭评冻结态（is_complete=2）本身就是权威收敛证据；非闭评的「未抓全跳过」不刷新。
        if (isChildrenClosed && existingThread.is_complete === 2) {
          confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
        }
        continue;
      }
      threadStmts.push(database.prepare(
        isChildrenClosed
          ? `
            INSERT INTO comment_threads (
              root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(root_id) DO UPDATE SET
              content_pk = excluded.content_pk,
              r2_key = excluded.r2_key,
              child_count = excluded.child_count,
              is_complete = excluded.is_complete,
              synced_at = excluded.synced_at
          `
          : `
            INSERT INTO comment_threads (
              root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(root_id) DO UPDATE SET
              content_pk = excluded.content_pk,
              r2_key = excluded.r2_key,
              child_count = excluded.child_count,
              synced_at = excluded.synced_at
          `
      ).bind(
        root.id,
        input.contentPk,
        childCommentsKey(root.id),
        effectiveChildCount,
        desiredComplete,
        existingThread?.thread_hash ?? "",
        existingThread?.incoming_hash ?? "",
        existingThread?.preview_json ?? "[]",
        now
      ));
      continue;
    }

    const key = childCommentsKey(root.id);
    const legacyList = legacyChildrenByRoot.get(root.id) ?? [];
    let childrenToStore = archiveMergeChildren(legacyList, children, root.isChildrenComplete);
    let readFailed = legacyChildrenReadFailed;
    const needExistingMerge =
      !root.isChildrenComplete ||
      Boolean(existingThread) ||
      Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
      legacyList.length > 0 ||
      legacyChildrenReadFailed;
    if (needExistingMerge) {
      // 防删归档合并：无论是否抓全，只要可能存在旧对象都要先读回并集归档；
      // 读失败（error）时状态未知，绝不能把本次数据直接覆盖回去。
      const stored = await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
      if (stored.status === "error") {
        readFailed = true;
      } else if (legacyChildrenReadFailed) {
        readFailed = true;
      } else if (stored.status === "ok") {
        const baseChildren =
          !stored.complete
            ? mergeStoredChildrenLists(legacyList, stored.children)
            : stored.children;
        childrenToStore = archiveMergeChildren(baseChildren, children, root.isChildrenComplete);
      } else {
        childrenToStore = archiveMergeChildren(legacyList, children, root.isChildrenComplete);
      }
    }
    const complete = root.isChildrenComplete;
    const previewJson = JSON.stringify(buildPreviewReplies(childrenToStore));
    const nextThreadHash = await sha256(JSON.stringify({ children: childrenToStore, complete }));
    const targetIsComplete = complete
      ? 1
      : (isChildrenClosed || existingThread?.is_complete === 2)
        ? 2
        : 0;

    let isComplete: number;
    let storedThreadHash: string;
    let storedIncomingHash = incomingHash;
    let putFailed = false;
    if (readFailed) {
      // 旧对象读取失败：跳过 PUT，保护 R2 里既有的完整楼中楼；若重开抓全则解除冻结状态 2。
      console.warn(`[comments] skip R2 put for ${key}: previous object unreadable`);
      isComplete = complete ? 0 : (existingThread?.is_complete === 2 ? 2 : 0);
      storedThreadHash = existingThread?.thread_hash ?? "";
      storedIncomingHash = "";
    } else if (
      existingThread &&
      existingThread.thread_hash === nextThreadHash &&
      (complete ? existingThread.is_complete === 1 : existingThread.is_complete !== 1)
    ) {
      isComplete = targetIsComplete;
      storedThreadHash = nextThreadHash;
    } else {
      try {
        await env.BUCKET.put(key, JSON.stringify({
          children: childrenToStore,
          complete,
          updatedAt: now
        }), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
        r2Puts++;
        // 楼中楼一旦更新，CDN 边缘缓存必须立刻刷新，绝不读到旧数据
        await purgeR2EdgeCache(key, { cacheOrigins: env.cacheOrigins });
        isComplete = targetIsComplete;
        storedThreadHash = nextThreadHash;
      } catch (err) {
        // R2 与 D1 无法同一事务：PUT 失败不回滚已写的根评论，只把线程标记为不完整。
        // 重开并抓全（complete=true）时 R2 落盘失败必须置 0 可重试，不可沿用闭评冻结态 2。
        console.warn(`[comments] R2 put failed for ${key}:`, err);
        putFailed = true;
        isComplete = complete ? 0 : (existingThread?.is_complete === 2 ? 2 : 0);
        storedThreadHash = existingThread?.thread_hash ?? "";
        storedIncomingHash = "";
      }
    }
    const effectiveChildCount = !readFailed && !putFailed
      ? Math.max(childCount, childrenToStore.length, existingThread?.child_count ?? 0)
      : Math.max(childCount, existingThread?.child_count ?? 0);

    // 只有确实变化才写 comment_threads：重复同步热评不再产生 D1 行写入放大
    if (
      existingThread &&
      existingThread.incoming_hash === storedIncomingHash &&
      existingThread.child_count === effectiveChildCount &&
      existingThread.preview_json === previewJson &&
      existingThread.is_complete === isComplete &&
      existingThread.thread_hash === storedThreadHash
    ) {
      // 写后字段一致说明本轮没有写入；若本次确实抓全/闭评且已有完整态，按需补 synced_at。
      if (
        !readFailed &&
        ((root.isChildrenComplete && existingThread.is_complete === 1) ||
          (isChildrenClosed && existingThread.is_complete === 2))
      ) {
        confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
      }
      continue;
    }

    threadStmts.push(database.prepare(`
      INSERT INTO comment_threads (
        root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(root_id) DO UPDATE SET
        content_pk = excluded.content_pk,
        r2_key = excluded.r2_key,
        child_count = excluded.child_count,
        is_complete = excluded.is_complete,
        thread_hash = excluded.thread_hash,
        incoming_hash = excluded.incoming_hash,
        preview_json = excluded.preview_json,
        synced_at = excluded.synced_at
    `).bind(
      root.id,
      input.contentPk,
      key,
      effectiveChildCount,
      isComplete,
      storedThreadHash,
      storedIncomingHash,
      previewJson,
      now
    ));
  }

  // 「已确认收敛却命中快路径」时按需探测非活跃库（主 D1 是实际写入目标时即全部可读外部库）：
  // 只有对方存在更晚的未完成活根，才追加一条轻量 synced_at / last_seen_at 刷新；
  // 无外部目标或无更晚记录时保持 0 额外写入（重复同步的零写回归不受影响）。
  // 只有当 offloadTarget === null（主 D1 本身就是当前实际写入目标，例如未达阈值的 overflow）时才去探测非活跃外部库；
  // 若本次是从刚失败的活跃外库降级回主 D1，直接跳过外部库探测，避免对刚故障的外部库再等一次超时。
  if (
    !offloadWriteFailed &&
    offloadTarget === null &&
    (confirmedFastPathRoots.size > 0 || (!input.partial && alreadyDeletedRoots.length > 0))
  ) {
    const readableTargets = await listReadableCommentOffloadTargets(env.BUCKET).catch(() => []);
    if (readableTargets.length > 0) {
      const candidateIds = Array.from(new Set([
        ...confirmedFastPathRoots.keys(),
        ...alreadyDeletedRoots.map(row => row.id)
      ]));
      const inactiveIncomplete = await probeInactiveIncompleteTimestamps({
        contentPk: input.contentPk,
        ids: candidateIds,
        remoteTargets: readableTargets,
        probeTimeoutMs: env.inactiveProbeTimeoutMs
      });
      if (inactiveIncomplete.size > 0) {
        const plan = planInactiveIncompleteRefreshes({
          now,
          confirmedFastPathRoots,
          alreadyDeletedRoots,
          inactiveIncomplete
        });
        for (const chunk of chunkIdsForUpdate(plan.threadRootIds)) {
          const placeholders = chunk.map(() => "?").join(", ");
          threadStmts.push(database.prepare(
            `UPDATE comment_threads SET synced_at = ? WHERE root_id IN (${placeholders})`
          ).bind(plan.threadBumpIso, ...chunk));
        }
        for (const chunk of chunkIdsForUpdate(plan.deletedRootIds)) {
          const placeholders = chunk.map(() => "?").join(", ");
          threadStmts.push(database.prepare(
            `UPDATE comments SET last_seen_at = ? WHERE id IN (${placeholders})`
          ).bind(plan.deletedBumpIso, ...chunk));
        }
      }
    }
  }

  await runBatchedStatements(database, threadStmts, ROOT_BATCH_SIZE);

  return { added, updated, deleted, r2Puts, threadUpserts: threadStmts.length };
}

/**
 * 根评论分页列表：热度序（置顶 > 点赞 > id），附带 comment_threads 的子评论数/完整性，
 * 以及前 2 条回复预览（preview_replies）——知乎 App 风格列表直接展示，打开详情前 0 次 R2 读取。
 *
 * child_count 的优先级：线程索引 → comments 表已有值 → 现数子评论行。
 * 历史未迁移根评论（D1 有子评论但没有 comment_threads 行、也没进 R2）用 1 条批量 SQL 兜底预览。
 *
 * 传了 bucket 时会透明回源外部扩容库：主 D1 为空（评论被 offload 到外部库）时直接读外部库；
 * overflow 模式下主库返回不足一页时，再合并外部库的新根评论并去重。
 */
export const MAX_ROOT_COMMENT_OFFSET = 100_000;
export const MAX_MULTI_SOURCE_MERGE_ROWS = 1_000;
// 多源归并单轮 keyset 批大小（offset+limit 超过 MAX_MULTI_SOURCE_MERGE_ROWS 后按批推进）。
// 1000 行/批：双源有界扫描覆盖约 40,000 条交错根，浅页首轮仍只拉 offset+limit+1 不增加开销。
const MULTI_SOURCE_BATCH_ROWS = 1000;
// Workers 免费版单请求 50 子请求上限：归并最多用 40 个，留出 hydrateMainRootPreviews 等余量
const MULTI_SOURCE_MAX_SUBREQUESTS = 40;

/** 根评论全局排序键，严格对应 `ORDER BY is_top DESC, likes DESC, id DESC` */
type RootSortKey = { isTop: number; likes: number; id: string };

function rootSortKeyOf(row: RootCommentRow): RootSortKey {
  return {
    isTop: Number(row.is_top ?? 0) || 0,
    likes: Number(row.likes ?? 0) || 0,
    id: String(row.id ?? "")
  };
}

/** 与 compareRootComments 同向：>0 表示 a 排在 b 之前（a 的排序键更靠前） */
function compareRootSortKeys(a: RootSortKey, b: RootSortKey): number {
  if (a.isTop !== b.isTop) return a.isTop - b.isTop;
  if (a.likes !== b.likes) return a.likes - b.likes;
  if (a.id === b.id) return 0;
  return a.id > b.id ? 1 : -1;
}

/**
 * keyset 续拉条件：严格小于已取到的最后一条排序键。
 * 用 COALESCE 与归并器里的排序键取法保持一致（is_top / likes 为 NULL 时按 0 处理）。
 */
const ROOT_KEYSET_PREDICATE_SQL = ` AND (
      COALESCE(c.is_top, 0) < ?
      OR (COALESCE(c.is_top, 0) = ? AND COALESCE(c.likes, 0) < ?)
      OR (COALESCE(c.is_top, 0) = ? AND COALESCE(c.likes, 0) = ? AND c.id < ?)
    )`;

// ---------------------------------------------------------------------------
// 多源续扫游标：{ v: 1, after: RootSortKey, skip: number } 的 Base64URL JSON。
// 纯后端闭环、不依赖外部库；畸形输入一律安全返回 null，绝不抛错。
// ---------------------------------------------------------------------------
const ROOT_CURSOR_MAX_LENGTH = 512;
const ROOT_CURSOR_MAX_ID_LENGTH = 128;

export type RootCommentCursor = { v: 1; after: RootSortKey; skip: number };

export function encodeRootCommentCursor(payload: RootCommentCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * 严格校验：长度上限、Base64URL 字符集、v === 1、isTop 有限整数、likes 有限非负整数、
 * id 非空且不超过 128 字符、skip 为 [0, MAX_ROOT_COMMENT_OFFSET] 内的非负整数。
 * 任何不符都返回 null（调用方回退到普通 offset 分页）。
 */
export function decodeRootCommentCursor(raw?: string): RootCommentCursor | null {
  try {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > ROOT_CURSOR_MAX_LENGTH) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) return null;
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padding = (4 - (normalized.length % 4)) % 4;
    const binary = atob(normalized + "=".repeat(padding));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.v !== 1) return null;
    const after = parsed.after;
    if (!after || typeof after !== "object") return null;
    const isTop = Number(after.isTop);
    const likes = Number(after.likes);
    const id = after.id;
    const skip = Number(parsed.skip);
    if (!Number.isFinite(isTop) || !Number.isInteger(isTop)) return null;
    if (!Number.isFinite(likes) || !Number.isInteger(likes) || likes < 0) return null;
    if (typeof id !== "string" || id.length === 0 || id.length > ROOT_CURSOR_MAX_ID_LENGTH) return null;
    if (
      !Number.isFinite(skip) ||
      !Number.isInteger(skip) ||
      skip < 0 ||
      skip > MAX_ROOT_COMMENT_OFFSET
    ) {
      return null;
    }
    return { v: 1, after: { isTop, likes, id }, skip };
  } catch {
    return null;
  }
}

/** 与 SQL `ORDER BY c.is_top DESC, c.likes DESC, c.id DESC` 严格一致的根评论比较器 */
export function compareRootComments(a: RootCommentRow, b: RootCommentRow): number {
  const topDiff = Number(b.is_top ?? 0) - Number(a.is_top ?? 0);
  if (topDiff !== 0) return topDiff;
  const likesDiff = Number(b.likes ?? 0) - Number(a.likes ?? 0);
  if (likesDiff !== 0) return likesDiff;
  const idA = String(a.id ?? "");
  const idB = String(b.id ?? "");
  if (idB === idA) return 0;
  return idB > idA ? 1 : -1;
}

function pickPreferredRootRow(
  prev: { row: RootCommentRow; isMain: boolean; isActiveSource: boolean },
  next: { row: RootCommentRow; isMain: boolean; isActiveSource: boolean }
): boolean {
  const prevTs = maxTimestampMs(prev.row.thread_synced_at, prev.row.last_seen_at);
  const nextTs = maxTimestampMs(next.row.thread_synced_at, next.row.last_seen_at);
  if (nextTs !== null && prevTs !== null && nextTs !== prevTs) {
    return nextTs > prevTs;
  }
  if (nextTs !== null && prevTs === null) return true;
  if (prevTs !== null && nextTs === null) return false;
  if (next.isActiveSource !== prev.isActiveSource) {
    return next.isActiveSource;
  }
  if (next.isMain !== prev.isMain) {
    return !next.isMain;
  }
  return compareRootComments(next.row, prev.row) < 0;
}

/** 从主 D1 原始根评论行补充 comment_threads 缺失的历史子评论预览（仅处理当前页 <=50 行） */
async function hydrateMainRootPreviews(
  database: D1Database,
  rows: RootCommentRow[]
): Promise<RootCommentRow[]> {
  if (rows.length === 0) return [];
  const previews = new Map<string, PreviewReply[]>();
  const needsFallback: string[] = [];
  for (const row of rows) {
    if (!("preview_json" in row) && Array.isArray(row.preview_replies)) {
      previews.set(row.id, row.preview_replies);
      continue;
    }
    const parsed = parsePreviewJson(row.preview_json);
    if (parsed.length > 0) {
      previews.set(row.id, parsed);
    } else if (row.child_count > 0 && !row.thread_synced_at) {
      // 历史根评论：D1 comments 里已有子评论但还没有 comment_threads 行
      needsFallback.push(row.id);
    }
  }

  // 只对当前页（≤50 条）里需要兜底的根做一次批量查询，走 idx_comments_parent。
  if (needsFallback.length > 0) {
    const placeholders = needsFallback.map(() => "?").join(", ");
    const childResult = await database.prepare(`
      SELECT id, parent_comment_id, author_name, be_replied, content_md, likes, is_author, is_deleted
      FROM (
        SELECT id, parent_comment_id, author_name, be_replied, content_md, likes, is_author, is_deleted,
               ROW_NUMBER() OVER (PARTITION BY parent_comment_id ORDER BY is_deleted ASC, first_seen_at ASC) AS rn
        FROM comments
        WHERE parent_comment_id IN (${placeholders})
      )
      WHERE rn <= 2
      ORDER BY rn ASC
    `).bind(...needsFallback).all<{
      id: string;
      parent_comment_id: string;
      author_name: string | null;
      be_replied: string | null;
      content_md: string | null;
      likes: number;
      is_author: number;
      is_deleted: number;
    }>();

    for (const child of childResult.results ?? []) {
      const list = previews.get(child.parent_comment_id) ?? [];
      if (list.length >= PREVIEW_REPLY_LIMIT) continue;
      list.push({
        id: child.id,
        author: child.author_name ?? "",
        beReplied: child.be_replied ?? null,
        content: (child.content_md ?? "").slice(0, PREVIEW_CONTENT_LENGTH),
        likes: child.likes ?? 0,
        isAuthor: child.is_author === 1,
        ...(child.is_deleted === 1 ? { isDeleted: true } : {})
      });
      previews.set(child.parent_comment_id, list);
    }
  }

  return rows.map(({ preview_json: _ignored, ...row }) => ({
    ...row,
    preview_replies: previews.get(row.id) ?? row.preview_replies ?? []
  }));
}

export async function listRootCommentsPage(
  database: D1Database,
  contentPk: string,
  opts: { limit?: number; offset?: number; liveOnly?: boolean; cursor?: string } = {},
  bucket?: any
): Promise<{ data: RootCommentRow[]; hasMore: boolean; degraded?: boolean; nextCursor?: string }> {
  // 上限 50：D1 单条 SQL 最多 100 个绑定参数，历史预览兜底查询要为每个根绑定
  // 一个 id（50 个根 = 50 参数，加外层查询参数仍在 100 以内），留足安全余量；
  // 前端每页只取 20，完全兼容。
  const limit = clampInt(opts.limit, 20, 1, 50);
  // 续扫游标（可选）：解析成功时忽略 offset，从 after 排序键之后继续。
  // 畸形游标一律回退到普通 offset 分页，绝不抛错。
  const parsedCursor = decodeRootCommentCursor(opts.cursor);
  const rawOffset = Number(opts.offset ?? 0);
  if (!parsedCursor && Number.isFinite(rawOffset) && Math.trunc(rawOffset) > MAX_ROOT_COMMENT_OFFSET) {
    return { data: [], hasMore: false };
  }
  const offset = parsedCursor ? parsedCursor.skip : clampInt(opts.offset, 0, 0, MAX_ROOT_COMMENT_OFFSET);
  const liveOnly = Boolean(opts.liveOnly);

  // 外部目标发现失败不能静默吞成「没有外部库」：那会让带游标的续扫退回 OFFSET 0，
  // 重复吐出首页并可能永久遮蔽后面的评论。必须记下来并按降级处理。
  // 真实状态由 auth 的 listReadableCommentOffloadTargetsWithStatus 透出：
  // D1 与 R2 配置读取同时失败即 failed；只有一边配置源失败（partialFailure）时目标列表可能残缺，
  // 同样必须按降级处理——否则会把不完整的根评论页当成健康结果返回，外层 catch 只作兜底。
  let targetDiscoveryFailed = false;
  let offloadTargets: ExternalStorageTarget[] = [];
  if (bucket) {
    const discovery = await listReadableCommentOffloadTargetsWithStatus(bucket).catch(() => ({
      targets: [] as ExternalStorageTarget[],
      failed: true,
      partialFailure: true
    }));
    offloadTargets = discovery.targets;
    targetDiscoveryFailed = discovery.failed || discovery.partialFailure;
  }

  // 1) 无外部扩容库：纯主 D1 原生 LIMIT/OFFSET，零额外开销。
  //    带有效游标时必须保留 after 的 keyset 边界，否则续扫会从 OFFSET 0 重新开始。
  if (offloadTargets.length === 0) {
    const result = parsedCursor
      ? await database
          .prepare(buildMainRootMergeSql(liveOnly, true))
          .bind(
            contentPk,
            parsedCursor.after.isTop,
            parsedCursor.after.isTop,
            parsedCursor.after.likes,
            parsedCursor.after.isTop,
            parsedCursor.after.likes,
            parsedCursor.after.id,
            limit + 1,
            offset
          )
          .all<RootCommentRow>()
      : await database
          .prepare(buildMainRootMergeSql(liveOnly, false))
          .bind(contentPk, limit + 1, offset)
          .all<RootCommentRow>();
    const rawRows = result.results ?? [];
    const withinRange = parsedCursor ? true : offset + limit < MAX_ROOT_COMMENT_OFFSET;
    const hasMore = withinRange && (rawRows.length > limit || targetDiscoveryFailed);
    const rows = rawRows.length > limit ? rawRows.slice(0, limit) : rawRows;
    const data = await hydrateMainRootPreviews(database, rows);
    // 目标发现失败时按降级处理：调用方应重试同一游标，而不是拿一个可能已错位的续扫游标继续。
    if (targetDiscoveryFailed) {
      return { data, hasMore, degraded: true };
    }
    // 无游标请求保持原有返回字段不变（既有单库测试断言精确字段）；
    // 只有携带游标续扫时才签发下一个游标。
    if (parsedCursor && hasMore && rows.length > 0) {
      return {
        data,
        hasMore,
        nextCursor: encodeRootCommentCursor({
          v: 1,
          after: rootSortKeyOf(rows[rows.length - 1]),
          skip: 0
        })
      };
    }
    return { data, hasMore };
  }

  // 2) 主库与可读外部库共存：统一的有界 K-way keyset 归并。
  //    对外 offset 契约保持不变：返回全局（主库 + 全部可读外库）去重排序后的
  //    [offset, offset+limit) 切片。任何深度的翻页都走同一条归并路径，
  //    不再有 offset=1000 处的割裂分支，也不会先 OFFSET 再去重。
  const activeTarget = bucket
    ? await resolveActiveOffloadTarget(bucket, "comments").catch(() => null)
    : null;

  const sources: RootMergeSource[] = [
    {
      index: 0,
      isMain: true,
      isActiveSource: activeTarget === null,
      target: null,
      cursor: null,
      buffer: [],
      exhausted: false,
      failed: false
    },
    ...offloadTargets.map((target, i) => ({
      index: i + 1,
      isMain: false,
      isActiveSource: activeTarget?.id === target.id,
      target,
      cursor: null as RootSortKey | null,
      buffer: [] as RootCommentRow[],
      exhausted: false,
      failed: false
    }))
  ];

  // 已消费（跳过或入页）的根 id：跨源重复只输出一次，重复副本直接跳过
  const emittedIds = new Set<string>();
  // 每个源已消费的行数：用于判断「单源直跳」是否精确（见下）
  const consumedPerSource = new Array<number>(sources.length).fill(0);
  const pageEntries: RootMergeEntry[] = [];
  let skipRemaining = offset;
  // 单边配置源故障（partialFailure）时目标列表可能残缺：即使各源本身查询成功，
  // 也必须按降级处理（degraded + 保留 hasMore 重试 + 绝不签发可能跳过缺失外库的游标）
  let anyRemoteFailed = targetDiscoveryFailed;
  let leftoverExists = false;
  let scanGuardHit = false;
  // 本轮推进到的最新有效安全水位：扫描护栏中途截断时据此产出可续扫游标
  let lastWatermark: RootSortKey | null = null;
  // 本次调用已消耗的子请求数：与主拉取共享 MULTI_SOURCE_MAX_SUBREQUESTS 护栏
  let subrequestsUsed = 0;
  // 游标续扫路径的跨源权威副本校验结果（id -> 当前候选是否就是权威副本）
  const verifiedWinnerCache = new Map<string, boolean>();

  if (parsedCursor) {
    // 续扫：所有源从 after 排序键之后继续，skipRemaining 用游标里的 skip。
    for (const s of sources) s.cursor = parsedCursor.after;
  }

  // offset+limit 未超多源前缀上限时首轮直接拉 offset+limit+1（与旧实现同为 1 轮并行查询）；
  // 更深的翻页按 MULTI_SOURCE_BATCH_ROWS 分批 keyset 推进。
  const firstRoundRows = offset + limit + 1;
  const batchRows = firstRoundRows <= MAX_MULTI_SOURCE_MERGE_ROWS ? firstRoundRows : MULTI_SOURCE_BATCH_ROWS;
  const maxRounds = Math.max(2, Math.floor(MULTI_SOURCE_MAX_SUBREQUESTS / sources.length));

  for (let round = 0; ; round++) {
    const pending = sources.filter(s => !s.exhausted);
    if (pending.length === 0) break;
    if (round >= maxRounds || subrequestsUsed + pending.length > MULTI_SOURCE_MAX_SUBREQUESTS) {
      scanGuardHit = true;
      break;
    }

    // 单源直跳：只剩唯一未枯竭源、其余源均已枯竭且 buffer 已清空，且已消费的行
    // 全部来自该源本身（其他源一行都没输出过）时，该源被跳过的区间里不可能出现
    // 跨源重复 id，此时 cursor + OFFSET 才是精确的，可以直接跳过而不必逐批推进。
    // 带游标续扫时必须禁用：本次调用尚未消费任何行，但此前调用可能已经从其他源输出过
    // 同 id 的副本，被跳过的区间里就可能混有跨源重复 id，OFFSET 直跳不再精确。
    let jumpOffset = 0;
    const only = pending.length === 1 ? pending[0] : null;
    if (
      !parsedCursor &&
      only &&
      skipRemaining > only.buffer.length &&
      sources.every(s => s === only || (s.exhausted && s.buffer.length === 0)) &&
      consumedPerSource.every((count, idx) => idx === only.index || count === 0)
    ) {
      jumpOffset = skipRemaining - only.buffer.length;
      for (const row of only.buffer) emittedIds.add(row.id);
      consumedPerSource[only.index] += only.buffer.length;
      only.buffer = [];
      skipRemaining = 0;
    }

    const outcomes = await Promise.all(
      pending.map(s => fetchRootMergeBatch(database, s, contentPk, batchRows, jumpOffset, liveOnly))
    );
    subrequestsUsed += pending.length;
    for (let i = 0; i < pending.length; i++) {
      const source = pending[i];
      const outcome = outcomes[i];
      if (outcome.failed) {
        source.failed = true;
        source.exhausted = true;
        anyRemoteFailed = true;
        continue;
      }
      if (outcome.rows.length === 0) {
        source.exhausted = true;
        continue;
      }
      source.buffer.push(...outcome.rows);
      source.cursor = rootSortKeyOf(outcome.rows[outcome.rows.length - 1]);
      if (outcome.rows.length < batchRows) source.exhausted = true;
    }

    // 安全水位：所有未枯竭源已取到的最低排序键里的最大值。
    // 未枯竭源尚未取到的行必然严格小于它自己的 cursor，因此排序键 >= 水位的行
    // 一定已被全部源覆盖，可以安全地参与全局去重与输出。
    let watermark: RootSortKey | null = null;
    for (const s of sources) {
      if (s.exhausted || s.cursor === null) continue;
      if (watermark === null || compareRootSortKeys(s.cursor, watermark) > 0) watermark = s.cursor;
    }
    if (watermark !== null) lastWatermark = watermark;

    // 第一步：按 id 在「各源当前已加载的全部行」里择优，不做任何水位过滤。
    // 水位只保证排序键覆盖，不保证同 id 的更优副本已经加载——若先按水位过滤，
    // 排序键更低但更新鲜的副本会被直接丢掉，旧副本被永久当成权威副本输出。
    const bestById = new Map<string, RootMergeEntry>();
    const copyCountById = new Map<string, number>();
    for (const s of sources) {
      for (const row of s.buffer) {
        if (!row?.id) continue;
        const candidate: RootMergeEntry = {
          row,
          isMain: s.isMain,
          isActiveSource: s.isActiveSource,
          sourceIndex: s.index
        };
        copyCountById.set(row.id, (copyCountById.get(row.id) ?? 0) + 1);
        const prev = bestById.get(row.id);
        if (!prev || pickPreferredRootRow(prev, candidate)) bestById.set(row.id, candidate);
      }
    }

    // 第二步：最优副本排序键 < 水位，说明它可能还有更优副本停在尚未加载的窗口里。
    // 这时既不能输出旧副本，也不能把该 id 计入 emittedIds（否则后续窗口里加载到的
    // 更优副本会被当成重复丢弃）；把各源 buffer 里已被击败的旧副本清掉，
    // 让该 id 在水位推进到位后凭最优副本自然输出。
    //
    // 关键：只清「落败的旧副本」，获胜副本必须留在它所属源的 buffer 里。
    // 旧实现按 id 整批过滤，会连获胜副本一起删掉——多轮归并里该 id 就此彻底消失（丢行）。
    const deferredWinners = new Map<string, number>();
    if (watermark !== null) {
      for (const [id, entry] of bestById) {
        if (compareRootSortKeys(rootSortKeyOf(entry.row), watermark) >= 0) continue;
        if ((copyCountById.get(id) ?? 0) <= 1) continue;
        deferredWinners.set(id, entry.sourceIndex);
      }
      if (deferredWinners.size > 0) {
        for (const s of sources) {
          if (s.buffer.length === 0) continue;
          s.buffer = s.buffer.filter(r => {
            const winnerIdx = deferredWinners.get(r.id);
            // 未延迟的 id 原样保留；延迟的 id 只清掉非获胜源的落败副本
            return winnerIdx === undefined || winnerIdx === s.index;
          });
        }
        for (const id of deferredWinners.keys()) bestById.delete(id);
      }
    }

    // 第三步：只有最优副本本身已过水位的条目才参与全局排序与分页
    const merged = new Map<string, RootMergeEntry>();
    for (const [id, entry] of bestById) {
      if (watermark !== null && compareRootSortKeys(rootSortKeyOf(entry.row), watermark) < 0) continue;
      merged.set(id, entry);
    }

    const sorted = Array.from(merged.values()).sort((a, b) => compareRootComments(a.row, b.row));

    // 游标续扫路径：消费候选前先做跨源权威副本校验。
    // 游标只记录末行排序键（保持 O(1) 无状态），每次调用都会重建 emittedIds，
    // 所以此前调用里已被淘汰的旧副本可能在后续页「复活」——它们仍满足新的 keyset 边界。
    // 这里只对本轮准备消费的候选做一次有界的轻量 id IN (...) 点查，
    // 复用 pickPreferredRootRow 判定当前副本是否仍是权威副本。普通 offset 分页完全不触发。
    if (parsedCursor !== null) {
      const want = Math.min(
        Math.max(0, limit - pageEntries.length) + 1 + skipRemaining,
        D1_MAX_SQL_PARAMS - 1
      );
      const batch: RootMergeEntry[] = [];
      for (const entry of sorted) {
        if (batch.length >= want) break;
        if (emittedIds.has(entry.row.id)) continue;
        if (verifiedWinnerCache.has(entry.row.id)) continue;
        batch.push(entry);
      }
      if (batch.length > 0) {
        const probeTargets = countAuthoritativeProbeTargets(sources, batch);
        if (subrequestsUsed + probeTargets > MULTI_SOURCE_MAX_SUBREQUESTS) {
          // 剩余子请求预算不足以完成校验：提前收尾，避免突破 Workers 50 子请求上限
          scanGuardHit = true;
          break;
        }
        subrequestsUsed += probeTargets;
        const failedSources = await verifyCursorCandidates(
          database,
          sources,
          contentPk,
          liveOnly,
          batch,
          verifiedWinnerCache
        );
        for (const s of failedSources) {
          s.failed = true;
          s.exhausted = true;
          anyRemoteFailed = true;
        }
        for (const [id, isWinner] of verifiedWinnerCache) {
          if (!isWinner) emittedIds.add(id);
        }
      }
    }

    leftoverExists = false;
    for (const entry of sorted) {
      if (emittedIds.has(entry.row.id)) continue;
      if (skipRemaining > 0) {
        skipRemaining--;
        emittedIds.add(entry.row.id);
        consumedPerSource[entry.sourceIndex]++;
        continue;
      }
      if (pageEntries.length < limit) {
        pageEntries.push(entry);
        emittedIds.add(entry.row.id);
        consumedPerSource[entry.sourceIndex]++;
        continue;
      }
      // 当前页已满且仍有未消费的唯一下一行：hasMore 必须为 true
      leftoverExists = true;
      break;
    }

    for (const s of sources) {
      if (s.buffer.length > 0) s.buffer = s.buffer.filter(r => !emittedIds.has(r.id));
    }

    if (pageEntries.length >= limit && leftoverExists) break;
    if (sources.every(s => s.exhausted)) break;
  }

  // 只要还在支持的 offset 范围内，剩余唯一行 / 任意外库故障都必须让调用方继续翻页重试，
  // 不能把临时故障报成「已经到底」。
  // 带有效游标续扫时不再受 offset+limit 上限提前阻断（深度由游标里的 skip 上限保护）；
  // 无游标时保持原有 MAX_ROOT_COMMENT_OFFSET 上限不变。
  const withinRange = parsedCursor ? true : offset + limit < MAX_ROOT_COMMENT_OFFSET;

  // 续扫游标：让扫描护栏中途截断的调用方能真正推进到深页，而不是停在原地空点。
  // - 本页有内容且后面还有行：从本页最后一条继续。
  // - 本页为空但护栏截断时：从本轮推进到的最新安全水位继续，并带上剩余待跳过的条数。
  // 任意外库故障时绝不签发游标：恢复后的源里可能有排序在本页边界之前的行，
  // 重放这个游标会把它们永久过滤掉。调用方应重试原 offset（或上一合法游标）直到所有源恢复。
  let nextCursor: string | undefined;
  if (!anyRemoteFailed && pageEntries.length > 0 && (leftoverExists || scanGuardHit)) {
    nextCursor = encodeRootCommentCursor({
      v: 1,
      after: rootSortKeyOf(pageEntries[pageEntries.length - 1].row),
      skip: 0
    });
  } else if (!anyRemoteFailed && pageEntries.length === 0 && scanGuardHit && lastWatermark !== null) {
    nextCursor = encodeRootCommentCursor({ v: 1, after: lastWatermark, skip: skipRemaining });
  }

  // 护栏截断且已推进水位、产出了可续扫游标时仍报 hasMore=true；
  // 只有「没推进任何进度且页为空」才不报，避免调用方按 offset + data.length 原地踏步。
  const scanGuardCanContinue = scanGuardHit && (pageEntries.length > 0 || Boolean(nextCursor));
  const hasMore = withinRange && (leftoverExists || scanGuardCanContinue || anyRemoteFailed);

  const mainRowsInPage = pageEntries.filter(e => e.isMain).map(e => e.row);
  const hydratedMain = await hydrateMainRootPreviews(database, mainRowsInPage);
  const hydratedById = new Map(hydratedMain.map(r => [r.id, r]));
  const data = pageEntries.map(e => (e.isMain ? (hydratedById.get(e.row.id) ?? e.row) : e.row));
  // 外库故障时仍返回主库可用行（高可用优先：单外库宕机不能拖垮主库历史评论可读性），
  // 但用 degraded 显式暴露降级状态，供调用方提示重试。
  const result: { data: RootCommentRow[]; hasMore: boolean; degraded?: boolean; nextCursor?: string } = {
    data,
    hasMore
  };
  if (anyRemoteFailed) result.degraded = true;
  if (nextCursor) result.nextCursor = nextCursor;
  return result;
}

type RootMergeEntry = {
  row: RootCommentRow;
  isMain: boolean;
  isActiveSource: boolean;
  sourceIndex: number;
};

type RootMergeSource = {
  index: number;
  isMain: boolean;
  isActiveSource: boolean;
  target: ExternalStorageTarget | null;
  /** 已取到的最低排序键；null = 还没拉过任何行 */
  cursor: RootSortKey | null;
  /** 已拉取、尚未被消费的行，按排序键降序 */
  buffer: RootCommentRow[];
  exhausted: boolean;
  failed: boolean;
};

// ---------------------------------------------------------------------------
// 游标续扫的跨源权威副本轻量点查
// 只取排序键与新鲜度元数据，走主键索引，不拉正文与预览。
// ---------------------------------------------------------------------------
type RootProbeRow = {
  id: string;
  is_top: number;
  likes: number;
  last_seen_at: string | null;
  thread_synced_at: string | null;
};

function buildAuthoritativeCopyProbeSql(liveOnly: boolean, idCount: number): string {
  const liveFilter = liveOnly ? " AND c.is_deleted = 0" : "";
  const placeholders = new Array(idCount).fill("?").join(", ");
  return `
    SELECT c.id, c.is_top, c.likes, c.last_seen_at, t.synced_at AS thread_synced_at
    FROM comments c
    LEFT JOIN comment_threads t ON t.root_id = c.id
    WHERE c.content_pk = ? AND c.parent_comment_id IS NULL${liveFilter}
      AND c.id IN (${placeholders})
  `;
}

function normalizeProbeRow(raw: Record<string, any>): RootProbeRow {
  return {
    id: raw?.id == null ? "" : String(raw.id),
    is_top: Number(raw?.is_top ?? 0) || 0,
    likes: Number(raw?.likes ?? 0) || 0,
    last_seen_at: raw?.last_seen_at == null ? null : String(raw.last_seen_at),
    thread_synced_at: raw?.thread_synced_at == null ? null : String(raw.thread_synced_at)
  };
}

/** 候选所属源以外、且未失败的源：每源只需 1 次批量点查 */
function selectAuthoritativeProbeTargets(
  sources: RootMergeSource[],
  batch: RootMergeEntry[]
): RootMergeSource[] {
  const sourceIdxSet = new Set(batch.map(e => e.sourceIndex));
  return sources.filter(
    s => !s.failed && !(sourceIdxSet.size === 1 && sourceIdxSet.has(s.index))
  );
}

function countAuthoritativeProbeTargets(
  sources: RootMergeSource[],
  batch: RootMergeEntry[]
): number {
  return selectAuthoritativeProbeTargets(sources, batch).length;
}

/**
 * 对一批即将消费的候选做跨源权威副本校验，结果写入 verifiedWinnerCache。
 * 另一源存在更优副本时记 false（当前旧副本不得输出、也不占用 offset/页位）。
 * 返回点查失败的源，由调用方标记 failed + anyRemoteFailed（确保降级且不签发游标）。
 */
async function verifyCursorCandidates(
  database: D1Database,
  sources: RootMergeSource[],
  contentPk: string,
  liveOnly: boolean,
  batch: RootMergeEntry[],
  verifiedWinnerCache: Map<string, boolean>
): Promise<RootMergeSource[]> {
  const targets = selectAuthoritativeProbeTargets(sources, batch);
  if (targets.length === 0) {
    for (const entry of batch) verifiedWinnerCache.set(entry.row.id, true);
    return [];
  }
  const ids = batch.map(e => e.row.id);
  const sql = buildAuthoritativeCopyProbeSql(liveOnly, ids.length);

  const foundById = new Map<string, Array<{ row: RootProbeRow; source: RootMergeSource }>>();
  const failedSources: RootMergeSource[] = [];
  await Promise.all(
    targets.map(async s => {
      try {
        const rawRows = s.isMain
          ? (await database.prepare(sql).bind(contentPk, ...ids).all<Record<string, any>>()).results ?? []
          : (await executeRemoteSql(s.target as ExternalStorageTarget, sql, [contentPk, ...ids])).rows ?? [];
        for (const raw of rawRows) {
          const row = normalizeProbeRow(raw);
          if (!row.id) continue;
          const list = foundById.get(row.id) ?? [];
          list.push({ row, source: s });
          foundById.set(row.id, list);
        }
      } catch {
        failedSources.push(s);
      }
    })
  );

  for (const entry of batch) {
    const id = entry.row.id;
    const others = (foundById.get(id) ?? []).filter(f => f.source.index !== entry.sourceIndex);
    let defeated = false;
    for (const other of others) {
      const otherEntry: RootMergeEntry = {
        row: {
          id: other.row.id,
          content_pk: contentPk,
          is_top: other.row.is_top,
          likes: other.row.likes,
          last_seen_at: other.row.last_seen_at,
          thread_synced_at: other.row.thread_synced_at
        } as unknown as RootCommentRow,
        isMain: other.source.isMain,
        isActiveSource: other.source.isActiveSource,
        sourceIndex: other.source.index
      };
      if (pickPreferredRootRow(entry, otherEntry)) {
        defeated = true;
        break;
      }
    }
    verifiedWinnerCache.set(id, !defeated);
  }
  return failedSources;
}

/** 多源归并的单批 keyset 拉取：主库走 D1，外部库走 executeRemoteSql（失败只记 failed，不抛） */
async function fetchRootMergeBatch(
  database: D1Database,
  source: RootMergeSource,
  contentPk: string,
  batchRows: number,
  skipOffset: number,
  liveOnly: boolean
): Promise<{ rows: RootCommentRow[]; failed: boolean }> {
  const params: unknown[] = [contentPk];
  if (source.cursor) {
    params.push(
      source.cursor.isTop,
      source.cursor.isTop,
      source.cursor.likes,
      source.cursor.isTop,
      source.cursor.likes,
      source.cursor.id
    );
  }
  params.push(batchRows, skipOffset);
  const withKeyset = source.cursor !== null;

  if (source.isMain) {
    const result = await database
      .prepare(buildMainRootMergeSql(liveOnly, withKeyset))
      .bind(...params)
      .all<RootCommentRow>();
    return { rows: result.results ?? [], failed: false };
  }

  const target = source.target as ExternalStorageTarget;
  try {
    const result = await executeRemoteSql(target, buildRemoteRootCommentsSql(liveOnly, withKeyset), params);
    return { rows: normalizeRemoteRootRows(result.rows), failed: false };
  } catch (err) {
    console.warn(`[comments] 外部扩容库读取根评论失败 (${target.name}):`, err);
    return { rows: [], failed: true };
  }
}

/** 主库归并查询（与 listRootCommentsPage 内的快路径同构，额外支持 keyset 续拉） */
function buildMainRootMergeSql(liveOnly: boolean, withKeyset: boolean): string {
  const liveFilter = liveOnly ? " AND c.is_deleted = 0" : "";
  const childCountSelectSql = liveOnly
    ? `CASE
         WHEN t.root_id IS NOT NULL THEN COALESCE(c.child_count, 0)
         ELSE COALESCE(NULLIF(c.child_count, 0), (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id = c.id AND ch.is_deleted = 0), 0)
       END`
    : `COALESCE(
         t.child_count,
         NULLIF(c.child_count, 0),
         (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id = c.id),
         0
       )`;
  return `
    SELECT c.id, c.content_pk, c.author_name, c.author_avatar, c.be_replied,
           c.content_md, c.img_url, c.time_text, c.location, c.likes,
           c.is_author, c.is_top, c.is_featured, c.is_deleted, c.comment_hash,
           c.first_seen_at, c.last_seen_at,
           ${childCountSelectSql} AS child_count,
           COALESCE(t.is_complete, 0) AS is_complete,
           t.preview_json AS preview_json,
           t.synced_at AS thread_synced_at,
           CASE WHEN t.root_id IS NOT NULL AND COALESCE(t.is_complete, 0) = 0 THEN 1 ELSE 0 END AS needs_thread_retry
    FROM comments c
    LEFT JOIN comment_threads t ON t.root_id = c.id
    WHERE c.content_pk = ? AND c.parent_comment_id IS NULL${liveFilter}${withKeyset ? ROOT_KEYSET_PREDICATE_SQL : ""}
    ORDER BY c.is_top DESC, c.likes DESC, c.id DESC
    LIMIT ? OFFSET ?
  `;
}

export async function listRootComments(
  database: D1Database,
  contentPk: string,
  opts: { limit?: number; offset?: number; liveOnly?: boolean } = {},
  bucket?: any
): Promise<RootCommentRow[]> {
  const { data } = await listRootCommentsPage(database, contentPk, opts, bucket);
  return data;
}

// 与主 D1 查询同构：外部库的 comments 存根评论行，comment_threads 存子评论数与预览
function buildRemoteRootCommentsSql(liveOnly: boolean, withKeyset = false): string {
  const liveFilter = liveOnly ? " AND c.is_deleted = 0" : "";
  const childCountSelectSql = liveOnly
    ? `CASE
         WHEN t.root_id IS NOT NULL THEN COALESCE(c.child_count, 0)
         ELSE COALESCE(NULLIF(c.child_count, 0), (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id = c.id AND ch.is_deleted = 0), 0)
       END`
    : `COALESCE(
         t.child_count,
         NULLIF(c.child_count, 0),
         (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id = c.id),
         0
       )`;
  return `
  SELECT c.id, c.content_pk, c.author_name, c.author_avatar, c.be_replied,
         c.content_md, c.img_url, c.time_text, c.location, c.likes,
         c.is_author, c.is_top, c.is_featured, c.is_deleted, c.comment_hash,
         c.first_seen_at, c.last_seen_at,
         ${childCountSelectSql} AS child_count,
         COALESCE(t.is_complete, 0) AS is_complete,
         t.preview_json AS preview_json,
         t.synced_at AS thread_synced_at,
         CASE WHEN t.root_id IS NOT NULL AND COALESCE(t.is_complete, 0) = 0 THEN 1 ELSE 0 END AS needs_thread_retry
  FROM comments c
  LEFT JOIN comment_threads t ON t.root_id = c.id
  WHERE c.content_pk = ? AND c.parent_comment_id IS NULL${liveFilter}${withKeyset ? ROOT_KEYSET_PREDICATE_SQL : ""}
  ORDER BY c.is_top DESC, c.likes DESC, c.id DESC
  LIMIT ? OFFSET ?
`;
}

function normalizeRemoteRootRows(rows: Record<string, any>[]): RootCommentRow[] {
  const normalized: RootCommentRow[] = [];
  for (const row of rows) {
    const id = row.id == null ? "" : String(row.id);
    if (!id) continue;
    normalized.push({
      id,
      content_pk: String(row.content_pk ?? ""),
      author_name: row.author_name == null ? null : String(row.author_name),
      author_avatar: row.author_avatar == null ? null : String(row.author_avatar),
      be_replied: row.be_replied == null ? null : String(row.be_replied),
      content_md: row.content_md == null ? null : String(row.content_md),
      img_url: row.img_url == null ? null : String(row.img_url),
      time_text: row.time_text == null ? null : String(row.time_text),
      location: row.location == null ? null : String(row.location),
      likes: Number(row.likes ?? 0) || 0,
      is_author: Number(row.is_author ?? 0) || 0,
      is_top: Number(row.is_top ?? 0) || 0,
      is_featured: Number(row.is_featured ?? 0) || 0,
      is_deleted: Number(row.is_deleted ?? 0) || 0,
      comment_hash: String(row.comment_hash ?? ""),
      first_seen_at: String(row.first_seen_at ?? ""),
      last_seen_at: String(row.last_seen_at ?? ""),
      child_count: Number(row.child_count ?? 0) || 0,
      is_complete: Number(row.is_complete ?? 0) || 0,
      thread_synced_at: row.thread_synced_at == null ? null : String(row.thread_synced_at),
      needs_thread_retry: Number(row.needs_thread_retry ?? 0) || 0,
      // 预览在外部库 comment_threads.preview_json 里，解析失败按空预览处理（不阻塞根列表）
      preview_replies: parsePreviewJson(typeof row.preview_json === "string" ? row.preview_json : null)
    });
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// 扩容分流写路径：评论 + 楼中楼 JSON 全部写外部 SQLite 兼容库
// 主 D1（comments / comment_threads / change_events）与主 R2（childcomments/*）零写入。
// ---------------------------------------------------------------------------

function toRemoteRootRow(row: Record<string, any>): ExistingRootRow {
  return {
    id: String(row.id ?? ""),
    comment_hash: String(row.comment_hash ?? ""),
    is_deleted: Number(row.is_deleted ?? 0) || 0,
    author_name: row.author_name == null ? null : String(row.author_name),
    author_avatar: row.author_avatar == null ? null : String(row.author_avatar),
    likes: Number(row.likes ?? 0) || 0,
    time_text: row.time_text == null ? null : String(row.time_text),
    location: row.location == null ? null : String(row.location),
    is_author: Number(row.is_author ?? 0) || 0,
    is_top: Number(row.is_top ?? 0) || 0,
    is_featured: Number(row.is_featured ?? 0) || 0,
    child_count: Number(row.child_count ?? 0) || 0,
    last_seen_at: row.last_seen_at == null ? null : String(row.last_seen_at),
    deleted_at: row.deleted_at == null ? null : String(row.deleted_at)
  };
}

function toRemoteThreadRow(row: Record<string, any>): ExistingThreadRow {
  return {
    root_id: String(row.root_id ?? ""),
    child_count: Number(row.child_count ?? 0) || 0,
    is_complete: Number(row.is_complete ?? 0) || 0,
    thread_hash: String(row.thread_hash ?? ""),
    incoming_hash: String(row.incoming_hash ?? ""),
    preview_json: String(row.preview_json ?? "[]"),
    synced_at: row.synced_at == null ? null : String(row.synced_at)
  };
}

const REMOTE_THREAD_UPSERT_SQL = `
  INSERT INTO comment_threads (
    root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(root_id) DO UPDATE SET
    content_pk = excluded.content_pk,
    r2_key = excluded.r2_key,
    child_count = excluded.child_count,
    is_complete = excluded.is_complete,
    thread_hash = excluded.thread_hash,
    incoming_hash = excluded.incoming_hash,
    preview_json = excluded.preview_json,
    synced_at = excluded.synced_at
`;

const REMOTE_THREAD_COUNT_ONLY_SQL = `
  INSERT INTO comment_threads (
    root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(root_id) DO UPDATE SET
    content_pk = excluded.content_pk,
    r2_key = excluded.r2_key,
    child_count = excluded.child_count,
    synced_at = excluded.synced_at
`;

const REMOTE_WRITE_BATCH_SIZE = 20;

/**
 * 仅对 SQLite 系目标（cloudflare_d1 / turso）把同构多行 VALUES 合并成块，
 * 严格限制单条 SQL 绑定参数不超过 D1_MAX_SQL_PARAMS (90)，兼顾 D1 参数上限与 Workers 子请求预算。
 */
function appendChunkedMultiRowSql(
  targetList: RemoteSqlStatement[],
  rows: unknown[][],
  buildSql: (placeholdersSql: string) => string,
  customRowPlaceholder?: string
): void {
  if (!rows.length) return;
  const colsPerRow = rows[0].length;
  const rowsPerChunk = Math.max(1, Math.floor(D1_MAX_SQL_PARAMS / colsPerRow));
  const rowPlaceholder = customRowPlaceholder ?? `(${new Array(colsPerRow).fill("?").join(", ")})`;
  for (let i = 0; i < rows.length; i += rowsPerChunk) {
    const chunk = rows.slice(i, i + rowsPerChunk);
    const placeholdersSql = new Array(chunk.length).fill(rowPlaceholder).join(", ");
    const params: unknown[] = [];
    for (const row of chunk) params.push(...row);
    targetList.push({ sql: buildSql(placeholdersSql), params });
  }
}

/** 按批 flush 写语句：Turso 一批只占 1 个 Workers 子请求；D1 REST 内部按条串行 */
async function flushRemoteStatements(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  size = REMOTE_WRITE_BATCH_SIZE
): Promise<void> {
  for (let i = 0; i < statements.length; i += size) {
    await executeRemoteSqlBatch(target, statements.slice(i, i + size));
  }
}

async function replaceCommentsByRootOffloaded(
  input: IngestCommentsByRootInput,
  target: ExternalStorageTarget,
  env: CommentsRootWriteEnv
) {
  const now = new Date().toISOString();
  await ensureRemoteCommentSchema(target);

  const uniqueRoots = new Map<string, IngestRootCommentInput>();
  for (const root of input.roots) uniqueRoots.set(root.id, root);
  const batchRootIds = Array.from(uniqueRoots.keys());

  // 远端现状：根评论 + 线程索引（仅按本批根 ID IN 查询旧扁平子评论）合成 1 次 pipeline 读取
  const readBatchStatements: RemoteSqlStatement[] = [
    {
      sql: `SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location,
                   is_author, is_top, is_featured, child_count, last_seen_at, deleted_at
            FROM comments
            WHERE content_pk = ? AND parent_comment_id IS NULL`,
      params: [input.contentPk]
    },
    {
      sql: `SELECT root_id, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
            FROM comment_threads
            WHERE content_pk = ?`,
      params: [input.contentPk]
    }
  ];
  let expectedRemoteLegacyChunks = 0;
  if (batchRootIds.length > 0) {
    const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
    for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
      const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
      const placeholders = chunk.map(() => "?").join(", ");
      readBatchStatements.push({
        sql: `SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
                     img_url, time_text, location, likes, is_author, is_deleted
              FROM comments
              WHERE content_pk = ? AND parent_comment_id IN (${placeholders})
              ORDER BY first_seen_at ASC`,
        params: [input.contentPk, ...chunk]
      });
      expectedRemoteLegacyChunks++;
    }
  }
  const batchResults = await executeRemoteSqlBatch(target, readBatchStatements);
  const [existingResult, threadResult, ...remoteLegacyResults] = batchResults;
  const existingRoots = existingResult.rows.map(toRemoteRootRow);
  const existingMap = new Map(existingRoots.map(row => [row.id, row]));
  const existingThreads = new Map(
    (threadResult?.rows ?? []).map(toRemoteThreadRow).map(row => [row.root_id, row])
  );
  const remoteLegacyChildrenByRoot = new Map<string, ChildCommentRecord[]>();
  const remoteLegacyReadFailed: boolean =
    expectedRemoteLegacyChunks > 0 &&
    (remoteLegacyResults.length < expectedRemoteLegacyChunks || remoteLegacyResults.some(r => !r));
  if (!remoteLegacyReadFailed) {
    for (const chunkRes of remoteLegacyResults) {
      for (const row of chunkRes?.rows ?? []) {
        const parentId = row.parent_comment_id == null ? "" : String(row.parent_comment_id);
        if (!parentId) continue;
        const child = mapRemoteChildRow(row);
        const list = remoteLegacyChildrenByRoot.get(parentId);
        if (list) list.push(child);
        else remoteLegacyChildrenByRoot.set(parentId, [child]);
      }
    }
  }

  const prepared: Array<{
    root: IngestRootCommentInput;
    img: string;
    hash: string;
    children: ChildCommentRecord[];
  }> = [];
  for (const root of uniqueRoots.values()) {
    const img = root.img || root.imageUrl || "";
    const hash = await sha256(normalizeForHash(`${root.content}|${img}|${root.likes}`));
    prepared.push({ root, img, hash, children: normalizeChildren(root.children) });
  }

  const incomingRootIds = new Set(input.allRootIds ?? prepared.map(p => p.root.id));
  const isSqliteRemote = target.provider === "cloudflare_d1" || target.provider === "turso";

  // 命中「已确认收敛」快路径的根（rootId → 外部库现有 synced_at）；
  // 以及全量对账时已经软删、不在本次 incoming 里的根（可能在其他库留下更晚的失败记录）。
  const confirmedFastPathRoots = new Map<string, string | null>();
  const alreadyDeletedRoots: ExistingRootRow[] = [];

  let added = 0;
  let updated = 0;
  let deleted = 0;

  // 1) 根评论 upsert + 删除对账（SQLite 目标合并多行 INSERT 与 IN 删除，单句参数 <= 90）
  const rootStatements: RemoteSqlStatement[] = [];
  const newRootParamRows: unknown[][] = [];
  for (const { root, img, hash, children } of prepared) {
    const exists = existingMap.get(root.id);
    const liveChildCount = Math.max(root.childCount, children.length);

    if (!exists) {
      newRootParamRows.push([
        root.id,
        input.contentPk,
        root.author,
        root.authorAvatar ?? "",
        root.content,
        img,
        root.time ?? "",
        root.location ?? "",
        root.likes,
        root.isAuthor ? 1 : 0,
        root.isTop ? 1 : 0,
        root.isFeatured ? 1 : 0,
        hash,
        liveChildCount,
        now,
        now
      ]);
      added++;
      continue;
    }

    if (exists.comment_hash !== hash || exists.is_deleted === 1) {
      // 入参省略徽标字段时保留库内已有值：不能把「没传」当成 false 冲掉已有的答主/置顶/精选标记
      const updateIsAuthor = root.isAuthor !== undefined ? (root.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
      const updateIsTop = root.isTop !== undefined ? (root.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
      const updateIsFeatured = root.isFeatured !== undefined ? (root.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
      rootStatements.push({
        sql: `
        UPDATE comments
        SET parent_comment_id = NULL,
            author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            be_replied = NULL,
            content_md = COALESCE(NULLIF(?, ''), content_md),
            img_url = COALESCE(NULLIF(?, ''), img_url),
            time_text = COALESCE(NULLIF(?, ''), time_text),
            location = COALESCE(NULLIF(?, ''), location),
            likes = ?, is_author = ?, is_top = ?, is_featured = ?,
            comment_hash = ?, child_count = ?, last_seen_at = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `,
        params: [
          root.author,
          root.authorAvatar ?? "",
          root.content,
          img,
          root.time ?? "",
          root.location ?? "",
          root.likes,
          updateIsAuthor,
          updateIsTop,
          updateIsFeatured,
          hash,
          liveChildCount,
          now,
          root.id
        ]
      });
      updated++;
      continue;
    }

    const nextAuthor = root.author || "";
    // 入参省略徽标字段时保留库内已有值，避免弱数据源把已有的答主/置顶/精选标记刷成 0
    const nextIsAuthor = root.isAuthor !== undefined ? (root.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
    const nextIsTop = root.isTop !== undefined ? (root.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
    const nextIsFeatured = root.isFeatured !== undefined ? (root.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
    const needsRefresh =
      isAvatarUrlChanged(exists.author_avatar, root.authorAvatar) ||
      (exists.time_text || "") !== (root.time || "") ||
      (exists.location || "") !== (root.location || "") ||
      Number(exists.child_count ?? 0) !== liveChildCount ||
      (nextAuthor !== "" && (exists.author_name || "") !== nextAuthor) ||
      Number(exists.is_author ?? 0) !== nextIsAuthor ||
      Number(exists.is_top ?? 0) !== nextIsTop ||
      Number(exists.is_featured ?? 0) !== nextIsFeatured;

    if (needsRefresh) {
      rootStatements.push({
        sql: `
        UPDATE comments
        SET author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            last_seen_at = ?, likes = ?, time_text = ?, location = ?, child_count = ?,
            is_author = ?, is_top = ?, is_featured = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `,
        params: [
          root.author,
          root.authorAvatar ?? "",
          now,
          root.likes,
          root.time ?? "",
          root.location ?? "",
          liveChildCount,
          nextIsAuthor,
          nextIsTop,
          nextIsFeatured,
          root.id
        ]
      });
    }
  }

  if (newRootParamRows.length > 0) {
    const buildInsertCommentsSql = (placeholders: string) => `
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
        content_md, img_url, time_text, location, likes, is_author, is_top, is_featured,
        comment_hash, child_count, first_seen_at, last_seen_at, is_deleted, deleted_at
      ) VALUES ${placeholders}
      ON CONFLICT(id) DO UPDATE SET
        content_pk = excluded.content_pk,
        parent_comment_id = NULL,
        author_name = COALESCE(NULLIF(excluded.author_name, ''), comments.author_name),
        author_avatar = COALESCE(NULLIF(excluded.author_avatar, ''), comments.author_avatar),
        be_replied = NULL,
        content_md = COALESCE(NULLIF(excluded.content_md, ''), comments.content_md),
        img_url = COALESCE(NULLIF(excluded.img_url, ''), comments.img_url),
        time_text = COALESCE(NULLIF(excluded.time_text, ''), comments.time_text),
        location = COALESCE(NULLIF(excluded.location, ''), comments.location),
        likes = excluded.likes,
        is_author = excluded.is_author,
        is_top = excluded.is_top,
        is_featured = excluded.is_featured,
        comment_hash = excluded.comment_hash,
        child_count = excluded.child_count,
        last_seen_at = excluded.last_seen_at,
        is_deleted = 0,
        deleted_at = NULL
    `;
    if (isSqliteRemote) {
      appendChunkedMultiRowSql(
        rootStatements,
        newRootParamRows,
        buildInsertCommentsSql,
        "(?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)"
      );
    } else {
      for (const row of newRootParamRows) {
        rootStatements.push({
          sql: buildInsertCommentsSql("(?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)"),
          params: row
        });
      }
    }
  }

  if (!input.partial) {
    const deleteIds: string[] = [];
    for (const row of existingRoots) {
      if (incomingRootIds.has(row.id)) continue;
      // 已软删根不重复写；若非活跃库残留更晚的失败记录，后面按需刷新 last_seen_at。
      if (row.is_deleted === 1) {
        alreadyDeletedRoots.push(row);
        continue;
      }
      if (row.is_deleted === 0) {
        deleteIds.push(row.id);
        deleted++;
      }
    }
    if (deleteIds.length > 0) {
      if (isSqliteRemote) {
        const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 2;
        for (let i = 0; i < deleteIds.length; i += maxIdsPerChunk) {
          const chunk = deleteIds.slice(i, i + maxIdsPerChunk);
          const placeholders = chunk.map(() => "?").join(", ");
          rootStatements.push({
            sql: `UPDATE comments SET is_deleted = 1, deleted_at = ?, last_seen_at = ? WHERE id IN (${placeholders})`,
            params: [now, now, ...chunk]
          });
        }
      } else {
        for (const id of deleteIds) {
          rootStatements.push({
            sql: `UPDATE comments SET is_deleted = 1, deleted_at = ?, last_seen_at = ? WHERE id = ?`,
            params: [now, now, id]
          });
        }
      }
    }
  }

  await flushRemoteStatements(target, rootStatements);

  // 2) 楼中楼 JSON + 线程索引写外部库
  // 防删归档模式：原站评论被整体清空时，绝不删除外部库残余楼中楼/线程索引或主 R2 旧对象，
  // 只软删主库遗留活跃根评论并将 archived_comment_count 单调推高、现网 comment_count 置 0。
  if (!input.partial && input.roots.length === 0 && (!input.allRootIds || input.allRootIds.length === 0)) {
    const archivedChildMap = new Map<string, number>();
    for (const row of existingRoots) {
      archivedChildMap.set(
        row.id,
        Math.max(Number(existingThreads.get(row.id)?.child_count ?? 0), Number(row.child_count ?? 0))
      );
    }
    for (const [rootId, th] of existingThreads) {
      if (!archivedChildMap.has(rootId)) {
        archivedChildMap.set(rootId, Number(th.child_count ?? 0));
      }
    }
    let archivedTotal = archivedChildMap.size;
    for (const cCount of archivedChildMap.values()) archivedTotal += cCount;
    try {
      const mainCleanupStmts: any[] = [
        env.DB.prepare(`
          UPDATE comments
          SET is_deleted = 1, deleted_at = ?, last_seen_at = ?
          WHERE content_pk = ? AND is_deleted = 0
        `).bind(now, now, input.contentPk),
        env.DB.prepare(`
          UPDATE contents
          SET archived_comment_count = MAX(COALESCE(archived_comment_count, 0), comment_count, ?),
              comment_count = 0
          WHERE pk = ?
        `).bind(archivedTotal, input.contentPk)
      ];
      await runBatchedStatements(env.DB, mainCleanupStmts, ROOT_BATCH_SIZE);
    } catch { /* 主库状态更新失败不阻塞外部库已完成的软删归档 */ }
  } else if (!input.partial) {
    try {
      const liveMainRootsRes = await env.DB.prepare(
        `SELECT id FROM comments WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 0`
      ).bind(input.contentPk).all<{ id: string }>();
      const staleMainRootIds: string[] = [];
      for (const row of liveMainRootsRes.results ?? []) {
        if (row.id && !incomingRootIds.has(String(row.id))) {
          staleMainRootIds.push(String(row.id));
        }
      }
      if (staleMainRootIds.length > 0) {
        const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 2;
        const mainUpdateStmts: any[] = [];
        for (let i = 0; i < staleMainRootIds.length; i += maxIdsPerChunk) {
          const chunk = staleMainRootIds.slice(i, i + maxIdsPerChunk);
          const placeholders = chunk.map(() => "?").join(", ");
          mainUpdateStmts.push(
            env.DB.prepare(
              `UPDATE comments SET is_deleted = 1, deleted_at = ?, last_seen_at = ? WHERE id IN (${placeholders})`
            ).bind(now, now, ...chunk)
          );
        }
        await runBatchedStatements(env.DB, mainUpdateStmts, ROOT_BATCH_SIZE);
      }
    } catch (err) {
      console.warn(`[comments] replaceCommentsByRootOffloaded: failed to reconcile stale main D1 roots for pk=${input.contentPk}`, err);
    }
  }

  // 在进入根循环前向本地主 D1 按本批处于迁移过渡期的根（外部尚无线程或 is_complete !== 1）查询旧楼中楼历史，
  // 无论本次 children 为空还是非空，均合并主 D1 旧扁平子评论与主 R2 历史后再执行防删归档，避免被外部新快照遮蔽。
  const mainLegacyRootIds = new Set<string>();
  const mainLegacyThreadChildCountByRoot = new Map<string, number>();
  const mainLegacyChildrenByRoot = new Map<string, ChildCommentRecord[]>();
  let mainLegacyQueryFailed = false;
  const remoteLegacyRootIds = new Set<string>();
  let remoteLegacyQueryFailed = false;

  const transitionCandidateIds: string[] = [];
  const zeroReplyCompleteCandidateIds: string[] = [];
  for (const { root, children } of prepared) {
    const existingThread = existingThreads.get(root.id);
    const hasChildren = children.length > 0;
    const isZeroReplyComplete =
      !input.partial && !hasChildren && Math.max(root.childCount, children.length) === 0 && root.isChildrenComplete;
    if (isZeroReplyComplete) {
      zeroReplyCompleteCandidateIds.push(root.id);
    }
    if ((!existingThread || existingThread.is_complete !== 1) && (hasChildren || isZeroReplyComplete)) {
      transitionCandidateIds.push(root.id);
    }
  }

  if (transitionCandidateIds.length > 0) {
    try {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
      for (let i = 0; i < transitionCandidateIds.length; i += maxIdsPerChunk) {
        const chunk = transitionCandidateIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        const [mainThreadsRes, mainRootsRes, mainChildrenRes] = await Promise.all([
          env.DB.prepare(
            `SELECT root_id, child_count FROM comment_threads WHERE content_pk = ? AND root_id IN (${placeholders})`
          )
            .bind(input.contentPk, ...chunk)
            .all<{ root_id: string; child_count: number }>(),
          env.DB.prepare(`
            SELECT id AS root_id, child_count FROM comments
            WHERE content_pk = ? AND parent_comment_id IS NULL AND child_count > 0 AND id IN (${placeholders})
          `).bind(input.contentPk, ...chunk).all<{ root_id: string; child_count: number }>(),
          env.DB.prepare(`
            SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
                   img_url, time_text, location, likes, is_author, is_deleted
            FROM comments
            WHERE content_pk = ? AND parent_comment_id IN (${placeholders})
            ORDER BY first_seen_at ASC
          `).bind(input.contentPk, ...chunk).all<ChildSelectRow>()
        ]);
        for (const r of mainThreadsRes.results ?? []) {
          if (!r.root_id) continue;
          mainLegacyRootIds.add(r.root_id);
          const count = Number(r.child_count ?? 0) || 0;
          if (count > 0) {
            mainLegacyThreadChildCountByRoot.set(
              r.root_id,
              Math.max(mainLegacyThreadChildCountByRoot.get(r.root_id) ?? 0, count)
            );
          }
        }
        for (const r of mainRootsRes.results ?? []) {
          if (!r.root_id) continue;
          mainLegacyRootIds.add(r.root_id);
          const count = Number(r.child_count ?? 0) || 0;
          if (count > 0) {
            mainLegacyThreadChildCountByRoot.set(
              r.root_id,
              Math.max(mainLegacyThreadChildCountByRoot.get(r.root_id) ?? 0, count)
            );
          }
        }
        for (const row of mainChildrenRes.results ?? []) {
          const parentId = row.parent_comment_id;
          if (!parentId) continue;
          mainLegacyRootIds.add(parentId);
          const child = mapStoredChildRow(row);
          const list = mainLegacyChildrenByRoot.get(parentId);
          if (list) list.push(child);
          else mainLegacyChildrenByRoot.set(parentId, [child]);
        }
      }
    } catch {
      mainLegacyQueryFailed = true;
    }
  }
  if (zeroReplyCompleteCandidateIds.length > 0) {
    try {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
      for (let i = 0; i < zeroReplyCompleteCandidateIds.length; i += maxIdsPerChunk) {
        const chunk = zeroReplyCompleteCandidateIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        const remoteLegacyRes = await executeRemoteSqlBatch(target, [{
          sql: `SELECT root_id FROM child_comment_blobs WHERE content_pk = ? AND root_id IN (${placeholders})`,
          params: [input.contentPk, ...chunk]
        }]);
        for (const row of remoteLegacyRes[0]?.rows ?? []) {
          const rid = row.root_id == null ? "" : String(row.root_id);
          if (rid) remoteLegacyRootIds.add(rid);
        }
      }
    } catch {
      remoteLegacyQueryFailed = true;
    }
  }

  // 仅对「确有主库历史记录且需要落盘」的迁移过渡根批量并发读取主 R2，控制子请求数并防止串行拖慢
  const mainR2StoredByRoot = new Map<string, StoredChildThread>();
  if (!mainLegacyQueryFailed && mainLegacyRootIds.size > 0) {
    const mainR2ReadIds: string[] = [];
    for (const { root, children } of prepared) {
      if (!mainLegacyRootIds.has(root.id)) continue;
      const existingThread = existingThreads.get(root.id);
      if (existingThread && existingThread.is_complete === 1) continue;
      const hasChildren = children.length > 0;
      const childCount = Math.max(root.childCount, children.length);
      const isChildrenClosed = Boolean(root.isChildrenClosed);
      if (!input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete) {
        const emptyIncomingHash = await sha256(JSON.stringify({ children: [], childCount: 0, complete: true }));
        if (
          existingThread &&
          existingThread.incoming_hash === emptyIncomingHash &&
          existingThread.is_complete === 1 &&
          existingThread.thread_hash !== ""
        ) {
          continue;
        }
        mainR2ReadIds.push(root.id);
        continue;
      }
      if (!hasChildren) continue;
      const incomingHash = await sha256(JSON.stringify({
        children,
        childCount,
        complete: root.isChildrenComplete,
        ...(isChildrenClosed ? { closed: true } : {})
      }));
      if (
        existingThread &&
        existingThread.incoming_hash === incomingHash &&
        existingThread.child_count >= childCount &&
        (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
        existingThread.thread_hash !== ""
      ) {
        continue;
      }
      mainR2ReadIds.push(root.id);
    }
    const MAIN_R2_READ_CONCURRENCY = 6;
    for (let i = 0; i < mainR2ReadIds.length; i += MAIN_R2_READ_CONCURRENCY) {
      const batch = mainR2ReadIds.slice(i, i + MAIN_R2_READ_CONCURRENCY);
      const results = await Promise.all(
        batch.map(id => readStoredChildThread(env.BUCKET, id, { bypassCache: true }))
      );
      batch.forEach((id, idx) => {
        mainR2StoredByRoot.set(id, results[idx]);
      });
    }
  }

  // 合并所需的旧 JSON：按 <= 90 参数分块一次 IN 批量读回（大幅压低 cloudflare_d1 子请求数）
  const childStatements: RemoteSqlStatement[] = [];
  const blobUpsertRows: unknown[][] = [];
  const threadUpsertRows: unknown[][] = [];
  const threadCountOnlyKeepRows: unknown[][] = [];
  const threadCountOnlyClosedRows: unknown[][] = [];
  const mergeRootIds = prepared
    .filter(({ root, children }) => {
      const hasChildren = children.length > 0;
      const childCount = Math.max(root.childCount, children.length);
      const isZeroReplyComplete = !input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete;
      if (isZeroReplyComplete) {
        return (
          existingThreads.has(root.id) ||
          Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
          remoteLegacyRootIds.has(root.id) ||
          remoteLegacyChildrenByRoot.has(root.id)
        );
      }
      if (!hasChildren) return false;
      return (
        !root.isChildrenComplete ||
        existingThreads.has(root.id) ||
        Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
        remoteLegacyChildrenByRoot.has(root.id)
      );
    })
    .map(item => item.root.id);
  const storedBlobByRoot = new Map<string, string | null>();
  if (mergeRootIds.length > 0) {
    if (isSqliteRemote) {
      for (let i = 0; i < mergeRootIds.length; i += D1_MAX_SQL_PARAMS) {
        const chunk = mergeRootIds.slice(i, i + D1_MAX_SQL_PARAMS);
        const placeholders = chunk.map(() => "?").join(", ");
        const readRes = await executeRemoteSqlBatch(target, [{
          sql: `SELECT root_id, payload_json FROM child_comment_blobs WHERE root_id IN (${placeholders})`,
          params: chunk
        }]).catch(() => null);
        if (!readRes) {
          for (const rootId of chunk) storedBlobByRoot.set(rootId, null);
          continue;
        }
        const byRoot = new Map<string, string>();
        for (const row of readRes[0]?.rows ?? []) {
          const rid = row.root_id == null ? "" : String(row.root_id);
          if (rid && typeof row.payload_json === "string") {
            byRoot.set(rid, row.payload_json);
          }
        }
        for (const rootId of chunk) {
          storedBlobByRoot.set(rootId, byRoot.get(rootId) ?? "");
        }
      }
    } else {
      const readResults = await executeRemoteSqlBatch(
        target,
        mergeRootIds.map(rootId => ({
          sql: `SELECT payload_json FROM child_comment_blobs WHERE root_id = ?`,
          params: [rootId]
        }))
      ).catch(() => null);
      mergeRootIds.forEach((rootId, index) => {
        if (!readResults) {
          storedBlobByRoot.set(rootId, null);
          return;
        }
        const raw = readResults[index]?.rows[0]?.payload_json;
        storedBlobByRoot.set(rootId, typeof raw === "string" ? raw : "");
      });
    }
  }

  // 0 活回复归档/迁移失败：不写空快照，但必须留下待重试线程索引行（is_complete=0, incoming_hash=""），
  // 供 listRootComments 的 needs_thread_retry 与爬虫重抓消费；child_count 保留既有历史水位。
  const pushZeroReplyArchiveRetryRow = (
    rootId: string,
    existingThread: ExistingThreadRow | undefined
  ): void => {
    const existingRootChildCount = Number(existingMap.get(rootId)?.child_count ?? 0);
    const mainLegacyList = mainLegacyChildrenByRoot.get(rootId) ?? [];
    const remoteLegacyList = remoteLegacyChildrenByRoot.get(rootId) ?? [];
    const fallbackHash = existingThread?.thread_hash ?? "";
    const retryChildCount = Math.max(
      existingThread?.child_count ?? 0,
      existingRootChildCount,
      mainLegacyThreadChildCountByRoot.get(rootId) ?? 0,
      mainLegacyList.length,
      remoteLegacyList.length
    );
    // 同一条子评论可能同时存在于主库与外部库（迁移/双写过渡期）：按 id 合并去重，
    // 外部库版本覆盖主库版本，保证 retryPreviewJson 里每个子评论 ID 只出现一次。
    // 两份都是历史数据，必须原样保留 isDeleted，不能走会清除删除标记的现网合并逻辑。
    const legacyPreviewList = mergeStoredChildrenLists(mainLegacyList, remoteLegacyList);
    const retryPreviewJson = existingThread
      ? (existingThread.preview_json ?? "[]")
      : (legacyPreviewList.length > 0 ? JSON.stringify(buildPreviewReplies(legacyPreviewList)) : "[]");
    if (
      existingThread &&
      existingThread.is_complete === 0 &&
      existingThread.incoming_hash === "" &&
      existingThread.thread_hash === fallbackHash &&
      existingThread.child_count === retryChildCount &&
      (existingThread.preview_json ?? "[]") === retryPreviewJson
    ) {
      return;
    }
    threadUpsertRows.push([
      rootId,
      input.contentPk,
      childCommentsKey(rootId),
      retryChildCount,
      0,
      fallbackHash,
      "",
      retryPreviewJson,
      now
    ]);
  };

  for (const { root, children } of prepared) {
    const hasChildren = children.length > 0;
    const childCount = Math.max(root.childCount, children.length);
    const existingThread = existingThreads.get(root.id);
    const isChildrenClosed = Boolean(root.isChildrenClosed);

    // 单个根的楼中楼在原站被删光：仅当远端或主库存在历史线程/子评论记录时才捞回旧回复并标 isDeleted=true 永久归档，
    // 全新 0 回复根跳过写入；命中快路径时 0 写入。
    if (!input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete) {
      const emptyIncomingHash = await sha256(JSON.stringify({ children: [], childCount: 0, complete: true }));
      if (
        existingThread &&
        existingThread.incoming_hash === emptyIncomingHash &&
        existingThread.is_complete === 1 &&
        existingThread.thread_hash !== ""
      ) {
        // 已确认收敛（0 回复 + complete 权威归档）：非活跃库若有更晚失败记录，后面按需刷新 synced_at。
        confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
        continue;
      }

      const hadRemoteThreadData = Boolean(existingThread);
      const existingRootChildCount = Number(existingMap.get(root.id)?.child_count ?? 0);
      const hadMainLegacyData = mainLegacyQueryFailed || mainLegacyRootIds.has(root.id);
      const hadRemoteLegacyData =
        remoteLegacyQueryFailed ||
        remoteLegacyRootIds.has(root.id) ||
        remoteLegacyChildrenByRoot.has(root.id);
      if (!hadRemoteThreadData && existingRootChildCount === 0 && !hadMainLegacyData && !hadRemoteLegacyData) {
        continue;
      }

      const raw = storedBlobByRoot.get(root.id);
      if (mainLegacyQueryFailed || remoteLegacyQueryFailed || raw === null || remoteLegacyReadFailed) {
        pushZeroReplyArchiveRetryRow(root.id, existingThread);
        continue;
      }

      let prevChildren: ChildCommentRecord[] = [];
      let parsedBlobInvalid = false;
      let parsedBlobComplete = false;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown } | null;
          if (!parsed || !Array.isArray(parsed.children)) {
            parsedBlobInvalid = true;
          } else {
            parsedBlobComplete = parsed.complete === true;
            prevChildren = parsed.children.filter(
              (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
            );
            if (!parsedBlobComplete) {
              prevChildren = mergeStoredChildrenLists(remoteLegacyChildrenByRoot.get(root.id) ?? [], prevChildren);
            }
          }
        } catch {
          parsedBlobInvalid = true;
        }
      } else {
        prevChildren = mergeStoredChildrenLists(remoteLegacyChildrenByRoot.get(root.id) ?? []);
      }

      if (parsedBlobInvalid) {
        pushZeroReplyArchiveRetryRow(root.id, existingThread);
        continue;
      }

      // 迁移前主库有历史线程/子评论而外部库尚无完整快照：从主 R2 与主 D1 捞回并合并后再标已删归档
      const mainLegacyList = mainLegacyChildrenByRoot.get(root.id) ?? [];
      const needsMainHistory = (!existingThread || existingThread.is_complete !== 1 || !parsedBlobComplete) && hadMainLegacyData;
      if (needsMainHistory) {
        const mainStored = mainR2StoredByRoot.get(root.id)
          ?? await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
        if (mainStored.status === "error") {
          console.warn(`[comments] skip offload archive empty for ${root.id}: main R2 object unreadable`);
          pushZeroReplyArchiveRetryRow(root.id, existingThread);
          continue;
        }
        const mainHistoryChildren =
          mainStored.status === "ok"
            ? (!mainStored.complete ? mergeStoredChildrenLists(mainLegacyList, mainStored.children) : mainStored.children)
            : mainLegacyList;
        prevChildren = mergeStoredChildrenLists(mainHistoryChildren, prevChildren);
      }

      const archivedChildren = archiveMergeChildren(prevChildren, [], true);
      if (archivedChildren.length === 0 && !existingThread && !hadMainLegacyData && existingRootChildCount === 0) {
        continue;
      }
      const archivedThreadHash = await sha256(JSON.stringify({ children: archivedChildren, complete: true }));
      const archivedCount = Math.max(
        archivedChildren.length,
        existingThread?.child_count ?? 0,
        existingRootChildCount,
        mainLegacyThreadChildCountByRoot.get(root.id) ?? 0
      );
      const previewJson = JSON.stringify(buildPreviewReplies(archivedChildren));
      blobUpsertRows.push([
        root.id,
        input.contentPk,
        JSON.stringify({ children: archivedChildren, complete: true, updatedAt: now }),
        1,
        now
      ]);
      threadUpsertRows.push([
        root.id,
        input.contentPk,
        childCommentsKey(root.id),
        archivedCount,
        1,
        archivedThreadHash,
        emptyIncomingHash,
        previewJson,
        now
      ]);
      continue;
    }

    if (!hasChildren && childCount === 0) continue;
    const incomingHash = await sha256(JSON.stringify({
      children,
      childCount,
      complete: root.isChildrenComplete,
      ...(isChildrenClosed ? { closed: true } : {})
    }));

    // 完全重复的同步：0 次外部库写入（与主库快路径一致的判定条件）
    if (
      existingThread &&
      existingThread.incoming_hash === incomingHash &&
      existingThread.child_count >= childCount &&
      (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
      (!hasChildren || existingThread.thread_hash !== "")
    ) {
      // 只有本次确实抓全/闭评且外部库已是完整态才算确认收敛；hot/partial 不刷新。
      if (
        !remoteLegacyReadFailed &&
        ((root.isChildrenComplete && existingThread.is_complete === 1) ||
          (isChildrenClosed && existingThread.is_complete === 2))
      ) {
        confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
      }
      continue;
    }

    // 子评论尚未抓取（或页 0 遇闭评）：保留已有楼中楼 JSON/哈希/预览与归档计数；闭评置 2 冻结，否则保留原 is_complete
    if (!hasChildren) {
      const desiredComplete = isChildrenClosed ? 2 : (existingThread?.is_complete ?? 0);
      const effectiveChildCount = Math.max(childCount, existingThread?.child_count ?? 0);
      if (
        existingThread &&
        existingThread.child_count === effectiveChildCount &&
        existingThread.is_complete === desiredComplete
      ) {
        // 闭评冻结态（is_complete=2）本身就是权威收敛证据；非闭评的「未抓全跳过」不刷新。
        if (isChildrenClosed && existingThread.is_complete === 2) {
          confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
        }
        continue;
      }
      const rowParams = [
        root.id,
        input.contentPk,
        childCommentsKey(root.id),
        effectiveChildCount,
        desiredComplete,
        existingThread?.thread_hash ?? "",
        existingThread?.incoming_hash ?? "",
        existingThread?.preview_json ?? "[]",
        now
      ];
      if (isChildrenClosed) {
        threadCountOnlyClosedRows.push(rowParams);
      } else {
        threadCountOnlyKeepRows.push(rowParams);
      }
      continue;
    }

    const key = childCommentsKey(root.id);
    const remoteLegacyList = remoteLegacyChildrenByRoot.get(root.id) ?? [];
    const mainLegacyList = mainLegacyChildrenByRoot.get(root.id) ?? [];
    const isTransitionRoot = !existingThread || existingThread.is_complete !== 1;
    let readFailed: boolean = remoteLegacyReadFailed || (isTransitionRoot && mainLegacyQueryFailed);

    let mainHistoryChildren: ChildCommentRecord[] = [];
    if (isTransitionRoot && !mainLegacyQueryFailed && mainLegacyRootIds.has(root.id)) {
      const mainStored = mainR2StoredByRoot.get(root.id)
        ?? await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
      if (mainStored.status === "error") {
        readFailed = true;
      } else if (mainStored.status === "ok") {
        mainHistoryChildren = !mainStored.complete
          ? mergeStoredChildrenLists(mainLegacyList, mainStored.children)
          : mainStored.children;
      } else {
        mainHistoryChildren = mainLegacyList;
      }
    }

    let remoteHistoryChildren: ChildCommentRecord[] = remoteLegacyList;
    const hadRemoteMergeCandidate =
      !root.isChildrenComplete ||
      Boolean(existingThread) ||
      Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
      remoteLegacyList.length > 0;
    if (hadRemoteMergeCandidate) {
      const raw = storedBlobByRoot.get(root.id);
      if (raw === null || remoteLegacyReadFailed) {
        readFailed = true;
      } else if (raw) {
        try {
          const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown } | null;
          if (!parsed || !Array.isArray(parsed.children)) {
            readFailed = true;
          } else {
            const existingChildren = parsed.children.filter(
              (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
            );
            remoteHistoryChildren =
              parsed.complete !== true
                ? mergeStoredChildrenLists(remoteLegacyList, existingChildren)
                : existingChildren;
          }
        } catch {
          readFailed = true;
        }
      }
    }

    const combinedBaseChildren = mergeStoredChildrenLists(mainHistoryChildren, remoteHistoryChildren);
    const childrenToStore = archiveMergeChildren(combinedBaseChildren, children, root.isChildrenComplete);

    const complete = root.isChildrenComplete;
    const effectiveChildCount = !readFailed
      ? Math.max(
          childCount,
          childrenToStore.length,
          existingThread?.child_count ?? 0,
          mainLegacyThreadChildCountByRoot.get(root.id) ?? 0
        )
      : Math.max(childCount, existingThread?.child_count ?? 0, mainLegacyThreadChildCountByRoot.get(root.id) ?? 0);
    const previewJson = JSON.stringify(buildPreviewReplies(childrenToStore));
    const nextThreadHash = await sha256(JSON.stringify({ children: childrenToStore, complete }));
    const targetIsComplete = complete
      ? 1
      : (isChildrenClosed || existingThread?.is_complete === 2)
        ? 2
        : 0;

    let isComplete: number;
    let storedThreadHash: string;
    let storedIncomingHash = incomingHash;
    if (readFailed) {
      console.warn(`[comments] 跳过外部库楼中楼写入 (${root.id}): 旧 JSON 不可读`);
      isComplete = complete ? 0 : (existingThread?.is_complete === 2 ? 2 : 0);
      storedThreadHash = existingThread?.thread_hash ?? "";
      storedIncomingHash = "";
    } else if (
      existingThread &&
      existingThread.thread_hash === nextThreadHash &&
      (complete ? existingThread.is_complete === 1 : existingThread.is_complete !== 1)
    ) {
      isComplete = targetIsComplete;
      storedThreadHash = nextThreadHash;
    } else {
      blobUpsertRows.push([
        root.id,
        input.contentPk,
        JSON.stringify({ children: childrenToStore, complete, updatedAt: now }),
        complete ? 1 : 0,
        now
      ]);
      isComplete = targetIsComplete;
      storedThreadHash = nextThreadHash;
    }

    if (
      existingThread &&
      existingThread.incoming_hash === storedIncomingHash &&
      existingThread.child_count === effectiveChildCount &&
      existingThread.preview_json === previewJson &&
      existingThread.is_complete === isComplete &&
      existingThread.thread_hash === storedThreadHash
    ) {
      // 写后字段一致说明本轮没有写入；若本次确实抓全/闭评且外部库已有完整态，按需补 synced_at。
      if (
        !readFailed &&
        ((root.isChildrenComplete && existingThread.is_complete === 1) ||
          (isChildrenClosed && existingThread.is_complete === 2))
      ) {
        confirmedFastPathRoots.set(root.id, existingThread.synced_at ?? null);
      }
      continue;
    }

    threadUpsertRows.push([
      root.id,
      input.contentPk,
      key,
      effectiveChildCount,
      isComplete,
      storedThreadHash,
      storedIncomingHash,
      previewJson,
      now
    ]);
  }

  // 「已确认收敛却命中快路径」时按需探测非活跃库（主 D1 + 其他可读外部库）：
  // 只有对方存在更晚的未完成活根，才追加一条轻量 synced_at / last_seen_at 刷新；
  // 任何非活跃库查询异常都在探测内部吞掉，绝不影响当前写入；无匹配时保持 0 外部库写入。
  if (confirmedFastPathRoots.size > 0 || (!input.partial && alreadyDeletedRoots.length > 0)) {
    const otherReadableTargets = (await listReadableCommentOffloadTargets(env.BUCKET).catch(() => []))
      .filter(t => t.id !== target.id);
    const candidateIds = Array.from(new Set([
      ...confirmedFastPathRoots.keys(),
      ...alreadyDeletedRoots.map(row => row.id)
    ]));
    const inactiveIncomplete = await probeInactiveIncompleteTimestamps({
      contentPk: input.contentPk,
      ids: candidateIds,
      mainDatabase: env.DB,
      remoteTargets: otherReadableTargets,
      probeTimeoutMs: env.inactiveProbeTimeoutMs
    });
    if (inactiveIncomplete.size > 0) {
      const plan = planInactiveIncompleteRefreshes({
        now,
        confirmedFastPathRoots,
        alreadyDeletedRoots,
        inactiveIncomplete
      });
      for (const chunk of chunkIdsForUpdate(plan.threadRootIds)) {
        const placeholders = chunk.map(() => "?").join(", ");
        childStatements.push({
          sql: `UPDATE comment_threads SET synced_at = ? WHERE root_id IN (${placeholders})`,
          params: [plan.threadBumpIso, ...chunk]
        });
      }
      for (const chunk of chunkIdsForUpdate(plan.deletedRootIds)) {
        const placeholders = chunk.map(() => "?").join(", ");
        childStatements.push({
          sql: `UPDATE comments SET last_seen_at = ? WHERE id IN (${placeholders})`,
          params: [plan.deletedBumpIso, ...chunk]
        });
      }
    }
  }

  if (isSqliteRemote) {
    appendChunkedMultiRowSql(
      childStatements,
      blobUpsertRows,
      placeholders => `
        INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
        VALUES ${placeholders}
      `
    );
    appendChunkedMultiRowSql(
      childStatements,
      threadUpsertRows,
      placeholders => `
        INSERT INTO comment_threads (
          root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
        ) VALUES ${placeholders}
        ON CONFLICT(root_id) DO UPDATE SET
          content_pk = excluded.content_pk,
          r2_key = excluded.r2_key,
          child_count = excluded.child_count,
          is_complete = excluded.is_complete,
          thread_hash = excluded.thread_hash,
          incoming_hash = excluded.incoming_hash,
          preview_json = excluded.preview_json,
          synced_at = excluded.synced_at
      `
    );
    appendChunkedMultiRowSql(
      childStatements,
      threadCountOnlyKeepRows,
      placeholders => `
        INSERT INTO comment_threads (
          root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
        ) VALUES ${placeholders}
        ON CONFLICT(root_id) DO UPDATE SET
          content_pk = excluded.content_pk,
          r2_key = excluded.r2_key,
          child_count = excluded.child_count,
          synced_at = excluded.synced_at
      `
    );
    appendChunkedMultiRowSql(
      childStatements,
      threadCountOnlyClosedRows,
      placeholders => `
        INSERT INTO comment_threads (
          root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
        ) VALUES ${placeholders}
        ON CONFLICT(root_id) DO UPDATE SET
          content_pk = excluded.content_pk,
          r2_key = excluded.r2_key,
          child_count = excluded.child_count,
          is_complete = excluded.is_complete,
          synced_at = excluded.synced_at
      `
    );
  } else {
    for (const row of blobUpsertRows) {
      childStatements.push({
        sql: `INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
              VALUES (?, ?, ?, ?, ?)`,
        params: row
      });
    }
    for (const row of threadUpsertRows) {
      childStatements.push({ sql: REMOTE_THREAD_UPSERT_SQL, params: row });
    }
    for (const row of threadCountOnlyKeepRows) {
      childStatements.push({ sql: REMOTE_THREAD_COUNT_ONLY_SQL, params: row });
    }
    for (const row of threadCountOnlyClosedRows) {
      childStatements.push({
        sql: `
          INSERT INTO comment_threads (
            root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(root_id) DO UPDATE SET
            content_pk = excluded.content_pk,
            r2_key = excluded.r2_key,
            child_count = excluded.child_count,
            is_complete = excluded.is_complete,
            synced_at = excluded.synced_at
        `,
        params: row
      });
    }
  }

  await flushRemoteStatements(target, childStatements);

  // 主 D1 写入 0 行、主 R2 PUT 0 次。
  // added/updated/deleted 回答的是「主 D1 写了几行」，这里必须是 0：
  // 爬虫的每日 D1 写入预算正是 (added+updated+deleted)*2 + threadUpserts，报 0 才不会误耗预算。
  // 本次真正写进外部库的条数放在 offloadedCounts 里，便于排查。
  return {
    added: 0,
    updated: 0,
    deleted: 0,
    r2Puts: 0,
    threadUpserts: 0,
    offloadedTo: target.name,
    offloadedCounts: { added, updated, deleted }
  };
}

/** 判断外部评论扩容库中是否已有指定内容的评论（存在即返回 true，避免 offload 时 prevCommentCount 误归零） */
export async function hasOffloadedComments(
  bucket: R2Bucket | undefined,
  contentPk: string
): Promise<boolean> {
  if (!bucket) return false;
  const targets = await listReadableCommentOffloadTargets(bucket).catch(() => []);
  for (const target of targets) {
    try {
      const result = await executeRemoteSql(
        target,
        `SELECT 1 AS has_any FROM comments WHERE content_pk = ? LIMIT 1`,
        [contentPk]
      );
      if (result.rows.length > 0) return true;
    } catch {
      // 单个外部库不可用时继续探测下一个目标
    }
  }
  return false;
}

/** 解析 DB / API 返回的时间戳；支持 ISO 与 SQLite `YYYY-MM-DD HH:MM:SS`，空值或非法值返回 null */
function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let text = String(value).trim();
  if (!text) return null;
  text = text.replace(" ", "T");
  // SQLite 的 datetime('now') 不带时区，按 UTC 解释；带 Z/偏移的 ISO 原样解析
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) text = `${text}Z`;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/** 多个时间戳中取最新值；全部缺失/非法时返回 null */
function maxTimestampMs(...values: unknown[]): number | null {
  let latest: number | null = null;
  for (const value of values) {
    const ms = parseTimestampMs(value);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

interface IncompleteRootRow {
  id?: string | null;
  root_last_seen_at?: string | null;
  thread_synced_at?: string | null;
  latest_child_seen_at?: string | null;
}

interface SettledRootRow {
  id?: string | null;
  is_deleted?: number | null;
  deleted_at?: string | null;
  root_last_seen_at?: string | null;
  is_complete?: number | null;
  thread_synced_at?: string | null;
}

/**
 * 判断某篇内容是否还有「需要重试归档」的存活根评论。
 *
 * 根评论列表按热度只取前 50 条（D1 绑定参数上限），第 50 根之后失败归档的线程
 * 不会出现在任何一页里；爬虫仅凭当前页逐行状态会永久漏掉它们。这里用单条
 * `SELECT 1 ... LIMIT 1` 在当前实际写入库探测，不拉整表、不占绑定参数、
 * 不会因 join 放大重复计数。
 *
 * 启用外部分流后，任意外部库里可能残留历史副本，且 `resolveActiveOffloadTarget`
 * 会随 storageRole / overflowThresholdRows / 主库评论行数变化。因此：
 * - 先确定「当前实际写入库」（主 D1 或某个外部库）。实际写入库有未完成活根，
 *   必须触发重试，非活跃库的旧副本无权屏蔽它；
 * - 非活跃库里的待重试根，只有实际写入库存在「明确收敛证据」（软删根或
 *   is_complete IN (1, 2) 的线程索引）且收敛时间不早于待重试副本时才算收敛。
 *   远端只有裸根行（partial 写入后线程/blob 尚未落盘）不算收敛。
 */
/** 活根探测三态结果：incomplete 确定未完成；complete 确定收敛；unknown 探测异常/状态未知 */
export type IncompleteLiveRootProbeResult = "incomplete" | "complete" | "unknown";

/**
 * 探测指定内容是否存在未完成的活根评论（支持三态返回值）。
 *
 * 根评论列表按热度只取前 50 条（D1 绑定参数上限），第 50 根之后失败归档的线程
 * 不会出现在任何一页里；爬虫仅凭当前页逐行状态会永久漏掉它们。这里用单条
 * `SELECT 1 ... LIMIT 1` 在当前实际写入库探测，不拉整表、不占绑定参数、
 * 不会因 join 放大重复计数。
 *
 * 启用外部分流后，任意外部库里可能残留历史副本，且 `resolveActiveOffloadTarget`
 * 会随 storageRole / overflowThresholdRows / 主库评论行数变化。因此：
 * - 先确定「当前实际写入库」（主 D1 或某个外部库）。实际写入库有未完成活根，
 *   必须触发重试，非活跃库的旧副本无权屏蔽它；
 * - 非活跃库里的待重试根，只有实际写入库存在「明确收敛证据」（软删根或
 *   is_complete IN (1, 2) 的线程索引）且收敛时间不早于待重试副本时才算收敛。
 *   远端只有裸根行（partial 写入后线程/blob 尚未落盘）不算收敛。
 */
export async function probeIncompleteLiveRoot(
  database: D1Database,
  contentPk: string,
  bucket?: any
): Promise<IncompleteLiveRootProbeResult> {
  const hasAnySql = `SELECT 1 AS has_any ${INCOMPLETE_LIVE_ROOT_WHERE_SQL} LIMIT 1`;
  const rootRowsSql = `
    SELECT
      c.id AS id,
      c.last_seen_at AS root_last_seen_at,
      t.synced_at AS thread_synced_at,
      (
        SELECT MAX(ch.last_seen_at)
        FROM comments ch
        WHERE ch.parent_comment_id = c.id AND ch.is_deleted = 0
      ) AS latest_child_seen_at
    ${INCOMPLETE_LIVE_ROOT_WHERE_SQL}
  `;

  // 配置读取走 db 代理，必须与入参 database 绑定同一 AsyncLocalStorage 上下文：
  // HTTP 路由里二者一致，直接单测调用时则可能尚未进入 run(database)。
  const withDatabaseContext = <T>(fn: () => Promise<T>): Promise<T> =>
    dbContext.getStore() === database ? fn() : dbContext.run(database, fn);

  // 外部库配置读取失败（双源全失败或单边失败）时目标列表可能残缺：
  // 既不能把残缺列表当成「没有外部库」直接走主 D1 单条探测，也不能凭它判定整篇已收敛，
  // 必须直接返回 unknown，由调用方回退逐行统计（绝不写出 has_incomplete_roots = false）。
  const discovery = bucket
    ? await withDatabaseContext(() => listReadableCommentOffloadTargetsWithStatus(bucket)).catch(() => ({
        targets: [] as ExternalStorageTarget[],
        failed: true,
        partialFailure: true
      }))
    : { targets: [] as ExternalStorageTarget[], failed: false, partialFailure: false };
  if (discovery.failed || discovery.partialFailure) return "unknown";
  const offloadTargets = discovery.targets;

  // 未启用外部扩容库：保持原有单条探测，零额外开销。
  if (offloadTargets.length === 0) {
    try {
      const row = await database.prepare(hasAnySql).bind(contentPk).first<{ has_any?: number }>();
      return row ? "incomplete" : "complete";
    } catch (err) {
      console.warn("[comments] hasIncompleteLiveRoot main probe failed:", err);
      return "unknown";
    }
  }

  const activeOffloadTarget = bucket
    ? await withDatabaseContext(() => resolveActiveOffloadTarget(bucket, "comments")).catch(() => null)
    : null;

  /** 汇总未完成活根；同一根出现在多个非活跃库时取最新状态，任一库时间未知则保持 null */
  const mergeIncompleteRows = mergeIncompleteRootTimestamps;

  /** 只剔除实际写入库里有明确收敛证据、且不旧于待重试副本的根 */
  const applySettledRows = (rows: SettledRootRow[], unresolved: Map<string, number | null>) => {
    for (const row of rows) {
      const id = row.id == null ? "" : String(row.id);
      if (!id || !unresolved.has(id)) continue;
      const isDeleted = Number(row.is_deleted ?? 0) === 1;
      const isComplete = Number(row.is_complete ?? 0);
      const settledTs = isDeleted
        ? maxTimestampMs(row.deleted_at, row.root_last_seen_at)
        : isComplete === 1 || isComplete === 2
          ? parseTimestampMs(row.thread_synced_at)
          : null;
      if (settledTs === null) continue;
      const incompleteTs = unresolved.get(id) ?? null;
      if (incompleteTs === null || settledTs >= incompleteTs) unresolved.delete(id);
    }
  };

  /** 收敛查询：只有软删根或已完成线程索引才算收敛，裸根行不参与判定 */
  const buildSettledQuery = (ids: string[]) => {
    const useIdFilter = ids.length > 0 && ids.length <= D1_MAX_SQL_PARAMS - 1;
    return {
      sql: `
        SELECT
          c.id AS id,
          c.is_deleted AS is_deleted,
          c.deleted_at AS deleted_at,
          c.last_seen_at AS root_last_seen_at,
          t.is_complete AS is_complete,
          t.synced_at AS thread_synced_at
        FROM comments c
        LEFT JOIN comment_threads t ON t.root_id = c.id
        WHERE c.content_pk = ?
          AND c.parent_comment_id IS NULL
          AND (
            c.is_deleted = 1
            OR (t.root_id IS NOT NULL AND t.is_complete IN (1, 2))
          )
          ${useIdFilter ? `AND c.id IN (${ids.map(() => "?").join(", ")})` : ""}
      `,
      params: useIdFilter ? [contentPk, ...ids] : [contentPk]
    };
  };

  const warnProbeFailure = (target: ExternalStorageTarget, err: unknown) => {
    console.warn(`[comments] hasIncompleteLiveRoot probe failed (${target.name || target.id}):`, err);
  };

  // 分支 A：当前实际写入库是主 D1（例如所有外部库都是未达阈值的 overflow）。
  if (!activeOffloadTarget) {
    // A1) 主 D1 自己还有未完成活根：立即触发重试，非活跃外部库的旧副本无权屏蔽。
    try {
      const row = await database.prepare(hasAnySql).bind(contentPk).first<{ has_any?: number }>();
      if (row) return "incomplete";
    } catch (err) {
      console.warn("[comments] hasIncompleteLiveRoot main probe failed:", err);
      return "unknown";
    }

    // A2) 再看非活跃外部库残留的未完成活根。
    // 并发 + 短超时：闲置外库挂起时总等待封顶为单次超时，绝不能拖死读探测。
    const unresolved = new Map<string, number | null>();
    let inactiveRemoteFailed = false;
    const inactiveSettled = await Promise.allSettled(
      offloadTargets.map(target =>
        executeRemoteSql(target, rootRowsSql, [contentPk], { timeoutMs: INACTIVE_REMOTE_PROBE_TIMEOUT_MS })
      )
    );
    inactiveSettled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") {
        mergeIncompleteRows(outcome.value.rows as IncompleteRootRow[], unresolved);
      } else {
        inactiveRemoteFailed = true;
        warnProbeFailure(offloadTargets[index], outcome.reason);
      }
    });
    if (unresolved.size === 0) return inactiveRemoteFailed ? "unknown" : "complete";

    // A3) 只允许主 D1 的收敛证据剔除旧副本；收敛查询失败时保守触发重试。
    const { sql, params } = buildSettledQuery(Array.from(unresolved.keys()));
    try {
      const { results } = await database.prepare(sql).bind(...params).all<SettledRootRow>();
      applySettledRows(results ?? [], unresolved);
    } catch (err) {
      console.warn("[comments] hasIncompleteLiveRoot main convergence probe failed:", err);
      return "incomplete";
    }
    return unresolved.size > 0 ? "incomplete" : inactiveRemoteFailed ? "unknown" : "complete";
  }

  // 分支 B：当前实际写入库是某个外部库。
  // B1) 实际写入库存在未完成活根或探测不可达：立即触发重试。
  try {
    const result = await executeRemoteSql(activeOffloadTarget, hasAnySql, [contentPk]);
    if (result.rows.length > 0) return "incomplete";
  } catch (err) {
    warnProbeFailure(activeOffloadTarget, err);
    return "incomplete";
  }

  // B2) 收集所有非活跃库（主 D1 + 其余外部库）的未完成活根。
  const unresolved = new Map<string, number | null>();
  let mainProbeFailed = false;
  let inactiveRemoteFailed = false;
  try {
    const { results } = await database.prepare(rootRowsSql).bind(contentPk).all<IncompleteRootRow>();
    mergeIncompleteRows(results ?? [], unresolved);
  } catch (err) {
    mainProbeFailed = true;
    console.warn("[comments] hasIncompleteLiveRoot main probe failed:", err);
  }
  const inactiveTargets = offloadTargets.filter(target => target.id !== activeOffloadTarget.id);
  // 并发 + 短超时：单个闲置外库挂起只跳过该库，绝不让整个读探测等到 N × 超时。
  const inactiveSettled = await Promise.allSettled(
    inactiveTargets.map(target =>
      executeRemoteSql(target, rootRowsSql, [contentPk], { timeoutMs: INACTIVE_REMOTE_PROBE_TIMEOUT_MS })
    )
  );
  inactiveSettled.forEach((outcome, index) => {
    if (outcome.status === "fulfilled") {
      mergeIncompleteRows(outcome.value.rows as IncompleteRootRow[], unresolved);
    } else {
      inactiveRemoteFailed = true;
      warnProbeFailure(inactiveTargets[index], outcome.reason);
    }
  });
  if (unresolved.size === 0) return (mainProbeFailed || inactiveRemoteFailed) ? "unknown" : "complete";

  // B3) 仅用实际写入库的收敛证据剔除；失败时同样保守触发重试。
  const { sql, params } = buildSettledQuery(Array.from(unresolved.keys()));
  try {
    const result = await executeRemoteSql(activeOffloadTarget, sql, params);
    applySettledRows(result.rows as SettledRootRow[], unresolved);
  } catch (err) {
    console.warn(
      `[comments] hasIncompleteLiveRoot convergence probe failed (${activeOffloadTarget.name || activeOffloadTarget.id}):`,
      err
    );
    return "incomplete";
  }
  return unresolved.size > 0 ? "incomplete" : (mainProbeFailed || inactiveRemoteFailed) ? "unknown" : "complete";
}

/**
 * 保持原有签名与布尔语义向后兼容的活根检查函数。
 * 内部复用 probeIncompleteLiveRoot，仅当明确返回 incomplete 时为 true。
 */
export async function hasIncompleteLiveRoot(
  database: D1Database,
  contentPk: string,
  bucket?: any
): Promise<boolean> {
  const result = await probeIncompleteLiveRoot(database, contentPk, bucket);
  return result === "incomplete";
}

/**
 * 按需读取某个根评论下的全部子评论。
 *
 * 读取顺序：
 * 1. 若配置了可读的外部扩容库（offloadTargets）：优先读外部库 child_comment_blobs（含 complete=true 权威快照），
 *    blob 缺失时再查外部库 comments 子评论行，避免迁移前主 R2 的旧快照永久遮蔽外部库新数据；
 * 2. 主 R2 childcomments/{rootId}.json（未启用外部库 / overflow 旧线程所在）；
 * 3. 主 D1 comments 的子评论行（迁移前 / 早期数据兜底，含已软删归档）。
 */
export async function getChildComments(
  bucket: R2Bucket | undefined,
  rootId: string,
  database?: D1Database,
  opts?: { cacheOrigin?: string }
): Promise<ChildCommentRecord[]> {
  // 保持原有签名与返回类型，兼容所有既有调用方与测试
  return (await getChildCommentsDetailed(bucket, rootId, database, opts)).data;
}

/**
 * 与 getChildComments 同源，但额外返回 degraded：
 * R2/外部库读取失败、仅靠主 D1 历史行兜底时为 true，调用方据此禁止把结果写进边缘缓存。
 */
export async function getChildCommentsDetailed(
  bucket: R2Bucket | undefined,
  rootId: string,
  database?: D1Database,
  opts?: { cacheOrigin?: string }
): Promise<{ data: ChildCommentRecord[]; degraded: boolean }> {
  // R2 / 外部库读取失败（而非「确认没有」）必须与「空线程」区分：
  // 全部读取路径都失败且 D1 回退为空时返回可重试错误，避免前端把降级空结果缓存成已加载。
  let r2ReadFailed = false;
  if (bucket) {
    // 外部目标配置读取失败（单边/全部读失败）同样属于「读取失败」：否则会把空目标列表
    // 当成「没有外部库」，直接回退主 R2/D1 并把降级结果缓存成权威数据。
    // partialFailure 覆盖「只有 D1 失败但 R2 没有配置对象」这种单边源失败。
    const offloadRes = await listReadableCommentOffloadTargetsWithStatus(bucket).catch(() => ({
      targets: [] as ExternalStorageTarget[],
      failed: true,
      partialFailure: true
    }));
    if (offloadRes.failed || offloadRes.partialFailure) r2ReadFailed = true;
    const offloadTargets = offloadRes.targets;
    for (const target of offloadTargets) {
      const blob = await readRemoteChildBlob(target, rootId);
      // 外部库 complete=true 是权威快照：即使 children 为空也直接返回 []，绝不回退主 R2 / D1 复活未归档旧行。
      // 但「命中快照」不等于「读取全程健康」：配置源失败（offloadRes.failed / partialFailure）
      // 或前置外部库读取失败都已置 r2ReadFailed，此时返回的旧 blob 可能只是迁移前副本，
      // 必须与本函数其余出口一样透传 degraded，由路由下发 no-store 禁止写进边缘缓存。
      if (blob.status === "ok" && (blob.complete || blob.children.length > 0)) {
        return { data: blob.children, degraded: r2ReadFailed };
      }
      if (blob.status === "error") r2ReadFailed = true;
      // blob 缺失、读取失败或是不完整空快照时，回查外部库扁平子评论行兼容历史写入
      const rowRes = await readRemoteChildRows(target, rootId);
      // 外部库扁平行读取失败同样必须计入失败标记，否则「读失败 + 空结果」会被当成确认没有
      if (rowRes.status === "error") r2ReadFailed = true;
      // 故障后回退到的外部库旧扁平表同样不是权威快照，必须传出 degraded 禁缓存
      if (rowRes.children.length > 0) return { data: rowRes.children, degraded: r2ReadFailed };
    }

    let threadHash = "";
    if (database) {
      try {
        const row = await database.prepare(
          `SELECT thread_hash FROM comment_threads WHERE root_id = ?`
        ).bind(rootId).first<{ thread_hash?: string | null }>();
        threadHash = typeof row?.thread_hash === "string" ? row.thread_hash.trim() : "";
      } catch {
        threadHash = "";
      }
    }

    const stored = await readStoredChildThread(bucket, rootId, {
      threadHash: threadHash || undefined,
      cacheOrigin: opts?.cacheOrigin
    });
    if (stored.status === "ok" && (stored.complete || stored.children.length > 0)) {
      // 历史 R2 对象可能只有 img 没有 img_url：两个字段都补齐，前端读任一都能取到图
      return {
        data: stored.children.map(child => ({
          ...child,
          img_url: child.img_url || child.img || ""
        })),
        // 外部库读取失败后回退到的主 R2 迁移前旧快照同样必须标 degraded 禁缓存
        degraded: r2ReadFailed
      };
    }
    if (stored.status === "error") r2ReadFailed = true;
  }

  if (!database) {
    if (r2ReadFailed) throw new Error("child_comments_storage_unavailable");
    return { data: [], degraded: false };
  }

  const result = await database.prepare(`
    SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
           img_url, time_text, location, likes, is_author, is_deleted
    FROM comments
    WHERE parent_comment_id = ?
    ORDER BY first_seen_at ASC
  `).bind(rootId).all<{
    id: string;
    parent_comment_id: string;
    author_name: string | null;
    author_avatar: string | null;
    be_replied: string | null;
    content_md: string | null;
    img_url: string | null;
    time_text: string | null;
    location: string | null;
    likes: number;
    is_author: number;
    is_deleted: number;
  }>();

  const rows = result.results ?? [];
  // D1 有历史行：仅当上层 R2/外部库发生过读取失败（r2ReadFailed=true）才标 degraded 禁缓存；
  // 无故障的早期 D1 数据（R2 正常 missing）本身就是唯一完整权威数据，不应误标 degraded 造成无谓 no-store 与 D1 读放大
  if (rows.length > 0) return { data: rows.map(mapStoredChildRow), degraded: r2ReadFailed };
  // D1 回退为空且 R2/外部库读取失败：不能伪装成「确认没有子评论」
  if (r2ReadFailed) throw new Error("child_comments_storage_unavailable");
  return { data: [], degraded: false };
}

/** 外部库 child_comment_blobs.payload_json → StoredChildThread（与 R2 对象同构，保留 complete 权威标记） */
async function readRemoteChildBlob(
  target: ExternalStorageTarget,
  rootId: string
): Promise<StoredChildThread> {
  try {
    const result = await executeRemoteSql(
      target,
      `SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = ?`,
      [rootId]
    );
    if (!result.rows.length) return { status: "missing" };
    const raw = result.rows[0]?.payload_json;
    if (typeof raw !== "string" || !raw) return { status: "missing" };
    const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.children)) return { status: "error" };
    const complete = parsed.complete === true || Number(result.rows[0]?.complete ?? 0) === 1;
    const children = parsed.children
      .filter((c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string")
      .map(child => ({
        ...child,
        img_url: (child as any).img_url || (child as any).img || ""
      }));
    return { status: "ok", complete, children };
  } catch (err) {
    console.warn(`[comments] 外部扩容库读取楼中楼失败 (${target.name}):`, err);
    return { status: "error" };
  }
}

/** 外部库 comments 表里按 parent_comment_id 存的子评论行（含已软删归档） */
async function readRemoteChildRows(
  target: ExternalStorageTarget,
  rootId: string
): Promise<{ status: "ok" | "error"; children: ChildCommentRecord[] }> {
  try {
    const result = await executeRemoteSql(target, `
      SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
             img_url, time_text, location, likes, is_author, is_deleted
      FROM comments
      WHERE parent_comment_id = ?
      ORDER BY first_seen_at ASC
    `, [rootId]);
    return { status: "ok", children: result.rows.map(mapRemoteChildRow) };
  } catch (err) {
    console.warn(`[comments] 外部扩容库读取子评论行失败 (${target.name}):`, err);
    return { status: "error", children: [] };
  }
}

type ChildSelectRow = {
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
};

function mapStoredChildRow(row: ChildSelectRow): ChildCommentRecord {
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
function mapRemoteChildRow(row: Record<string, any>): ChildCommentRecord {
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

