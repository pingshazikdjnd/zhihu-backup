import { db } from "../db.js";
import {
  IMAGE_FETCH_CONCURRENCY,
  getImageQualitySetting,
  localizeImageDetailed,
  resetImageQualityCache,
  type PreparedImageTask
} from "./images.js";
import {
  listImageMirrorTargets,
  listReadableImageOffloadTargets,
  resolveActiveOffloadTargets
} from "./external-storage/index.js";

export { resetImageQualityCache };

/**
 * 正文图片下载任务队列（P1：图片处理从 ingest 请求剥离）。
 *
 * ingest 只做纯 CPU 的确定性改写：按图片身份算出 R2 对象名、立刻把 <img src>
 * 改成站内路径，并把「下载这张图」写入 image_tasks；真正的网络下载由
 * /ingest/image-batch 批量消费（ingest 响应后的 waitUntil 与 cron 兜底触发）。
 * 这样 /ingest/content 不会被最多 50 张图的下载/重试拖成长请求。
 *
 * 状态机：pending → processing → done / failed
 * - 下载失败先回到 pending（下一批重试），累计 MAX_IMAGE_TASK_ATTEMPTS 次才置 failed；
 * - failed 行不会自动复活：后续 ingest 重新入队时，仅当 updated_at 早于 6 小时冷却阈值，
 *   才按数据库当前 status='failed' 做 CAS 并重置 attempts / 刷新签名 URL；
 * - processing 超过 10 分钟视为执行者已死（Worker 超时/重载），下一批可以重新领取；
 * - done 行保留：既是「重同步不再入队」的去重依据，也为 /api/images/* 缺失时
 *   回退到原始外链提供查询线索。
 */

/** 单次批量默认/最多领取多少条任务（默认 6 保证单批子请求总量 < 50） */
export const IMAGE_TASK_BATCH_DEFAULT_LIMIT = 6;
export const IMAGE_TASK_BATCH_MAX_LIMIT = 100;
/** ingest 响应后 waitUntil 顺手消化的任务数：小批量，控制在后台生命周期内 */
export const IMAGE_TASK_INGEST_KICK_LIMIT = 4;
/** 一次后台 drain 最多消化多少条（含重试），避免单个 isolate 超子请求上限或被积压拖住 */
const IMAGE_TASK_KICK_TOTAL_LIMIT = 4;

const MAX_IMAGE_TASK_ATTEMPTS = 3;
const PROCESSING_STALE_MS = 10 * 60 * 1000;
// failed 任务的重试冷却拉长到 72 小时，防止永久 404 死图每 6 小时反复复活刷 D1 写配额。
const FAILED_RETRY_COOLDOWN_MS = 72 * 60 * 60 * 1000;
const PERMANENT_IMAGE_ERROR_RE = /\b(?:404|410)\b/;

export type ImageTaskStatus = "pending" | "processing" | "done" | "failed";

interface ImageTaskRow {
  id: number;
  content_pk: string;
  image_url: string;
  object_key: string;
  status: string;
  attempts: number;
  updated_at: string;
}

export interface ImageBatchResult {
  /** 本次领取的任务数 */
  claimed: number;
  /** 下载成功、对象已落 R2 */
  done: number;
  /** 重试次数耗尽，已置 failed */
  failed: number;
  /** 下载失败但还会重试，已置回 pending */
  retry: number;
}

function warnTasks(message: string, err?: unknown): void {
  if (err === undefined) {
    console.warn(`[image-tasks] ${message}`);
    return;
  }
  console.warn(`[image-tasks] ${message}`, err instanceof Error ? err.message : err);
}

/**
 * 把一篇正文的图片任务写进队列。
 *
 * 重同步同一篇正文时只补插新对象名：已 done 的不再下载；failed 且已过冷却期
 * （updated_at 早于 6 小时前）的重新排队，attempts 归零并刷新为本次的新签名 URL。
 * 重排队用条件 UPDATE 按数据库当前 status='failed' 做 CAS，防止读取后状态被
 * 其他消费者改掉时误复活；done/pending/processing 行完全不动。
 */
export async function enqueueImageTasksDetailed(
  contentPk: string,
  tasks: PreparedImageTask[]
): Promise<{ enqueued: number; hasPending: boolean }> {
  if (!tasks.length) return { enqueued: 0, hasPending: false };

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const retryBefore = new Date(nowMs - FAILED_RETRY_COOLDOWN_MS).toISOString();
  const staleBefore = new Date(nowMs - PROCESSING_STALE_MS).toISOString();
  const existing = await db.prepare(
    `SELECT object_key, status, attempts, updated_at, last_error FROM image_tasks WHERE content_pk = ?`
  ).all<{ object_key: string; status: string; attempts: number; updated_at: string; last_error: string | null }>(contentPk);
  const known = new Map(existing.map(row => [row.object_key, row]));

  const stmts: unknown[] = [];
  let hasPending = false;
  for (const task of tasks) {
    const row = known.get(task.objectKey);
    if (!row) {
      stmts.push(db.prepare(`
        INSERT OR IGNORE INTO image_tasks
          (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
        VALUES (?, ?, ?, 'pending', 0, ?, ?)
      `).raw(contentPk, task.imageUrl, task.objectKey, now, now));
      continue;
    }
    if (row.status === "pending" || (row.status === "processing" && row.updated_at < staleBefore)) {
      hasPending = true;
      continue;
    }
    // 冷却期已过的 failed 行：仅对非永久 404/410 错误复活重排队
    if (row.status === "failed") {
      if (row.updated_at >= retryBefore) continue;
      if (row.last_error && PERMANENT_IMAGE_ERROR_RE.test(row.last_error)) continue;
      stmts.push(db.prepare(`
        UPDATE image_tasks
        SET status = 'pending', attempts = 0, image_url = ?, updated_at = ?
        WHERE content_pk = ? AND object_key = ?
          AND status = 'failed' AND updated_at < ?
      `).raw(task.imageUrl, now, contentPk, task.objectKey, retryBefore));
    }
  }

  if (!stmts.length) return { enqueued: 0, hasPending };
  const batchResults = await db.batch(stmts);
  if (!Array.isArray(batchResults)) return { enqueued: stmts.length, hasPending };
  let changed = 0;
  for (const r of batchResults) {
    if (Number((r as any)?.meta?.changes ?? (r as any)?.changes ?? 0) > 0) {
      changed += 1;
    }
  }
  return { enqueued: changed, hasPending };
}

export async function enqueueImageTasks(
  contentPk: string,
  tasks: PreparedImageTask[]
): Promise<number> {
  return (await enqueueImageTasksDetailed(contentPk, tasks)).enqueued;
}

/**
 * 领取一批任务：拆成两条各自命中 idx_image_tasks_status_updated 的索引查询
 * （pending 与超时 processing 各自最多取 limit 条），再在内存按 (updated_at ASC, id ASC)
 * 公平归并取前 limit 条，兼顾零 TEMP B-TREE 扫描与旧积压/僵尸任务不饥饿。
 */
async function claimImageTasks(limit: number): Promise<ImageTaskRow[]> {
  const staleBefore = new Date(Date.now() - PROCESSING_STALE_MS).toISOString();
  const [pendingRows, staleRows] = await Promise.all([
    db.prepare(`
      SELECT id, content_pk, image_url, object_key, status, attempts, updated_at
      FROM image_tasks
      WHERE status = 'pending'
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all<ImageTaskRow>(limit),
    db.prepare(`
      SELECT id, content_pk, image_url, object_key, status, attempts, updated_at
      FROM image_tasks
      WHERE status = 'processing' AND updated_at < ?
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all<ImageTaskRow>(staleBefore, limit)
  ]);

  const candidates = [...pendingRows, ...staleRows]
    .sort((a, b) => {
      if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? -1 : 1;
      return a.id - b.id;
    })
    .slice(0, limit);
  if (!candidates.length) return [];

  const now = new Date().toISOString();
  const results = await db.batch(candidates.map(row => db.prepare(`
    UPDATE image_tasks
    SET status = 'processing', attempts = attempts + 1, updated_at = ?
    WHERE id = ? AND status = ? AND updated_at = ?
  `).raw(now, row.id, row.status, row.updated_at)));

  const claimed: ImageTaskRow[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (Number(results?.[i]?.meta?.changes ?? 0) > 0) {
      claimed.push({ ...candidates[i], updated_at: now });
    }
  }
  return claimed;
}

function markTaskDone(id: number, updatedAt: string, claimedAt: string): unknown {
  return db.prepare(
    `UPDATE image_tasks SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ? AND status = 'processing' AND updated_at = ?`
  ).raw(updatedAt, id, claimedAt);
}

function markTaskRetry(id: number, updatedAt: string, claimedAt: string): unknown {
  return db.prepare(
    `UPDATE image_tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'processing' AND updated_at = ?`
  ).raw(updatedAt, id, claimedAt);
}

function markTaskFailed(id: number, message: string, updatedAt: string, claimedAt: string): unknown {
  return db.prepare(
    `UPDATE image_tasks SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'processing' AND updated_at = ?`
  ).raw(message.slice(0, 500), updatedAt, id, claimedAt);
}

/**
 * 消费一批图片任务：下载并写 R2，每个并发分组完成后立即通过 db.batch 更新状态。
 * 单条下载失败只影响自己；若某组状态落库 db.batch 失败则不计入该组并重抛异常。
 */
async function processImageBatchDetailed(
  bucket: R2Bucket,
  limit: number = IMAGE_TASK_BATCH_DEFAULT_LIMIT
): Promise<{ result: ImageBatchResult; effectiveTake: number; totalExternalBuckets: number }> {
  const parsedLimit = Number.isFinite(limit) ? Math.trunc(limit) : IMAGE_TASK_BATCH_DEFAULT_LIMIT;
  const requestedTake = Math.min(Math.max(parsedLimit, 1), IMAGE_TASK_BATCH_MAX_LIMIT);

  // 先解析全部外部图片存储目标：开启外部对象存储分流/双写/归档时每张图会消耗更多 HEAD/PUT 子请求，
  // 依据多桶总规模动态收敛单批上限（多桶收紧至 2，单桶收紧至 4），防止触碰 Cloudflare Workers Free 50 子请求上限。
  const [offloadTargets, mirrorTargets, readableTargets] = await Promise.all([
    resolveActiveOffloadTargets(bucket, "images", undefined, { excludeQuarantined: true }).catch(() => []),
    listImageMirrorTargets(bucket).catch(() => []),
    listReadableImageOffloadTargets(bucket).catch(() => [])
  ]);
  const totalExternalBuckets = new Set([
    ...offloadTargets.map(t => t.id),
    ...mirrorTargets.map(t => t.id),
    ...readableTargets.map(t => t.id)
  ]).size;
  const take =
    totalExternalBuckets >= 2
      ? Math.min(requestedTake, 2)
      : totalExternalBuckets === 1
      ? Math.min(requestedTake, 4)
      : requestedTake;

  const rows = await claimImageTasks(take);
  const summary: ImageBatchResult = { claimed: rows.length, done: 0, failed: 0, retry: 0 };
  if (!rows.length) return { result: summary, effectiveTake: take, totalExternalBuckets };

  const quality = await getImageQualitySetting(bucket);
  const failedOffloadIds = new Set<string>();

  // 与下载并发保持一致地分批：每组 ≤ IMAGE_FETCH_CONCURRENCY 条完成下载后立刻持久化，
  // 避免后续分组卡死中断时把前面已上传 R2 的任务留在 processing 等 10 分钟陈旧窗口重领
  for (let i = 0; i < rows.length; i += IMAGE_FETCH_CONCURRENCY) {
    const chunk = rows.slice(i, i + IMAGE_FETCH_CONCURRENCY);
    const chunkOps: Array<{ stmt: unknown; kind: "done" | "failed" | "retry" }> = [];
    const activeOffloads = offloadTargets.filter(t => !failedOffloadIds.has(t.id));
    await Promise.all(chunk.map(async row => {
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller.abort(), 25_000);
      try {
        const localized = await localizeImageDetailed(row.image_url, bucket, quality, controller.signal, {
          offloadTargets: activeOffloads,
          mirrorTargets,
          readableTargets,
          onOffloadFailure: targetId => failedOffloadIds.add(targetId)
        });
        const now = new Date().toISOString();
        if (localized.localPath) {
          chunkOps.push({ stmt: markTaskDone(row.id, now, row.updated_at), kind: "done" });
          return;
        }
        const failReason = (localized.lastError || "download failed").slice(0, 200);
        // 领取时 attempts 已 +1，这里用 +1 后的值判断是否耗尽重试
        if (row.attempts + 1 >= MAX_IMAGE_TASK_ATTEMPTS) {
          chunkOps.push({ stmt: markTaskFailed(row.id, failReason, now, row.updated_at), kind: "failed" });
        } else {
          chunkOps.push({ stmt: markTaskRetry(row.id, now, row.updated_at), kind: "retry" });
        }
      } catch (err) {
        // 任务层任何异常都不能让整批失败，但也必须受 MAX_IMAGE_TASK_ATTEMPTS 上限约束防止无限重试
        warnTasks(`task ${row.id} failed`, err);
        const errMsg = err instanceof Error ? err.message : String(err || "download error");
        const now = new Date().toISOString();
        if (row.attempts + 1 >= MAX_IMAGE_TASK_ATTEMPTS) {
          chunkOps.push({ stmt: markTaskFailed(row.id, errMsg.slice(0, 200), now, row.updated_at), kind: "failed" });
        } else {
          chunkOps.push({ stmt: markTaskRetry(row.id, now, row.updated_at), kind: "retry" });
        }
      } finally {
        clearTimeout(timeoutTimer);
      }
    }));

    if (chunkOps.length > 0) {
      try {
        const batchResults = await db.batch(chunkOps.map(op => op.stmt));
        if (Array.isArray(batchResults)) {
          for (let j = 0; j < chunkOps.length; j++) {
            if (Number(batchResults[j]?.meta?.changes ?? 0) > 0) {
              summary[chunkOps[j].kind] += 1;
            }
          }
        } else {
          for (const op of chunkOps) summary[op.kind] += 1;
        }
      } catch (err) {
        warnTasks("batch status update failed", err);
        throw err;
      }
    }
  }

  return { result: summary, effectiveTake: take, totalExternalBuckets };
}

export async function processImageBatch(
  bucket: R2Bucket,
  limit: number = IMAGE_TASK_BATCH_DEFAULT_LIMIT
): Promise<ImageBatchResult> {
  const { result } = await processImageBatchDetailed(bucket, limit);
  return result;
}

const IMAGE_DRAIN_MAX_BATCHES = 4;
const IMAGE_DRAIN_SUBREQUEST_BUDGET = 40;

/**
 * 后台 drain：在单飞的 promise 里连跑若干小批，直到队列清空、达到上限/子请求预算，
 * 或整批都在失败重试（避免在同一个 drain 里把 attempts 刷爆）。
 * ingest 只调用它并 waitUntil，不等待结果。
 */
export async function drainImageTasks(
  bucket: R2Bucket,
  limitPerBatch: number,
  maxTotal: number = IMAGE_TASK_KICK_TOTAL_LIMIT
): Promise<ImageBatchResult> {
  const total: ImageBatchResult = { claimed: 0, done: 0, failed: 0, retry: 0 };
  let batches = 0;
  let estSubrequests = 0;
  while (total.claimed < maxTotal && batches < IMAGE_DRAIN_MAX_BATCHES && estSubrequests < IMAGE_DRAIN_SUBREQUEST_BUDGET) {
    const remaining = maxTotal - total.claimed;
    const { result: one, effectiveTake, totalExternalBuckets } = await processImageBatchDetailed(
      bucket,
      Math.min(limitPerBatch, remaining)
    );
    batches += 1;
    total.claimed += one.claimed;
    total.done += one.done;
    total.failed += one.failed;
    total.retry += one.retry;
    estSubrequests += Math.max(1, one.claimed) * (1 + totalExternalBuckets * 2);
    // 用实际收紧后的 effectiveTake 判断队列是否已空，避免多桶收紧至 2 时误判短批退出
    if (one.claimed < effectiveTake) break;
    // 整批失败回队：先退出，等下一次 ingest/手动批量再重试
    if (one.retry === one.claimed) break;
  }
  return total;
}

// isolate 内单飞：爬虫连续 POST 多篇正文时只跑一个后台 drain；
// 严禁把请求 A 的 I/O Promise 返回给请求 B 的 waitUntil，改为带租约上限的时间戳标记，
// 既避免跨请求共享挂起 Promise，又在旧请求被强杀未进 finally 时 60s 后自动自愈。
const IMAGE_DRAIN_LEASE_MS = 60_000;
let drainBusyUntil = 0;
let activeDrainToken = 0;

export function resetImageDrainState(): void {
  drainBusyUntil = 0;
  activeDrainToken += 1;
}

/** 单飞版 drain：已有 drain 在跑时直接返回已解决空结果，绝不复用旧请求的 Promise */
export function kickImageDrain(bucket: R2Bucket, limitPerBatch: number): Promise<ImageBatchResult> {
  const now = Date.now();
  if (now < drainBusyUntil) {
    return Promise.resolve({ claimed: 0, done: 0, failed: 0, retry: 0 });
  }
  const token = ++activeDrainToken;
  drainBusyUntil = now + IMAGE_DRAIN_LEASE_MS;
  return drainImageTasks(bucket, limitPerBatch).finally(() => {
    if (activeDrainToken === token) {
      drainBusyUntil = 0;
    }
  });
}

/**
 * /api/images/* 未命中时的回退查询：在未完成/已失败的任务里找原始外链。
 * 只查非 done 行——done 但对象缺失属于数据被删，重定向到外链会掩盖问题。
 */
export async function findImageFallbackUrl(objectKey: string): Promise<string | null> {
  const row = await db.prepare(`
    SELECT image_url FROM image_tasks
    WHERE object_key = ? AND status <> 'done'
    ORDER BY updated_at DESC
    LIMIT 1
  `).get<{ image_url: string }>(objectKey);
  return row?.image_url ?? null;
}
