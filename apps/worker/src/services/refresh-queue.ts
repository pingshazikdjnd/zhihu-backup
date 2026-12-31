import { db } from "../db.js";
import { withKeyLock } from "./lock.js";

export const REFRESH_QUEUE_KEY = "comment_refresh_queue";
const MAX_REFRESH_QUEUE_ITEMS = 100;
const CAS_MAX_ATTEMPTS = 5;

export interface CommentRefreshQueueItem {
  pk: string;
  requestedAt: string;
}

export function normalizeCommentRefreshQueue(raw: unknown): CommentRefreshQueueItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CommentRefreshQueueItem[] = [];
  for (const item of raw) {
    const pk = typeof (item as any)?.pk === "string" ? (item as any).pk.trim() : "";
    if (!pk || seen.has(pk)) continue;
    seen.add(pk);
    const requestedAt =
      typeof (item as any)?.requestedAt === "string" && (item as any).requestedAt.trim()
        ? (item as any).requestedAt.trim()
        : new Date().toISOString();
    out.push({ pk, requestedAt });
    if (out.length >= MAX_REFRESH_QUEUE_ITEMS) break;
  }
  return out;
}

export function parseCommentRefreshQueueJson(rawValue: string | null | undefined): CommentRefreshQueueItem[] {
  if (!rawValue) return [];
  try {
    return normalizeCommentRefreshQueue(JSON.parse(rawValue));
  } catch {
    return [];
  }
}

/** 写路径严格读：D1 读异常必须向外抛出，绝不返回 [] 覆盖清空队列 */
async function readQueueStrict(): Promise<{ rawValue: string | null; items: CommentRefreshQueueItem[] }> {
  const row = await db
    .prepare(`SELECT value FROM app_settings WHERE key = ?`)
    .get<{ value: string }>(REFRESH_QUEUE_KEY);
  const rawValue = typeof row?.value === "string" ? row.value : null;
  return { rawValue, items: parseCommentRefreshQueueJson(rawValue) };
}

/**
 * 跨 isolate 乐观 CAS 写入：
 * - rawValue === null 时用 INSERT OR IGNORE 原子建行，冲突则重试；
 * - 既有行用 WHERE key = ? AND value = ? 校验未并发改动，changes === 0 时重试，防止 enqueue 与 ack 互相覆盖丢数据。
 */
async function updateQueueWithCas<T>(
  mutator: (current: CommentRefreshQueueItem[]) => { next: CommentRefreshQueueItem[]; changed: boolean; result: T }
): Promise<T> {
  return withKeyLock(REFRESH_QUEUE_KEY, async () => {
    for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
      const { rawValue, items } = await readQueueStrict();
      const { next, changed, result } = mutator(items);
      if (!changed) return result;
      const serialized = JSON.stringify(next.slice(0, MAX_REFRESH_QUEUE_ITEMS));
      const now = new Date().toISOString();
      const res =
        rawValue === null
          ? await db
              .prepare(`INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
              .run(REFRESH_QUEUE_KEY, serialized, now)
          : await db
              .prepare(`UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?`)
              .run(serialized, now, REFRESH_QUEUE_KEY, rawValue);
      const changedRows = Number((res as any)?.meta?.changes ?? (res as any)?.changes ?? 0);
      if (changedRows > 0) return result;
    }
    throw new Error("comment_refresh_queue CAS conflict after retries");
  });
}

export async function listCommentRefreshQueue(): Promise<CommentRefreshQueueItem[]> {
  try {
    return (await readQueueStrict()).items;
  } catch {
    return [];
  }
}

export async function isCommentRefreshQueued(pk: string): Promise<boolean> {
  const normalizedPk = (pk || "").trim();
  if (!normalizedPk) return false;
  const items = await listCommentRefreshQueue();
  return items.some(item => item.pk === normalizedPk);
}

export async function enqueueCommentRefresh(
  pk: string
): Promise<{ queued: boolean; alreadyQueued: boolean; full?: boolean; count: number }> {
  const normalizedPk = (pk || "").trim();
  if (!normalizedPk) return { queued: false, alreadyQueued: false, count: 0 };
  return updateQueueWithCas<{ queued: boolean; alreadyQueued: boolean; full?: boolean; count: number }>(current => {
    if (current.some(item => item.pk === normalizedPk)) {
      return {
        next: current,
        changed: false,
        result: { queued: true, alreadyQueued: true, count: current.length }
      };
    }
    if (current.length >= MAX_REFRESH_QUEUE_ITEMS) {
      return {
        next: current,
        changed: false,
        result: { queued: false, alreadyQueued: false, full: true, count: current.length }
      };
    }
    const next: CommentRefreshQueueItem[] = [
      ...current,
      { pk: normalizedPk, requestedAt: new Date().toISOString() }
    ];
    return {
      next,
      changed: true,
      result: { queued: true, alreadyQueued: false, count: next.length }
    };
  });
}

export async function ackCommentRefreshQueue(
  pks: string[]
): Promise<{ removed: number; remaining: number }> {
  const removeSet = new Set(
    (pks || [])
      .slice(0, 200)
      .map(pk => (typeof pk === "string" ? pk.trim() : ""))
      .filter(Boolean)
  );
  if (removeSet.size === 0) {
    const current = await listCommentRefreshQueue();
    return { removed: 0, remaining: current.length };
  }
  return updateQueueWithCas(current => {
    const remaining = current.filter(item => !removeSet.has(item.pk));
    const removed = current.length - remaining.length;
    return {
      next: remaining,
      changed: removed > 0,
      result: { removed, remaining: remaining.length }
    };
  });
}
