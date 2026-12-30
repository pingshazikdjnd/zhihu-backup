import { db } from "../db.js";

export type ChangeParams = {
  eventType: string;
  entityType: "content" | "comment" | "collection_item";
  entityPk: string;
  contentPk?: string | null;
  summary?: string;
  payload?: unknown;
};

/**
 * 评论事件只持久化引用字段：正文/头像/点赞等快照在 comments/comment_versions 里，
 * 再复制进 change_events 既浪费 D1 空间，也会让事件流变成第二份正文存档。
 * 这里做兜底裁剪，防止调用方再传整段评论对象。
 */
function compactCommentPayload(payload: unknown, contentPk?: string | null): unknown {
  if (payload === null || payload === undefined || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const commentId = typeof record.commentId === "string" && record.commentId
    ? record.commentId
    : typeof record.id === "string" && record.id
      ? record.id
      : "";
  const pk = typeof record.contentPk === "string" && record.contentPk
    ? record.contentPk
    : contentPk;
  const ref: Record<string, string> = {};
  if (commentId) ref.commentId = commentId;
  if (pk) ref.contentPk = pk;
  return ref;
}

function serializePayload(params: ChangeParams): string {
  // content / collection_item 事件的摘要与 payload 保持原样，仅裁剪评论事件
  if (params.entityType === "comment") {
    return JSON.stringify(compactCommentPayload(params.payload, params.contentPk)) ?? "null";
  }
  return JSON.stringify(params.payload ?? null) ?? "null";
}

/**
 * 构造一条 change_events 的 prepared statement，供 db.batch() 批量提交。
 * 评论同步一条一条 emitChange 的话，200 条评论就是 200 次 D1 往返。
 */
export function buildChangeStatement(params: ChangeParams) {
  const now = new Date().toISOString();
  return db.prepare(`
    INSERT INTO change_events (
      event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).raw(
    params.eventType,
    params.entityType,
    params.entityPk,
    params.contentPk ?? null,
    params.summary ?? "",
    serializePayload(params),
    now
  );
}

export const COMMENT_CHANGE_RETENTION_DAYS = 90;
export const COMMENT_CHANGE_MAX_ROWS = 5_000;
export const SYNC_RUN_RETENTION_DAYS = 90;
export const LOG_PRUNE_BATCH_LIMIT = 2_000;
const SYNC_RUN_PRUNE_BATCH_LIMIT = 500;

function extractChangesCount(res: any): number {
  return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
}

/**
 * 定时滚动清理过期日志（供 Cloudflare Cron 调用，单次限流防止打爆 D1 写配额）：
 * - comment.* 变更事件：仅保留最近 90 天且总量上限 5,000 条；
 * - content.* / collection.* 核心变更事件：永久保留；
 * - sync_runs 运行日志：保留最近 90 天，绝不删除运行中（status='running'）记录。
 */
export async function pruneStaleLogs(opts: {
  nowMs?: number;
  commentRetentionDays?: number;
  maxCommentRows?: number;
  syncRunRetentionDays?: number;
  batchLimit?: number;
} = {}): Promise<{
  deletedExpiredCommentEvents: number;
  deletedOverflowCommentEvents: number;
  deletedSyncRuns: number;
}> {
  const nowMs = opts.nowMs ?? Date.now();
  const commentRetentionDays = Math.max(1, Math.trunc(opts.commentRetentionDays ?? COMMENT_CHANGE_RETENTION_DAYS));
  const maxCommentRows = Math.max(0, Math.trunc(opts.maxCommentRows ?? COMMENT_CHANGE_MAX_ROWS));
  const syncRunRetentionDays = Math.max(1, Math.trunc(opts.syncRunRetentionDays ?? SYNC_RUN_RETENTION_DAYS));
  const batchLimit = Math.max(1, Math.trunc(opts.batchLimit ?? LOG_PRUNE_BATCH_LIMIT));

  const commentCutoffIso = new Date(nowMs - commentRetentionDays * 86_400_000).toISOString();
  const syncRunCutoffIso = new Date(nowMs - syncRunRetentionDays * 86_400_000).toISOString();

  // 1) 按过期时间清理旧 comment.* 事件（精准命中 idx_change_events_type_time）
  const expiredRes = await db.prepare(`
    DELETE FROM change_events
    WHERE id IN (
      SELECT id FROM change_events
      WHERE event_type IN ('comment.added', 'comment.updated', 'comment.deleted')
        AND created_at < ?
      LIMIT ?
    )
  `).run(commentCutoffIso, batchLimit);
  const deletedExpiredCommentEvents = extractChangesCount(expiredRes);

  // 2) 若剩余 comment.* 仍超过上限，再按旧 ID 截断（剩余配额内）
  let deletedOverflowCommentEvents = 0;
  const remainingBudget = batchLimit - deletedExpiredCommentEvents;
  if (remainingBudget > 0) {
    const thresholdRow = await db.prepare(`
      SELECT id FROM change_events
      WHERE event_type IN ('comment.added', 'comment.updated', 'comment.deleted')
      ORDER BY id DESC
      LIMIT 1 OFFSET ?
    `).get<{ id: number }>(maxCommentRows);

    if (thresholdRow && Number.isFinite(Number(thresholdRow.id))) {
      const overflowRes = await db.prepare(`
        DELETE FROM change_events
        WHERE id IN (
          SELECT id FROM change_events
          WHERE event_type IN ('comment.added', 'comment.updated', 'comment.deleted')
            AND id <= ?
          ORDER BY id ASC
          LIMIT ?
        )
      `).run(Number(thresholdRow.id), remainingBudget);
      deletedOverflowCommentEvents = extractChangesCount(overflowRes);
    }
  }

  // 3) 清理 90 天前的已结束 sync_runs（保留 running 状态）
  const syncRunRes = await db.prepare(`
    DELETE FROM sync_runs
    WHERE id IN (
      SELECT id FROM sync_runs
      WHERE status != 'running'
        AND COALESCE(finished_at, started_at) < ?
      ORDER BY id ASC
      LIMIT ?
    )
  `).run(syncRunCutoffIso, Math.min(batchLimit, SYNC_RUN_PRUNE_BATCH_LIMIT));
  const deletedSyncRuns = extractChangesCount(syncRunRes);

  return {
    deletedExpiredCommentEvents,
    deletedOverflowCommentEvents,
    deletedSyncRuns
  };
}

export async function emitChange(params: ChangeParams) {
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO change_events (
      event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.eventType,
    params.entityType,
    params.entityPk,
    params.contentPk ?? null,
    params.summary ?? "",
    serializePayload(params),
    now
  );
}
