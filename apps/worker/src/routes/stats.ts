import { Hono } from "hono";
import { db, dbContext } from "../db.js";
import type { Bindings } from "../types.js";

export const statsRoutes = new Hono<{ Bindings: Bindings }>();

const STATS_FRESH_MS = 5 * 60_000;
const STATS_STALE_MS = 24 * 60 * 60_000;
const R2_STATS_CACHE_KEY = "meta/stats_cache.json";

const COMMENTS_RECOUNT_MS = 6 * 60 * 60_000;
let cachedStats: { at: number; data: Record<string, unknown> } | null = null;
let statsRefreshing = false;

async function computeAndStoreStats(env: Bindings): Promise<Record<string, unknown>> {
  let owner = String(env?.ZHIHU_USERNAME || "").trim();
  if (!owner) {
    try {
      const ownerRow = await db.prepare(
        `SELECT value FROM app_settings WHERE key = 'zhihu_username'`
      ).get<{ value?: string }>();
      owner = String(ownerRow?.value || "").trim();
    } catch { /* ignore */ }
  }

  const prev = cachedStats?.data as { total_comments?: number; comments_counted_at?: number } | undefined;
  const reuseComments =
    !!prev && Number.isFinite(prev.comments_counted_at) && Date.now() - Number(prev.comments_counted_at) < COMMENTS_RECOUNT_MS;
  // 合并为单次 db.batch() 往返（原实现串行 9 次独立查询）
  const stmts = [
    db.prepare(`SELECT count(*) as c FROM contents WHERE is_deleted = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'answer' AND is_deleted = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'article' AND is_deleted = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM upvotes`).raw(),
    // 评论表 280 万行，COUNT(*) 需全表扫描 ~3s 且会阻塞本地单线程 Worker；
    // 6 小时内复用上次结果，仅到期才重算
    reuseComments
      ? db.prepare(`SELECT 0 as c`).raw()
      : db.prepare(`SELECT count(*) as c FROM comments`).raw(),
    db.prepare(`SELECT count(*) as c FROM collections`).raw(),
    db.prepare(`SELECT count(*) as c FROM collection_items WHERE is_removed = 0`).raw(),
    db.prepare(`SELECT count(*) as c FROM followed_users WHERE is_unfollowed = 0`).raw()
  ];
  if (owner) {
    stmts.push(
      db.prepare(
        `SELECT count(*) as c FROM contents WHERE (author_name = ? OR author_url_token = ?) AND source_type = 'answer' AND is_deleted = 0`
      ).raw(owner, owner)
    );
  }

  const results = await db.batch(stmts);
  const countAt = (idx: number) => Number(results[idx]?.results?.[0]?.c ?? 0) || 0;

  const data = {
    total_contents: countAt(0),
    total_answers: countAt(1),
    total_articles: countAt(2),
    total_upvotes: countAt(3),
    total_comments: reuseComments ? Number(prev!.total_comments) || 0 : countAt(4),
    comments_counted_at: reuseComments ? Number(prev!.comments_counted_at) : Date.now(),
    total_collections: countAt(5),
    total_collection_items: countAt(6),
    total_followed_users: countAt(7),
    my_answers_count: owner ? countAt(8) : null
  };

  const now = Date.now();
  cachedStats = { at: now, data };

  if (env.BUCKET) {
    try {
      await env.BUCKET.put(
        R2_STATS_CACHE_KEY,
        JSON.stringify({ at: now, data }),
        { httpMetadata: { contentType: "application/json; charset=utf-8" } }
      );
    } catch { /* R2 缓存写入失败不影响接口返回 */ }
  }

  return data;
}

function scheduleBackgroundStatsRefresh(c: any): void {
  if (statsRefreshing || !c.env?.DB) return;
  statsRefreshing = true;
  const promise = dbContext
    .run(c.env.DB, () => computeAndStoreStats(c.env))
    .catch(() => {})
    .finally(() => {
      statsRefreshing = false;
    });
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    void promise;
  }
}

statsRoutes.get("/", async c => {
  const fresh = c.req.query("fresh") === "1";
  const allowHttpCache = c.env.READ_AUTH_REQUIRED !== "true";
  const setCacheHeader = () => {
    if (allowHttpCache && !fresh) {
      c.header("Cache-Control", "private, max-age=30, stale-while-revalidate=300");
    }
  };

  if (!fresh) {
    const now = Date.now();
    if (cachedStats) {
      const age = now - cachedStats.at;
      if (age >= 0 && age < STATS_FRESH_MS) {
        setCacheHeader();
        return c.json(cachedStats.data);
      }
      if (age >= 0 && age < STATS_STALE_MS) {
        scheduleBackgroundStatsRefresh(c);
        setCacheHeader();
        return c.json(cachedStats.data);
      }
    }

    // 冷启动未命中内存缓存：优先读 R2 快照（~5-15ms，避免 280 万行 COUNT(*) 堵死首屏）
    if (c.env.BUCKET) {
      try {
        const obj = await c.env.BUCKET.get(R2_STATS_CACHE_KEY);
        if (obj) {
          const parsed = JSON.parse(await obj.text()) as { at?: number; data?: Record<string, unknown> };
          const at = Number(parsed?.at);
          if (parsed?.data && Number.isFinite(at)) {
            const age = now - at;
            if (age >= 0 && age < STATS_STALE_MS) {
              cachedStats = { at, data: parsed.data };
              if (age >= STATS_FRESH_MS) {
                scheduleBackgroundStatsRefresh(c);
              }
              setCacheHeader();
              return c.json(parsed.data);
            }
          }
        }
      } catch { /* 读取失败回落实时计算 */ }
    }
  }

  const data = await computeAndStoreStats(c.env);
  setCacheHeader();
  return c.json(data);
});
