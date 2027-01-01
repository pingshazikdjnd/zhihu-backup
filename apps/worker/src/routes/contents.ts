import { Hono } from "hono";
import { DELETING_CONTENT_HASH_PREFIX, deleteContentByPk, getContentDetail, listContents } from "../services/contents.js";
import {
  getChildCommentsDetailed,
  probeIncompleteLiveRoot,
  listComments,
  listRootCommentsPage,
  MAX_LIST_COMMENTS_LIMIT,
  MAX_MULTI_SOURCE_MERGE_ROWS,
  MAX_ROOT_COMMENT_OFFSET
} from "../services/comments.js";
import { enqueueCommentRefresh, isCommentRefreshQueued } from "../services/refresh-queue.js";
import {
  authorizeWrite,
  denyWrite,
  isLocalDevRequest,
  listReadableCommentOffloadTargetsWithStatus,
  listReadableContentOffloadTargets,
  localDevContext,
  readOffloadedContentHtml,
  type ExternalStorageTarget,
  type ExternalTargetUrlPolicy
} from "./auth.js";
import { getR2TextWithEdgeCache, resolveEdgeCacheOrigin, resolveEdgeCacheOrigins } from "../utils/r2-cache.js";
import { invalidateQuestionsPage1Cache } from "./questions.js";
import { invalidateStatsCache } from "./stats.js";
import { invalidateRecommendCache } from "../services/recommend-feed.js";
import { db } from "../db.js";
import type { Bindings } from "../types.js";

export const contentRoutes = new Hono<{ Bindings: Bindings }>();

/**
 * 主 R2 未命中时，从外部扩容库透明回读正文 HTML。
 * 正文被 offload 到 Turso / 跨账号 D1 的 content_blobs 或外部 S3 时，详情页依然无感可读。
 */
const EXTERNAL_HTML_READ_BUDGET_MS = 18_000;
const EXTERNAL_HTML_PER_TARGET_TIMEOUT_MS = 4_500;
const EXTERNAL_HTML_MIN_TIMEOUT_MS = 1_000;

export async function readOffloadedHtml(
  pk: string,
  hash: string | null | undefined,
  bucket: any,
  policy?: ExternalTargetUrlPolicy,
  budgetOpts?: { budgetMs?: number; perTargetTimeoutMs?: number; minTimeoutMs?: number }
): Promise<string | null> {
  if (!bucket) return null;
  let targets: ExternalStorageTarget[] = [];
  try {
    targets = await listReadableContentOffloadTargets(bucket, policy);
  } catch {
    return null;
  }
  const budgetMs = budgetOpts?.budgetMs ?? EXTERNAL_HTML_READ_BUDGET_MS;
  const perTargetTimeoutMs = budgetOpts?.perTargetTimeoutMs ?? EXTERNAL_HTML_PER_TARGET_TIMEOUT_MS;
  const minTimeoutMs = budgetOpts?.minTimeoutMs ?? EXTERNAL_HTML_MIN_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  const failedTargetIds = new Set<string>();
  // 有明确 hash 时先跨全部外部库（活跃库优先于归档库）跑一轮精确 hash 匹配，
  // 防止旧归档库里的无 hash 遗留对象遮蔽新库里的最新版本；按剩余待探测目标数切分预算并封顶 4.5s，
  // 防止前 4 个活跃库挂起吞光 18s 预算而饿死第 5+ 归档库与无 hash 兼容轮。
  if (hash) {
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const remaining = deadline - Date.now();
      if (remaining < minTimeoutMs) return null;
      const remainingTargets = Math.max(1, targets.length - i);
      const timeoutMs = Math.min(
        perTargetTimeoutMs,
        Math.max(minTimeoutMs, Math.floor(remaining / remainingTargets))
      );
      try {
        const html = await readOffloadedContentHtml(target, pk, hash, policy, {
          exactHashOnly: true,
          timeoutMs,
          throwOnTransportError: true
        });
        if (html) return html;
      } catch {
        failedTargetIds.add(target.id);
      }
    }
  }
  const fallbackTargets = targets.filter(t => !failedTargetIds.has(t.id));
  for (let i = 0; i < fallbackTargets.length; i++) {
    const target = fallbackTargets[i];
    const remaining = deadline - Date.now();
    if (remaining < minTimeoutMs) break;
    const remainingTargets = Math.max(1, fallbackTargets.length - i);
    const timeoutMs = Math.min(
      perTargetTimeoutMs,
      Math.max(minTimeoutMs, Math.floor(remaining / remainingTargets))
    );
    try {
      const html = await readOffloadedContentHtml(target, pk, hash || undefined, policy, {
        allowLegacyFallback: true,
        timeoutMs,
        throwOnTransportError: true
      });
      if (html) return html;
    } catch {
      failedTargetIds.add(target.id);
    }
  }
  return null;
}

contentRoutes.get("/", async c => {
  const type = c.req.query("type");
  const q = c.req.query("q");
  const mine = c.req.query("mine");
  const isMine = mine === "1" || mine === "true";
  let author = c.req.query("author");
  if (!author && isMine) {
    let owner = (c.env.ZHIHU_USERNAME || "").trim();
    if (!owner && c.env.DB) {
      try {
        const row = await c.env.DB.prepare(
          `SELECT value FROM app_settings WHERE key = 'zhihu_username'`
        ).first<{ value?: string }>();
        owner = String(row?.value || "").trim();
      } catch { /* ignore */ }
    }
    // 未配置 ZHIHU_USERNAME 时传哨兵作者名，绝不退化成全量返回他人内容
    author = owner || "__unconfigured_owner__";
  }
  const sort = c.req.query("sort");
  const page = parseInt(c.req.query("page") || "1", 10);
  const { rows, total } = await listContents({ type, q, author, sort, page });
  if (c.env.READ_AUTH_REQUIRED !== "true") {
    c.header("Cache-Control", "private, max-age=15, stale-while-revalidate=120");
  }
  return c.json(total === undefined ? { data: rows } : { data: rows, total });
});

contentRoutes.get("/:pk", async c => {
  const pk = c.req.param("pk");
  const detail = await getContentDetail(pk);
  if (detail && detail.content) {
    // 新 key 带 content_hash（旧版本不会被覆盖）；读不到就回落旧 key，兼容历史数据。
    // 删除中断留下的 __deleting__:<hash> 标记仅在读取对象时剥离前缀：若 R2 删除前就失败，
    // 原对象仍可直接读回；若对象已删则沿用后续回退逻辑，且不缓存空文本。
    const rawHash = detail.content.content_hash as string | null | undefined;
    const hash = rawHash
      ? (rawHash.startsWith(DELETING_CONTENT_HASH_PREFIX)
          ? rawHash.slice(DELETING_CONTENT_HASH_PREFIX.length) || null
          : rawHash)
      : null;
    let htmlFound = false;

    const cacheOrigin = resolveEdgeCacheOrigin(c.req.url, c.env.ALLOWED_ORIGIN);

    if (c.env.BUCKET) {
      // 带 content_hash 的正文对象不可变：边缘缓存一年（immutable）
      // validateForCache：0 字节空正文不得进 1 年 immutable 缓存，否则修复脚本重写后
      // 详情页仍会一直返回缓存里的空正文
      const hashedHtml = hash
        ? await getR2TextWithEdgeCache(c.env.BUCKET, `html/${pk}/${hash}`, {
            immutable: true,
            cacheOrigin,
            validateForCache: text => text.length > 0
          }).catch(() => null)
        : null;
      // ingest 只写非空 HTML：0 字节损坏对象返回 "" 时不得置 htmlFound，
      // 否则会阻断向外部扩容库 / 旧 key html/{pk} / md/ 的回退
      if (hashedHtml) {
        detail.content.content_html = hashedHtml;
        htmlFound = true;
      }
    }

    // 主 R2 新 key 未命中时先查外部扩容库（content_blobs / 外部 S3），避免主 R2 旧 key html/{pk} 遮蔽新版 offload 正文
    if (!htmlFound) {
      const remoteHtml = await readOffloadedHtml(pk, hash, c.env.BUCKET, {
        allowLocalLoopback: isLocalDevRequest(c)
      });
      if (remoteHtml) {
        detail.content.content_html = remoteHtml;
        htmlFound = true;
      }
    }

    // 外部扩容库仍未命中时再回落主 R2 旧 key html/{pk}（兼容历史未加 hash 数据）
    if (!htmlFound && c.env.BUCKET) {
      const legacyHtml = await getR2TextWithEdgeCache(c.env.BUCKET, `html/${pk}`, {
        ttlSeconds: 3600,
        cacheOrigin,
        validateForCache: text => text.length > 0
      }).catch(() => null);
      // 同上：0 字节旧 key 对象不得阻断 md/ 回退
      if (legacyHtml) {
        detail.content.content_html = legacyHtml;
        htmlFound = true;
      }
    }

    // 详情页渲染只用 HTML：HTML 命中时 md/ 读取必然 miss（旧通道从不写 md/），
    // 跳过可以省掉 2 次 R2 Class B 读取
    if (!htmlFound && c.env.BUCKET) {
      // 与 html/ 同一套判定：按文本非空判断，0 字节损坏对象不得阻断向旧 key md/{pk} 的回退
      let mdText = "";
      if (hash) {
        const hashedMd = await c.env.BUCKET.get(`md/${pk}/${hash}`).catch(() => null);
        if (hashedMd) mdText = await hashedMd.text().catch(() => "");
      }
      if (!mdText) {
        const legacyMd = await c.env.BUCKET.get(`md/${pk}`).catch(() => null);
        if (legacyMd) mdText = await legacyMd.text().catch(() => "");
      }
      if (mdText) detail.content.content_md = mdText;
    }
  }
  const commentRefreshQueued = detail?.content ? await isCommentRefreshQueued(pk) : false;
  return c.json({ ...detail, commentRefreshQueued });
});

/** 网页端「刷新评论」：把当前内容加入本地爬虫优先全量刷新队列（受操作密码保护，云端不直连知乎） */
contentRoutes.post("/:pk/refresh-comments", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);
  const pk = c.req.param("pk");
  const row = await db.prepare(`SELECT source_type FROM contents WHERE pk = ?`).get<{ source_type: string | null }>(pk);
  if (!row) return c.json({ error: "内容不存在" }, 404);
  if (row.source_type !== "answer" && row.source_type !== "article") {
    return c.json({ error: "仅支持刷新回答与文章的评论" }, 400);
  }
  const queued = await enqueueCommentRefresh(pk);
  if (queued.full) {
    return c.json({ ok: false, error: `刷新队列已满（最多 ${queued.count} 条），请先执行一次同步消费队列`, pk, ...queued }, 409);
  }
  return c.json({ ok: true, pk, ...queued });
});

/** 网页端「删除备份」：显式删除用户选中的备份内容及其关联评论/收藏记录（受操作密码保护） */
contentRoutes.post("/:pk/delete", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);
  const pk = c.req.param("pk");
  const cacheOrigins = resolveEdgeCacheOrigins(c.req.url, c.env.ALLOWED_ORIGIN);
  try {
    const res = await deleteContentByPk(pk, c.env.BUCKET, cacheOrigins, {
      allowLocalLoopback: isLocalDevRequest(c)
    });
    if (res.notFound) return c.json({ error: "内容不存在" }, 404);
    if (res.tooManyThreads) {
      return c.json(
        {
          error: "该内容关联的楼中楼对象过多（超过单次安全清理上限），请先分批清理后再重试",
          tooManyThreads: true
        },
        409
      );
    }
    await invalidateQuestionsPage1Cache(c.env);
    await invalidateStatsCache(c.env, { deletedMainComments: res.deletedMainComments });
    invalidateRecommendCache(c.env);
    return c.json({
      ok: true,
      pk,
      deleted: res.deleted,
      ...(res.partialCleanup ? { partialCleanup: true } : {})
    });
  } catch (err) {
    console.warn(`[contents] deleteContentByPk failed (${pk}):`, err);
    return c.json({ error: "删除备份存储对象失败，请稍后重试" }, 503);
  }
});

contentRoutes.get("/:pk/comments", async c => {
  const pk = c.req.param("pk");
  const contentExists = await db.prepare(`SELECT 1 FROM contents WHERE pk = ?`).get(pk);
  if (!contentExists) {
    const hasMain = await db.prepare(`SELECT 1 FROM comments WHERE content_pk = ? LIMIT 1`).get(pk);
    if (!hasMain) return c.json({ data: [] });
  }
  const limit = parseInt(c.req.query("limit") || String(MAX_LIST_COMMENTS_LIMIT), 10);
  const offset = parseInt(c.req.query("offset") || "0", 10);
  return c.json({ data: await listComments(pk, { limit, offset }) });
});

// 根评论分页（热度序）。子评论按需从 R2 读取，不再随根列表一次性返回。
// 传 BUCKET 让 service 能在主 D1 为空时透明回源外部扩容库。
contentRoutes.get("/:pk/root-comments", async c => {
  return localDevContext.run(isLocalDevRequest(c), async () => {
    const pk = c.req.param("pk");
    const limit = parseInt(c.req.query("limit") || "20", 10);
    const offset = parseInt(c.req.query("offset") || "0", 10);
    const normalizedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 20;
    const normalizedOffset = Number.isFinite(offset)
      ? Math.min(Math.max(Math.trunc(offset), 0), MAX_ROOT_COMMENT_OFFSET)
      : 0;
    const liveOnlyParam = (c.req.query("live_only") || "").trim().toLowerCase();
    const liveOnly = liveOnlyParam === "1" || liveOnlyParam === "true";
    const sortParam = (c.req.query("sort") || "").trim().toLowerCase();
    const sort: "hot" | "latest" = sortParam === "latest" ? "latest" : "hot";
    if (sort === "latest" && normalizedOffset + normalizedLimit > MAX_MULTI_SOURCE_MERGE_ROWS) {
      return c.json(
        { error: `sort=latest offset + limit exceeds max window (${MAX_MULTI_SOURCE_MERGE_ROWS})` },
        400
      );
    }
    const contentExists = await db.prepare(`SELECT 1 FROM contents WHERE pk = ?`).get(pk);
    if (!contentExists) {
      const hasMain = await db.prepare(`SELECT 1 FROM comments WHERE content_pk = ? LIMIT 1`).get(pk);
      if (!hasMain) {
        return c.json({ data: [], hasMore: false, limit: normalizedLimit, offset: normalizedOffset });
      }
    }
    // 续扫游标（可选）：扫描护栏中途截断时，调用方带上它才能真正推进到深页。
    const cursor = (c.req.query("cursor") || "").trim() || undefined;
    const { data, hasMore, degraded, nextCursor } = await listRootCommentsPage(
      c.env.DB,
      pk,
      { limit: normalizedLimit, offset: normalizedOffset, liveOnly, cursor, sort },
      c.env.BUCKET
    );
    const body: Record<string, unknown> = {
      data,
      hasMore,
      limit: normalizedLimit,
      offset: normalizedOffset
    };
    // 正常未降级、无续扫需求时不污染旧字段
    if (degraded) body.degraded = true;
    if (nextCursor) body.nextCursor = nextCursor;
    // 爬虫只在 live_only 探测时需要知道「第 50 根之后是否还有待重试线程」。
    // 仅当未启用外部可读评论库时允许当前页已命中短路；存在外部分流库时必须直接走 probeIncompleteLiveRoot，
    // 避免主库残留的旧未完成分页行遮蔽外部实际写入库的已收敛状态。
    // 主库探测失败时返回 unknown，由客户端回退逐行统计，绝不伪装成 false 吞掉本页重试信号。
    if (liveOnly) {
      const pageHasIncomplete = data.some(
        row =>
          Number(row.needs_thread_retry ?? 0) === 1 ||
          (Number(row.child_count ?? 0) > 0 && Number(row.is_complete ?? 0) === 0)
      );
      // 外部库配置读取失败（双源或单边）时本页目标列表可能残缺，probeIncompleteLiveRoot 也只会给出
      // unknown；此时绝不签发 has_incomplete_roots = false，否则会把「配置源故障导致的残缺」当成
      // 「整篇已收敛」，让爬虫永久跳过剩余待重试线程。
      const discovery = c.env.BUCKET
        ? await listReadableCommentOffloadTargetsWithStatus(c.env.BUCKET).catch(() => ({
            targets: [] as ExternalStorageTarget[],
            failed: true,
            partialFailure: true
          }))
        : { targets: [] as ExternalStorageTarget[], failed: false, partialFailure: false };
      const offloadTargets = discovery.targets;
      const discoveryUnreliable = degraded === true || discovery.failed || discovery.partialFailure;
      if (offloadTargets.length === 0 && pageHasIncomplete) {
        body.has_incomplete_roots = true;
      } else {
        const probeResult = await probeIncompleteLiveRoot(c.env.DB, pk, c.env.BUCKET);
        if (probeResult === "incomplete") {
          body.has_incomplete_roots = true;
        } else if (probeResult === "complete" && !discoveryUnreliable) {
          body.has_incomplete_roots = offloadTargets.length > 0 ? false : pageHasIncomplete;
        } else if (pageHasIncomplete) {
          body.has_incomplete_roots = true;
        }
      }
    }
    return c.json(body);
  });
});

// 点「展开 N 条回复」时读取某个根评论下的子评论。
// 读取顺序：主 R2 → 外部扩容库（楼中楼 JSON / 子评论行）→ 主 D1 历史数据。
contentRoutes.get("/:pk/comments/:rootId/children", async c => {
  return localDevContext.run(isLocalDevRequest(c), async () => {
    const rootId = c.req.param("rootId");
    const cacheOrigin = resolveEdgeCacheOrigin(c.req.url, c.env.ALLOWED_ORIGIN);
    try {
      const result = await getChildCommentsDetailed(c.env.BUCKET, rootId, c.env.DB, { cacheOrigin });
      if (result.degraded) {
        // R2/外部库读取失败、只靠主 D1 历史行兜底：降级结果不完整，绝不能进边缘缓存，
        // 否则陈旧/缺失的回复会在 stale 窗口内继续对外服务
        c.header("Cache-Control", "no-store");
        return c.json({ data: result.data, degraded: true });
      }
      // 楼中楼的更新由 /ingest/comments-by-root 写 R2 后立即 purge 边缘缓存；
      // 这里 30s 的短缓存只吸收「展开/收起」抖动与并发重复点击。
      // 私有读模式下绝不允许共享缓存存储带鉴权响应。
      if (c.env.READ_AUTH_REQUIRED === "true") {
        c.header("Cache-Control", "no-store");
      } else {
        c.header("Cache-Control", "private, max-age=30, stale-while-revalidate=300");
      }
      return c.json({ data: result.data });
    } catch {
      // R2/外部库读取失败且 D1 无历史行：返回可重试的 503，
      // 既不缓存故障结果，也不让前端把降级空数组当成「已加载」
      c.header("Cache-Control", "no-store");
      return c.json({ error: "child_comments_storage_unavailable" }, 503);
    }
  });
});

// 注意：原来的 /:pk/sync-live 与 /:pk/sync-comments-live 已删除。
// 原因：前端已不再调用；Cloudflare 的出站 IP 抓知乎基本会被风控；
// 留着只是多两个带 cookie 出站的攻击面。抓取统一由 Apify 负责。
