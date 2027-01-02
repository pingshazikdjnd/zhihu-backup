import { Hono } from "hono";
import {
  getCollectionDetail,
  listAllCollectionItems,
  listCollections,
  removeCollectionItemManual
} from "../services/collections.js";
import { authorizeWrite, denyWrite } from "./auth.js";
import { invalidateQuestionsPage1Cache } from "./questions.js";
import { invalidateStatsCache } from "./stats.js";
import { invalidateRecommendCache } from "../services/recommend-feed.js";
import { invalidateFollowedUsersStatsCache } from "../services/following.js";
import type { Bindings } from "../types.js";

export const collectionRoutes = new Hono<{ Bindings: Bindings }>();

collectionRoutes.get("/", async c => {
  return c.json({ data: await listCollections() });
});

collectionRoutes.get("/items", async c => {
  const page = parseInt(c.req.query("page") || "1", 10);
  const sort = c.req.query("sort");
  return c.json({ data: await listAllCollectionItems({ page, sort }) });
});

collectionRoutes.get("/:id", async c => {
  const pageRaw = c.req.query("page");
  const limitRaw = c.req.query("limit");
  const sort = c.req.query("sort");
  return c.json(await getCollectionDetail(c.req.param("id"), {
    page: pageRaw ? parseInt(pageRaw, 10) : undefined,
    limit: limitRaw ? parseInt(limitRaw, 10) : undefined,
    sort
  }));
});

/** 网页端手动将某条目移出收藏夹（受操作密码保护，自动同步永不触发移除） */
collectionRoutes.post("/:id/items/remove", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);

  const body = await c.req.json().catch(() => null) as { sourceType?: unknown; sourceId?: unknown } | null;
  const sourceType = typeof body?.sourceType === "string" ? body.sourceType.trim() : "";
  const sourceId = typeof body?.sourceId === "string" ? body.sourceId.trim() : "";
  if (!sourceType || !sourceId) {
    return c.json({ error: "sourceType and sourceId are required" }, 400);
  }
  const res = await removeCollectionItemManual(c.req.param("id"), sourceType, sourceId);
  if (res.notFound) return c.json({ error: "收藏条目不存在" }, 404);
  // 对已存在条目（含幂等重复移除请求）均执行缓存失效，允许在首次 R2 失效失败或跨 isolate 时重试清理
  await invalidateQuestionsPage1Cache(c.env);
  await invalidateStatsCache(c.env);
  invalidateRecommendCache(c.env);
  invalidateFollowedUsersStatsCache();
  return c.json({ ok: true, removed: res.removed });
});
