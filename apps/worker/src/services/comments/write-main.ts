import { db, dbContext } from "../../db.js";
import { isAvatarUrlChanged, isSignificantCounterDelta, sha256 } from "../../utils/hash.js";
import { withKeyLock } from "../lock.js";
import { purgeR2EdgeCache } from "../../utils/r2-cache.js";
import {
  listReadableCommentOffloadTargets,
  listReadableCommentOffloadTargetsWithStatus,
  recordExternalWriteFailure,
  recordExternalWriteSuccess,
  resolveActiveOffloadTargets,
  type ExternalStorageTarget
} from "../external-storage/index.js";
import type { IngestCommentsByRootInput, IngestRootCommentInput } from "shared";
import {
  D1_MAX_SQL_PARAMS,
  INACTIVE_REMOTE_PROBE_TIMEOUT_MS,
  ROOT_BATCH_SIZE,
  archiveMergeChildren,
  buildPreviewReplies,
  buildRootChangeStatement,
  canonicalizeChildrenForHash,
  childCommentsKey,
  chunkIdsForUpdate,
  computeRootCommentHash,
  fetchOtherExternalChildHistory,
  fetchOtherExternalLiveRoots,
  fetchOtherSourceFreshness,
  isCrossSourceCandidateStale,
  isMeaningfulCommentUpdate,
  clampInt,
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
  type ExistingThreadRow
} from "./shared.js";
import { OffloadWritePhaseError, replaceCommentsByRootOffloaded } from "./write-offload.js";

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

async function replaceCommentsByRootInner(
  input: IngestCommentsByRootInput,
  env: CommentsRootWriteEnv
) {
  // 扩容分流：按序尝试已启用的外部 SQLite 扩容库（支持纯 CF 多 D1 或 Turso 顺延切库）；
  // 命中时整批评论（根评论 + 线程索引 + 楼中楼 JSON）只写外部库，主 D1/R2 零写入；
  // 某外部库写满/限流/超时时自动顺延到下一个启用库，全部失败再无损降级回主库。
  const allOffloadTargets = (await resolveActiveOffloadTargets(env.BUCKET, "comments").catch(() => []))
    .filter(t => t.provider === "turso" || t.provider === "cloudflare_d1");
  const writableOffloadTargets = (await resolveActiveOffloadTargets(env.BUCKET, "comments", undefined, { excludeQuarantined: true }).catch(() => []))
    .filter(t => t.provider === "turso" || t.provider === "cloudflare_d1");
  // 活跃分流库全部写入失败降级回主 D1 时，本次绝不回头探测不可读故障外库（探测只会再等一次超时）；
  // 仅在写盘阶段失败或处于写满隔离冷却的节点，仍保留可读性以完成跨库删评对账，绝不跳过全量核查。
  let offloadWriteFailed = allOffloadTargets.length > writableOffloadTargets.length;
  const readFailedTargetIds = new Set<string>();
  const isTransportUnreachableErr = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return /超时|timed?\s*out|abort|network|fetch failed|econn|enotfound|502|503|504/i.test(msg);
  };
  for (const target of writableOffloadTargets) {
    try {
      const result = await replaceCommentsByRootOffloaded(input, target, env, readFailedTargetIds);
      recordExternalWriteSuccess(target);
      return result;
    } catch (err) {
      offloadWriteFailed = true;
      const rootCause = err instanceof OffloadWritePhaseError ? err.cause : err;
      recordExternalWriteFailure(target, rootCause);
      if (!(err instanceof OffloadWritePhaseError) || isTransportUnreachableErr(rootCause)) {
        readFailedTargetIds.add(target.id);
      }
      console.warn(`[comments] 外部扩容库写入失败 (${target.name})，尝试顺延下一库或降级写回主库:`, err);
    }
  }

  const now = new Date().toISOString();
  const database = env.DB;

  // 同一 root 重复出现（翻页漂移）只保留最后一条
  const uniqueRoots = new Map<string, IngestRootCommentInput>();
  for (const root of input.roots) uniqueRoots.set(root.id, root);
  const batchRootIds = Array.from(uniqueRoots.keys());

  // partial=true 中间批次不做全篇删评对账，仅按本批根 ID（<=20）IN 精准查表，
  // 将每篇热帖的读放大从 O(R^2/20) 降到 O(R)。
  let existingRoots: ExistingRootRow[] = [];
  let existingThreadsList: ExistingThreadRow[] = [];
  if (input.partial) {
    if (batchRootIds.length > 0) {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
      for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
        const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        const [rRes, tRes] = await Promise.all([
          database.prepare(`
            SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location,
                   is_author, is_top, is_featured, is_collapsed, is_reviewing, child_count, content_md, img_url, last_seen_at, deleted_at
            FROM comments
            WHERE content_pk = ? AND parent_comment_id IS NULL AND id IN (${placeholders})
          `).bind(input.contentPk, ...chunk).all<ExistingRootRow>(),
          database.prepare(`
            SELECT root_id, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
            FROM comment_threads
            WHERE content_pk = ? AND root_id IN (${placeholders})
          `).bind(input.contentPk, ...chunk).all<ExistingThreadRow>()
        ]);
        existingRoots.push(...(rRes.results ?? []));
        existingThreadsList.push(...(tRes.results ?? []));
      }
    }
  } else {
    const [existingResult, threadResult] = await Promise.all([
      database.prepare(`
        SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location,
               is_author, is_top, is_featured, is_collapsed, is_reviewing, child_count, content_md, img_url, last_seen_at, deleted_at
        FROM comments
        WHERE content_pk = ? AND parent_comment_id IS NULL
      `).bind(input.contentPk).all<ExistingRootRow>(),
      database.prepare(`
        SELECT root_id, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
        FROM comment_threads
        WHERE content_pk = ?
      `).bind(input.contentPk).all<ExistingThreadRow>()
    ]);
    existingRoots = existingResult.results ?? [];
    existingThreadsList = threadResult.results ?? [];
  }
  const existingMap = new Map(existingRoots.map(row => [row.id, row]));
  const existingThreads = new Map(existingThreadsList.map(row => [row.root_id, row]));

  // 合并只读 R2 会把迁移前写在 D1 的旧扁平子评论（含已软删历史）弄丢（R2 404 时尤其明显）。
  // 仅按本批提交的根 ID（<=20）走 idx_comments_parent 查询，彻底消除热帖全量扫描。
  const legacyChildrenByRoot = new Map<string, ChildCommentRecord[]>();
  const legacyChildTsByRoot = new Map<string, Map<string, number | null>>();
  let legacyChildrenReadFailed = false;
  if (batchRootIds.length > 0) {
    try {
      const maxIdsPerChunk = D1_MAX_SQL_PARAMS - 1;
      for (let i = 0; i < batchRootIds.length; i += maxIdsPerChunk) {
        const chunk = batchRootIds.slice(i, i + maxIdsPerChunk);
        const placeholders = chunk.map(() => "?").join(", ");
        const legacyResult = await database.prepare(`
          SELECT id, parent_comment_id, author_name, author_avatar, be_replied, content_md,
                 img_url, time_text, location, likes, is_author, is_deleted, last_seen_at
          FROM comments
          WHERE content_pk = ? AND parent_comment_id IS NOT NULL AND parent_comment_id IN (${placeholders})
          ORDER BY first_seen_at ASC
        `).bind(input.contentPk, ...chunk).all<ChildSelectRow>();
        for (const row of legacyResult.results ?? []) {
          const parentId = row.parent_comment_id;
          if (!parentId) continue;
          const child = mapStoredChildRow(row);
          const list = legacyChildrenByRoot.get(parentId);
          if (list) list.push(child);
          else legacyChildrenByRoot.set(parentId, [child]);
          if (child.id) {
            let tsMap = legacyChildTsByRoot.get(parentId);
            if (!tsMap) {
              tsMap = new Map<string, number | null>();
              legacyChildTsByRoot.set(parentId, tsMap);
            }
            tsMap.set(child.id, parseTimestampMs(row.last_seen_at));
          }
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
    const hash = await computeRootCommentHash(root.content, img);
    prepared.push({ root, img, hash, children: normalizeChildren(root.children) });
  }

  const incomingRootIds = new Set(input.allRootIds ?? prepared.map(p => p.root.id));

  // 命中「已确认收敛」快路径的根（rootId → 实际写入库现有 synced_at）；
  // 以及全量对账时已经软删、不在本次 incoming 里的根（可能在非活跃库留下更晚的失败记录）。
  const confirmedFastPathRoots = new Map<string, string | null>();
  const alreadyDeletedRoots: ExistingRootRow[] = [];

  const mainDiscovery = await listReadableCommentOffloadTargetsWithStatus(env.BUCKET).catch(() => ({
    targets: [] as ExternalStorageTarget[],
    failed: true,
    partialFailure: true
  }));
  const healthyOtherTargets = mainDiscovery.targets.filter(t => !readFailedTargetIds.has(t.id));
  const hasOtherSources = Boolean(mainDiscovery.failed || mainDiscovery.partialFailure || mainDiscovery.targets.length > 0);

  const emptyIncomingHash = await sha256(JSON.stringify({ children: [], childCount: 0, complete: true }));
  const rawFastPathCandidates: Array<{ rootId: string; existingThread: ExistingThreadRow }> = [];
  for (const { root, children } of prepared) {
    const existingThread = existingThreads.get(root.id);
    const hasChildren = children.length > 0;
    const isChildrenClosed = Boolean(root.isChildrenClosed);
    const childCount = Math.max(root.childCount, children.length);
    const isZeroReplyComplete = !input.partial && !hasChildren && childCount === 0 && root.isChildrenComplete;
    if (isZeroReplyComplete) {
      if (
        existingThread &&
        existingThread.incoming_hash === emptyIncomingHash &&
        existingThread.is_complete === 1 &&
        existingThread.thread_hash !== ""
      ) {
        rawFastPathCandidates.push({ rootId: root.id, existingThread });
      }
      continue;
    }
    if (!hasChildren) continue;
    const incomingHash = await sha256(JSON.stringify({
      children: canonicalizeChildrenForHash(children),
      childCount,
      complete: root.isChildrenComplete,
      ...(isChildrenClosed ? { closed: true } : {})
    }));
    const prevLiveChildCount = Number(existingMap.get(root.id)?.child_count ?? existingThread?.child_count ?? 0);
    const reopenedFrozen =
      !isChildrenClosed &&
      existingThread?.is_complete === 2 &&
      (childCount > existingThread.child_count || childCount > prevLiveChildCount);
    if (
      !reopenedFrozen &&
      existingThread &&
      existingThread.incoming_hash === incomingHash &&
      existingThread.child_count >= childCount &&
      (existingThread.is_complete === 1 || (!root.isChildrenComplete && (!isChildrenClosed || existingThread.is_complete === 2))) &&
      existingThread.thread_hash !== ""
    ) {
      rawFastPathCandidates.push({ rootId: root.id, existingThread });
    }
  }

  const staleFastPathRootIds = new Set<string>();
  let crossSourceFreshnessUncertain = Boolean(
    mainDiscovery.failed || mainDiscovery.partialFailure || readFailedTargetIds.size > 0
  );
  if (rawFastPathCandidates.length > 0 && healthyOtherTargets.length > 0) {
    const freshnessMap = await fetchOtherSourceFreshness({
      contentPk: input.contentPk,
      rootIds: rawFastPathCandidates.map(c => c.rootId),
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

  const transitionCandidateIds: string[] = [];
  const transitionRootIds = new Set<string>();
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
      const incomingHash = await sha256(JSON.stringify({
        children: canonicalizeChildrenForHash(children),
        childCount,
        complete: root.isChildrenComplete,
        ...(isChildrenClosed ? { closed: true } : {})
      }));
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
    if (
      !willHitFastPath &&
      (!existingThread ||
        existingThread.is_complete !== 1 ||
        staleFastPathRootIds.has(root.id) ||
        hasOtherSources)
    ) {
      transitionRootIds.add(root.id);
      transitionCandidateIds.push(root.id);
    }
  }
  const [otherExternalHistory, otherLiveRootsRes] = await Promise.all([
    transitionCandidateIds.length > 0
      ? fetchOtherExternalChildHistory({
          bucket: env.BUCKET,
          contentPk: input.contentPk,
          rootIds: transitionCandidateIds,
          failedTargetIds: readFailedTargetIds
        })
      : Promise.resolve({
          failed: false,
          childrenByRoot: new Map<string, ChildCommentRecord[]>(),
          rootIdsWithData: new Set<string>(),
          latestTsByRoot: new Map<string, number | null>(),
          childTsByRoot: new Map<string, Map<string, number | null>>()
        }),
    !input.partial
      ? fetchOtherExternalLiveRoots({
          bucket: env.BUCKET,
          contentPk: input.contentPk,
          failedTargetIds: readFailedTargetIds
        })
      : Promise.resolve({ failed: false, roots: [] })
  ]);

  let added = 0;
  let updated = 0;
  let deleted = 0;
  let refreshed = 0;
  let r2Puts = 0;
  let r2PutFailures = 0;

  // 1) 根评论 upsert + 根级删除对账
  const rootStmts: any[] = [];
  for (const { root, img, hash, children } of prepared) {
    const exists = existingMap.get(root.id);
    const liveChildCount = Math.max(root.childCount, children.length);

    if (!exists) {
      const explicitDeleted = root.isDeleted === true ? 1 : 0;
      rootStmts.push(database.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
          content_md, img_url, time_text, location, likes, is_author, is_top, is_featured,
          is_collapsed, is_reviewing,
          comment_hash, child_count, first_seen_at, last_seen_at, is_deleted, deleted_at
        ) VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        root.isCollapsed ? 1 : 0,
        root.isReviewing ? 1 : 0,
        hash,
        liveChildCount,
        now,
        now,
        explicitDeleted,
        explicitDeleted ? now : null
      ));

      // 停写逐条 comment.added：与 comments 表 1:1 重复且造成 D1 写放大与体积膨胀；
      // 首次抓取时间已记录在 comments.first_seen_at，change_events 仅保留实质编辑/复活与删除事件。
      added++;
      continue;
    }

    const explicitDeleted = root.isDeleted === true ? 1 : 0;
    if (explicitDeleted === 1) {
      // 防删归档：原站返回 is_delete=true 墓碑时绝不覆盖已备份的 author_name / content_md / likes / comment_hash，
      // 仅首次由活变删时打标 is_deleted=1 并记录 comment.deleted；已软删根不重复写入且不误报 comment.updated。
      const nextChildCount = Math.max(Number(exists.child_count ?? 0), liveChildCount);
      if (exists.is_deleted === 0) {
        rootStmts.push(database.prepare(`
          UPDATE comments
          SET is_deleted = 1,
              deleted_at = COALESCE(deleted_at, ?),
              last_seen_at = ?,
              child_count = MAX(COALESCE(child_count, 0), ?)
          WHERE id = ?
        `).bind(now, now, nextChildCount, root.id));
        rootStmts.push(buildRootChangeStatement(
          database,
          "comment.deleted",
          root.id,
          input.contentPk,
          root.id,
          now
        ));
        deleted++;
      } else {
        const bumpedChildCount = nextChildCount > Number(exists.child_count ?? 0);
        if (bumpedChildCount) {
          rootStmts.push(database.prepare(`
            UPDATE comments
            SET child_count = ?, last_seen_at = ?
            WHERE id = ?
          `).bind(nextChildCount, now, root.id));
          refreshed++;
        }
        // 显式墓碑已是权威删除确认：即使在 partial 批次（如多批全量同步的前几批）也要参与非活跃库过期活根收敛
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
            likes = ?, is_author = ?, is_top = ?, is_featured = ?, is_collapsed = ?, is_reviewing = ?,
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
        updateIsCollapsed,
        updateIsReviewing,
        hash,
        liveChildCount,
        now,
        root.id
      ));

      if (isMeaningfulCommentUpdate(exists, root.content, img, 0)) {
        rootStmts.push(buildRootChangeStatement(
          database,
          "comment.updated",
          root.id,
          input.contentPk,
          `${root.author}: ${root.content.slice(0, 30)}`,
          now
        ));
      }

      updated++;
      continue;
    }

    // hash 未变：只有头像/时间/位置/子评论数/答主名/置顶/精选/作者/折叠/审核标记确有变化才补一条轻量刷新
    // 入参省略徽标字段时保留库内已有值，避免弱数据源把已有的标记刷成 0
    const nextAuthor = root.author || "";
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
      rootStmts.push(database.prepare(`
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
      `).bind(
        root.author,
        root.authorAvatar ?? "",
        now,
        root.likes,
        nextTime,
        nextLocation,
        liveChildCount,
        nextIsAuthor,
        nextIsTop,
        nextIsFeatured,
        nextIsCollapsed,
        nextIsReviewing,
        explicitDeleted,
        explicitDeleted,
        now,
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

    // 为其他可读外库（含只读 archive 库）仍存有、但本轮全量未返回的旧活根在主 D1 补写软删墓碑，
    // 保留原字段，防止 live_only=1 或多源归并复活旧库活根。
    for (const stale of otherLiveRootsRes.roots) {
      if (incomingRootIds.has(stale.id)) continue;
      const mainExisting = existingMap.get(stale.id);
      if (mainExisting) {
        if (mainExisting.is_deleted === 1) {
          const mainTs = parseTimestampMs(mainExisting.last_seen_at) ?? 0;
          const staleTs = parseTimestampMs(stale.last_seen_at) ?? 0;
          if (mainTs < staleTs) {
            rootStmts.push(database.prepare(`
              UPDATE comments SET last_seen_at = ?, deleted_at = COALESCE(deleted_at, ?) WHERE id = ?
            `).bind(now, now, stale.id));
          }
        }
        continue;
      }
      rootStmts.push(database.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
          content_md, img_url, time_text, location, likes, is_author, is_top, is_featured,
          is_collapsed, is_reviewing,
          comment_hash, child_count, first_seen_at, last_seen_at, is_deleted, deleted_at
        ) VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(id) DO UPDATE SET
          content_pk = excluded.content_pk,
          parent_comment_id = NULL,
          author_name = COALESCE(NULLIF(comments.author_name, ''), excluded.author_name),
          author_avatar = COALESCE(NULLIF(comments.author_avatar, ''), excluded.author_avatar),
          content_md = COALESCE(NULLIF(comments.content_md, ''), excluded.content_md),
          img_url = COALESCE(NULLIF(comments.img_url, ''), excluded.img_url),
          time_text = COALESCE(NULLIF(comments.time_text, ''), excluded.time_text),
          location = COALESCE(NULLIF(comments.location, ''), excluded.location),
          child_count = MAX(COALESCE(comments.child_count, 0), excluded.child_count),
          last_seen_at = excluded.last_seen_at,
          is_deleted = 1,
          deleted_at = COALESCE(comments.deleted_at, excluded.deleted_at)
      `).bind(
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
        now
      ));
      rootStmts.push(buildRootChangeStatement(
        database,
        "comment.deleted",
        stale.id,
        input.contentPk,
        stale.id,
        now
      ));
      deleted++;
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
    for (const stale of otherLiveRootsRes.roots) {
      archivedChildMap.set(
        stale.id,
        Math.max(archivedChildMap.get(stale.id) ?? 0, Number(stale.child_count ?? 0))
      );
    }
    let archivedTotal = archivedChildMap.size;
    for (const cCount of archivedChildMap.values()) archivedTotal += cCount;
    rootStmts.push(database.prepare(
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
    ).bind(archivedTotal, input.contentPk));
  }

  // 评论区显式状态回写（例如 comment_v5 顶层 comment_status.type===1 闭评或重开）：
  // 仅在状态实际变化时更新 contents，绝不因闭评误删已归档评论；
  // 传入 open 时仅解除此前闭评（保留 restricted 限评），避免 comment_v5 的 type=0 冲掉 can_comment 限评提示。
  let statusStmtIndex = -1;
  if (input.commentStatus) {
    const hasExplicitStatusText = input.commentStatusText !== undefined;
    const statusText = input.commentStatus === "open" ? null : ((input.commentStatusText || "").trim() || null);
    statusStmtIndex = rootStmts.length;
    if (input.commentStatus === "open") {
      rootStmts.push(database.prepare(`
        UPDATE contents
        SET comment_status = 'open', comment_status_text = NULL
        WHERE pk = ? AND comment_status = 'closed'
      `).bind(input.contentPk));
    } else if (!hasExplicitStatusText) {
      // 未传 commentStatusText 时仅在状态实际切换时更新（并清空旧状态文本），避免覆盖同状态已有文案
      rootStmts.push(database.prepare(`
        UPDATE contents
        SET comment_status = ?, comment_status_text = NULL
        WHERE pk = ? AND COALESCE(comment_status, '') != ?
      `).bind(
        input.commentStatus,
        input.contentPk,
        input.commentStatus
      ));
    } else {
      rootStmts.push(database.prepare(`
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
      ));
    }
  }

  const rootResults = await runBatchedStatements(database, rootStmts, ROOT_BATCH_SIZE);
  const statusUpdated =
    statusStmtIndex >= 0 &&
    Number((rootResults[statusStmtIndex] as any)?.meta?.changes ?? (rootResults[statusStmtIndex] as any)?.changes ?? 0) > 0;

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
      const existingChildCount = Number(existingMap.get(root.id)?.child_count ?? 0);
      const legacyList = legacyChildrenByRoot.get(root.id) ?? [];
      const isTransitionRoot = transitionRootIds.has(root.id);

      // 快路径：上一轮已经是权威 complete 归档且输入未变 → 0 R2 / 0 D1 写
      if (
        !staleFastPathRootIds.has(root.id) &&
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

      const otherExternalList = isTransitionRoot ? (otherExternalHistory.childrenByRoot.get(root.id) ?? []) : [];
      const hadOtherExternalData = isTransitionRoot && (
        otherExternalHistory.failed ||
        otherExternalHistory.rootIdsWithData.has(root.id) ||
        otherExternalList.length > 0
      );

      // 全新 0 回复根（无线程索引、无旧计数、无旧 D1 子评论、无其他外库历史）→ 0 写跳过
      if (!existingThread && existingChildCount === 0 && legacyList.length === 0 && !legacyChildrenReadFailed && !hadOtherExternalData) {
        continue;
      }

      let r2Ready = false;
      let archivedChildren: ChildCommentRecord[] = [];
      let nextThreadHash = "";
      let previewJson = "[]";
      const stored = await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
      if (stored.status === "error" || legacyChildrenReadFailed || (isTransitionRoot && otherExternalHistory.failed)) {
        // 读取失败时状态未知：绝不盲写覆盖可能仍可读的旧对象，下面保留重试状态。
        r2PutFailures++;
        console.warn(`[comments] skip archive empty put for ${key}: previous object unreadable`);
      } else {
        const legacyItemTs = legacyChildTsByRoot.get(root.id);
        const storedTsMs = stored.status === "ok" ? parseTimestampMs(stored.updatedAt) : null;
        const localSources =
          stored.status === "ok"
            ? (!stored.complete
                ? [
                    { children: legacyList, tsMs: null, itemTsById: legacyItemTs },
                    { children: stored.children, tsMs: storedTsMs }
                  ]
                : [{ children: stored.children, tsMs: storedTsMs }])
            : [{ children: legacyList, tsMs: null, itemTsById: legacyItemTs }];
        const prevChildren = mergeChildSourcesByTimestamp([
          {
            children: otherExternalList,
            tsMs: isTransitionRoot ? (otherExternalHistory.latestTsByRoot.get(root.id) ?? null) : null,
            itemTsById: isTransitionRoot ? otherExternalHistory.childTsByRoot.get(root.id) : undefined
          },
          ...localSources
        ]);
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
            r2PutFailures++;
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
          legacyChildrenReadFailed ||
          hadOtherExternalData;
        if (!hasArchiveHistory) continue;
        const fallbackThreadHash = existingThread?.thread_hash ?? "";
        const retryChildCount = Math.max(
          existingThread?.child_count ?? 0,
          existingChildCount,
          legacyList.length,
          otherExternalList.length
        );
        const mergedRetryList = mergeStoredChildrenLists(otherExternalList, legacyList);
        const retryPreviewJson = existingThread
          ? (existingThread.preview_json ?? "[]")
          : (mergedRetryList.length > 0 ? JSON.stringify(buildPreviewReplies(mergedRetryList)) : "[]");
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
      children: canonicalizeChildrenForHash(children),
      childCount,
      complete: root.isChildrenComplete,
      ...(isChildrenClosed ? { closed: true } : {})
    }));

    // 快路径：输入与上次完全一致，且上次 R2 已成功落盘 → 0 GET / 0 PUT / 0 条 comment_threads 写入。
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

    // hasChildren=false 且 childCount>0：子评论尚未抓取（或页 0 遇闭评），保留已有 R2 哈希/预览与归档计数；
    // 若原先完整（is_complete=1）且 childCount 相对归档计数或现网计数增长但未带回子评论，必须降级 is_complete=0 以触发后续补抓。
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
      threadStmts.push(database.prepare(
        (isChildrenClosed || grewWithoutChildren)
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
    const legacyItemTs = legacyChildTsByRoot.get(root.id);
    const isTransitionRoot = transitionRootIds.has(root.id);
    const otherExternalList = isTransitionRoot ? (otherExternalHistory.childrenByRoot.get(root.id) ?? []) : [];
    const otherExternalTsMs = isTransitionRoot ? (otherExternalHistory.latestTsByRoot.get(root.id) ?? null) : null;
    const otherExternalItemTs = isTransitionRoot ? otherExternalHistory.childTsByRoot.get(root.id) : undefined;
    const baseSeed = mergeChildSourcesByTimestamp([
      { children: otherExternalList, tsMs: otherExternalTsMs, itemTsById: otherExternalItemTs },
      { children: legacyList, tsMs: null, itemTsById: legacyItemTs }
    ]);
    let childrenToStore = archiveMergeChildren(baseSeed, children, root.isChildrenComplete);
    let readFailed = legacyChildrenReadFailed || (isTransitionRoot && otherExternalHistory.failed);
    const needExistingMerge =
      !root.isChildrenComplete ||
      Boolean(existingThread) ||
      Number(existingMap.get(root.id)?.child_count ?? 0) > 0 ||
      legacyList.length > 0 ||
      legacyChildrenReadFailed ||
      otherExternalList.length > 0;
    if (needExistingMerge) {
      // 防删归档合并：无论是否抓全，只要可能存在旧对象都要先读回并集归档；
      // 读失败（error）时状态未知，绝不能把本次数据直接覆盖回去。
      const stored = await readStoredChildThread(env.BUCKET, root.id, { bypassCache: true });
      if (stored.status === "error") {
        readFailed = true;
      } else if (readFailed) {
        readFailed = true;
      } else if (stored.status === "ok") {
        const storedTsMs = parseTimestampMs(stored.updatedAt);
        const localSources = !stored.complete
          ? [
              { children: legacyList, tsMs: null, itemTsById: legacyItemTs },
              { children: stored.children, tsMs: storedTsMs }
            ]
          : [{ children: stored.children, tsMs: storedTsMs }];
        const baseChildren = mergeChildSourcesByTimestamp([
          { children: otherExternalList, tsMs: otherExternalTsMs, itemTsById: otherExternalItemTs },
          ...localSources
        ]);
        childrenToStore = archiveMergeChildren(baseChildren, children, root.isChildrenComplete);
      } else {
        childrenToStore = archiveMergeChildren(baseSeed, children, root.isChildrenComplete);
      }
    }
    const complete = root.isChildrenComplete;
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
    let putFailed = false;
    if (readFailed) {
      // 旧对象读取失败：跳过 PUT，保护 R2 里既有的完整楼中楼；若重开抓全或涨评则解除冻结状态 2。
      r2PutFailures++;
      console.warn(`[comments] skip R2 put for ${key}: previous object unreadable`);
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
        r2PutFailures++;
        putFailed = true;
        isComplete = complete ? 0 : (existingThread?.is_complete === 2 && !childCountGrew ? 2 : 0);
        storedThreadHash = existingThread?.thread_hash ?? "";
        storedIncomingHash = "";
      }
    }
    const effectiveChildCount = !readFailed && !putFailed
      ? Math.max(childCount, childrenToStore.length, existingThread?.child_count ?? 0)
      : Math.max(childCount, existingThread?.child_count ?? 0);
    const storedPreviewJson = (readFailed || putFailed) && existingThread
      ? (existingThread.preview_json ?? "[]")
      : previewJson;

    // 只有确实变化才写 comment_threads：重复同步热评不再产生 D1 行写入放大
    if (
      existingThread &&
      existingThread.incoming_hash === storedIncomingHash &&
      existingThread.child_count === effectiveChildCount &&
      existingThread.preview_json === storedPreviewJson &&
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
      storedPreviewJson,
      now
    ));
  }

  // 「已确认收敛却命中快路径」时按需探测非活跃库（主 D1 是实际写入目标时即全部可读外部库）：
  // 只有对方存在更晚的未完成活根，才追加一条轻量 synced_at / last_seen_at 刷新；
  // 无外部目标或无更晚记录时保持 0 额外写入（重复同步的零写回归不受影响）。
  // 只有当 offloadTargets.length === 0（主 D1 本身就是当前实际写入目标，例如未达阈值的 overflow）时才去探测非活跃外部库；
  // 若本次是从刚失败的活跃外库降级回主 D1，直接跳过外部库探测，避免对刚故障的外部库再等一次超时。
  if (
    !offloadWriteFailed &&
    allOffloadTargets.length === 0 &&
    (confirmedFastPathRoots.size > 0 || alreadyDeletedRoots.length > 0)
  ) {
    const readableTargets = (await listReadableCommentOffloadTargets(env.BUCKET).catch(() => []))
      .filter(t => t.storageRole !== "archive");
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

  // 若全量对账期间未能完整扫描可读外部历史写入库，为首个存活根保留待重试线程信号，
  // 防止被跳过的历史写入库因主库已标 is_complete=1 而被永久免除后续全量对账。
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
      threadStmts.push(database.prepare(`
        INSERT INTO comment_threads (
          root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at
        ) VALUES (?, ?, ?, ?, 0, ?, '', ?, ?)
        ON CONFLICT(root_id) DO UPDATE SET
          content_pk = excluded.content_pk,
          r2_key = excluded.r2_key,
          child_count = MAX(comment_threads.child_count, excluded.child_count),
          is_complete = 0,
          incoming_hash = '',
          synced_at = excluded.synced_at
      `).bind(
        anchor.root.id,
        input.contentPk,
        childCommentsKey(anchor.root.id),
        anchorCount,
        existingAnchorThread?.thread_hash ?? "",
        existingAnchorThread?.preview_json ?? "[]",
        now
      ));
    }
  }

  await runBatchedStatements(database, threadStmts, ROOT_BATCH_SIZE);

  return r2PutFailures > 0
    ? { added, updated, deleted, refreshed, statusUpdated, r2Puts, r2PutFailures, threadUpserts: threadStmts.length }
    : { added, updated, deleted, refreshed, statusUpdated, r2Puts, threadUpserts: threadStmts.length };
}
