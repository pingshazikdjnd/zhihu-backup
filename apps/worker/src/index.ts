import { Hono } from "hono";
import { cors } from "hono/cors";
import { ingestRoutes } from "./routes/ingest.js";
import { contentRoutes } from "./routes/contents.js";
import { collectionRoutes } from "./routes/collections.js";
import { changeRoutes } from "./routes/changes.js";
import { syncRoutes } from "./routes/sync.js";
import { upvoteRoutes } from "./routes/upvotes.js";
import { statsRoutes } from "./routes/stats.js";
import { authRoutes } from "./routes/auth.js";
import { questionRoutes } from "./routes/questions.js";
import { followingRoutes } from "./routes/following.js";
import { recommendRoutes } from "./routes/recommend.js";
import { dbContext } from "./db.js";
import { getActiveWriteToken, isLocalDevRequest, isOriginAllowed, localDevContext } from "./routes/auth.js";
import { timingSafeEqualStr } from "./utils/hash.js";
import { runAndRecord } from "./routes/sync.js";
import { pruneStaleLogs } from "./services/changes.js";
import { IMAGE_KEY_PREFIX, IMAGE_OBJECT_NAME_RE, SAFE_INLINE_IMAGE_TYPES, contentTypeForImageName, isZhihuImageUrl } from "./services/images.js";
import { findImageFallbackUrl, processImageBatch, IMAGE_TASK_BATCH_DEFAULT_LIMIT } from "./services/image-tasks.js";
import { getExternalObject, listReadableImageOffloadTargetsWithStatus, type ExternalStorageTarget } from "./services/external-storage/index.js";
import { resolveEdgeCacheOrigin } from "./utils/r2-cache.js";
import type { Bindings } from "./types.js";

const EXTERNAL_IMAGE_READ_TIMEOUT_MS = 4_500;
const EXTERNAL_IMAGE_READ_BUDGET_MS = 10_000;
const EXTERNAL_IMAGE_MIN_TIMEOUT_MS = 500;
const EXTERNAL_IMAGE_PROBE_CONCURRENCY = 3;
const IMAGE_MISS_CACHE_SECONDS = 30;

function getDefaultEdgeCache(): any {
  try {
    const cache = (globalThis as any).caches?.default;
    if (cache && typeof cache.match === "function" && typeof cache.put === "function") return cache;
  } catch { /* ignore */ }
  return null;
}

const app = new Hono<{ Bindings: Bindings }>();

// CORS：与写接口复用同一套 Origin 校验（严格 URL 解析 + 单级 *.pages.dev + 本地开发限制）。
app.use("*", cors({
  origin: (origin, c) => {
    if (!origin) return undefined;
    return isOriginAllowed(c, true, origin) ? origin : undefined;
  },
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["content-type", "authorization"],
}));

app.onError((err, c) => {
  // 只记日志，不把 stack / SQL 语句返回给客户端
  console.error("Hono error:", err);
  return c.json({ error: "internal error" }, 500);
});

// Inject the D1 database instance and local-dev request flag into AsyncLocalStorage contexts
app.use("*", async (c, next) => {
  return dbContext.run(c.env.DB, () => localDevContext.run(isLocalDevRequest(c), next));
});

// 可选读接口门禁：READ_AUTH_REQUIRED="true" 时 /api/* 也要求 Bearer。
// 默认不开启，避免阻断现有前端；健康检查与登录状态页始终允许匿名访问。
app.use("/api/*", async (c, next) => {
  if (c.env.READ_AUTH_REQUIRED !== "true") return next();

  const path = new URL(c.req.url).pathname;
  if (path === "/api/health" || path === "/api/auth/zhihu-status") return next();
  // 私有读模式下仅当已存在生效口令时才放行 POST /api/auth/write-token 用于校验 currentToken 改密；
  // 无任何口令时绝不放行，防止非浏览器客户端伪造 Origin 抢注初始密码
  if (path === "/api/auth/write-token" && c.req.method === "POST") {
    try {
      if (Boolean(await getActiveWriteToken(c))) return next();
    } catch {
      return c.json({ error: "Auth storage unavailable" }, 503);
    }
    return c.json({
      error: "私有读模式下禁止匿名初始化密码，请先配置环境变量 API_SECRET 或 COOKIE_WRITE_TOKEN 后再修改密码",
      needToken: true
    }, 401);
  }
  // 正文图片是公开静态资源（对象名自带内容哈希、不可变），<img> 标签无法携带
  // Authorization 头，必须匿名可读，否则开启私有读模式后详情页图片全挂。
  if (path.startsWith("/api/images/")) return next();

  const auth = c.req.header("authorization") || "";
  if (auth.startsWith("Bearer ")) {
    if (c.env.API_SECRET && (await timingSafeEqualStr(auth, `Bearer ${c.env.API_SECRET}`))) return next();
    try {
      const writeToken = await getActiveWriteToken(c);
      if (writeToken && (await timingSafeEqualStr(auth, `Bearer ${writeToken}`))) return next();
    } catch {
      return c.json({ error: "Auth storage unavailable" }, 503);
    }
  }
  return c.json({ error: "Read authentication required", needToken: true }, 401);
});

app.get("/api/health", c => c.json({ ok: true }));

type ExternalObjectResult = NonNullable<Awaited<ReturnType<typeof getExternalObject>>>;

async function probeExternalImageBatch(
  batch: ExternalStorageTarget[],
  objectKey: string,
  allowLocalLoopback: boolean,
  probeTimeoutMs: number
): Promise<{ hitObj: ExternalObjectResult | null; anyErrored: boolean; probedCount: number }> {
  const controllers = batch.map(() => new AbortController());
  const timers = batch.map((_, idx) => setTimeout(() => controllers[idx].abort(), probeTimeoutMs));
  const outcomes: Array<{ done: boolean; obj: ExternalObjectResult | null; errored: boolean }> = batch.map(() => ({
    done: false,
    obj: null,
    errored: false
  }));
  let finished = false;
  return await new Promise(resolve => {
    const finish = (res: { hitObj: ExternalObjectResult | null; anyErrored: boolean; probedCount: number }) => {
      if (finished) return;
      finished = true;
      resolve(res);
    };

    const advance = () => {
      if (finished) return;
      let anyErrored = false;
      for (let k = 0; k < batch.length; k++) {
        const out = outcomes[k];
        if (!out.done) return;
        if (out.errored) anyErrored = true;
        if (out.obj?.body) {
          clearTimeout(timers[k]);
          for (let m = 0; m < batch.length; m++) {
            if (m === k) continue;
            clearTimeout(timers[m]);
            controllers[m].abort();
            if (outcomes[m].obj?.body) {
              outcomes[m].obj!.body!.cancel().catch(() => {});
              outcomes[m].obj = null;
            }
          }
          finish({ hitObj: out.obj, anyErrored: false, probedCount: batch.length });
          return;
        }
      }
      finish({ hitObj: null, anyErrored, probedCount: batch.length });
    };

    batch.forEach((target, idx) => {
      getExternalObject(
        target,
        objectKey,
        { allowLocalLoopback },
        controllers[idx].signal,
        { throwOnError: true }
      )
        .then(
          obj => {
            clearTimeout(timers[idx]);
            if (finished) {
              if (obj?.body) obj.body.cancel().catch(() => {});
              return;
            }
            outcomes[idx] = { done: true, obj, errored: false };
            advance();
          },
          () => {
            clearTimeout(timers[idx]);
            if (finished) return;
            outcomes[idx] = { done: true, obj: null, errored: true };
            advance();
          }
        );
    });
  });
}

// 正文图片读取：对象名形如 images/{sha256}.{ext}，key 自带内容哈希所以不可变，
// 可以放心长缓存；数据由 image_tasks 队列的批量下载写入（ingest 只入队不下载）。
app.get("/api/images/*", async c => {
  const bucket = c.env.BUCKET;
  if (!bucket) return c.json({ error: "R2 bucket not bound" }, 503);

  const pathname = new URL(c.req.url).pathname;
  const name = pathname.slice("/api/images/".length);
  // 严格校验对象名：只认 images/ 下的 sha256 文件，杜绝 ../ 之类穿越去读正文/评论对象
  if (!IMAGE_OBJECT_NAME_RE.test(name)) return c.json({ error: "not found" }, 404);

  const objectKey = `${IMAGE_KEY_PREFIX}${name}`;
  const object = await bucket.get(objectKey);
  if (!object) {
    const edgeCache = getDefaultEdgeCache();
    const negCacheOrigin = resolveEdgeCacheOrigin(c.req.url, c.env.ALLOWED_ORIGIN) || "https://r2-edge-cache.internal";
    const negCacheUrl = `${negCacheOrigin}/__neg_img_404/${encodeURIComponent(objectKey)}`;
    if (edgeCache) {
      try {
        const negHit = await edgeCache.match(negCacheUrl);
        if (negHit) {
          // fire-and-forget 取消流：避免在 tee()/clone() 场景下 await cancel() 等待另一分支造成死锁
          void negHit.body?.cancel?.().catch(() => {});
          return c.json({ error: "not found" }, 404, {
            "cache-control": `public, max-age=${IMAGE_MISS_CACHE_SECONDS}`
          });
        }
      } catch { /* ignore */ }
    }

    // 透明回读外部对象存储（Backblaze B2 / 外部 R2 / Tigris / S3）：
    // 主 R2 冻结存历史旧图，新增图片落外部桶，浏览器无感统一经 /api/images/* 读取并享 1 年 immutable 缓存；
    // 按剩余批次数均分 10s 总预算以覆盖末位归档桶，同批命中最高优先级后立即中断其余探测与 body 流。
    const allowLocalLoopback = isLocalDevRequest(c);
    const extDiscovery = await listReadableImageOffloadTargetsWithStatus(bucket, { allowLocalLoopback }).catch(() => ({
      targets: [] as ExternalStorageTarget[],
      failed: true,
      partialFailure: true
    }));
    const extTargets = extDiscovery.targets;
    const extDeadline = Date.now() + EXTERNAL_IMAGE_READ_BUDGET_MS;
    let hitExtObj: ExternalObjectResult | null = null;
    let extProbeIncomplete = Boolean(extDiscovery.failed || extDiscovery.partialFailure);
    let extProbedCount = 0;
    for (let i = 0; i < extTargets.length; i += EXTERNAL_IMAGE_PROBE_CONCURRENCY) {
      const remaining = extDeadline - Date.now();
      if (remaining < EXTERNAL_IMAGE_MIN_TIMEOUT_MS) {
        extProbeIncomplete = true;
        break;
      }
      const batch = extTargets.slice(i, i + EXTERNAL_IMAGE_PROBE_CONCURRENCY);
      const batchesLeft = Math.ceil((extTargets.length - i) / EXTERNAL_IMAGE_PROBE_CONCURRENCY);
      const probeTimeoutMs = Math.min(
        EXTERNAL_IMAGE_READ_TIMEOUT_MS,
        Math.max(EXTERNAL_IMAGE_MIN_TIMEOUT_MS, Math.floor(remaining / batchesLeft))
      );
      const batchRes = await probeExternalImageBatch(batch, objectKey, allowLocalLoopback, probeTimeoutMs);
      extProbedCount += batchRes.probedCount;
      if (batchRes.anyErrored) extProbeIncomplete = true;
      if (batchRes.hitObj?.body) {
        hitExtObj = batchRes.hitObj;
        break;
      }
    }
    if (hitExtObj?.body) {
      const headers = new Headers();
      const rawMetaType = (hitExtObj.contentType || "").split(";")[0].trim().toLowerCase();
      const resolvedType = SAFE_INLINE_IMAGE_TYPES.has(rawMetaType)
        ? rawMetaType
        : contentTypeForImageName(name);
      headers.set("content-type", resolvedType);
      if (hitExtObj.etag) headers.set("etag", hitExtObj.etag);
      headers.set("cache-control", "public, max-age=31536000, immutable");
      headers.set("x-content-type-options", "nosniff");
      headers.set("content-security-policy", "default-src 'none'; sandbox");
      if (name.toLowerCase().endsWith(".svg") || !SAFE_INLINE_IMAGE_TYPES.has(resolvedType)) {
        headers.set("content-disposition", "attachment");
      }
      return new Response(hitExtObj.body, { headers });
    }

    // 异步下载还没跑完（或已彻底失败）：回退到任务表里的原始知乎外链，
    // 与 P1 之前「下载失败保留外链」的可见行为一致，避免备份里出现死图。
    // 只允许重定向到知乎图床域名，防止任务表被写脏后变成开放重定向。
    const fallback = await findImageFallbackUrl(objectKey).catch(() => null);
    if (fallback && isZhihuImageUrl(fallback)) {
      let safeLocation = "";
      try {
        safeLocation = new URL(fallback).toString();
      } catch {
        safeLocation = "";
      }
      if (safeLocation) {
        return new Response(null, {
          status: 302,
          headers: {
            location: safeLocation,
            // 短缓存：下载完成后下一次请求就能拿到本地对象，不会被旧 302 长期钉住
            "cache-control": "public, max-age=60",
            "x-content-type-options": "nosniff"
          }
        });
      }
    }
    // 仅当全部外部目标均已健康探测且确认为 miss 时才写入 30s 边缘负缓存；
    // 任意目标超时/报错或因预算提前终止时绝不缓存 404，避免误伤后续归档桶或瞬态恢复请求。
    const confirmedHealthyFullMiss = !extProbeIncomplete && extProbedCount === extTargets.length;
    const missHeaders = confirmedHealthyFullMiss
      ? { "cache-control": `public, max-age=${IMAGE_MISS_CACHE_SECONDS}` }
      : { "cache-control": "no-store" };
    if (confirmedHealthyFullMiss && edgeCache) {
      const putPromise = Promise.resolve(
        edgeCache.put(
          negCacheUrl,
          new Response(JSON.stringify({ error: "not found" }), {
            status: 404,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": `public, max-age=${IMAGE_MISS_CACHE_SECONDS}`
            }
          })
        )
      ).catch(() => {});
      try {
        c.executionCtx?.waitUntil(putPromise);
      } catch {
        await putPromise;
      }
    }
    return c.json({ error: "not found" }, 404, missHeaders);
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  const rawMetaType = (headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const resolvedType = SAFE_INLINE_IMAGE_TYPES.has(rawMetaType)
    ? rawMetaType
    : contentTypeForImageName(name);
  headers.set("content-type", resolvedType);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.set("x-content-type-options", "nosniff");
  // 所有图片响应均禁止脚本与子资源执行，防范 MIME 与扩展名不一致导致同源 SVG/HTML XSS
  headers.set("content-security-policy", "default-src 'none'; sandbox");
  if (name.toLowerCase().endsWith(".svg") || !SAFE_INLINE_IMAGE_TYPES.has(resolvedType)) {
    headers.set("content-disposition", "attachment");
  }
  return new Response(object.body, { headers });
});

app.route("/ingest", ingestRoutes);
app.route("/api/contents", contentRoutes);
app.route("/api/collections", collectionRoutes);
app.route("/api/changes", changeRoutes);
app.route("/api/sync", syncRoutes);
app.route("/api/upvotes", upvoteRoutes);
app.route("/api/stats", statsRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/questions", questionRoutes);
app.route("/api/following", followingRoutes);
app.route("/api/recommend", recommendRoutes);

// Cloudflare Cron 定时触发 Apify。
// 这样「谁负责爬」这件事完全落在 Apify + CF 自身，前端不需要持有任何 secret。
// 时间在 wrangler.toml 的 [triggers] 里配置（UTC）。
// 日常定时用快速模式（isFast=true：连续 20 条无更新即停，几分钟内完成）；
// 全量模式（从头翻完所有历史）数据量大的账号会跑几小时，只在手动触发时用。
async function scheduledHandler(_event: any, env: Bindings, _ctx: any) {
  // 走与手动触发同一个 runAndRecord：同样抢分布式锁、同样记录 sync_runs，
  // 不再绕过锁直接起 Actor run（cron 与手动重叠会并发双跑）。
  const res = await dbContext.run(env.DB, () => runAndRecord(env, "cron", "all", true));
  console.log(
    "cron sync:",
    res.ok ? `apify run ${res.runId}` : `failed: ${res.error}`
  );

  // 图片队列兜底：cron 打开时即使没有新正文入库，也会继续消化积压的下载任务。
  // ingest 后的 waitUntil 只跑小批量，长积压靠这里与 POST /ingest/image-batch 清空。
  const bucket = env.BUCKET;
  if (bucket) {
    try {
      // cron 用默认小批量：Free 计划单次 invocation 的子请求有限，
      // 一次拉满 100 条图片任务容易把整次 cron 拖超限。
      const images = await dbContext.run(env.DB, () => processImageBatch(bucket, IMAGE_TASK_BATCH_DEFAULT_LIMIT));
      if (images.claimed > 0) {
        console.log(
          `cron images: claimed=${images.claimed} done=${images.done} failed=${images.failed} retry=${images.retry}`
        );
      }
    } catch (err) {
      // 图片队列异常不能把 cron 调用打成失败（同步任务本身已经完成）
      console.warn("[cron] image batch failed:", err instanceof Error ? err.message : err);
    }
  }

  // 分级滚动清理过期日志：comment.* 保留 90 天且上限 5,000 条，sync_runs 保留 90 天；
  // content.* / collection.* 核心变更事件永久保留。评论事件最多清理 2,000 行，过期同步记录最多清理 500 行，异常不影响同步主流程。
  try {
    const pruned = await dbContext.run(env.DB, () => pruneStaleLogs());
    const totalPruned =
      pruned.deletedExpiredCommentEvents +
      pruned.deletedOverflowCommentEvents +
      pruned.deletedSyncRuns;
    if (totalPruned > 0) {
      console.log(
        `cron log prune: commentExpired=${pruned.deletedExpiredCommentEvents} commentOverflow=${pruned.deletedOverflowCommentEvents} syncRuns=${pruned.deletedSyncRuns}`
      );
    }
  } catch (err) {
    console.warn("[cron] log prune failed:", err instanceof Error ? err.message : err);
  }
}

export default {
  fetch: (req: Request, env: Bindings, ctx: any) => app.fetch(req, env, ctx),
  scheduled: scheduledHandler
};
