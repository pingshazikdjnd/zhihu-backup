import { db, dbContext } from "../../db.js";
import {
  executeRemoteSql,
  listReadableCommentOffloadTargets,
  listReadableCommentOffloadTargetsWithStatus,
  resolveActiveOffloadTargets,
  type ExternalStorageTarget
} from "../external-storage/index.js";
import {
  CHILD_THREAD_CACHE_TTL_SECONDS,
  D1_MAX_SQL_PARAMS,
  INACTIVE_REMOTE_PROBE_TIMEOUT_MS,
  INCOMPLETE_LIVE_ROOT_WHERE_SQL,
  MAX_MULTI_SOURCE_MERGE_ROWS,
  MAX_ROOT_COMMENT_OFFSET,
  PREVIEW_CONTENT_LENGTH,
  PREVIEW_REPLY_LIMIT,
  buildPreviewReplies,
  clampInt,
  mapRemoteChildRow,
  mapStoredChildRow,
  maxTimestampMs,
  mergeIncompleteRootTimestamps,
  mergeStoredChildrenLists,
  parsePreviewJson,
  parseTimestampMs,
  readStoredChildThread,
  type ChildCommentRecord,
  type ChildSelectRow,
  type IncompleteRootRow,
  type PreviewReply,
  type RootCommentRow,
  type SettledRootRow,
  type StoredChildThread
} from "./shared.js";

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
 * is_top / likes 均定义为 INTEGER NOT NULL DEFAULT 0，使用 SQLite 行值比较
 * 可在主 D1（idx_comments_root_rank）与 Turso（idx_ext_comments_root_*）上直接命中 B-tree seek。
 */
const ROOT_KEYSET_PREDICATE_SQL = ` AND (c.is_top, c.likes, c.id) < (?, ?, ?)`;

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
        WHERE parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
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

/** 最新时间序比较器：纯数字知乎评论 ID 按位数+字典序降序（等同数值降序），纯数字 ID 优先于异常非数字 ID */
function compareLatestRootComments(a: RootCommentRow, b: RootCommentRow): number {
  const idA = String(a.id ?? "");
  const idB = String(b.id ?? "");
  const numA = /^\d+$/.test(idA);
  const numB = /^\d+$/.test(idB);
  if (numA !== numB) return numB ? 1 : -1;
  if (idA.length !== idB.length) return idB.length - idA.length;
  if (idB === idA) return 0;
  return idB > idA ? 1 : -1;
}

function buildMainLatestRootSql(liveOnly: boolean, includeStatusColumns = true): string {
  const liveFilter = liveOnly ? " AND c.is_deleted = 0" : "";
  const statusColsSql = includeStatusColumns ? " c.is_collapsed, c.is_reviewing," : "";
  const childCountSelectSql = liveOnly
    ? `CASE
         WHEN t.root_id IS NOT NULL THEN COALESCE(c.child_count, 0)
         ELSE COALESCE(NULLIF(c.child_count, 0), (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id AND ch.is_deleted = 0), 0)
       END`
    : `COALESCE(
         t.child_count,
         NULLIF(c.child_count, 0),
         (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id),
         0
       )`;
  return `
    SELECT c.id, c.content_pk, c.author_name, c.author_avatar, c.be_replied,
           c.content_md, c.img_url, c.time_text, c.location, c.likes,
           c.is_author, c.is_top, c.is_featured, c.is_deleted,${statusColsSql} c.comment_hash,
           c.first_seen_at, c.last_seen_at,
           ${childCountSelectSql} AS child_count,
           COALESCE(t.is_complete, 0) AS is_complete,
           t.preview_json AS preview_json,
           t.synced_at AS thread_synced_at,
           CASE WHEN t.root_id IS NOT NULL AND COALESCE(t.is_complete, 0) = 0 THEN 1 ELSE 0 END AS needs_thread_retry
    FROM comments c
    LEFT JOIN comment_threads t ON t.root_id = c.id
    WHERE c.content_pk = ? AND c.parent_comment_id IS NULL${liveFilter}
    ORDER BY (c.id NOT GLOB '*[^0-9]*') DESC, LENGTH(c.id) DESC, c.id DESC
    LIMIT ? OFFSET ?
  `;
}

export async function listRootCommentsPage(
  database: D1Database,
  contentPk: string,
  opts: { limit?: number; offset?: number; liveOnly?: boolean; cursor?: string; sort?: "hot" | "latest" } = {},
  bucket?: any
): Promise<{ data: RootCommentRow[]; hasMore: boolean; degraded?: boolean; nextCursor?: string }> {
  const limit = clampInt(opts.limit, 20, 1, 50);
  const sortMode = opts.sort === "latest" ? "latest" : "hot";
  // 热度游标仅对 sort=hot 有效，sort=latest 一律忽略热度游标防止错位重启
  const parsedCursor = sortMode === "hot" ? decodeRootCommentCursor(opts.cursor) : null;
  const rawOffset = Number(opts.offset ?? 0);
  if (!parsedCursor && Number.isFinite(rawOffset) && Math.trunc(rawOffset) > MAX_ROOT_COMMENT_OFFSET) {
    return { data: [], hasMore: false };
  }
  const offset = parsedCursor ? parsedCursor.skip : clampInt(opts.offset, 0, 0, MAX_ROOT_COMMENT_OFFSET);
  const liveOnly = Boolean(opts.liveOnly);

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

  // 0) 最新时间序（sort=latest）：专供爬虫轻量时间水位探测，按数字 ID 降序跨源归并
  if (sortMode === "latest") {
    const sql = buildMainLatestRootSql(liveOnly, true);
    const legacySql = buildMainLatestRootSql(liveOnly, false);
    const withinRange = offset + limit < MAX_ROOT_COMMENT_OFFSET;
    if (offloadTargets.length === 0) {
      const mainRes = await database
        .prepare(sql)
        .bind(contentPk, limit + 1, offset)
        .all<RootCommentRow>();
      const rawRows = mainRes.results ?? [];
      const hasMore = withinRange && (rawRows.length > limit || targetDiscoveryFailed);
      const rows = rawRows.length > limit ? rawRows.slice(0, limit) : rawRows;
      const data = await hydrateMainRootPreviews(database, rows);
      return targetDiscoveryFailed ? { data, hasMore, degraded: true } : { data, hasMore };
    }
    let fetchCount = Math.min(offset + limit + 1, MAX_MULTI_SOURCE_MERGE_ROWS);
    const cappedTargets = offloadTargets.slice(0, 12);
    const fetchRemoteLatest = async (
      target: ExternalStorageTarget,
      count: number,
      preferLegacyFirst = false
    ): Promise<
      | { status: "fulfilled"; rows: RootCommentRow[]; subrequestsUsed: number; usedLegacy: boolean }
      | { status: "rejected"; reason: unknown; subrequestsUsed: number; usedLegacy: boolean }
    > => {
      const primarySql = preferLegacyFirst ? legacySql : sql;
      try {
        const val = await executeRemoteSql(target, primarySql, [contentPk, count, 0], {
          timeoutMs: INACTIVE_REMOTE_PROBE_TIMEOUT_MS
        });
        return {
          status: "fulfilled",
          rows: normalizeRemoteRootRows(val.rows),
          subrequestsUsed: 1,
          usedLegacy: preferLegacyFirst
        };
      } catch (err) {
        if (!preferLegacyFirst && isMissingCommentStatusColumnError(err)) {
          try {
            const fb = await executeRemoteSql(target, legacySql, [contentPk, count, 0], {
              timeoutMs: INACTIVE_REMOTE_PROBE_TIMEOUT_MS
            });
            return {
              status: "fulfilled",
              rows: normalizeRemoteRootRows(fb.rows),
              subrequestsUsed: 2,
              usedLegacy: true
            };
          } catch (fbErr) {
            return { status: "rejected", reason: fbErr, subrequestsUsed: 2, usedLegacy: true };
          }
        }
        return { status: "rejected", reason: err, subrequestsUsed: 1, usedLegacy: preferLegacyFirst };
      }
    };

    const [mainRes, activeTargets, ...remoteResults] = await Promise.all([
      database.prepare(sql).bind(contentPk, fetchCount, 0).all<RootCommentRow>(),
      bucket ? resolveActiveOffloadTargets(bucket, "comments").catch(() => []) : Promise.resolve([]),
      ...cappedTargets.map(target => fetchRemoteLatest(target, fetchCount, false))
    ]);
    let mainRows = mainRes.results ?? [];
    let mainFetchedLimit = fetchCount;
    const activeTargetIds = new Set(activeTargets.map(t => t.id));
    let anyFailed = targetDiscoveryFailed || offloadTargets.length > cappedTargets.length;
    const sources: Array<{
      index: number;
      isMain: boolean;
      isActiveSource: boolean;
      target?: ExternalStorageTarget;
      failed: boolean;
    }> = [
      { index: 0, isMain: true, isActiveSource: activeTargets.length === 0, failed: false }
    ];
    const remoteStates = remoteResults.map((res, i) => {
      const target = cappedTargets[i];
      const isActiveSource = activeTargetIds.has(target.id);
      const failed = res.status === "rejected";
      if (failed) anyFailed = true;
      sources.push({
        index: i + 1,
        isMain: false,
        isActiveSource,
        target,
        failed
      });
      return {
        index: i + 1,
        target,
        isActiveSource,
        failed,
        rows: res.status === "fulfilled" ? res.rows : ([] as RootCommentRow[]),
        fetchedLimit: fetchCount,
        usedLegacy: res.usedLegacy
      };
    });

    const activeSources = sources.filter(s => s.isActiveSource && !s.failed);
    const targetSurvivors = Math.min(offset + limit + 1, MAX_MULTI_SOURCE_MERGE_ROWS);
    // 按活跃源缓存已探测到的墓碑最大时间戳（null 表示已查无墓碑，避免跨轮重复 SQL；
    // 扩窗换入更新副本时按当前副本时间戳实时重算，不跨版本固化压制状态）。
    const tombstoneCache = new Map<number, Map<string, number | null>>();
    const getSourceTombMap = (sourceIndex: number) => {
      let map = tombstoneCache.get(sourceIndex);
      if (!map) {
        map = new Map<string, number | null>();
        tombstoneCache.set(sourceIndex, map);
      }
      return map;
    };
    const isEntrySuppressed = (entry: RootMergeEntry) => {
      const entryTs = maxTimestampMs(entry.row.thread_synced_at ?? null, entry.row.last_seen_at ?? null);
      for (const as of activeSources) {
        if (as.index === entry.sourceIndex) continue;
        const tombTs = tombstoneCache.get(as.index)?.get(entry.row.id) ?? null;
        if (tombTs !== null && (entryTs === null || tombTs >= entryTs)) {
          return true;
        }
      }
      return false;
    };
    const isEntryFullyChecked = (entry: RootMergeEntry, currentActive: typeof activeSources) =>
      currentActive.every(
        as => as.index === entry.sourceIndex || tombstoneCache.get(as.index)?.has(entry.row.id) === true
      );
    const isSourceTailAheadOf = (rows: RootCommentRow[], fetchedLimit: number, anchor: RootMergeEntry | undefined) => {
      if (!anchor || rows.length < fetchedLimit || rows.length === 0) return false;
      return compareLatestRootComments(rows[rows.length - 1], anchor.row) < 0;
    };

    let subrequestsUsed = remoteResults.reduce((sum, res) => sum + res.subrequestsUsed, 0);
    let truncatedByProbeBudget = false;
    let expandRound = 0;
    let sorted: RootMergeEntry[] = [];
    let surviving: RootMergeEntry[] = [];

    while (true) {
      const bestById = new Map<string, RootMergeEntry>();
      const pushCandidate = (entry: RootMergeEntry) => {
        if (!entry.row?.id) return;
        const prev = bestById.get(entry.row.id);
        if (!prev || pickPreferredRootRow(prev, entry)) bestById.set(entry.row.id, entry);
      };
      for (const row of mainRows) {
        pushCandidate({ row, isMain: true, isActiveSource: activeTargets.length === 0, sourceIndex: 0 });
      }
      for (const rs of remoteStates) {
        if (rs.failed) continue;
        for (const row of rs.rows) {
          pushCandidate({ row, isMain: false, isActiveSource: rs.isActiveSource, sourceIndex: rs.index });
        }
      }

      sorted = Array.from(bestById.values()).sort((a, b) => compareLatestRootComments(a.row, b.row));
      surviving = sorted;
      if (liveOnly && activeSources.some(s => !s.failed) && sorted.length > 0) {
        while (true) {
          const currentActive = activeSources.filter(s => !s.failed);
          if (currentActive.length === 0) break;
          let confirmedLiveCount = 0;
          const batch: RootMergeEntry[] = [];
          const maxBatch = Math.min(Math.max(1, targetSurvivors), D1_MAX_SQL_PARAMS - 1);
          for (const entry of sorted) {
            if (isEntrySuppressed(entry)) continue;
            if (isEntryFullyChecked(entry, currentActive)) {
              confirmedLiveCount++;
              if (confirmedLiveCount >= targetSurvivors) break;
              continue;
            }
            batch.push(entry);
            if (batch.length >= maxBatch) break;
          }
          // 即使 confirmedLiveCount 已达标，若前面还收集了待核验 batch，必须先完成本批墓碑核验再退出。
          if (batch.length === 0) break;
          const probeTasks = currentActive
            .map(activeSource => {
              const map = getSourceTombMap(activeSource.index);
              const needEntries = batch.filter(e => e.sourceIndex !== activeSource.index && !map.has(e.row.id));
              return { activeSource, map, needEntries };
            })
            .filter(task => task.needEntries.length > 0);
          if (probeTasks.length === 0) break;
          if (subrequestsUsed + probeTasks.length > MULTI_SOURCE_MAX_SUBREQUESTS) {
            anyFailed = true;
            truncatedByProbeBudget = true;
            break;
          }
          subrequestsUsed += probeTasks.length;
          await Promise.all(
            probeTasks.map(async ({ activeSource, map, needEntries }) => {
              const otherIds = Array.from(new Set(needEntries.map(e => e.row.id)));
              if (otherIds.length === 0) return;
              const placeholders = otherIds.map(() => "?").join(", ");
              const tombSql = `
                SELECT id, deleted_at, last_seen_at
                FROM comments
                WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 1
                  AND id IN (${placeholders})
              `;
              try {
                const rawRows = activeSource.isMain
                  ? (await database.prepare(tombSql).bind(contentPk, ...otherIds).all<Record<string, any>>()).results ?? []
                  : (await executeRemoteSql(activeSource.target as ExternalStorageTarget, tombSql, [contentPk, ...otherIds])).rows ?? [];
                for (const id of otherIds) {
                  if (!map.has(id)) map.set(id, null);
                }
                for (const raw of rawRows) {
                  const id = raw?.id == null ? "" : String(raw.id);
                  if (!id || !map.has(id)) continue;
                  const tombTs = maxTimestampMs(raw?.deleted_at ?? null, raw?.last_seen_at ?? null);
                  const prevTs = map.get(id) ?? null;
                  if (tombTs !== null && (prevTs === null || tombTs > prevTs)) {
                    map.set(id, tombTs);
                  }
                }
              } catch {
                activeSource.failed = true;
                anyFailed = true;
              }
            })
          );
        }
        const currentActive = activeSources.filter(s => !s.failed);
        surviving = truncatedByProbeBudget
          ? sorted.filter(e => !isEntrySuppressed(e) && isEntryFullyChecked(e, currentActive))
          : sorted.filter(e => !isEntrySuppressed(e));
      }

      const pageLast = surviving.length >= offset + limit ? surviving[offset + limit - 1] : undefined;
      const needAllUnexhausted = surviving.length < targetSurvivors;
      const hasUncoveredPrefix = Boolean(
        pageLast &&
        (isSourceTailAheadOf(mainRows, mainFetchedLimit, pageLast) ||
          remoteStates.some(rs => !rs.failed && isSourceTailAheadOf(rs.rows, rs.fetchedLimit, pageLast)))
      );
      if (truncatedByProbeBudget || (surviving.length >= targetSurvivors && !hasUncoveredPrefix)) {
        break;
      }
      const needMainExpand =
        mainRows.length >= mainFetchedLimit &&
        (needAllUnexhausted || isSourceTailAheadOf(mainRows, mainFetchedLimit, pageLast));
      const unexhaustedRemotes = remoteStates.filter(
        rs =>
          !rs.failed &&
          rs.rows.length >= rs.fetchedLimit &&
          (needAllUnexhausted || isSourceTailAheadOf(rs.rows, rs.fetchedLimit, pageLast))
      );
      if ((!needMainExpand && unexhaustedRemotes.length === 0) || fetchCount >= MAX_MULTI_SOURCE_MERGE_ROWS || expandRound >= 2) {
        break;
      }
      if (subrequestsUsed + unexhaustedRemotes.length > MULTI_SOURCE_MAX_SUBREQUESTS) {
        anyFailed = true;
        truncatedByProbeBudget = true;
        break;
      }

      expandRound++;
      fetchCount = Math.min(Math.max(fetchCount * 4, 100), MAX_MULTI_SOURCE_MERGE_ROWS);
      const [nextMainRes, nextRemoteResults] = await Promise.all([
        needMainExpand
          ? database.prepare(sql).bind(contentPk, fetchCount, 0).all<RootCommentRow>()
          : Promise.resolve(null),
        Promise.all(unexhaustedRemotes.map(rs => fetchRemoteLatest(rs.target, fetchCount, rs.usedLegacy)))
      ]);
      if (nextMainRes) {
        mainRows = nextMainRes.results ?? [];
        mainFetchedLimit = fetchCount;
      }
      nextRemoteResults.forEach((res, idx) => {
        const rs = unexhaustedRemotes[idx];
        subrequestsUsed += res.subrequestsUsed;
        rs.fetchedLimit = fetchCount;
        rs.usedLegacy = res.usedLegacy;
        if (res.status === "fulfilled") {
          rs.rows = res.rows;
        } else {
          rs.failed = true;
          anyFailed = true;
          const act = activeSources.find(a => a.index === rs.index);
          if (act) act.failed = true;
        }
      });
    }

    const pageLastAfterLoop = surviving.length >= offset + limit ? surviving[offset + limit - 1] : undefined;
    const hasUncoveredPrefixAfterLoop = Boolean(
      pageLastAfterLoop &&
      (isSourceTailAheadOf(mainRows, mainFetchedLimit, pageLastAfterLoop) ||
        remoteStates.some(rs => !rs.failed && isSourceTailAheadOf(rs.rows, rs.fetchedLimit, pageLastAfterLoop)))
    );
    const hitMergeCap =
      mainRows.length >= mainFetchedLimit ||
      remoteStates.some(rs => !rs.failed && rs.rows.length >= rs.fetchedLimit);
    const truncatedAtCap = (hitMergeCap && surviving.length <= offset + limit) || hasUncoveredPrefixAfterLoop;
    const pageEntries = surviving.slice(offset, offset + limit);
    const hasMore =
      withinRange &&
      (surviving.length > offset + limit || anyFailed || truncatedByProbeBudget || truncatedAtCap);
    const isDegraded = anyFailed || truncatedByProbeBudget || truncatedAtCap;
    const mainInPage = pageEntries.filter(e => e.isMain).map(e => e.row);
    const hydratedMain = await hydrateMainRootPreviews(database, mainInPage);
    const hydratedById = new Map(hydratedMain.map(r => [r.id, r]));
    const data = pageEntries.map(e => (e.isMain ? (hydratedById.get(e.row.id) ?? e.row) : e.row));
    return isDegraded ? { data, hasMore, degraded: true } : { data, hasMore };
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
  const activeTargets = bucket
    ? await resolveActiveOffloadTargets(bucket, "comments").catch(() => [])
    : [];
  const activeTargetIds = new Set(activeTargets.map(t => t.id));

  const sources: RootMergeSource[] = [
    {
      index: 0,
      isMain: true,
      isActiveSource: activeTargets.length === 0,
      target: null,
      cursor: null,
      buffer: [],
      exhausted: false,
      failed: false
    },
    ...offloadTargets.map((target, i) => ({
      index: i + 1,
      isMain: false,
      isActiveSource: activeTargetIds.has(target.id),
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
  // 游标续扫路径的跨源权威副本校验结果（`${sourceIndex}:${id}` -> 校验结果）
  // 区分 defeated_copy（另一源有排序键更低的新副本，仅淘汰当前源旧副本，保留后续轮次加载新副本）
  // 与 defeated_global（已被墓碑软删或被排序键更高/相等副本覆盖，整个 id 不可再输出）。
  const copyKeyOf = (sourceIndex: number, id: string): string => `${sourceIndex}:${id}`;
  const verifiedWinnerCache = new Map<string, "winner" | "defeated_copy" | "defeated_global">();
  const eliminatedCopyKeys = new Set<string>();
  // 非游标 live_only=1 路径的活跃源软删墓碑核验结果（id -> 是否确认存活）
  const liveVerifiedCache = new Map<string, boolean>();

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
    // live_only=1 且存在其他未故障活跃源时禁用单源直跳：即使该活跃源 live 行已耗尽（如仅含软删墓碑），
    // 仍必须逐批核验主库/归档库行是否已被活跃源软删，否则 OFFSET 直跳会跳过墓碑校验导致错页/漏行。
    const hasOtherActiveTombstoneSource =
      liveOnly && only !== null && sources.some(s => s !== only && s.isActiveSource && !s.failed);
    if (
      !parsedCursor &&
      !hasOtherActiveTombstoneSource &&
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
    for (const outcome of outcomes) {
      subrequestsUsed += outcome.subrequestsUsed;
    }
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
    // 这里按子请求预算循环校验，直到足够填满本页 + 跳过数 + leftover 检测，绝不消费未校验条目。
    let cursorVerifyExhausted = false;
    let tombstoneVerifyExhausted = false;
    if (parsedCursor !== null) {
      const targetVerified = Math.max(0, limit - pageEntries.length) + 1 + skipRemaining;
      while (true) {
        let verifiedWinners = 0;
        const batch: RootMergeEntry[] = [];
        const maxBatch = Math.min(targetVerified, D1_MAX_SQL_PARAMS - 1);
        for (const entry of sorted) {
          const ck = copyKeyOf(entry.sourceIndex, entry.row.id);
          if (emittedIds.has(entry.row.id) || eliminatedCopyKeys.has(ck)) continue;
          const cachedWinner = verifiedWinnerCache.get(ck);
          if (cachedWinner === "winner") {
            verifiedWinners++;
            if (verifiedWinners >= targetVerified) break;
            continue;
          }
          if (cachedWinner === "defeated_global") {
            emittedIds.add(entry.row.id);
            continue;
          }
          if (cachedWinner === "defeated_copy") {
            eliminatedCopyKeys.add(ck);
            continue;
          }
          batch.push(entry);
          if (batch.length >= maxBatch) break;
        }
        // 即使后续条目已凑够 targetVerified，只要前面还有待校验候选就必须先探完，
        // 否则消费阶段在首条未校验条目处立即中断，返回空页且无游标。
        if (batch.length === 0) break;
        const probeTargets = countAuthoritativeProbeTargets(sources, batch);
        if (subrequestsUsed + probeTargets > MULTI_SOURCE_MAX_SUBREQUESTS) {
          // 剩余子请求预算不足以继续校验：仅消费此前已校验通过的前缀，绝不发射未校验副本
          scanGuardHit = true;
          cursorVerifyExhausted = true;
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
        for (const entry of batch) {
          const ck = copyKeyOf(entry.sourceIndex, entry.row.id);
          const status = verifiedWinnerCache.get(ck);
          if (status === "defeated_global") emittedIds.add(entry.row.id);
          else if (status === "defeated_copy") eliminatedCopyKeys.add(ck);
        }
      }
    } else if (liveOnly && sources.some(s => s.isActiveSource && !s.failed)) {
      // 非游标 live_only=1 路径：将活跃源墓碑核验移入归并主循环的候选确认阶段，
      // 确认存活后再占用 skipRemaining 与 limit，避免填满后再 splice 导致返回空页却 hasMore=true 死循环。
      const targetVerified = Math.max(0, limit - pageEntries.length) + 1 + skipRemaining;
      while (true) {
        const currentActive = sources.filter(s => s.isActiveSource && !s.failed);
        if (currentActive.length === 0) break;
        let confirmedLive = 0;
        const batch: RootMergeEntry[] = [];
        const maxBatch = Math.min(Math.max(1, targetVerified), D1_MAX_SQL_PARAMS - 1);
        for (const entry of sorted) {
          if (emittedIds.has(entry.row.id)) continue;
          const cached = liveVerifiedCache.get(entry.row.id);
          if (cached === false) {
            emittedIds.add(entry.row.id);
            continue;
          }
          const needsProbe = currentActive.some(as => as.index !== entry.sourceIndex);
          if (cached === true || !needsProbe) {
            if (cached !== true) liveVerifiedCache.set(entry.row.id, true);
            confirmedLive++;
            if (confirmedLive >= targetVerified) break;
            continue;
          }
          batch.push(entry);
          if (batch.length >= maxBatch) break;
        }
        // 即使后排活跃源已凑满 confirmedLive >= targetVerified，只要前排非活跃源仍在 batch 中就必须先探完，
        // 否则消费阶段会在索引 0 处因未核验直接 break，导致返回 { data: [], hasMore: false }。
        if (batch.length === 0) break;
        const probeActiveTargets = currentActive.filter(as => batch.some(e => e.sourceIndex !== as.index));
        if (probeActiveTargets.length === 0) {
          for (const e of batch) liveVerifiedCache.set(e.row.id, true);
          continue;
        }
        if (subrequestsUsed + probeActiveTargets.length > MULTI_SOURCE_MAX_SUBREQUESTS) {
          scanGuardHit = true;
          tombstoneVerifyExhausted = true;
          break;
        }
        subrequestsUsed += probeActiveTargets.length;
        const suppressedIds = new Set<string>();
        await Promise.all(
          probeActiveTargets.map(async activeSource => {
            const otherEntries = batch.filter(
              e => e.sourceIndex !== activeSource.index && !suppressedIds.has(e.row.id)
            );
            if (otherEntries.length === 0) return;
            const otherById = new Map(otherEntries.map(e => [e.row.id, e]));
            const otherIds = Array.from(otherById.keys());
            const placeholders = otherIds.map(() => "?").join(", ");
            const sql = `
              SELECT id, deleted_at, last_seen_at
              FROM comments
              WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 1
                AND id IN (${placeholders})
            `;
            try {
              const rawRows = activeSource.isMain
                ? (await database.prepare(sql).bind(contentPk, ...otherIds).all<Record<string, any>>()).results ?? []
                : (await executeRemoteSql(activeSource.target as ExternalStorageTarget, sql, [contentPk, ...otherIds])).rows ?? [];
              for (const raw of rawRows) {
                const id = raw?.id == null ? "" : String(raw.id);
                const entry = otherById.get(id);
                if (!entry) continue;
                const tombTs = maxTimestampMs(raw?.deleted_at ?? null, raw?.last_seen_at ?? null);
                const entryTs = maxTimestampMs(entry.row.thread_synced_at ?? null, entry.row.last_seen_at ?? null);
                if (tombTs !== null && (entryTs === null || tombTs >= entryTs)) {
                  suppressedIds.add(id);
                }
              }
            } catch {
              activeSource.failed = true;
              activeSource.exhausted = true;
              anyRemoteFailed = true;
            }
          })
        );
        for (const entry of batch) {
          if (suppressedIds.has(entry.row.id)) {
            liveVerifiedCache.set(entry.row.id, false);
            emittedIds.add(entry.row.id);
          } else {
            liveVerifiedCache.set(entry.row.id, true);
          }
        }
      }
    }

    leftoverExists = false;
    let stoppedOnUnverified = false;
    let lastSkippedKey: RootSortKey | null = null;
    let lastEliminatedKey: RootSortKey | null = null;
    const requireNonCursorTombstoneCheck = parsedCursor === null && liveOnly && sources.some(s => s.isActiveSource && !s.failed);
    for (const entry of sorted) {
      const ck = copyKeyOf(entry.sourceIndex, entry.row.id);
      if (emittedIds.has(entry.row.id) || eliminatedCopyKeys.has(ck)) {
        const cachedStatus = verifiedWinnerCache.get(ck);
        if (
          pageEntries.length === 0 &&
          (cachedStatus === "defeated_global" || cachedStatus === "defeated_copy" || liveVerifiedCache.get(entry.row.id) === false)
        ) {
          lastEliminatedKey = rootSortKeyOf(entry.row);
        }
        continue;
      }
      if (parsedCursor !== null && verifiedWinnerCache.get(ck) !== "winner") {
        stoppedOnUnverified = true;
        scanGuardHit = true;
        break;
      }
      if (requireNonCursorTombstoneCheck && liveVerifiedCache.get(entry.row.id) !== true) {
        stoppedOnUnverified = true;
        scanGuardHit = true;
        break;
      }
      if (skipRemaining > 0) {
        skipRemaining--;
        emittedIds.add(entry.row.id);
        consumedPerSource[entry.sourceIndex]++;
        lastSkippedKey = rootSortKeyOf(entry.row);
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

    const advancedKey: RootSortKey | null =
      lastSkippedKey && lastEliminatedKey
        ? (compareRootSortKeys(lastEliminatedKey, lastSkippedKey) < 0 ? lastEliminatedKey : lastSkippedKey)
        : (lastSkippedKey ?? lastEliminatedKey);

    // 仅在真正消费完本水位窗口后推进 lastWatermark；若中途因游标校验预算中断，推进到已安全消费/确认淘汰的最远键
    if (!stoppedOnUnverified && !cursorVerifyExhausted && !tombstoneVerifyExhausted && !leftoverExists && watermark !== null) {
      lastWatermark = watermark;
    } else if (advancedKey !== null) {
      if (lastWatermark === null || compareRootSortKeys(advancedKey, lastWatermark) < 0) {
        lastWatermark = advancedKey;
      }
    }

    for (const s of sources) {
      if (s.buffer.length > 0) {
        s.buffer = s.buffer.filter(r => !emittedIds.has(r.id) && !eliminatedCopyKeys.has(copyKeyOf(s.index, r.id)));
      }
    }

    if (stoppedOnUnverified || cursorVerifyExhausted || tombstoneVerifyExhausted) break;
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

  // 只要护栏推进水位并产出有效 nextCursor，无论本页是否有可见条目都允许调用方凭 nextCursor 续扫（严禁空页重试原 offset）；
  // 若未能产出 nextCursor（例如无护栏截断或外库读失败之外的正常到底），空页仍报告 hasMore=false。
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
  /** 首次缺列回退后缓存：同次翻页后续批次直走兼容 SQL，避免每轮重复消耗 2 次远端请求 */
  legacyNoStatusCols?: boolean;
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
  is_deleted: number;
  deleted_at: string | null;
  thread_synced_at: string | null;
};

function buildAuthoritativeCopyProbeSql(idCount: number): string {
  const placeholders = new Array(idCount).fill("?").join(", ");
  return `
    SELECT c.id, c.is_top, c.likes, c.last_seen_at, c.is_deleted, c.deleted_at, t.synced_at AS thread_synced_at
    FROM comments c
    LEFT JOIN comment_threads t ON t.root_id = c.id
    WHERE c.content_pk = ? AND c.parent_comment_id IS NULL
      AND c.id IN (${placeholders})
  `;
}

function normalizeProbeRow(raw: Record<string, any>): RootProbeRow {
  return {
    id: raw?.id == null ? "" : String(raw.id),
    is_top: Number(raw?.is_top ?? 0) || 0,
    likes: Number(raw?.likes ?? 0) || 0,
    last_seen_at: raw?.last_seen_at == null ? null : String(raw.last_seen_at),
    is_deleted: Number(raw?.is_deleted ?? 0) === 1 ? 1 : 0,
    deleted_at: raw?.deleted_at == null ? null : String(raw.deleted_at),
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
  verifiedWinnerCache: Map<string, "winner" | "defeated_copy" | "defeated_global">
): Promise<RootMergeSource[]> {
  const copyKeyOf = (sourceIndex: number, id: string): string => `${sourceIndex}:${id}`;
  const targets = selectAuthoritativeProbeTargets(sources, batch);
  if (targets.length === 0) {
    for (const entry of batch) verifiedWinnerCache.set(copyKeyOf(entry.sourceIndex, entry.row.id), "winner");
    return [];
  }
  const ids = batch.map(e => e.row.id);
  const sql = buildAuthoritativeCopyProbeSql(ids.length);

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
    const entrySortKey = rootSortKeyOf(entry.row);
    const others = (foundById.get(id) ?? []).filter(f => f.source.index !== entry.sourceIndex);
    // 必须遍历全部竞争源找出全局最优活副本与最新墓碑再做分类：
    // 3+ 源共存时若在第一个较旧的高排序键副本处提前 break 为 defeated_global，
    // 会误把后续真正权威的更低排序键副本一并写入 emittedIds 而丢评论。
    let bestLive: RootMergeEntry = entry;
    let bestTomb: { ts: number; isActiveSource: boolean } | null = null;
    for (const other of others) {
      if (liveOnly && other.row.is_deleted === 1) {
        const tombTs = maxTimestampMs(other.row.deleted_at, other.row.last_seen_at);
        if (
          tombTs !== null &&
          (!bestTomb ||
            tombTs > bestTomb.ts ||
            (tombTs === bestTomb.ts && other.source.isActiveSource && !bestTomb.isActiveSource))
        ) {
          bestTomb = { ts: tombTs, isActiveSource: other.source.isActiveSource };
        }
        continue;
      }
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
      if (pickPreferredRootRow(bestLive, otherEntry)) {
        bestLive = otherEntry;
      }
    }

    let outcome: "winner" | "defeated_copy" | "defeated_global" = "winner";
    if (bestTomb) {
      const bestLiveTs = maxTimestampMs(bestLive.row.thread_synced_at ?? null, bestLive.row.last_seen_at ?? null);
      if (
        bestLiveTs === null ||
        bestTomb.ts > bestLiveTs ||
        (bestTomb.ts === bestLiveTs && bestTomb.isActiveSource)
      ) {
        outcome = "defeated_global";
      }
    }
    if (outcome !== "defeated_global" && bestLive !== entry) {
      // 若全局最优副本的排序键严格低于当前旧副本（如取消置顶/点赞回落），它会在后续轮次或后续页出现：
      // 只淘汰当前源的旧副本（defeated_copy），严禁把裸 id 加入 emittedIds 以免漏掉后续权威副本。
      outcome = compareRootSortKeys(rootSortKeyOf(bestLive.row), entrySortKey) < 0
        ? "defeated_copy"
        : "defeated_global";
    }
    verifiedWinnerCache.set(copyKeyOf(entry.sourceIndex, id), outcome);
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
): Promise<{ rows: RootCommentRow[]; failed: boolean; subrequestsUsed: number }> {
  const params: unknown[] = [contentPk];
  if (source.cursor) {
    params.push(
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
    return { rows: result.results ?? [], failed: false, subrequestsUsed: 1 };
  }

  const target = source.target as ExternalStorageTarget;
  if (source.legacyNoStatusCols) {
    try {
      const fallback = await executeRemoteSql(target, buildLegacyRemoteRootCommentsSql(liveOnly, withKeyset), params);
      return { rows: normalizeRemoteRootRows(fallback.rows), failed: false, subrequestsUsed: 1 };
    } catch (fallbackErr) {
      console.warn(`[comments] 外部扩容库兼容读取根评论失败 (${target.name}):`, fallbackErr);
      return { rows: [], failed: true, subrequestsUsed: 1 };
    }
  }
  try {
    const result = await executeRemoteSql(target, buildRemoteRootCommentsSql(liveOnly, withKeyset), params);
    return { rows: normalizeRemoteRootRows(result.rows), failed: false, subrequestsUsed: 1 };
  } catch (err) {
    if (isMissingCommentStatusColumnError(err)) {
      source.legacyNoStatusCols = true;
      try {
        const fallback = await executeRemoteSql(target, buildLegacyRemoteRootCommentsSql(liveOnly, withKeyset), params);
        return { rows: normalizeRemoteRootRows(fallback.rows), failed: false, subrequestsUsed: 2 };
      } catch (fallbackErr) {
        console.warn(`[comments] 外部扩容库兼容读取根评论失败 (${target.name}):`, fallbackErr);
        return { rows: [], failed: true, subrequestsUsed: 2 };
      }
    }
    console.warn(`[comments] 外部扩容库读取根评论失败 (${target.name}):`, err);
    return { rows: [], failed: true, subrequestsUsed: 1 };
  }
}

/** 主库归并查询（与 listRootCommentsPage 内的快路径同构，额外支持 keyset 续拉） */
function buildMainRootMergeSql(liveOnly: boolean, withKeyset: boolean): string {
  const liveFilter = liveOnly ? " AND c.is_deleted = 0" : "";
  const childCountSelectSql = liveOnly
    ? `CASE
         WHEN t.root_id IS NOT NULL THEN COALESCE(c.child_count, 0)
         ELSE COALESCE(NULLIF(c.child_count, 0), (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id AND ch.is_deleted = 0), 0)
       END`
    : `COALESCE(
         t.child_count,
         NULLIF(c.child_count, 0),
         (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id),
         0
       )`;
  return `
    SELECT c.id, c.content_pk, c.author_name, c.author_avatar, c.be_replied,
           c.content_md, c.img_url, c.time_text, c.location, c.likes,
           c.is_author, c.is_top, c.is_featured, c.is_deleted, c.is_collapsed, c.is_reviewing, c.comment_hash,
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

function isMissingCommentStatusColumnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /no such column\s*:\s*(?:[a-z_]+\.)?(?:is_collapsed|is_reviewing)\b/i.test(msg);
}

// 与主 D1 查询同构：外部库的 comments 存根评论行，comment_threads 存子评论数与预览
function buildRemoteRootCommentsSql(liveOnly: boolean, withKeyset = false, includeStatusColumns = true): string {
  const liveFilter = liveOnly ? " AND c.is_deleted = 0" : "";
  const statusColsSql = includeStatusColumns ? " c.is_collapsed, c.is_reviewing," : "";
  const childCountSelectSql = liveOnly
    ? `CASE
         WHEN t.root_id IS NOT NULL THEN COALESCE(c.child_count, 0)
         ELSE COALESCE(NULLIF(c.child_count, 0), (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id AND ch.is_deleted = 0), 0)
       END`
    : `COALESCE(
         t.child_count,
         NULLIF(c.child_count, 0),
         (SELECT COUNT(*) FROM comments ch WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id),
         0
       )`;
  return `
  SELECT c.id, c.content_pk, c.author_name, c.author_avatar, c.be_replied,
         c.content_md, c.img_url, c.time_text, c.location, c.likes,
         c.is_author, c.is_top, c.is_featured, c.is_deleted,${statusColsSql} c.comment_hash,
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

function buildLegacyRemoteRootCommentsSql(liveOnly: boolean, withKeyset = false): string {
  return buildRemoteRootCommentsSql(liveOnly, withKeyset, false);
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
      is_collapsed: Number(row.is_collapsed ?? 0) || 0,
      is_reviewing: Number(row.is_reviewing ?? 0) || 0,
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
        WHERE ch.parent_comment_id IS NOT NULL AND ch.parent_comment_id = c.id AND ch.is_deleted = 0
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

  const activeOffloadTargets = bucket
    ? await withDatabaseContext(() => resolveActiveOffloadTargets(bucket, "comments")).catch(() => [])
    : [];
  const activeOffloadTargetIds = new Set(activeOffloadTargets.map(t => t.id));
  // 只读归档库（archive）已封存停写，不参与未完成活根重试判定，避免因历史残余 is_complete=0 导致爬虫无限重抓
  const reconcilableOffloadTargets = offloadTargets.filter(t => t.storageRole !== "archive");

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

  // 分支 A：当前实际写入库是主 D1（例如所有外部库都是未达阈值的 overflow 或已封存的 archive）。
  if (activeOffloadTargets.length === 0) {
    // A1) 主 D1 自己还有未完成活根：立即触发重试，非活跃外部库的旧副本无权屏蔽。
    try {
      const row = await database.prepare(hasAnySql).bind(contentPk).first<{ has_any?: number }>();
      if (row) return "incomplete";
    } catch (err) {
      console.warn("[comments] hasIncompleteLiveRoot main probe failed:", err);
      return "unknown";
    }

    // A2) 再看非归档的闲置外部库残留的未完成活根。
    // 并发 + 短超时：闲置外库挂起时总等待封顶为单次超时，绝不能拖死读探测。
    const unresolved = new Map<string, number | null>();
    let inactiveRemoteFailed = false;
    const inactiveSettled = await Promise.allSettled(
      reconcilableOffloadTargets.map(target =>
        executeRemoteSql(target, rootRowsSql, [contentPk], { timeoutMs: INACTIVE_REMOTE_PROBE_TIMEOUT_MS })
      )
    );
    inactiveSettled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") {
        mergeIncompleteRows(outcome.value.rows as IncompleteRootRow[], unresolved);
      } else {
        inactiveRemoteFailed = true;
        warnProbeFailure(reconcilableOffloadTargets[index], outcome.reason);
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

  // 分支 B：当前实际写入库为一个或多个活跃外部库（含顺延备库）。
  // B1) 单活跃库保留 hasAnySql 零载荷快路径；多活跃库改查 rootRowsSql 收集时间戳，
  // 统一进入 B3 使用全部健康活跃库的收敛证据过滤，避免旧活跃库遗留未完成根在切库后反复重抓。
  const unresolved = new Map<string, number | null>();
  let activeSucceeded = 0;
  let activeProbeFailed = false;
  if (activeOffloadTargets.length === 1) {
    const target = activeOffloadTargets[0];
    try {
      const result = await executeRemoteSql(target, hasAnySql, [contentPk]);
      activeSucceeded = 1;
      if (result.rows.length > 0) return "incomplete";
    } catch (err) {
      activeProbeFailed = true;
      warnProbeFailure(target, err);
    }
  } else {
    const activeProbes = await Promise.allSettled(
      activeOffloadTargets.map(target => executeRemoteSql(target, rootRowsSql, [contentPk]))
    );
    for (let i = 0; i < activeProbes.length; i++) {
      const outcome = activeProbes[i];
      if (outcome.status === "fulfilled") {
        activeSucceeded += 1;
        mergeIncompleteRows(outcome.value.rows as IncompleteRootRow[], unresolved);
      } else {
        activeProbeFailed = true;
        warnProbeFailure(activeOffloadTargets[i], outcome.reason);
      }
    }
  }
  if (activeSucceeded === 0) return "incomplete";

  // B2) 收集所有非归档、非活跃库（主 D1 + 其余非 archive 外部库）的未完成活根。
  let mainProbeFailed = false;
  let inactiveRemoteFailed = false;
  try {
    const { results } = await database.prepare(rootRowsSql).bind(contentPk).all<IncompleteRootRow>();
    mergeIncompleteRows(results ?? [], unresolved);
  } catch (err) {
    mainProbeFailed = true;
    console.warn("[comments] hasIncompleteLiveRoot main probe failed:", err);
  }
  const inactiveTargets = reconcilableOffloadTargets.filter(target => !activeOffloadTargetIds.has(target.id));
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
  if (unresolved.size === 0) {
    return (activeProbeFailed || mainProbeFailed || inactiveRemoteFailed) ? "unknown" : "complete";
  }

  // B3) 用全部活跃写入库（含顺延备库）的收敛证据剔除；全部失败时保守触发重试。
  const { sql, params } = buildSettledQuery(Array.from(unresolved.keys()));
  const settledProbes = await Promise.allSettled(
    activeOffloadTargets.map(target => executeRemoteSql(target, sql, params))
  );
  let settledSucceeded = 0;
  settledProbes.forEach((outcome, index) => {
    if (outcome.status === "fulfilled") {
      settledSucceeded += 1;
      applySettledRows(outcome.value.rows as SettledRootRow[], unresolved);
    } else {
      activeProbeFailed = true;
      console.warn(
        `[comments] hasIncompleteLiveRoot convergence probe failed (${activeOffloadTargets[index].name || activeOffloadTargets[index].id}):`,
        outcome.reason
      );
    }
  });
  if (settledSucceeded === 0 || unresolved.size > 0) return "incomplete";
  return (activeProbeFailed || mainProbeFailed || inactiveRemoteFailed) ? "unknown" : "complete";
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
    // 排除处于写入熔断隔离期的目标：被隔离外库的写入已降级回主 R2，不可再当成唯一活跃源跳过主 R2 新鲜度比较
    const activeWriterTargets =
      offloadTargets.length > 0
        ? await resolveActiveOffloadTargets(bucket, "comments", undefined, { excludeQuarantined: true }).catch(
            () => [] as ExternalStorageTarget[]
          )
        : [];
    const activeWriterIdSet = new Set(activeWriterTargets.map(t => t.id));
    const activeTargets = offloadTargets.filter(t => activeWriterIdSet.has(t.id));
    const inactiveTargets = offloadTargets.filter(t => !activeWriterIdSet.has(t.id));

    const normalizeChildrenImg = (children: ChildCommentRecord[]): ChildCommentRecord[] =>
      children.map(child => ({
        ...child,
        img_url: child.img_url || child.img || ""
      }));

    const pickLatestBlob = (
      blobs: StoredChildThread[]
    ): Extract<StoredChildThread, { status: "ok" }> | null => {
      let best: { blob: Extract<StoredChildThread, { status: "ok" }>; ts: number; idx: number } | null = null;
      blobs.forEach((blob, idx) => {
        if (blob.status !== "ok" || (!blob.complete && blob.children.length === 0)) return;
        const ts = parseTimestampMs(blob.updatedAt) ?? -1;
        if (!best) {
          best = { blob, ts, idx };
          return;
        }
        if (ts !== best.ts) {
          if (ts > best.ts) best = { blob, ts, idx };
          return;
        }
        if (blob.complete !== best.blob.complete && blob.complete) {
          best = { blob, ts, idx };
        }
      });
      return best ? (best as { blob: Extract<StoredChildThread, { status: "ok" }> }).blob : null;
    };

    const probeGroupBlobs = async (
      group: ExternalStorageTarget[]
    ): Promise<Extract<StoredChildThread, { status: "ok" }> | null> => {
      if (group.length === 0) return null;
      const blobs = await Promise.all(group.map(t => readRemoteChildBlob(t, rootId)));
      for (const blob of blobs) {
        if (blob.status === "error") r2ReadFailed = true;
      }
      return pickLatestBlob(blobs);
    };

    const probeGroupRows = async (group: ExternalStorageTarget[]): Promise<ChildCommentRecord[] | null> => {
      for (const target of group) {
        const rowRes = await readRemoteChildRows(target, rootId);
        if (rowRes.status === "error") r2ReadFailed = true;
        if (rowRes.children.length > 0) return rowRes.children;
      }
      return null;
    };

    let mainThreadMetaLoaded = false;
    let mainThreadMetaFailed = false;
    let mainThreadHash = "";
    let mainThreadSyncedAt: string | null = null;
    const loadMainThreadMeta = async (): Promise<void> => {
      if (mainThreadMetaLoaded) return;
      mainThreadMetaLoaded = true;
      if (!database) return;
      try {
        const row = await database.prepare(
          `SELECT thread_hash, synced_at FROM comment_threads WHERE root_id = ?`
        ).bind(rootId).first<{ thread_hash?: string | null; synced_at?: string | null }>();
        mainThreadHash = typeof row?.thread_hash === "string" ? row.thread_hash.trim() : "";
        mainThreadSyncedAt = typeof row?.synced_at === "string" ? row.synced_at.trim() || null : null;
      } catch {
        mainThreadMetaFailed = true;
        r2ReadFailed = true;
        mainThreadHash = "";
        mainThreadSyncedAt = null;
      }
    };

    let mainR2BlobLoaded = false;
    let mainR2Blob: StoredChildThread = { status: "missing" };
    const readMainR2Blob = async (): Promise<StoredChildThread> => {
      if (mainR2BlobLoaded) return mainR2Blob;
      mainR2BlobLoaded = true;
      await loadMainThreadMeta();
      const stored = await readStoredChildThread(bucket, rootId, {
        threadHash: mainThreadHash || undefined,
        cacheOrigin: opts?.cacheOrigin
      });
      if (stored.status === "error") {
        r2ReadFailed = true;
        mainR2Blob = stored;
      } else if (stored.status === "ok") {
        // 主 R2 历史/降级对象可能缺少 updatedAt 或早于主 D1 comment_threads.synced_at：
        // 取二者最大值作为主 R2 快照新鲜度，与 readRemoteChildBlob 的 updated_at 语义对齐。
        const storedMs = parseTimestampMs(stored.updatedAt) ?? -1;
        const mainSyncedMs = parseTimestampMs(mainThreadSyncedAt) ?? -1;
        const effectiveUpdatedAt = mainSyncedMs > storedMs ? mainThreadSyncedAt : stored.updatedAt;
        mainR2Blob = { ...stored, updatedAt: effectiveUpdatedAt };
      } else {
        mainR2Blob = stored;
      }
      return mainR2Blob;
    };

    // 1) 若当前存在真正活跃（未熔断隔离）的外部写入目标，先查活跃目标 blob；
    //    若主库 comment_threads.synced_at 严格更新或元数据查询失败，再拉主 R2 按 updatedAt 择新；
    //    若活跃目标无 blob，则先探测活跃目标子评论行，避免被更旧的主 R2 / 归档快照遮蔽。
    if (activeTargets.length > 0) {
      const [activeBlob] = await Promise.all([
        probeGroupBlobs(activeTargets),
        database ? loadMainThreadMeta() : Promise.resolve()
      ]);
      if (activeBlob) {
        const activeMs = parseTimestampMs(activeBlob.updatedAt);
        const mainMs = parseTimestampMs(mainThreadSyncedAt);
        if (mainThreadMetaFailed || (mainMs !== null && (activeMs === null || mainMs > activeMs))) {
          const mainBlob = await readMainR2Blob();
          const winner = pickLatestBlob([mainBlob, activeBlob]);
          if (winner) {
            return { data: normalizeChildrenImg(winner.children), degraded: r2ReadFailed };
          }
        }
        return { data: normalizeChildrenImg(activeBlob.children), degraded: r2ReadFailed };
      }
      const activeRows = await probeGroupRows(activeTargets);
      if (activeRows) return { data: activeRows, degraded: r2ReadFailed };
    }

    // 2) 无活跃外写目标（如仅剩 archive 归档库、未达阈值 overflow 库或外库被熔断隔离），
    //    或活跃外库均无 blob/行时：并发读取主 R2 与非活跃外库 blob，按 updatedAt 选择最新权威快照，
    //    避免 archive/旧外库快照永久遮蔽主 R2 新写入或降级回写。
    const [mainBlob, inactiveBlob] = await Promise.all([
      readMainR2Blob(),
      probeGroupBlobs(inactiveTargets)
    ]);
    const latestBlob = pickLatestBlob(
      activeTargets.length === 0
        ? [mainBlob, ...(inactiveBlob ? [inactiveBlob] : [])]
        : [...(inactiveBlob ? [inactiveBlob] : []), mainBlob]
    );
    if (latestBlob) {
      return {
        data: normalizeChildrenImg(latestBlob.children),
        degraded: r2ReadFailed
      };
    }

    // 3) 各库均无楼中楼 blob 时，兜底扫描非活跃外库远程 comments 子评论行
    const inactiveRows = await probeGroupRows(inactiveTargets);
    if (inactiveRows) return { data: inactiveRows, degraded: r2ReadFailed };
  }

  if (!database) {
    if (r2ReadFailed) throw new Error("child_comments_storage_unavailable");
    return { data: [], degraded: false };
  }

  const result = await database.prepare(`
    SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
           img_url, time_text, location, likes, is_author, is_deleted
    FROM comments
    WHERE parent_comment_id IS NOT NULL AND parent_comment_id = ?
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
      `SELECT payload_json, complete, updated_at FROM child_comment_blobs WHERE root_id = ?`,
      [rootId]
    );
    if (!result.rows.length) return { status: "missing" };
    const raw = result.rows[0]?.payload_json;
    if (typeof raw !== "string" || !raw) return { status: "missing" };
    const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown; updatedAt?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.children)) return { status: "error" };
    const complete = parsed.complete === true || Number(result.rows[0]?.complete ?? 0) === 1;
    const rowUpdated = result.rows[0]?.updated_at == null ? null : String(result.rows[0].updated_at);
    const jsonUpdated = typeof parsed.updatedAt === "string" ? parsed.updatedAt : null;
    const rowMs = parseTimestampMs(rowUpdated) ?? -1;
    const jsonMs = parseTimestampMs(jsonUpdated) ?? -1;
    const updatedAt = jsonMs > rowMs ? jsonUpdated : (rowUpdated ?? jsonUpdated);
    const children = parsed.children
      .filter((c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string")
      .map(child => ({
        ...child,
        img_url: (child as any).img_url || (child as any).img || ""
      }));
    return { status: "ok", complete, children, updatedAt };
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
      WHERE parent_comment_id IS NOT NULL AND parent_comment_id = ?
      ORDER BY first_seen_at ASC
    `, [rootId]);
    return { status: "ok", children: result.rows.map(mapRemoteChildRow) };
  } catch (err) {
    console.warn(`[comments] 外部扩容库读取子评论行失败 (${target.name}):`, err);
    return { status: "error", children: [] };
  }
}
