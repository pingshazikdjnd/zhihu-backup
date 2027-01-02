import { isAvatarUrlChanged, isSignificantCounterDelta, sha256 } from "../../utils/hash.js";
import {
  ensureRemoteCommentSchema,
  executeRemoteSql,
  executeRemoteSqlBatch,
  executeRemoteSqlWriteWithSchemaRecovery,
  listReadableCommentOffloadTargets,
  listReadableCommentOffloadTargetsWithStatus,
  type ExternalStorageTarget,
  type RemoteSqlStatement
} from "../external-storage/index.js";
import type { IngestCommentsByRootInput, IngestRootCommentInput } from "shared";
import {
  D1_MAX_SQL_PARAMS,
  INACTIVE_REMOTE_PROBE_TIMEOUT_MS,
  ROOT_BATCH_SIZE,
  archiveMergeChildren,
  buildPreviewReplies,
  canonicalizeChildrenForHash,
  childCommentsKey,
  chunkIdsForUpdate,
  clampInt,
  computeRootCommentHash,
  fetchOtherExternalChildHistory,
  fetchOtherExternalLiveRoots,
  fetchOtherSourceFreshness,
  isCrossSourceCandidateStale,
  mapRemoteChildRow,
  mapStoredChildRow,
  maxTimestampMs,
  mergeChildSourcesByTimestamp,
  mergeStoredChildrenLists,
  normalizeChildren,
  parseTimestampMs,
  planInactiveIncompleteRefreshes,
  probeInactiveIncompleteTimestamps,
  readStoredChildThread,
  runBatchedStatements,
  type ChildCommentRecord,
  type ChildSelectRow,
  type CommentsRootWriteEnv,
  type ExistingRootRow,
  type ExistingThreadRow,
  type StoredChildThread
} from "./shared.js";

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
    is_collapsed: Number(row.is_collapsed ?? 0) || 0,
    is_reviewing: Number(row.is_reviewing ?? 0) || 0,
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
const D1_REMOTE_WRITE_CONCURRENCY = 4;

export class OffloadWritePhaseError extends Error {
  readonly targetId: string;
  readonly writePhase: true = true;
  override readonly cause: unknown;

  constructor(targetId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause ?? "offload write failed"));
    this.name = "OffloadWritePhaseError";
    this.targetId = targetId;
    this.cause = cause;
  }
}

/**
 * 仅对 SQLite 系目标（cloudflare_d1 / turso）把同构多行 VALUES 合并成块，
 * 严格限制单条 SQL 绑定参数不超过 D1_MAX_SQL_PARAMS (90)，兼顾 D1 参数上限与 Workers 子请求预算。
 */
function appendChunkedMultiRowSql(
  targetList: RemoteSqlStatement[],
  rows: unknown[][],
  buildSql: (placeholdersSql: string) => string,
  customRowPlaceholder?: string,
  extraParams: unknown[] = []
): void {
  if (!rows.length) return;
  const colsPerRow = rows[0].length;
  const maxChunkParams = Math.max(1, D1_MAX_SQL_PARAMS - extraParams.length);
  const rowsPerChunk = Math.max(1, Math.floor(maxChunkParams / colsPerRow));
  const rowPlaceholder = customRowPlaceholder ?? `(${new Array(colsPerRow).fill("?").join(", ")})`;
  for (let i = 0; i < rows.length; i += rowsPerChunk) {
    const chunk = rows.slice(i, i + rowsPerChunk);
    const placeholdersSql = new Array(chunk.length).fill(rowPlaceholder).join(", ");
    const params: unknown[] = [];
    for (const row of chunk) params.push(...row);
    params.push(...extraParams);
    targetList.push({ sql: buildSql(placeholdersSql), params });
  }
}

/** 按批 flush 写语句：Turso 一批只占 1 个 Workers 子请求；D1 REST 使用有界并发，遇 no such table 自动重建表重试一次 */
async function flushRemoteStatements(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  size = REMOTE_WRITE_BATCH_SIZE
): Promise<void> {
  const effectiveSize = target.provider === "turso" ? Math.max(size, 50) : size;
  const writeOpts = target.provider === "cloudflare_d1" ? { concurrency: D1_REMOTE_WRITE_CONCURRENCY } : {};
  for (let i = 0; i < statements.length; i += effectiveSize) {
    await executeRemoteSqlWriteWithSchemaRecovery(target, statements.slice(i, i + effectiveSize), writeOpts);
  }
}

export async function replaceCommentsByRootOffloaded(
  input: IngestCommentsByRootInput,
  target: ExternalStorageTarget,
  env: CommentsRootWriteEnv,
  failedTargetIds?: Set<string>
) {
  const now = new Date().toISOString();
  await ensureRemoteCommentSchema(target);

  const uniqueRoots = new Map<string, IngestRootCommentInput>();
  for (const root of input.roots) uniqueRoots.set(root.id, root);
  const batchRootIds = Array.from(uniqueRoots.keys());

  // 远端现状：partial=true 中间批按本批根 ID IN 查询（保护 Turso 按行读配额，消除 O(R^2/20) 放大）
  const readBatchStatements: RemoteSqlStatement[] = [];
  let rootReadChunks = 0;
  let threadReadChunks = 0;
  if (input.partial) {
    if (batchRootIds.length > 0) {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
      for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
        const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        readBatchStatements.push({
          sql: `SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location,
                       is_author, is_top, is_featured, is_collapsed, is_reviewing, child_count, last_seen_at, deleted_at
                FROM comments
                WHERE content_pk = ? AND parent_comment_id IS NULL AND id IN (${placeholders})`,
          params: [input.contentPk, ...chunk]
        });
        rootReadChunks++;
      }
      for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
        const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        readBatchStatements.push({
          sql: `SELECT root_id, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
                FROM comment_threads
                WHERE content_pk = ? AND root_id IN (${placeholders})`,
          params: [input.contentPk, ...chunk]
        });
        threadReadChunks++;
      }
    }
  } else {
    readBatchStatements.push(
      {
        sql: `SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location,
                     is_author, is_top, is_featured, is_collapsed, is_reviewing, child_count, last_seen_at, deleted_at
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
    );
    rootReadChunks = 1;
    threadReadChunks = 1;
  }
  let expectedRemoteLegacyChunks = 0;
  if (batchRootIds.length > 0) {
    const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
    for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
      const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
      const placeholders = chunk.map(() => "?").join(", ");
      readBatchStatements.push({
        sql: `SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
                     img_url, time_text, location, likes, is_author, is_deleted, last_seen_at
              FROM comments
              WHERE content_pk = ? AND parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
              ORDER BY first_seen_at ASC`,
        params: [input.contentPk, ...chunk]
      });
      expectedRemoteLegacyChunks++;
    }
  }
  const batchResults = readBatchStatements.length > 0
    ? await executeRemoteSqlBatch(target, readBatchStatements)
    : [];
  const rootChunkResults = batchResults.slice(0, rootReadChunks);
  const threadChunkResults = batchResults.slice(rootReadChunks, rootReadChunks + threadReadChunks);
  const remoteLegacyResults = batchResults.slice(rootReadChunks + threadReadChunks);
  const existingRoots = rootChunkResults.flatMap(r => (r?.rows ?? []).map(toRemoteRootRow));
  const existingMap = new Map(existingRoots.map(row => [row.id, row]));
  const existingThreads = new Map(
    threadChunkResults.flatMap(r => (r?.rows ?? []).map(toRemoteThreadRow)).map(row => [row.root_id, row])
  );
  const remoteLegacyChildrenByRoot = new Map<string, ChildCommentRecord[]>();
  const remoteLegacyChildTsByRoot = new Map<string, Map<string, number | null>>();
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
        if (child.id) {
          let tsMap = remoteLegacyChildTsByRoot.get(parentId);
          if (!tsMap) {
            tsMap = new Map<string, number | null>();
            remoteLegacyChildTsByRoot.set(parentId, tsMap);
          }
          tsMap.set(child.id, parseTimestampMs(row.last_seen_at));
        }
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
    const hash = await computeRootCommentHash(root.content, img);
    prepared.push({ root, img, hash, children: normalizeChildren(root.children) });
  }

  const incomingRootIds = new Set(input.allRootIds ?? prepared.map(p => p.root.id));
  const isSqliteRemote = target.provider === "cloudflare_d1" || target.provider === "turso";

  // 1) 在任何远端写盘之前，先完成全部跨库只读查询与历史汇总（otherLiveRootsRes / mainLegacy / otherExternalHistory /
  //    remoteLegacyRootIds / mainR2StoredByRoot / storedBlobByRoot），避免写完根评论后读阶段失败留下半写污染。
  const otherReadableDiscovery = await listReadableCommentOffloadTargetsWithStatus(env.BUCKET).catch(() => ({
    targets: [] as ExternalStorageTarget[],
    failed: true,
    partialFailure: true
  }));
  const otherExternalTargets = otherReadableDiscovery.targets.filter(t => t.id !== target.id);
  const healthyOtherTargets = otherExternalTargets.filter(t => !failedTargetIds?.has(t.id));

  let mainHasHistoryForContent = false;
  if (prepared.length > 0) {
    try {
      const mainPresence = await env.DB.prepare(
        `SELECT (
           CASE WHEN EXISTS(SELECT 1 FROM comment_threads WHERE content_pk = ?)
                OR EXISTS(SELECT 1 FROM comments WHERE content_pk = ? AND (parent_comment_id IS NOT NULL OR child_count > 0))
           THEN 1 ELSE 0 END
         ) AS has_hist`
      ).bind(input.contentPk, input.contentPk).first<{ has_hist: number }>();
      mainHasHistoryForContent = Number(mainPresence?.has_hist ?? 0) === 1;
    } catch {
      mainHasHistoryForContent = true;
    }
  }
  const hasOtherSources = Boolean(
    otherReadableDiscovery.failed ||
      otherReadableDiscovery.partialFailure ||
      otherExternalTargets.length > 0 ||
      mainHasHistoryForContent
  );

  const transitionCandidateIds: string[] = [];
  const transitionRootIds = new Set<string>();
  const zeroReplyCompleteCandidateIds: string[] = [];
  const emptyIncomingHashPromise = sha256(JSON.stringify({ children: [], childCount: 0, complete: true }));
  const emptyIncomingHash = await emptyIncomingHashPromise;
  const incomingHashByRoot = new Map<string, string>();
  const rawFastPathCandidates: Array<{ rootId: string; existingThread: ExistingThreadRow }> = [];

  for (const { root, children } of prepared) {
    const existingThread = existingThreads.get(root.id);
    const hasChildren = children.length > 0;
    const isChildrenClosed = Boolean(root.isChildrenClosed);
    const childCount = Math.max(root.childCount, children.length);
    const isZeroReplyComplete = !input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete;
    if (isZeroReplyComplete) {
      zeroReplyCompleteCandidateIds.push(root.id);
      const hitZero =
        existingThread &&
        existingThread.incoming_hash === emptyIncomingHash &&
        existingThread.is_complete === 1 &&
        existingThread.thread_hash !== "";
      if (hitZero) {
        rawFastPathCandidates.push({ rootId: root.id, existingThread });
      }
    }
    if (hasChildren || childCount > 0) {
      const incomingHash = await sha256(JSON.stringify({
        children: hasChildren ? canonicalizeChildrenForHash(children) : [],
        childCount,
        complete: root.isChildrenComplete,
        ...(isChildrenClosed ? { closed: true } : {})
      }));
      incomingHashByRoot.set(root.id, incomingHash);
      if (hasChildren) {
        const prevLiveChildCount = Number(existingMap.get(root.id)?.child_count ?? existingThread?.child_count ?? 0);
        const reopenedFrozen =
          !isChildrenClosed &&
          existingThread?.is_complete === 2 &&
          (childCount > existingThread.child_count || childCount > prevLiveChildCount);
        const hitChild =
          !reopenedFrozen &&
          existingThread &&
          existingThread.incoming_hash === incomingHash &&
          existingThread.child_count >= childCount &&
          (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
          existingThread.thread_hash !== "";
        if (hitChild) {
          rawFastPathCandidates.push({ rootId: root.id, existingThread });
        }
      }
    }
  }

  const staleFastPathRootIds = new Set<string>();
  let crossSourceFreshnessUncertain = Boolean(
    otherReadableDiscovery.failed ||
      otherReadableDiscovery.partialFailure ||
      otherExternalTargets.length > healthyOtherTargets.length
  );
  if (rawFastPathCandidates.length > 0 && (healthyOtherTargets.length > 0 || mainHasHistoryForContent)) {
    const freshnessMap = await fetchOtherSourceFreshness({
      contentPk: input.contentPk,
      rootIds: rawFastPathCandidates.map(c => c.rootId),
      mainDatabase: mainHasHistoryForContent ? env.DB : null,
      remoteTargets: healthyOtherTargets,
      probeTimeoutMs: env.inactiveProbeTimeoutMs,
      onProbeFailure: () => {
        crossSourceFreshnessUncertain = true;
      }
    });
    for (const candidate of rawFastPathCandidates) {
      if (isCrossSourceCandidateStale(candidate.existingThread, freshnessMap.get(candidate.rootId))) {
        staleFastPathRootIds.add(candidate.rootId);
      }
    }
  }
  // 跨源发现或新鲜度探测不完整时，严禁让非完整态（is_complete !== 1）线程走快路径跳过状态转换协调
  if (crossSourceFreshnessUncertain && rawFastPathCandidates.length > 0) {
    for (const candidate of rawFastPathCandidates) {
      if (candidate.existingThread.is_complete !== 1) {
        staleFastPathRootIds.add(candidate.rootId);
      }
    }
  }

  for (const { root, children } of prepared) {
    const existingThread = existingThreads.get(root.id);
    const hasChildren = children.length > 0;
    const isChildrenClosed = Boolean(root.isChildrenClosed);
    const childCount = Math.max(root.childCount, children.length);
    const isZeroReplyComplete = !input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete;
    if (!hasChildren && !isZeroReplyComplete) continue;
    let willHitFastPath = false;
    if (isZeroReplyComplete) {
      willHitFastPath =
        Boolean(
          existingThread &&
            existingThread.incoming_hash === emptyIncomingHash &&
            existingThread.is_complete === 1 &&
            existingThread.thread_hash !== ""
        ) && !staleFastPathRootIds.has(root.id);
    } else if (hasChildren) {
      const incomingHash = incomingHashByRoot.get(root.id)!;
      const prevLiveChildCount = Number(existingMap.get(root.id)?.child_count ?? existingThread?.child_count ?? 0);
      const reopenedFrozen =
        !isChildrenClosed &&
        existingThread?.is_complete === 2 &&
        (childCount > existingThread.child_count || childCount > prevLiveChildCount);
      willHitFastPath =
        Boolean(
          !reopenedFrozen &&
            existingThread &&
            existingThread.incoming_hash === incomingHash &&
            existingThread.child_count >= childCount &&
            (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
            existingThread.thread_hash !== ""
        ) && !staleFastPathRootIds.has(root.id);
    }
    const isTransitionRoot =
      !willHitFastPath &&
      (!existingThread ||
        existingThread.is_complete !== 1 ||
        staleFastPathRootIds.has(root.id) ||
        hasOtherSources);
    if (isTransitionRoot) {
      transitionRootIds.add(root.id);
      transitionCandidateIds.push(root.id);
    }
  }

  const mainLegacyRootIds = new Set<string>();
  const mainLegacyThreadChildCountByRoot = new Map<string, number>();
  const mainLegacyChildrenByRoot = new Map<string, ChildCommentRecord[]>();
  const mainLegacyChildTsByRoot = new Map<string, Map<string, number | null>>();
  let mainLegacyQueryFailed = false;
  const remoteLegacyRootIds = new Set<string>();
  let remoteLegacyQueryFailed = false;

  const [otherLiveRootsRes, mainLegacyResult, otherExternalHistory] = await Promise.all([
    !input.partial
      ? fetchOtherExternalLiveRoots({
          bucket: env.BUCKET,
          contentPk: input.contentPk,
          excludeTargetId: target.id,
          failedTargetIds,
          mainDatabase: env.DB
        })
      : Promise.resolve({ failed: false, roots: [] }),
    (async () => {
      if (transitionCandidateIds.length === 0) return;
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
                     img_url, time_text, location, likes, is_author, is_deleted, last_seen_at
              FROM comments
              WHERE content_pk = ? AND parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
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
            if (child.id) {
              let tsMap = mainLegacyChildTsByRoot.get(parentId);
              if (!tsMap) {
                tsMap = new Map<string, number | null>();
                mainLegacyChildTsByRoot.set(parentId, tsMap);
              }
              tsMap.set(child.id, parseTimestampMs(row.last_seen_at));
            }
          }
        }
      } catch {
        mainLegacyQueryFailed = true;
      }
    })(),
    transitionCandidateIds.length > 0
      ? fetchOtherExternalChildHistory({
          bucket: env.BUCKET,
          contentPk: input.contentPk,
          rootIds: transitionCandidateIds,
          excludeTargetId: target.id,
          failedTargetIds
        })
      : Promise.resolve({
          failed: false,
          childrenByRoot: new Map<string, ChildCommentRecord[]>(),
          rootIdsWithData: new Set<string>(),
          latestTsByRoot: new Map<string, number | null>(),
          childTsByRoot: new Map<string, Map<string, number | null>>()
        })
  ]);
  void mainLegacyResult;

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

  const mainR2ReadIds: string[] = [];
  const mergeRootIds: string[] = [];
  for (const { root, children } of prepared) {
    const existingThread = existingThreads.get(root.id);
    const hasChildren = children.length > 0;
    const childCount = Math.max(root.childCount, children.length);
    const isChildrenClosed = Boolean(root.isChildrenClosed);
    const isZeroReplyComplete = !input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete;
    const isTransitionRoot = transitionRootIds.has(root.id);
    if (isZeroReplyComplete) {
      const hitZeroFastPath =
        !staleFastPathRootIds.has(root.id) &&
        existingThread &&
        existingThread.incoming_hash === emptyIncomingHash &&
        existingThread.is_complete === 1 &&
        existingThread.thread_hash !== "";
      if (!hitZeroFastPath) {
        if (!mainLegacyQueryFailed && mainLegacyRootIds.has(root.id) && isTransitionRoot) {
          mainR2ReadIds.push(root.id);
        }
        if (
          existingThreads.has(root.id) ||
          Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
          remoteLegacyRootIds.has(root.id) ||
          remoteLegacyChildrenByRoot.has(root.id)
        ) {
          mergeRootIds.push(root.id);
        }
      }
      continue;
    }
    if (!hasChildren) continue;
    const incomingHash = incomingHashByRoot.get(root.id)!;
    const prevLiveChildCount = Number(existingMap.get(root.id)?.child_count ?? existingThread?.child_count ?? 0);
    const reopenedFrozen =
      !isChildrenClosed &&
      existingThread?.is_complete === 2 &&
      (childCount > existingThread.child_count || childCount > prevLiveChildCount);
    const hitFastPath =
      !staleFastPathRootIds.has(root.id) &&
      !reopenedFrozen &&
      existingThread &&
      existingThread.incoming_hash === incomingHash &&
      existingThread.child_count >= childCount &&
      (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
      existingThread.thread_hash !== "";
    if (hitFastPath) continue;
    if (!mainLegacyQueryFailed && mainLegacyRootIds.has(root.id) && isTransitionRoot) {
      mainR2ReadIds.push(root.id);
    }
    if (
      !root.isChildrenComplete ||
      existingThreads.has(root.id) ||
      Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
      remoteLegacyChildrenByRoot.has(root.id)
    ) {
      mergeRootIds.push(root.id);
    }
  }

  const mainR2StoredByRoot = new Map<string, StoredChildThread>();
  const storedBlobByRoot = new Map<string, string | null>();
  const storedBlobUpdatedAtByRoot = new Map<string, string | null>();
  await Promise.all([
    (async () => {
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
    })(),
    (async () => {
      if (mergeRootIds.length === 0) return;
      if (isSqliteRemote) {
        const chunkStatements: RemoteSqlStatement[] = [];
        const chunks: string[][] = [];
        for (let i = 0; i < mergeRootIds.length; i += D1_MAX_SQL_PARAMS) {
          const chunk = mergeRootIds.slice(i, i + D1_MAX_SQL_PARAMS);
          chunks.push(chunk);
          const placeholders = chunk.map(() => "?").join(", ");
          chunkStatements.push({
            sql: `SELECT root_id, payload_json, updated_at FROM child_comment_blobs WHERE root_id IN (${placeholders})`,
            params: chunk
          });
        }
        const readRes = await executeRemoteSqlBatch(target, chunkStatements).catch(() => null);
        chunks.forEach((chunk, chunkIdx) => {
          const chunkRes = readRes?.[chunkIdx];
          if (!chunkRes) {
            for (const rootId of chunk) storedBlobByRoot.set(rootId, null);
            return;
          }
          const byRoot = new Map<string, string>();
          const byRootUpdatedAt = new Map<string, string | null>();
          for (const row of chunkRes.rows ?? []) {
            const rid = row.root_id == null ? "" : String(row.root_id);
            if (rid && typeof row.payload_json === "string") {
              byRoot.set(rid, row.payload_json);
              byRootUpdatedAt.set(rid, row.updated_at == null ? null : String(row.updated_at));
            }
          }
          for (const rootId of chunk) {
            storedBlobByRoot.set(rootId, byRoot.get(rootId) ?? "");
            storedBlobUpdatedAtByRoot.set(rootId, byRootUpdatedAt.get(rootId) ?? null);
          }
        });
      } else {
        const readResults = await executeRemoteSqlBatch(
          target,
          mergeRootIds.map(rootId => ({
            sql: `SELECT payload_json, updated_at FROM child_comment_blobs WHERE root_id = ?`,
            params: [rootId]
          }))
        ).catch(() => null);
        mergeRootIds.forEach((rootId, index) => {
          if (!readResults) {
            storedBlobByRoot.set(rootId, null);
            return;
          }
          const row = readResults[index]?.rows[0];
          const raw = row?.payload_json;
          storedBlobByRoot.set(rootId, typeof raw === "string" ? raw : "");
          storedBlobUpdatedAtByRoot.set(rootId, row?.updated_at == null ? null : String(row.updated_at));
        });
      }
    })()
  ]);

  // 命中「已确认收敛」快路径的根（rootId → 外部库现有 synced_at）；
  // 以及全量对账时已经软删、不在本次 incoming 里的根（可能在其他库留下更晚的失败记录）。
  const confirmedFastPathRoots = new Map<string, string | null>();
  const alreadyDeletedRoots: ExistingRootRow[] = [];

  let added = 0;
  let updated = 0;
  let deleted = 0;
  let refreshed = 0;
  let statusUpdated = false;

  // 2) 在内存汇总全部根评论 & 楼中楼 SQL 变更（按 D1_MAX_SQL_PARAMS 分块多行 VALUES/upsert，消除逐条 UPDATE 子请求爆炸）
  const rootStatements: RemoteSqlStatement[] = [];
  const newRootParamRows: unknown[][] = [];
  const explicitDeleteRows: unknown[][] = [];
  const bumpedChildCountMap = new Map<string, number>();
  const updatedRootRows: unknown[][] = [];
  const refreshedRootRows: unknown[][] = [];
  const staleDeletedBumpIds: string[] = [];

  for (const { root, img, hash, children } of prepared) {
    const exists = existingMap.get(root.id);
    const liveChildCount = Math.max(root.childCount, children.length);

    if (!exists) {
      const explicitDeleted = root.isDeleted === true ? 1 : 0;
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
        root.isCollapsed ? 1 : 0,
        root.isReviewing ? 1 : 0,
        hash,
        liveChildCount,
        now,
        now,
        explicitDeleted,
        explicitDeleted ? now : null
      ]);
      added++;
      continue;
    }

    const explicitDeleted = root.isDeleted === true ? 1 : 0;
    if (explicitDeleted === 1) {
      // 防删归档：原站返回 is_delete=true 墓碑时绝不覆盖已备份的 author_name / content_md / likes / comment_hash
      const nextChildCount = Math.max(Number(exists.child_count ?? 0), liveChildCount);
      if (exists.is_deleted === 0) {
        explicitDeleteRows.push([root.id, nextChildCount]);
        deleted++;
      } else {
        const bumpedChildCount = nextChildCount > Number(exists.child_count ?? 0);
        if (bumpedChildCount) {
          bumpedChildCountMap.set(root.id, nextChildCount);
          refreshed++;
        }
        // 显式墓碑已是权威删除确认：即使在 partial 批次也要参与非活跃库过期活根收敛
        alreadyDeletedRoots.push(bumpedChildCount ? { ...exists, last_seen_at: now } : exists);
      }
      continue;
    }

    const isRevived = exists.is_deleted === 1;
    if (exists.comment_hash !== hash || isRevived) {
      // 入参省略徽标字段时保留库内已有值：不能把「没传」当成 false 冲掉已有的答主/置顶/精选/折叠/审核标记
      const updateIsAuthor = root.isAuthor !== undefined ? (root.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
      const updateIsTop = root.isTop !== undefined ? (root.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
      const updateIsFeatured = root.isFeatured !== undefined ? (root.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
      const updateIsCollapsed = root.isCollapsed !== undefined ? (root.isCollapsed ? 1 : 0) : Number(exists.is_collapsed ?? 0);
      const updateIsReviewing = root.isReviewing !== undefined ? (root.isReviewing ? 1 : 0) : Number(exists.is_reviewing ?? 0);
      updatedRootRows.push([
        root.id,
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
        updateIsCollapsed,
        updateIsReviewing,
        hash,
        liveChildCount
      ]);
      updated++;
      continue;
    }

    const nextAuthor = root.author || "";
    // 入参省略徽标字段时保留库内已有值，避免弱数据源把已有的标记刷成 0
    const nextIsAuthor = root.isAuthor !== undefined ? (root.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
    const nextIsTop = root.isTop !== undefined ? (root.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
    const nextIsFeatured = root.isFeatured !== undefined ? (root.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
    const nextIsCollapsed = root.isCollapsed !== undefined ? (root.isCollapsed ? 1 : 0) : Number(exists.is_collapsed ?? 0);
    const nextIsReviewing = root.isReviewing !== undefined ? (root.isReviewing ? 1 : 0) : Number(exists.is_reviewing ?? 0);
    const nextTime = root.time || "";
    const nextLocation = root.location || "";
    const needsRefresh =
      isAvatarUrlChanged(exists.author_avatar, root.authorAvatar) ||
      isSignificantCounterDelta(exists.likes, root.likes) ||
      (nextTime !== "" && (exists.time_text || "") !== nextTime) ||
      (nextLocation !== "" && (exists.location || "") !== nextLocation) ||
      Number(exists.child_count ?? 0) !== liveChildCount ||
      (nextAuthor !== "" && (exists.author_name || "") !== nextAuthor) ||
      Number(exists.is_author ?? 0) !== nextIsAuthor ||
      Number(exists.is_top ?? 0) !== nextIsTop ||
      Number(exists.is_featured ?? 0) !== nextIsFeatured ||
      Number(exists.is_collapsed ?? 0) !== nextIsCollapsed ||
      Number(exists.is_reviewing ?? 0) !== nextIsReviewing;

    if (needsRefresh) {
      refreshed++;
      refreshedRootRows.push([
        root.id,
        root.author,
        root.authorAvatar ?? "",
        root.likes,
        nextTime,
        nextLocation,
        liveChildCount,
        nextIsAuthor,
        nextIsTop,
        nextIsFeatured,
        nextIsCollapsed,
        nextIsReviewing,
        explicitDeleted
      ]);
    }
  }

  if (!input.partial) {
    for (const stale of otherLiveRootsRes.roots) {
      if (incomingRootIds.has(stale.id)) continue;
      const exists = existingMap.get(stale.id);
      if (exists) {
        if (exists.is_deleted === 1) {
          const curTs = parseTimestampMs(exists.last_seen_at) ?? 0;
          const staleTs = parseTimestampMs(stale.last_seen_at) ?? 0;
          if (curTs < staleTs) {
            staleDeletedBumpIds.push(stale.id);
          }
        }
        continue;
      }
      newRootParamRows.push([
        stale.id,
        stale.content_pk || input.contentPk,
        stale.author_name ?? "",
        stale.author_avatar ?? "",
        stale.content_md ?? "",
        stale.img_url ?? "",
        stale.time_text ?? "",
        stale.location ?? "",
        stale.likes,
        stale.is_author,
        stale.is_top,
        stale.is_featured,
        stale.is_collapsed,
        stale.is_reviewing,
        stale.comment_hash,
        stale.child_count,
        stale.first_seen_at || now,
        now,
        1,
        now
      ]);
      deleted++;
    }
  }

  const deleteIds: string[] = [];
  if (!input.partial) {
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
  }

  const blobStatements: RemoteSqlStatement[] = [];
  const threadStatements: RemoteSqlStatement[] = [];
  const lastSeenBumpStatements: RemoteSqlStatement[] = [];
  const blobUpsertRows: unknown[][] = [];
  const threadUpsertRows: unknown[][] = [];
  const threadCountOnlyKeepRows: unknown[][] = [];
  const threadCountOnlyClosedRows: unknown[][] = [];
  let threadArchiveFailures = 0;

  // 0 活回复归档/迁移失败：不写空快照，但必须留下待重试线程索引行（is_complete=0, incoming_hash=""），
  // 供 listRootComments 的 needs_thread_retry 与爬虫重抓消费；child_count 保留既有历史水位。
  const pushZeroReplyArchiveRetryRow = (
    rootId: string,
    existingThread: ExistingThreadRow | undefined
  ): void => {
    threadArchiveFailures++;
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
      const emptyIncomingHash = await emptyIncomingHashPromise;
      const isTransitionRoot = transitionRootIds.has(root.id);
      if (
        !staleFastPathRootIds.has(root.id) &&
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
      const otherExternalList = isTransitionRoot ? (otherExternalHistory.childrenByRoot.get(root.id) ?? []) : [];
      const hadOtherExternalData = isTransitionRoot && (
        otherExternalHistory.failed ||
        otherExternalHistory.rootIdsWithData.has(root.id) ||
        otherExternalList.length > 0
      );
      if (!hadRemoteThreadData && existingRootChildCount === 0 && !hadMainLegacyData && !hadRemoteLegacyData && !hadOtherExternalData) {
        continue;
      }

      const raw = storedBlobByRoot.get(root.id);
      if (mainLegacyQueryFailed || remoteLegacyQueryFailed || (isTransitionRoot && otherExternalHistory.failed) || raw === null || remoteLegacyReadFailed) {
        pushZeroReplyArchiveRetryRow(root.id, existingThread);
        continue;
      }

      const remoteLegacyList = remoteLegacyChildrenByRoot.get(root.id) ?? [];
      const remoteLegacyItemTs = remoteLegacyChildTsByRoot.get(root.id);
      let remoteBlobChildren: ChildCommentRecord[] = [];
      let hasRemoteBlob = false;
      let parsedBlobInvalid = false;
      let parsedBlobComplete = false;
      let remoteBlobUpdatedAt: unknown = null;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown; updatedAt?: unknown } | null;
          if (!parsed || !Array.isArray(parsed.children)) {
            parsedBlobInvalid = true;
          } else {
            hasRemoteBlob = true;
            parsedBlobComplete = parsed.complete === true;
            remoteBlobUpdatedAt = parsed.updatedAt;
            remoteBlobChildren = parsed.children.filter(
              (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
            );
          }
        } catch {
          parsedBlobInvalid = true;
        }
      }

      if (parsedBlobInvalid) {
        pushZeroReplyArchiveRetryRow(root.id, existingThread);
        continue;
      }

      // 迁移前主库有历史线程/子评论，或跨库切回：从主 R2/主 D1 及其他外部库捞回并按真实内容时间戳合并后再标已删归档
      const mainLegacyList = mainLegacyChildrenByRoot.get(root.id) ?? [];
      const mainLegacyItemTs = mainLegacyChildTsByRoot.get(root.id);
      const needsMainHistory = (isTransitionRoot || !parsedBlobComplete) && hadMainLegacyData;
      const mainSources: Array<{ children: ChildCommentRecord[]; tsMs: number | null; itemTsById?: ReadonlyMap<string, number | null> }> = [];
      if (needsMainHistory) {
        const mainStored = mainR2StoredByRoot.get(root.id)
          ?? await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
        if (mainStored.status === "error") {
          console.warn(`[comments] skip offload archive empty for ${root.id}: main R2 object unreadable`);
          pushZeroReplyArchiveRetryRow(root.id, existingThread);
          continue;
        }
        if (mainStored.status === "ok") {
          const mainBlobTsMs = maxTimestampMs(mainStored.updatedAt);
          if (!mainStored.complete) {
            mainSources.push({ children: mainLegacyList, tsMs: null, itemTsById: mainLegacyItemTs });
          }
          mainSources.push({ children: mainStored.children, tsMs: mainBlobTsMs });
        } else {
          mainSources.push({ children: mainLegacyList, tsMs: null, itemTsById: mainLegacyItemTs });
        }
      }

      const remoteHistoryTsMs = maxTimestampMs(
        storedBlobUpdatedAtByRoot.get(root.id),
        remoteBlobUpdatedAt
      );
      const remoteSources: Array<{ children: ChildCommentRecord[]; tsMs: number | null; itemTsById?: ReadonlyMap<string, number | null> }> =
        hasRemoteBlob
          ? (!parsedBlobComplete
              ? [
                  { children: remoteLegacyList, tsMs: null, itemTsById: remoteLegacyItemTs },
                  { children: remoteBlobChildren, tsMs: remoteHistoryTsMs }
                ]
              : [{ children: remoteBlobChildren, tsMs: remoteHistoryTsMs }])
          : [{ children: remoteLegacyList, tsMs: null, itemTsById: remoteLegacyItemTs }];
      const otherExternalTsMs =
        (isTransitionRoot || !parsedBlobComplete) && otherExternalList.length > 0
          ? (otherExternalHistory.latestTsByRoot.get(root.id) ?? null)
          : null;
      const otherExternalItemTs =
        (isTransitionRoot || !parsedBlobComplete) && otherExternalList.length > 0
          ? otherExternalHistory.childTsByRoot.get(root.id)
          : undefined;
      const prevChildren = mergeChildSourcesByTimestamp([
        ...(
          (isTransitionRoot || !parsedBlobComplete) && otherExternalList.length > 0
            ? [{ children: otherExternalList, tsMs: otherExternalTsMs, itemTsById: otherExternalItemTs }]
            : []
        ),
        ...mainSources,
        ...remoteSources
      ]);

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
    const incomingHash =
      incomingHashByRoot.get(root.id) ??
      (await sha256(JSON.stringify({
        children,
        childCount,
        complete: root.isChildrenComplete,
        ...(isChildrenClosed ? { closed: true } : {})
      })));

    // 完全重复的同步：0 次外部库写入（与主库快路径一致的判定条件）
    const prevLiveChildCount = Number(existingMap.get(root.id)?.child_count ?? existingThread?.child_count ?? 0);
    const childCountGrew =
      Boolean(existingThread) &&
      (childCount > existingThread!.child_count || childCount > prevLiveChildCount);
    const grewWithoutChildren =
      !hasChildren &&
      !isChildrenClosed &&
      (existingThread?.is_complete === 1 || existingThread?.is_complete === 2) &&
      childCountGrew;
    const reopenedFrozen = !isChildrenClosed && existingThread?.is_complete === 2 && childCountGrew;
    if (
      !staleFastPathRootIds.has(root.id) &&
      !grewWithoutChildren &&
      !reopenedFrozen &&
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

    // 子评论尚未抓取（或页 0 遇闭评）：保留已有楼中楼 JSON/哈希/预览与归档计数；
    // 闭评置 2 冻结；原先完整（is_complete=1）且 childCount 相对归档计数或现网计数增长但未带回子评论时降级置 0 触发补抓，否则保留原 is_complete。
    if (!hasChildren) {
      const desiredComplete = isChildrenClosed
        ? 2
        : grewWithoutChildren
        ? 0
        : (existingThread?.is_complete ?? 0);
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
      if (isChildrenClosed || grewWithoutChildren) {
        threadCountOnlyClosedRows.push(rowParams);
      } else {
        threadCountOnlyKeepRows.push(rowParams);
      }
      continue;
    }

    const key = childCommentsKey(root.id);
    const remoteLegacyList = remoteLegacyChildrenByRoot.get(root.id) ?? [];
    const remoteLegacyItemTs = remoteLegacyChildTsByRoot.get(root.id);
    const mainLegacyList = mainLegacyChildrenByRoot.get(root.id) ?? [];
    const mainLegacyItemTs = mainLegacyChildTsByRoot.get(root.id);
    const isTransitionRoot = transitionRootIds.has(root.id);
    const otherExternalList = isTransitionRoot ? (otherExternalHistory.childrenByRoot.get(root.id) ?? []) : [];
    let readFailed: boolean =
      remoteLegacyReadFailed || (isTransitionRoot && (mainLegacyQueryFailed || otherExternalHistory.failed));

    const mainSources: Array<{ children: ChildCommentRecord[]; tsMs: number | null; itemTsById?: ReadonlyMap<string, number | null> }> = [];
    if (isTransitionRoot && !mainLegacyQueryFailed && mainLegacyRootIds.has(root.id)) {
      const mainStored = mainR2StoredByRoot.get(root.id)
        ?? await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
      if (mainStored.status === "error") {
        readFailed = true;
      } else if (mainStored.status === "ok") {
        const mainBlobTsMs = maxTimestampMs(mainStored.updatedAt);
        if (!mainStored.complete) {
          mainSources.push({ children: mainLegacyList, tsMs: null, itemTsById: mainLegacyItemTs });
        }
        mainSources.push({ children: mainStored.children, tsMs: mainBlobTsMs });
      } else {
        mainSources.push({ children: mainLegacyList, tsMs: null, itemTsById: mainLegacyItemTs });
      }
    }

    let remoteBlobChildren: ChildCommentRecord[] = [];
    let hasRemoteBlob = false;
    let parsedRemoteBlobComplete = false;
    let remoteBlobUpdatedAt: unknown = null;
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
          const parsed = JSON.parse(raw) as { children?: unknown; complete?: unknown; updatedAt?: unknown } | null;
          if (!parsed || !Array.isArray(parsed.children)) {
            readFailed = true;
          } else {
            hasRemoteBlob = true;
            parsedRemoteBlobComplete = parsed.complete === true;
            remoteBlobUpdatedAt = parsed.updatedAt;
            remoteBlobChildren = parsed.children.filter(
              (c): c is ChildCommentRecord => !!c && typeof c === "object" && typeof (c as any).id === "string"
            );
          }
        } catch {
          readFailed = true;
        }
      }
    }

    const remoteBlobTsMs = maxTimestampMs(storedBlobUpdatedAtByRoot.get(root.id), remoteBlobUpdatedAt);
    const remoteSources: Array<{ children: ChildCommentRecord[]; tsMs: number | null; itemTsById?: ReadonlyMap<string, number | null> }> =
      hasRemoteBlob
        ? (!parsedRemoteBlobComplete
            ? [
                { children: remoteLegacyList, tsMs: null, itemTsById: remoteLegacyItemTs },
                { children: remoteBlobChildren, tsMs: remoteBlobTsMs }
              ]
            : [{ children: remoteBlobChildren, tsMs: remoteBlobTsMs }])
        : [{ children: remoteLegacyList, tsMs: null, itemTsById: remoteLegacyItemTs }];

    const combinedBaseChildren = mergeChildSourcesByTimestamp([
      {
        children: otherExternalList,
        tsMs: isTransitionRoot ? (otherExternalHistory.latestTsByRoot.get(root.id) ?? null) : null,
        itemTsById: isTransitionRoot ? otherExternalHistory.childTsByRoot.get(root.id) : undefined
      },
      ...mainSources,
      ...remoteSources
    ]);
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
    const nextThreadHash = await sha256(JSON.stringify({
      children: canonicalizeChildrenForHash(childrenToStore),
      complete
    }));
    const targetIsComplete = complete
      ? 1
      : (isChildrenClosed || (existingThread?.is_complete === 2 && !childCountGrew))
        ? 2
        : 0;

    let isComplete: number;
    let storedThreadHash: string;
    let storedIncomingHash = incomingHash;
    if (readFailed) {
      threadArchiveFailures++;
      console.warn(`[comments] 跳过外部库楼中楼写入 (${root.id}): 旧 JSON 不可读`);
      isComplete = complete ? 0 : (existingThread?.is_complete === 2 && !childCountGrew ? 2 : 0);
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

    const storedPreviewJson = readFailed && existingThread
      ? (existingThread.preview_json ?? "[]")
      : previewJson;

    if (
      existingThread &&
      existingThread.incoming_hash === storedIncomingHash &&
      existingThread.child_count === effectiveChildCount &&
      existingThread.preview_json === storedPreviewJson &&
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
      storedPreviewJson,
      now
    ]);
  }

  // 若全量对账期间未能完整扫描其他可读历史写入库（otherLiveRootsRes.failed），
  // 为首个存活根保留待重试状态（is_complete=0, incoming_hash=''），避免被跳过的历史写入库被永久免除后续全量对账。
  if (!input.partial && otherLiveRootsRes.failed && prepared.length > 0) {
    const anchor = prepared.find(p => p.root.isDeleted !== true);
    if (anchor) {
      confirmedFastPathRoots.delete(anchor.root.id);
      const existingAnchorThread = existingThreads.get(anchor.root.id);
      const anchorCount = Math.max(
        anchor.root.childCount,
        anchor.children.length,
        existingAnchorThread?.child_count ?? 0,
        Number(existingMap.get(anchor.root.id)?.child_count ?? 0)
      );
      const idxInUpsert = threadUpsertRows.findIndex(r => r[0] === anchor.root.id);
      if (idxInUpsert >= 0) {
        threadUpsertRows[idxInUpsert][4] = 0;
        threadUpsertRows[idxInUpsert][6] = "";
      } else {
        const idxKeep = threadCountOnlyKeepRows.findIndex(r => r[0] === anchor.root.id);
        const idxClosed = threadCountOnlyClosedRows.findIndex(r => r[0] === anchor.root.id);
        const removedRow = idxKeep >= 0
          ? threadCountOnlyKeepRows.splice(idxKeep, 1)[0]
          : idxClosed >= 0
          ? threadCountOnlyClosedRows.splice(idxClosed, 1)[0]
          : null;
        const baseThreadHash = removedRow ? String(removedRow[5] ?? "") : (existingAnchorThread?.thread_hash ?? "");
        const basePreview = removedRow ? String(removedRow[7] ?? "[]") : (existingAnchorThread?.preview_json ?? "[]");
        if (removedRow !== null || !existingAnchorThread || existingAnchorThread.is_complete !== 0 || existingAnchorThread.incoming_hash !== "") {
          threadUpsertRows.push([
            anchor.root.id,
            input.contentPk,
            childCommentsKey(anchor.root.id),
            anchorCount,
            0,
            baseThreadHash,
            "",
            basePreview,
            now
          ]);
        }
      }
    }
  }

  // 「已确认收敛却命中快路径」时按需探测非活跃库（主 D1 + 其他非 archive 可读外部库）：
  // 只有对方存在更晚的未完成活根，才追加一条轻量 synced_at / last_seen_at 刷新；
  // 任何非活跃库查询异常都在探测内部吞掉，绝不影响当前写入；无匹配时保持 0 外部库写入。
  const deletedLastSeenTargetMap = new Map<string, string>();
  for (const id of staleDeletedBumpIds) {
    deletedLastSeenTargetMap.set(id, now);
  }
  if (confirmedFastPathRoots.size > 0 || alreadyDeletedRoots.length > 0) {
    const otherReadableTargets = (await listReadableCommentOffloadTargets(env.BUCKET).catch(() => []))
      .filter(t => t.id !== target.id && t.storageRole !== "archive" && !failedTargetIds?.has(t.id));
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
        threadStatements.push({
          sql: `UPDATE comment_threads SET synced_at = ? WHERE root_id IN (${placeholders})`,
          params: [plan.threadBumpIso, ...chunk]
        });
      }
      for (const id of plan.deletedRootIds) {
        deletedLastSeenTargetMap.set(id, plan.deletedBumpIso);
      }
    }
  }

  // 将所有 comments 表根级写操作统一按 D1_MAX_SQL_PARAMS 分块打包为多行 upsert / VALUES 批量更新，
  // 且保证同次 batch 内每个 comments.id 至多被修改一次，从而安全支持 cloudflare_d1 有界并发。
  const bumpedChildCountRows: unknown[][] = [];
  for (const [id, nextChildCount] of bumpedChildCountMap) {
    const bumpTs = deletedLastSeenTargetMap.get(id) ?? now;
    deletedLastSeenTargetMap.delete(id);
    bumpedChildCountRows.push([id, nextChildCount, bumpTs]);
  }
  if (explicitDeleteRows.length > 0) {
    if (isSqliteRemote) {
      appendChunkedMultiRowSql(
        rootStatements,
        explicitDeleteRows,
        placeholders => `
          WITH v(id, next_child_count) AS (VALUES ${placeholders})
          UPDATE comments
          SET is_deleted = 1,
              deleted_at = COALESCE(comments.deleted_at, ?),
              last_seen_at = ?,
              child_count = MAX(COALESCE(comments.child_count, 0), v.next_child_count)
          FROM v
          WHERE comments.id = v.id
        `,
        undefined,
        [now, now]
      );
    } else {
      for (const [id, nextChildCount] of explicitDeleteRows) {
        rootStatements.push({
          sql: `
            UPDATE comments
            SET is_deleted = 1,
                deleted_at = COALESCE(deleted_at, ?),
                last_seen_at = ?,
                child_count = MAX(COALESCE(child_count, 0), ?)
            WHERE id = ?
          `,
          params: [now, now, nextChildCount, id]
        });
      }
    }
  }
  if (bumpedChildCountRows.length > 0) {
    if (isSqliteRemote) {
      appendChunkedMultiRowSql(
        rootStatements,
        bumpedChildCountRows,
        placeholders => `
          WITH v(id, next_child_count, bump_ts) AS (VALUES ${placeholders})
          UPDATE comments
          SET child_count = v.next_child_count,
              last_seen_at = v.bump_ts
          FROM v
          WHERE comments.id = v.id
        `
      );
    } else {
      for (const [id, nextChildCount, bumpTs] of bumpedChildCountRows) {
        rootStatements.push({
          sql: `UPDATE comments SET child_count = ?, last_seen_at = ? WHERE id = ?`,
          params: [nextChildCount, bumpTs, id]
        });
      }
    }
  }
  if (updatedRootRows.length > 0) {
    if (isSqliteRemote) {
      appendChunkedMultiRowSql(
        rootStatements,
        updatedRootRows,
        placeholders => `
          WITH v(
            id, author_name, author_avatar, content_md, img_url, time_text, location,
            likes, is_author, is_top, is_featured, is_collapsed, is_reviewing, comment_hash, child_count
          ) AS (VALUES ${placeholders})
          UPDATE comments
          SET parent_comment_id = NULL,
              author_name = COALESCE(NULLIF(v.author_name, ''), comments.author_name),
              author_avatar = COALESCE(NULLIF(v.author_avatar, ''), comments.author_avatar),
              be_replied = NULL,
              content_md = COALESCE(NULLIF(v.content_md, ''), comments.content_md),
              img_url = COALESCE(NULLIF(v.img_url, ''), comments.img_url),
              time_text = COALESCE(NULLIF(v.time_text, ''), comments.time_text),
              location = COALESCE(NULLIF(v.location, ''), comments.location),
              likes = v.likes,
              is_author = v.is_author,
              is_top = v.is_top,
              is_featured = v.is_featured,
              is_collapsed = v.is_collapsed,
              is_reviewing = v.is_reviewing,
              comment_hash = v.comment_hash,
              child_count = v.child_count,
              last_seen_at = ?,
              is_deleted = 0,
              deleted_at = NULL
          FROM v
          WHERE comments.id = v.id
        `,
        undefined,
        [now]
      );
    } else {
      for (const [
        id, author, authorAvatar, content, imgVal, timeVal, locVal,
        likes, isAuthor, isTop, isFeatured, isCollapsed, isReviewing, hashVal, liveChildCount
      ] of updatedRootRows) {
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
                likes = ?, is_author = ?, is_top = ?, is_featured = ?, is_collapsed = ?, is_reviewing = ?,
                comment_hash = ?, child_count = ?, last_seen_at = ?,
                is_deleted = 0, deleted_at = NULL
            WHERE id = ?
          `,
          params: [
            author, authorAvatar, content, imgVal, timeVal, locVal,
            likes, isAuthor, isTop, isFeatured, isCollapsed, isReviewing, hashVal, liveChildCount, now, id
          ]
        });
      }
    }
  }
  if (refreshedRootRows.length > 0) {
    if (isSqliteRemote) {
      appendChunkedMultiRowSql(
        rootStatements,
        refreshedRootRows,
        placeholders => `
          WITH v(
            id, author_name, author_avatar, likes, time_text, location, child_count,
            is_author, is_top, is_featured, is_collapsed, is_reviewing, is_deleted
          ) AS (VALUES ${placeholders})
          UPDATE comments
          SET author_name = COALESCE(NULLIF(v.author_name, ''), comments.author_name),
              author_avatar = COALESCE(NULLIF(v.author_avatar, ''), comments.author_avatar),
              last_seen_at = ?,
              likes = v.likes,
              time_text = COALESCE(NULLIF(v.time_text, ''), comments.time_text),
              location = COALESCE(NULLIF(v.location, ''), comments.location),
              child_count = v.child_count,
              is_author = v.is_author,
              is_top = v.is_top,
              is_featured = v.is_featured,
              is_collapsed = v.is_collapsed,
              is_reviewing = v.is_reviewing,
              is_deleted = v.is_deleted,
              deleted_at = CASE WHEN v.is_deleted = 1 THEN COALESCE(comments.deleted_at, ?) ELSE NULL END
          FROM v
          WHERE comments.id = v.id
        `,
        undefined,
        [now, now]
      );
    } else {
      for (const [
        id, author, authorAvatar, likes, timeVal, locVal, liveChildCount,
        isAuthor, isTop, isFeatured, isCollapsed, isReviewing, isDel
      ] of refreshedRootRows) {
        rootStatements.push({
          sql: `
            UPDATE comments
            SET author_name = COALESCE(NULLIF(?, ''), author_name),
                author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
                last_seen_at = ?, likes = ?,
                time_text = COALESCE(NULLIF(?, ''), time_text),
                location = COALESCE(NULLIF(?, ''), location),
                child_count = ?,
                is_author = ?, is_top = ?, is_featured = ?, is_collapsed = ?, is_reviewing = ?,
                is_deleted = ?, deleted_at = CASE WHEN ? = 1 THEN COALESCE(deleted_at, ?) ELSE NULL END
            WHERE id = ?
          `,
          params: [
            author, authorAvatar, now, likes, timeVal, locVal, liveChildCount,
            isAuthor, isTop, isFeatured, isCollapsed, isReviewing, isDel, isDel, now, id
          ]
        });
      }
    }
  }
  if (newRootParamRows.length > 0) {
    const buildInsertCommentsSql = (placeholders: string) => `
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
        content_md, img_url, time_text, location, likes, is_author, is_top, is_featured,
        is_collapsed, is_reviewing,
        comment_hash, child_count, first_seen_at, last_seen_at, is_deleted, deleted_at
      ) VALUES ${placeholders}
      ON CONFLICT(id) DO UPDATE SET
        content_pk = excluded.content_pk,
        parent_comment_id = NULL,
        author_name = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(NULLIF(comments.author_name, ''), excluded.author_name) ELSE COALESCE(NULLIF(excluded.author_name, ''), comments.author_name) END,
        author_avatar = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(NULLIF(comments.author_avatar, ''), excluded.author_avatar) ELSE COALESCE(NULLIF(excluded.author_avatar, ''), comments.author_avatar) END,
        be_replied = NULL,
        content_md = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(NULLIF(comments.content_md, ''), excluded.content_md) ELSE COALESCE(NULLIF(excluded.content_md, ''), comments.content_md) END,
        img_url = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(NULLIF(comments.img_url, ''), excluded.img_url) ELSE COALESCE(NULLIF(excluded.img_url, ''), comments.img_url) END,
        time_text = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(NULLIF(comments.time_text, ''), excluded.time_text) ELSE COALESCE(NULLIF(excluded.time_text, ''), comments.time_text) END,
        location = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(NULLIF(comments.location, ''), excluded.location) ELSE COALESCE(NULLIF(excluded.location, ''), comments.location) END,
        likes = CASE WHEN excluded.is_deleted = 1 THEN comments.likes ELSE excluded.likes END,
        is_author = CASE WHEN excluded.is_deleted = 1 THEN comments.is_author ELSE excluded.is_author END,
        is_top = CASE WHEN excluded.is_deleted = 1 THEN comments.is_top ELSE excluded.is_top END,
        is_featured = CASE WHEN excluded.is_deleted = 1 THEN comments.is_featured ELSE excluded.is_featured END,
        is_collapsed = CASE WHEN excluded.is_deleted = 1 THEN comments.is_collapsed ELSE excluded.is_collapsed END,
        is_reviewing = CASE WHEN excluded.is_deleted = 1 THEN comments.is_reviewing ELSE excluded.is_reviewing END,
        comment_hash = CASE WHEN excluded.is_deleted = 1 THEN comments.comment_hash ELSE excluded.comment_hash END,
        child_count = CASE WHEN excluded.is_deleted = 1 THEN MAX(COALESCE(comments.child_count, 0), excluded.child_count) ELSE excluded.child_count END,
        last_seen_at = excluded.last_seen_at,
        is_deleted = excluded.is_deleted,
        deleted_at = CASE WHEN excluded.is_deleted = 1 THEN COALESCE(comments.deleted_at, excluded.deleted_at) ELSE NULL END
    `;
    if (isSqliteRemote) {
      appendChunkedMultiRowSql(
        rootStatements,
        newRootParamRows,
        buildInsertCommentsSql,
        "(?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
    } else {
      for (const row of newRootParamRows) {
        rootStatements.push({
          sql: buildInsertCommentsSql("(?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
          params: row
        });
      }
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
  if (deletedLastSeenTargetMap.size > 0) {
    const byBumpIso = new Map<string, string[]>();
    for (const [id, bumpIso] of deletedLastSeenTargetMap) {
      const arr = byBumpIso.get(bumpIso);
      if (arr) arr.push(id);
      else byBumpIso.set(bumpIso, [id]);
    }
    const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 2;
    for (const [bumpIso, ids] of byBumpIso) {
      for (let i = 0; i < ids.length; i += maxIdsPerChunk) {
        const chunk = ids.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        lastSeenBumpStatements.push({
          sql: `UPDATE comments SET last_seen_at = ?, deleted_at = COALESCE(deleted_at, ?) WHERE id IN (${placeholders})`,
          params: [bumpIso, now, ...chunk]
        });
      }
    }
  }

  if (isSqliteRemote) {
    appendChunkedMultiRowSql(
      blobStatements,
      blobUpsertRows,
      placeholders => `
        INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
        VALUES ${placeholders}
      `
    );
    appendChunkedMultiRowSql(
      threadStatements,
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
      threadStatements,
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
      threadStatements,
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
      blobStatements.push({
        sql: `INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
              VALUES (?, ?, ?, ?, ?)`,
        params: row
      });
    }
    for (const row of threadUpsertRows) {
      threadStatements.push({ sql: REMOTE_THREAD_UPSERT_SQL, params: row });
    }
    for (const row of threadCountOnlyKeepRows) {
      threadStatements.push({ sql: REMOTE_THREAD_COUNT_ONLY_SQL, params: row });
    }
    for (const row of threadCountOnlyClosedRows) {
      threadStatements.push({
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

  // 两阶段顺序 flush：先落盘根评论、last_seen_at 刷新与全部 child_comment_blobs，
  // 确认成功后才提交 comment_threads，避免并发批中 is_complete=1 线程超前落盘却找不到对应 blob。
  const preThreadStatements = [...rootStatements, ...lastSeenBumpStatements, ...blobStatements];
  if (preThreadStatements.length > 0 || threadStatements.length > 0) {
    try {
      if (preThreadStatements.length > 0) {
        await flushRemoteStatements(target, preThreadStatements);
      }
      if (threadStatements.length > 0) {
        await flushRemoteStatements(target, threadStatements);
      }
    } catch (err) {
      throw new OffloadWritePhaseError(target.id, err);
    }
  }

  // 3) 全部外部写语句已确认成功落盘后，再执行主 D1 状态标签同步与防删对账，
  // 确保外部库中途报错顺延下一库或降级回主库时不会留下半截主库修改。
  if (input.commentStatus) {
    const hasExplicitStatusText = input.commentStatusText !== undefined;
    const statusText = input.commentStatus === "open" ? null : ((input.commentStatusText || "").trim() || null);
    try {
      const statusRes = input.commentStatus === "open"
        ? await env.DB.prepare(`
          UPDATE contents
          SET comment_status = 'open', comment_status_text = NULL
          WHERE pk = ? AND comment_status = 'closed'
        `).bind(input.contentPk).run()
        : !hasExplicitStatusText
        ? await env.DB.prepare(`
          UPDATE contents
          SET comment_status = ?, comment_status_text = NULL
          WHERE pk = ? AND COALESCE(comment_status, '') != ?
        `).bind(
          input.commentStatus,
          input.contentPk,
          input.commentStatus
        ).run()
        : await env.DB.prepare(`
          UPDATE contents
          SET comment_status = ?, comment_status_text = ?
          WHERE pk = ?
            AND (COALESCE(comment_status, '') != ? OR COALESCE(comment_status_text, '') != COALESCE(?, ''))
        `).bind(
          input.commentStatus,
          statusText,
          input.contentPk,
          input.commentStatus,
          statusText
        ).run();
      if (Number((statusRes as any)?.meta?.changes ?? (statusRes as any)?.changes ?? 0) > 0) {
        statusUpdated = true;
      }
    } catch { /* 主库状态标签更新失败不阻塞外部库评论写入 */ }
  }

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
    for (const stale of otherLiveRootsRes.roots) {
      archivedChildMap.set(
        stale.id,
        Math.max(archivedChildMap.get(stale.id) ?? 0, Number(stale.child_count ?? 0))
      );
    }
    let archivedTotal = archivedChildMap.size;
    for (const cCount of archivedChildMap.values()) archivedTotal += cCount;
    try {
      const mainCleanupStmts: any[] = [
        env.DB.prepare(`
          UPDATE comments
          SET is_deleted = 1, deleted_at = ?, last_seen_at = ?
          WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 0
        `).bind(now, now, input.contentPk),
        env.DB.prepare(
          otherLiveRootsRes.failed
            ? `
              UPDATE contents
              SET archived_comment_count = MAX(COALESCE(archived_comment_count, 0), comment_count, ?)
              WHERE pk = ?
            `
            : `
              UPDATE contents
              SET archived_comment_count = MAX(COALESCE(archived_comment_count, 0), comment_count, ?),
                  comment_count = 0
              WHERE pk = ?
            `
        ).bind(archivedTotal, input.contentPk)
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

  // 外部库收到显式墓碑（isDeleted=true）时，同步软删主 D1 中可能残留的旧活根（保留归档原字段），
  // 防止 live_only=1 读出主 D1 陈旧活根并反复破坏爬虫增量早停。
  const explicitDeletedRootIds = prepared.filter(p => p.root.isDeleted === true).map(p => p.root.id);
  if (explicitDeletedRootIds.length > 0) {
    try {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 3;
      const mainDeletedStmts: any[] = [];
      for (let i = 0; i < explicitDeletedRootIds.length; i += maxIdsPerChunk) {
        const chunk = explicitDeletedRootIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        mainDeletedStmts.push(
          env.DB.prepare(
            `UPDATE comments SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), last_seen_at = ? WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 0 AND id IN (${placeholders})`
          ).bind(now, now, input.contentPk, ...chunk)
        );
      }
      await runBatchedStatements(env.DB, mainDeletedStmts, ROOT_BATCH_SIZE);
    } catch (err) {
      console.warn(`[comments] replaceCommentsByRootOffloaded: failed to soft-delete explicit tombstones in main D1 for pk=${input.contentPk}`, err);
    }
  }

  // 主 D1 写入 0 行、主 R2 PUT 0 次。
  // added/updated/deleted 回答的是「主 D1 写了几行」，这里必须是 0：
  // 爬虫的每日 D1 写入预算正是 (added+updated+deleted)*2 + threadUpserts，报 0 才不会误耗预算。
  // 本次真正写进外部库的条数放在 offloadedCounts 里，便于排查。
  return {
    added: 0,
    updated: 0,
    deleted: 0,
    refreshed: 0,
    statusUpdated,
    r2Puts: 0,
    ...(threadArchiveFailures > 0 ? { r2PutFailures: threadArchiveFailures } : {}),
    threadUpserts: 0,
    offloadedTo: target.name,
    offloadedCounts: {
      added,
      updated,
      deleted,
      refreshed,
      blobUpserts: blobUpsertRows.length,
      threadUpserts:
        threadUpsertRows.length + threadCountOnlyKeepRows.length + threadCountOnlyClosedRows.length
    }
  };
}
