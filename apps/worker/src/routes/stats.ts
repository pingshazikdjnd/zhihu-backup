import { Hono } from "hono";
import { db } from "../db.js";
import type { Bindings } from "../types.js";

export const statsRoutes = new Hono<{ Bindings: Bindings }>();

// 8 条 COUNT(*) 全表扫描，每次页面刷新都跑一遍会放大 D1 读取；
// 60 秒内的重复请求直接返回缓存（统计数字对分钟级延迟不敏感）。
// 采集编排需要看到「本轮刚写完」的数字时显式带 ?fresh=1 绕过缓存，响应字段保持不变。
const STATS_CACHE_MS = 60_000;
let cachedStats: { at: number; data: any } | null = null;

statsRoutes.get("/", async c => {
  const fresh = c.req.query("fresh") === "1";
  if (!fresh && cachedStats) {
    const age = Date.now() - cachedStats.at;
    if (age >= 0 && age < STATS_CACHE_MS) {
      return c.json(cachedStats.data);
    }
  }

  const contentsCount = await db.prepare(`SELECT count(*) as c FROM contents WHERE is_deleted = 0`).get() as { c: number };
  const answersCount = await db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'answer' AND is_deleted = 0`).get() as { c: number };
  const articlesCount = await db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'article' AND is_deleted = 0`).get() as { c: number };
  const upvotesCount = await db.prepare(`SELECT count(*) as c FROM upvotes`).get() as { c: number };
  const commentsCount = await db.prepare(`SELECT count(*) as c FROM comments`).get() as { c: number };
  const collectionsCount = await db.prepare(`SELECT count(*) as c FROM collections`).get() as { c: number };
  const collectionItemsCount = await db.prepare(`SELECT count(*) as c FROM collection_items WHERE is_removed = 0`).get() as { c: number };
  const followedUsersCount = await db.prepare(`SELECT count(*) as c FROM followed_users WHERE is_unfollowed = 0`).get() as { c: number };

  let owner = String(c.env?.ZHIHU_USERNAME || "").trim();
  if (!owner) {
    try {
      const ownerRow = await db.prepare(
        `SELECT value FROM app_settings WHERE key = 'zhihu_username'`
      ).get<{ value?: string }>();
      owner = String(ownerRow?.value || "").trim();
    } catch { /* ignore */ }
  }
  let myAnswersCount: number | null = null;
  if (owner) {
    try {
      const myRow = await db.prepare(
        `SELECT count(*) as c FROM contents WHERE (author_name = ? OR author_url_token = ?) AND source_type = 'answer' AND is_deleted = 0`
      ).get<{ c: number }>(owner, owner);
      myAnswersCount = myRow?.c ?? 0;
    } catch {
      myAnswersCount = null;
    }
  }

  const data = {
    total_contents: contentsCount.c,
    total_answers: answersCount.c,
    total_articles: articlesCount.c,
    total_upvotes: upvotesCount.c,
    total_comments: commentsCount.c,
    total_collections: collectionsCount.c,
    total_collection_items: collectionItemsCount.c,
    // 附加字段：本地采集编排据此判断关注答主阶段是否有新增
    total_followed_users: followedUsersCount.c,
    my_answers_count: myAnswersCount
  };
  cachedStats = { at: Date.now(), data };
  return c.json(data);
});
