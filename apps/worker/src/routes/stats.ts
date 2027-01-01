import { Hono } from "hono";
import { db, dbContext } from "../db.js";
import {
  executeRemoteSql,
  isNoSuchTableError,
  listReadableCommentOffloadTargetsWithStatus,
  type ExternalStorageTarget
} from "../services/external-storage/index.js";
import type { Bindings } from "../types.js";

export const statsRoutes = new Hono<{ Bindings: Bindings }>();

const STATS_FRESH_MS = 5 * 60_000;
const STATS_STALE_MS = 24 * 60 * 60_000;
const R2_STATS_CACHE_KEY = "meta/stats_cache.json";

const COMMENTS_RECOUNT_MS = 6 * 60 * 60_000;
const STATS_BG_REFRESH_LEASE_MS = 30_000;
const STATS_REMOTE_COUNT_TIMEOUT_MS = 4_000;
const STATS_REMOTE_COUNT_CONCURRENCY = 6;

type StatsCacheEntry = { at: number; data: Record<string, unknown> };
type DbStatsState = {
  cached: StatsCacheEntry | null;
  bgRefreshBusyUntil: number;
};

const dbStatsStateMap = new WeakMap<object, DbStatsState>();
const fallbackStatsState: DbStatsState = { cached: null, bgRefreshBusyUntil: 0 };

function getStatsState(env: Bindings): DbStatsState {
  const key = env?.DB as object | undefined;
  if (!key) return fallbackStatsState;
  let st = dbStatsStateMap.get(key);
  if (!st) {
    st = { cached: null, bgRefreshBusyUntil: 0 };
    dbStatsStateMap.set(key, st);
  }
  return st;
}

async function readStatsFromR2(bucket: any): Promise<StatsCacheEntry | null> {
  if (!bucket) return null;
  try {
    const obj = await bucket.get(R2_STATS_CACHE_KEY);
    if (!obj) return null;
    const parsed = JSON.parse(await obj.text()) as { at?: number; data?: Record<string, unknown> };
    const at = Number(parsed?.at);
    if (parsed?.data && Number.isFinite(at)) {
      return { at, data: parsed.data };
    }
  } catch { /* ignore */ }
  return null;
}

async function computeAndStoreStatsInner(env: Bindings, state: DbStatsState): Promise<Record<string, unknown>> {
  let owner = String(env?.ZHIHU_USERNAME || "").trim();
  if (!owner) {
    try {
      const ownerRow = await db.prepare(
        `SELECT value FROM app_settings WHERE key = 'zhihu_username'`
      ).get<{ value?: string }>();
      owner = String(ownerRow?.value || "").trim();
    } catch { /* ignore */ }
  }

  // 冷启动即使带 ?fresh=1 也先读取 R2 快照里的 comments_counted_at，避免 6 小时节流失效触发 280 万行全表扫描
  let prevEntry = state.cached;
  if (!prevEntry && env.BUCKET) {
    prevEntry = await readStatsFromR2(env.BUCKET);
  }
  const prev = prevEntry?.data as
    | { total_comments?: number; main_total_comments?: number; comments_counted_at?: number }
    | undefined;
  const reuseComments =
    !!prev &&
    Number(prev.total_comments) > 0 &&
    Number.isFinite(prev.comments_counted_at) &&
    Date.now() - Number(prev.comments_counted_at) < COMMENTS_RECOUNT_MS;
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
    db.prepare(`SELECT count(*) as c FROM followed_users WHERE is_unfollowed = 0`).raw(),
    db.prepare(`SELECT COALESCE(MAX(rowid), 0) as c FROM comments`).raw(),
    db.prepare(`SELECT count(*) as c FROM contents WHERE source_type = 'pin' AND is_deleted = 0`).raw()
  ];
  if (owner) {
    stmts.push(
      db.prepare(
        `SELECT count(*) as c FROM contents WHERE (author_name = ? OR author_url_token = ?) AND source_type = 'answer' AND is_deleted = 0`
      ).raw(owner, owner)
    );
  }

  const countRemoteComments = async (): Promise<{ total: number; failed: boolean }> => {
    if (reuseComments || !env.BUCKET) {
      return { total: 0, failed: false };
    }
    const discovery = await listReadableCommentOffloadTargetsWithStatus(env.BUCKET).catch(() => ({
      targets: [] as ExternalStorageTarget[],
      failed: true,
      partialFailure: true
    }));
    let failed = Boolean(discovery.failed || discovery.partialFailure);
    const targets = discovery.targets;
    if (targets.length === 0) {
      return { total: 0, failed };
    }
    let total = 0;
    for (let i = 0; i < targets.length; i += STATS_REMOTE_COUNT_CONCURRENCY) {
      const slice = targets.slice(i, i + STATS_REMOTE_COUNT_CONCURRENCY);
      const settled = await Promise.allSettled(
        slice.map(target =>
          executeRemoteSql(target, `SELECT count(*) AS c FROM comments`, [], {
            timeoutMs: STATS_REMOTE_COUNT_TIMEOUT_MS
          })
        )
      );
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          const raw = outcome.value.rows?.[0];
          const val = Number(raw?.c ?? (raw ? Object.values(raw)[0] : 0) ?? 0);
          if (Number.isFinite(val) && val > 0) total += val;
        } else if (!isNoSuchTableError(outcome.reason)) {
          failed = true;
        }
      }
    }
    return { total, failed };
  };

  const [results, remoteComments] = await Promise.all([
    db.batch(stmts),
    countRemoteComments()
  ]);
  const countAt = (idx: number) => Number(results[idx]?.results?.[0]?.c ?? 0) || 0;
  const mainCommentsCount = reuseComments
    ? Number(prev?.main_total_comments ?? prev?.total_comments) || 0
    : countAt(4);
  const freshTotalComments = mainCommentsCount + remoteComments.total;
  const prevTotalComments = Number(prev?.total_comments) || 0;
  const totalComments = reuseComments
    ? prevTotalComments
    : (remoteComments.failed && prevTotalComments > freshTotalComments
        ? prevTotalComments
        : freshTotalComments);

  const data = {
    total_contents: countAt(0),
    total_answers: countAt(1),
    total_articles: countAt(2),
    total_pins: countAt(9),
    total_upvotes: countAt(3),
    total_comments: totalComments,
    main_total_comments: mainCommentsCount,
    comments_counted_at: reuseComments ? Number(prev!.comments_counted_at) : Date.now(),
    comments_max_rowid: countAt(8),
    total_collections: countAt(5),
    total_collection_items: countAt(6),
    total_followed_users: countAt(7),
    my_answers_count: owner ? countAt(10) : null
  };

  const now = Date.now();
  state.cached = { at: now, data };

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

function computeAndStoreStats(env: Bindings): Promise<Record<string, unknown>> {
  const state = getStatsState(env);
  // 严禁跨请求共享未决 I/O Promise（workerd 会抛 Cannot perform I/O on behalf of a different request）
  return computeAndStoreStatsInner(env, state);
}

function scheduleBackgroundStatsRefresh(c: any): void {
  if (!c.env?.DB) return;
  const state = getStatsState(c.env);
  const now = Date.now();
  if (now < state.bgRefreshBusyUntil) return;
  state.bgRefreshBusyUntil = now + STATS_BG_REFRESH_LEASE_MS;
  const promise = dbContext
    .run(c.env.DB, () => computeAndStoreStatsInner(c.env, state))
    .catch(() => {})
    .finally(() => {
      state.bgRefreshBusyUntil = 0;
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

  const state = getStatsState(c.env);
  const now = Date.now();

  if (!fresh) {
    if (state.cached) {
      const age = now - state.cached.at;
      if (age >= 0 && age < STATS_FRESH_MS) {
        setCacheHeader();
        return c.json(state.cached.data);
      }
      if (age >= 0 && age < STATS_STALE_MS) {
        scheduleBackgroundStatsRefresh(c);
        setCacheHeader();
        return c.json(state.cached.data);
      }
    }

    // 冷启动未命中内存缓存：优先读 R2 快照（~5-15ms，避免 280 万行 COUNT(*) 堵死首屏）
    const r2Entry = await readStatsFromR2(c.env.BUCKET);
    if (r2Entry) {
      const age = now - r2Entry.at;
      if (age >= 0 && age < STATS_STALE_MS) {
        state.cached = r2Entry;
        if (age >= STATS_FRESH_MS) {
          scheduleBackgroundStatsRefresh(c);
        }
        setCacheHeader();
        return c.json(r2Entry.data);
      }
    }
  }

  const data = await computeAndStoreStats(c.env);
  setCacheHeader();
  return c.json(data);
});
