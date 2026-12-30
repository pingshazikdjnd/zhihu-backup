import { Hono } from "hono";
import type { Context } from "hono";
import {
  IngestCollectionSnapshotSchema,
  IngestCommentsByRootSchema,
  IngestCommentsSchema,
  IngestContentSchema
} from "shared";
import { computeContentHash, upsertContent } from "../services/contents.js";
import { replaceComments, replaceCommentsByRoot } from "../services/comments.js";
import { upsertCollectionSnapshot } from "../services/collections.js";
import { upsertUpvote } from "../services/upvotes.js";
import { prepareContentImages, type PreparedImageTask } from "../services/images.js";
import {
  enqueueImageTasksDetailed,
  kickImageDrain,
  processImageBatch,
  IMAGE_TASK_BATCH_DEFAULT_LIMIT,
  IMAGE_TASK_INGEST_KICK_LIMIT
} from "../services/image-tasks.js";
import {
  FollowedUsersConflictError,
  getFollowedUsersMap,
  updateFollowedUserProgress,
  upsertFollowedUsersSnapshot
} from "../services/following.js";
import {
  getSyncConfig,
  hasOffloadedContentHtml,
  isLocalDevRequest,
  localDevContext,
  resolveActiveOffloadTargets,
  recordExternalWriteFailure,
  recordExternalWriteSuccess,
  ensureRemoteCommentSchema,
  putOffloadedContentHtml,
  validateExternalTargetUrl,
  forwardToExternalTargets as forwardToExternalTargetsCore,
  triggerExternalForward as triggerExternalForwardCore,
  resetMirrorSchemaCache,
  type ExternalSyncScope
} from "./auth.js";
import { acquireSyncLock, releaseSyncLock, renewSyncLockThrottled } from "./sync.js";
import { requireSecret } from "../middleware/require-secret.js";
import { db, dbContext } from "../db.js";
import { purgeR2EdgeCache, resolveEdgeCacheOrigins } from "../utils/r2-cache.js";
import { isValidZhihuCursorUrl, normalizeFallbackZc0Cookie } from "../utils/zhihu.js";
import type { Bindings } from "../types.js";

export { resetMirrorSchemaCache };
export const ingestRoutes = new Hono<{ Bindings: Bindings }>();

export async function forwardToExternalTargets(
  c: any,
  scope: ExternalSyncScope,
  eventPath: string,
  payload: unknown,
  entityKey: string
) {
  return forwardToExternalTargetsCore(c, scope, eventPath, payload, entityKey, validateExternalTargetUrl);
}

function triggerExternalForward(c: any, scope: ExternalSyncScope, eventPath: string, payload: unknown, entityKey: string) {
  return triggerExternalForwardCore(c, scope, eventPath, payload, entityKey, validateExternalTargetUrl);
}

/**
 * 正文已经返回后，在后台顺手消化一小批图片任务。
 * waitUntil 的回调可能不在请求的 AsyncLocalStorage 作用域里执行，而任务服务依赖
 * db() 从上下文取 D1，所以这里显式 dbContext.run 绑定一次。
 */
function triggerImageDrain(c: Context<{ Bindings: Bindings }>): void {
  const bucket = c.env.BUCKET;
  if (!bucket) return;
  const promise = Promise.resolve()
    .then(() => dbContext.run(c.env.DB, () => kickImageDrain(bucket, IMAGE_TASK_INGEST_KICK_LIMIT)))
    .catch(err => {
      console.warn("[ingest] image drain failed:", err instanceof Error ? err.message : err);
      return null;
    });
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    void promise;
  }
}

// 写接口统一鉴权（fail-closed），详见 middleware/require-secret.ts
ingestRoutes.use("*", requireSecret);

// 爬虫每批 /ingest/* 请求都带 x-sync-owner：同步校验并节流续租分布式锁；
// 租约丢失或被抢占时立即返回 409 Conflict，阻断僵尸爬虫继续写入。
ingestRoutes.use("*", async (c, next) => {
  const reqPath = new URL(c.req.url, "http://127.0.0.1").pathname;
  const isSyncLockEndpoint = /\/sync-lock\/(acquire|release)$/.test(reqPath);
  const owner = (c.req.header("x-sync-owner") || "").trim();
  if (owner && !isSyncLockEndpoint) {
    const ok = await renewSyncLockThrottled(owner).catch(() => false);
    if (!ok) {
      return c.json({ error: "sync lock lost" }, 409);
    }
  }
  await next();
});

ingestRoutes.post("/content", async c => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "invalid json" }, 400);

  const parsed = IngestContentSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);

  const pk = `${parsed.data.sourceType}:${parsed.data.sourceId}`;

  // 提前取副本：service 层不保证不改动入参；图片重写与落库都基于这份副本。
  const htmlToStore = parsed.data.contentHtml || "";
  const mdToStore = parsed.data.contentMd || "";

  // R2 未绑定时不能静默跳过：D1 里 content_html 是空串，正文会永久丢失。
  const bucket = c.env.BUCKET;
  if ((htmlToStore || mdToStore) && !bucket) {
    return c.json({ error: "R2 bucket not bound; refusing to drop content" }, 503);
  }

  // P1：图片下载不再发生在 ingest 请求里。这里只做纯 CPU 的确定性改写：
  // 按图片身份（URL pathname 的 sha256）算出本地对象名并立刻改写 <img src>，
  // 把下载任务写进 image_tasks 队列，网络下载交给 /ingest/image-batch 后台批量执行。
  // 改写结果与旧版「下载成功后的 HTML」逐字节一致，因此 content_hash 语义不变：
  // 旧内容（已带 /api/images/ 路径）不会被再次匹配，重同步也不会重复入队。
  const prepared = htmlToStore && bucket
    ? await prepareContentImages(htmlToStore)
    : { html: htmlToStore, tasks: [] as PreparedImageTask[] };
  const storedHtml = prepared.html;
  // 修复损坏 blob 用：远端正文未变但本地 R2 对象丢失/为空时，必须强制重写正文，
  // 不能复用 offload 副本，也不能因 putIfAbsent 命中已有对象而跳过
  const forceRewriteBody = parsed.data.forceRewriteBody === true;

  // 先落内容寻址存储（html/{pk}/{hash} 与 md/{pk}/{hash}），再切 D1 指针，
  // 避免 R2 写入失败时 D1 已更新 content_hash 留下悬空快照与虚假变更事件。
  // 弱数据源（storedHtml 与 mdToStore 均为空）不写 R2，保持 upsertContent 原有防覆盖旧正文逻辑。
  let htmlOffloadedTo: string | null = null;
  let wroteBodyToStorage = false;
  if (bucket && (storedHtml || mdToStore)) {
    const targetHash = await computeContentHash(mdToStore, storedHtml, parsed.data.excerpt);
    const existingRow = await db
      .prepare(`SELECT content_hash, content_md FROM contents WHERE pk = ?`)
      .get<{ content_hash: string; content_md: string | null }>(pk)
      .catch(() => null);
    const isSameContentHash = existingRow?.content_hash === targetHash;
    const hadStoredBody = Boolean(existingRow?.content_md);

    // 正文 hash 未变、库内已有已落盘正文且非强制修复：对象已按内容寻址安全落盘，跳过重复的 R2 HEAD 与远端 offload 探活；
    // 若此前由弱载荷建行（content_md 为空），即使短正文 hash 与摘要一致也必须补写 R2/外部库。
    if (!isSameContentHash || !hadStoredBody || forceRewriteBody) {
      if (storedHtml) {
        const targetPolicy = { allowLocalLoopback: isLocalDevRequest(c) };
        const contentOffloads = await resolveActiveOffloadTargets(c.env.BUCKET, "contents", targetPolicy, {
          excludeQuarantined: true
        }).catch(() => []);
        for (const contentOffload of contentOffloads) {
          try {
            const alreadyOffloaded = !forceRewriteBody && isSameContentHash
              ? await hasOffloadedContentHtml(contentOffload, pk, targetHash, targetPolicy).catch(() => false)
              : false;
            if (!alreadyOffloaded) {
              await ensureRemoteCommentSchema(contentOffload, targetPolicy);
              await putOffloadedContentHtml(contentOffload, pk, targetHash, storedHtml, targetPolicy);
              wroteBodyToStorage = true;
            }
            recordExternalWriteSuccess(contentOffload);
            htmlOffloadedTo = contentOffload.name;
            break;
          } catch (err) {
            recordExternalWriteFailure(contentOffload, err);
            // 当前外部库不可用或满额时自动顺延下一库，全部失败则无损降级回主 R2
            console.warn(`[ingest] content offload failed (${contentOffload.name}), trying next/fallback:`, err);
            htmlOffloadedTo = null;
          }
        }
        // 外部写入已成功后独立执行旧主 R2 清理与边缘缓存失效，避免清缓存失败误触发重复顺延写入
        if (htmlOffloadedTo) {
          if (forceRewriteBody) {
            try {
              await bucket.delete(`html/${pk}/${targetHash}`);
            } catch (err) {
              // 删除主 R2 旧对象失败时绝不静默放行：回退走主 R2 putIfAbsent 覆盖自愈（不重跑外部库循环）
              console.warn(`[ingest] failed to delete stale main R2 html/${pk}/${targetHash} during forceRewriteBody:`, err);
              htmlOffloadedTo = null;
            }
          }
          if (htmlOffloadedTo) {
            const cacheOrigins = resolveEdgeCacheOrigins(c.req.url, c.env.ALLOWED_ORIGIN);
            await purgeR2EdgeCache(`html/${pk}/${targetHash}`, { cacheOrigins }).catch(() => {});
            await purgeR2EdgeCache(`html/${pk}`, { cacheOrigins }).catch(() => {});
          }
        }
      }

      const putIfAbsent = async (key: string, body: string, contentType: string, kind: string) => {
        // 强制重写：跳过 head 探测直接覆盖；非强制路径也要防 0 字节空对象挡住重写
        const existing = forceRewriteBody ? null : await bucket.head(key).catch(() => null);
        if (existing && existing.size > 0) return false;
        await bucket.put(key, body, {
          httpMetadata: { contentType },
          customMetadata: { pk, kind }
        });
        if (kind === "html") {
          const cacheOrigins = resolveEdgeCacheOrigins(c.req.url, c.env.ALLOWED_ORIGIN);
          await purgeR2EdgeCache(key, { cacheOrigins });
        }
        return true;
      };

      if (storedHtml && !htmlOffloadedTo) {
        const wroteHtml = await putIfAbsent(`html/${pk}/${targetHash}`, storedHtml, "text/html; charset=utf-8", "html");
        if (wroteHtml) {
          wroteBodyToStorage = true;
          const cacheOrigins = resolveEdgeCacheOrigins(c.req.url, c.env.ALLOWED_ORIGIN);
          await purgeR2EdgeCache(`html/${pk}`, { cacheOrigins });
        }
      }
      if (mdToStore) {
        const wroteMd = await putIfAbsent(`md/${pk}/${targetHash}`, mdToStore, "text/plain; charset=utf-8", "md");
        if (wroteMd) wroteBodyToStorage = true;
      }
    }
  }

  // 存储写入成功后，再原子更新 D1 元数据、版本快照与变更事件
  const result = await upsertContent(
    storedHtml === htmlToStore ? parsed.data : { ...parsed.data, contentHtml: storedHtml },
    bucket
  );

  // 图片任务入队：即使正文未变更也需检查缺失或已过 72h 冷却的非永久失败任务，
  // 防止首次入队遇瞬时异常被吞后图片永久无任务行且无法兜底回源；
  // enqueueImageTasksDetailed 内部已对 done / 冷却期 failed / 永久 404/410 零写入跳过。
  if (bucket && prepared.tasks.length) {
    let enqueued = 0;
    let hasPending = false;
    try {
      const queued = await enqueueImageTasksDetailed(pk, prepared.tasks);
      enqueued = queued.enqueued;
      hasPending = queued.hasPending;
    } catch (err) {
      console.warn("[ingest] enqueue image tasks failed:", err instanceof Error ? err.message : err);
    }
    if (enqueued > 0 || hasPending) {
      triggerImageDrain(c);
    }
  }

  // 外部镜像仅在新建、正文/非计数资料或状态元数据实质变更或本次实际补写了存储对象（如弱载荷首次补全）时触发；
  // 纯计数刷新与纯图无字重复同步（wroteBodyToStorage=false）均不重复转发。
  const hasFullBody = Boolean(storedHtml || mdToStore);
  const profileMetadataChanged = Boolean((result as any)?.profileMetadataChanged);
  const statusMetadataChanged = Boolean((result as any)?.statusMetadataChanged);
  if (result.created || (hasFullBody && (result.changed || profileMetadataChanged || statusMetadataChanged || wroteBodyToStorage))) {
    triggerExternalForward(c, "contents", "/content", parsed.data, pk);
  }

  return c.json({ ...result, offloadedTo: htmlOffloadedTo ?? undefined });
});

/**
 * 路由单次批量领取上限：下调为 8（为 IMAGE_FETCH_CONCURRENCY=4 的整数倍，2 组 db.batch）。
 * Cloudflare Workers Free 子请求预算（上限 50）：
 * - 可选续租 (1 D1) + 任务领取 (2 D1) + 冷启动设置读取 (1 R2 GET + 2 D1 = 3) + 2 组状态 batch (2 D1)
 * - 原图模式 8 张新图：1 + 2 + 3 + 8*4 (2 R2 head + 1 fetch + 1 R2 put) + 2 = 40 <= 50
 * - 尺寸变体 404 回退原图最坏情况：1 + 2 + 3 + 8*5 (2 R2 head + 2 fetch + 1 R2 put) + 2 = 48 <= 50
 */
const IMAGE_TASK_ROUTE_MAX_LIMIT = 8;

/**
 * 图片任务批量消费（P1）：每次领取一批 pending 任务，下载并写入 R2。
 * ingest 响应后的 waitUntil 会自动触发一次；cron / 手动补采也可以直接调用。
 * body 可选 { limit }，缺省 IMAGE_TASK_BATCH_DEFAULT_LIMIT，路由上限钳制为 8。
 */
ingestRoutes.post("/image-batch", async c => {
  const bucket = c.env.BUCKET;
  if (!bucket) return c.json({ error: "R2 bucket not bound" }, 503);

  const body = await c.req.json().catch(() => null) as { limit?: unknown } | null;
  const rawLimit = Number(body?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(Math.trunc(rawLimit), IMAGE_TASK_ROUTE_MAX_LIMIT))
    : IMAGE_TASK_BATCH_DEFAULT_LIMIT;

  const result = await processImageBatch(bucket, limit);
  return c.json({ ...result, limit });
});

ingestRoutes.post("/comments", async c => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "invalid json" }, 400);

  const parsed = IngestCommentsSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
  // comments 有外键约束：悬空 contentPk 会在 batch 阶段撞外键变 500，
  // 提前查存在性给个明确的 404（对齐 /ingest/upvote 的做法）
  const contentExists = await db.prepare(`SELECT 1 FROM contents WHERE pk = ?`).get(parsed.data.contentPk);
  if (!contentExists) {
    return c.json({ error: `content not found: ${parsed.data.contentPk}` }, 404);
  }
  const result = await replaceComments(parsed.data);
  return c.json(result);
});

ingestRoutes.post("/comments-by-root", async c => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "invalid json" }, 400);

  const parsed = IngestCommentsByRootSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);

  // comments 有外键约束，悬空 contentPk 会在 batch 阶段变 500，提前给 404
  const contentExists = await db.prepare(`SELECT 1 FROM contents WHERE pk = ?`).get(parsed.data.contentPk);
  if (!contentExists) {
    return c.json({ error: `content not found: ${parsed.data.contentPk}` }, 404);
  }
  // 子评论必须落 R2；未绑定时拒绝，避免静默丢楼中楼
  const bucket = c.env.BUCKET;
  if (!bucket) {
    return c.json({ error: "R2 bucket not bound; refusing to drop child comments" }, 503);
  }

  const cacheOrigins = resolveEdgeCacheOrigins(c.req.url, c.env.ALLOWED_ORIGIN);
  const result = await localDevContext.run(isLocalDevRequest(c), () =>
    replaceCommentsByRoot(parsed.data, {
      DB: c.env.DB,
      BUCKET: bucket,
      cacheOrigins
    })
  );
  const offloadedCounts = (result as any)?.offloadedCounts;
  const hasCommentWrites =
    Boolean((result as any)?.statusUpdated) ||
    (result.added || 0) +
      (result.updated || 0) +
      (result.deleted || 0) +
      ((result as any)?.refreshed || 0) +
      (result.r2Puts || 0) +
      (result.threadUpserts || 0) +
      (offloadedCounts
        ? (offloadedCounts.added || 0) +
          (offloadedCounts.updated || 0) +
          (offloadedCounts.deleted || 0) +
          (offloadedCounts.refreshed || 0) +
          (offloadedCounts.blobUpserts || 0) +
          (offloadedCounts.threadUpserts || 0)
        : 0) >
      0;
  if (hasCommentWrites) {
    triggerExternalForward(c, "comments", "/comments-by-root", parsed.data, parsed.data.contentPk);
  }
  return c.json(result);
});

ingestRoutes.post("/collection-snapshot", async c => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "invalid json" }, 400);

  const parsed = IngestCollectionSnapshotSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
  const result = await upsertCollectionSnapshot(parsed.data);
  if (!(result as any)?.unchanged) {
    triggerExternalForward(c, "collections", "/collection-snapshot", parsed.data, parsed.data.collection.id);
  }
  return c.json(result);
});

ingestRoutes.post("/upvote", async c => {
  const body = await c.req.json().catch(() => null) as { contentPk?: unknown; upvoteTime?: unknown } | null;
  if (!body) return c.json({ error: "invalid json" }, 400);
  if (typeof body.contentPk !== "string" || !body.contentPk) {
    return c.json({ error: "contentPk is required" }, 400);
  }
  if (typeof body.upvoteTime !== "string" || !body.upvoteTime) {
    return c.json({ error: "upvoteTime is required" }, 400);
  }
  const result = await upsertUpvote(body.contentPk, body.upvoteTime);
  if (!result.skipped) {
    triggerExternalForward(c, "upvotes", "/upvote", { contentPk: body.contentPk, upvoteTime: body.upvoteTime }, body.contentPk);
  }
  return c.json({ success: true, ...result });
});

ingestRoutes.get("/sync-state", async c => {
  c.header("Cache-Control", "no-store");
  // 供本地同步脚本拉取线上最新断点游标与网页端更新的 cookie（受 requireSecret 保护）
  const rows = await db.prepare(
    `SELECT key, value, updated_at FROM app_settings WHERE key IN ('upvotes_cursor', 'zhihu_cookie')`
  ).all<{ key: string; value: string; updated_at: string }>();
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  const fallbackZc0 = normalizeFallbackZc0Cookie(c.env.ZHIHU_COOKIE_Z_C0) || null;
  const followedMap = await getFollowedUsersMap(c.env.BUCKET);
  const fullModeUsers = Object.values(followedMap)
    .filter(u => !u.is_unfollowed && u.sync_mode === "full")
    .map(u => u.url_token);
  const followedProgress: Record<string, { resumeOffset: number; historyDone: boolean; syncMode: "default" | "full"; lastCheckedAnswerId?: string }> = {};
  for (const u of Object.values(followedMap)) {
    if (u.is_unfollowed) continue;
    followedProgress[u.url_token] = {
      resumeOffset: u.resume_offset ?? 0,
      historyDone: Boolean(u.history_done),
      syncMode: u.sync_mode === "full" ? "full" : "default",
      lastCheckedAnswerId: u.last_checked_answer_id || ""
    };
  }
  const syncConfig = await getSyncConfig(c.env.BUCKET);
  return c.json({
    upvotesCursor: isValidZhihuCursorUrl(map["upvotes_cursor"]) ? map["upvotes_cursor"] : null,
    cookieString: map["zhihu_cookie"] || c.env.ZHIHU_COOKIE_STRING || fallbackZc0 || null,
    zhihuUsername: c.env.ZHIHU_USERNAME || null,
    fullModeUsers,
    followedProgress,
    syncConfig
  });
});

ingestRoutes.post("/followed-user-progress", async c => {
  const body = await c.req.json().catch(() => null) as {
    urlToken?: unknown;
    resumeOffset?: unknown;
    historyDone?: unknown;
    lastCheckedAnswerId?: unknown;
  } | null;
  if (!body || typeof body.urlToken !== "string" || !body.urlToken) {
    return c.json({ error: "urlToken is required" }, 400);
  }
  const rawResumeOffset = Number(body.resumeOffset);
  const resumeOffset = Number.isFinite(rawResumeOffset) && rawResumeOffset >= 0 ? Math.trunc(rawResumeOffset) : 0;
  try {
    const res = await updateFollowedUserProgress(c.env.BUCKET, body.urlToken, {
      resumeOffset,
      historyDone: Boolean(body.historyDone),
      lastCheckedAnswerId: typeof body.lastCheckedAnswerId === "string" ? body.lastCheckedAnswerId : undefined
    });
    return c.json(res);
  } catch (err) {
    if (err instanceof FollowedUsersConflictError) {
      return c.json({ error: err.message, conflict: true, code: "FOLLOWED_USERS_CONFLICT" }, 412);
    }
    throw err;
  }
});

ingestRoutes.post("/followed-users", async c => {
  const body = await c.req.json().catch(() => null) as {
    users?: unknown;
    incremental?: boolean;
  } | null;
  if (!body || !Array.isArray(body.users)) {
    return c.json({ error: "users array is required" }, 400);
  }
  try {
    const res = await upsertFollowedUsersSnapshot(
      c.env.BUCKET,
      body.users as any[],
      Boolean(body.incremental)
    );
    return c.json(res);
  } catch (err) {
    if (err instanceof FollowedUsersConflictError) {
      return c.json({ error: err.message, conflict: true, code: "FOLLOWED_USERS_CONFLICT" }, 412);
    }
    throw err;
  }
});

ingestRoutes.post("/sync-state", async c => {
  // 爬虫的断点游标上报（赞同段每翻一页存一次"下一页游标"）。
  // 上报失败在爬虫侧被吞掉（最多下次多翻一段），这里无需重语义。
  const body = await c.req.json().catch(() => null) as { key?: unknown; value?: unknown } | null;
  const ALLOWED_KEYS = new Set(["upvotes_cursor"]);
  if (!body || typeof body.key !== "string" || !ALLOWED_KEYS.has(body.key)) {
    return c.json({ error: "invalid key" }, 400);
  }
  if (body.value === null) {
    await db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(body.key);
    return c.json({ ok: true, cleared: true });
  }
  if (!isValidZhihuCursorUrl(body.value)) {
    return c.json({ error: "invalid value" }, 400);
  }
  await db.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(body.key, body.value, new Date().toISOString());
  return c.json({ ok: true });
});

ingestRoutes.post("/sync-all", async c => {
  // 云端不再本地拉起任务，统一走 /api/sync/full
  return c.json({ success: false, message: "Use /api/sync/full instead" }, 410 as any);
});

// 本地同步脚本（scripts/local-sync.mjs）与云端共用同一把互斥锁：
// 本地开跑前 acquire，结束后 release；抢不到返回 409 由脚本自行跳过。
ingestRoutes.post("/sync-lock/acquire", async c => {
  const body = await c.req.json().catch(() => null) as { ownerId?: unknown; source?: unknown } | null;
  const ownerId = typeof body?.ownerId === "string" && body.ownerId.trim()
    ? body.ownerId.trim()
    : undefined;
  const source = typeof body?.source === "string" && body.source.trim()
    ? body.source.trim()
    : "manual";
  const lock = await acquireSyncLock(ownerId, source);
  if (!lock.ok) {
    if (lock.reason === "error") {
      return c.json({ ok: false, error: "同步锁存储不可用，请稍后再试", ownerId: lock.ownerId }, 503);
    }
    return c.json({
      ok: false,
      error: "同步任务正在进行中，请稍后再试",
      ownerId: lock.ownerId,
      holder: lock.holder
    }, 409);
  }
  return c.json(lock);
});

ingestRoutes.post("/sync-lock/release", async c => {
  const body = await c.req.json().catch(() => null) as { ownerId?: unknown; status?: unknown; message?: unknown } | null;
  const ownerId = typeof body?.ownerId === "string" ? body.ownerId.trim() : "";
  if (!ownerId) return c.json({ error: "ownerId is required" }, 400);
  const status = body?.status === "error" ? "error" : body?.status === "success" ? "success" : undefined;
  const message = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : undefined;
  const released = await releaseSyncLock(ownerId, status || message ? { status, message } : undefined);
  return c.json({ ok: true, released });
});
