import { db, dbContext, FAV_JOIN_SQL } from "../db.js";
import { evaluateContentRisk } from "./risk.js";
import { withKeyLock } from "./lock.js";

export type FollowedUserRecord = {
  url_token: string;
  user_id?: string;
  name: string;
  avatar_url?: string;
  headline?: string;
  answer_count: number;
  articles_count: number;
  follower_count: number;
  sync_mode: "default" | "full";
  is_unfollowed: number;
  first_seen_at: string;
  last_seen_at: string;
  last_synced_at?: string | null;
  mode_updated_at?: string;
  /** 该答主在当前 sync_mode 下的历史扫描断点 offset（0 表示从头开始） */
  resume_offset?: number;
  /** 该答主在当前 sync_mode 下的历史存量是否已全部扫描完毕（完毕后日常只跑头部增量） */
  history_done?: boolean;
  /** 上次扫描时看到的该答主最新一篇回答 ID（阶段二日常增量直接扫到此标记点即停，0 多余写入） */
  last_checked_answer_id?: string;
};

const FOLLOWED_STATS_CACHE_TTL_MS = 60_000;
type AuthorAggStat = { backed: number; upvoted: number; faved: number; latest: string | null };
const followedAuthorStatsCache = new WeakMap<
  object,
  {
    at: number;
    scopedToD1: boolean;
    byToken: Map<string, AuthorAggStat>;
    byName: Map<string, AuthorAggStat>;
  }
>();

export function invalidateFollowedUsersStatsCache(): void {
  const store = dbContext.getStore();
  if (store && typeof store === "object") {
    followedAuthorStatsCache.delete(store);
  }
}

const R2_FOLLOWED_KEY = "meta/followed_users.json";
const FOLLOWED_MAX_CAS_RETRIES = 2;
const FEED_CHUNK_PARAMS = 40;
const RISK_FEED_CANDIDATE_LIMIT = 1500;
const USER_RISK_CANDIDATE_LIMIT = 2000;

export class FollowedUsersConflictError extends Error {
  readonly code = "CONFLICT";
  constructor(message = "关注列表 R2 状态已被并发修改，请重试") {
    super(message);
    this.name = "FollowedUsersConflictError";
  }
}

function readR2ObjectEtag(obj: any): string | undefined {
  if (!obj) return undefined;
  if (typeof obj.etag === "string" && obj.etag) return obj.etag;
  if (typeof obj.httpEtag === "string") {
    const stripped = obj.httpEtag.trim().replace(/^"+|"+$/g, "");
    if (stripped) return stripped;
  }
  return undefined;
}

const FOLLOWED_CONTENT_SELECT_SQL = `
  SELECT c.pk, c.source_type, c.source_id, c.title, c.question_id, c.question_title,
         c.source_url, c.author_name, c.author_url_token, c.author_avatar, c.author_headline,
         c.excerpt, c.voteup_count, MAX(c.comment_count, COALESCE(c.archived_comment_count, 0)) AS comment_count, c.comment_count AS live_comment_count, c.archived_comment_count, c.favorite_count, c.visit_count,
         c.is_deleted, c.is_collapsed, c.is_labeled, c.label_info,
         c.created_time, c.updated_time, c.last_seen_at,
         u.upvote_time,
         CASE WHEN fav.content_pk IS NOT NULL THEN 1 ELSE 0 END AS in_favorites
`;

const FOLLOWED_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM followed_users f
  WHERE f.is_unfollowed = 0
    AND (
      f.url_token = c.author_url_token
      OR ((c.author_url_token IS NULL OR c.author_url_token = '') AND f.name = c.author_name)
    )
)`;

/** 「有变化」只看这些业务字段：时间戳/断点类字段每次都会被重写，不能拿来判断是否要写库 */
const SIGNIFICANT_FIELDS = [
  "user_id",
  "name",
  "avatar_url",
  "headline",
  "answer_count",
  "articles_count",
  "follower_count",
  "sync_mode",
  "is_unfollowed"
] as const;
type SignificantField = (typeof SIGNIFICANT_FIELDS)[number];

/** 数字字段统一用 Number() 归一：D1 可能把 INTEGER 读成字符串，直接比较会误判为变化 */
const NUMERIC_SIGNIFICANT_FIELDS: ReadonlySet<SignificantField> = new Set([
  "answer_count",
  "articles_count",
  "follower_count",
  "is_unfollowed"
]);

/**
 * 把字段归一成可比较的字符串：null / undefined / "" 视为相同（都归一为空串）。
 * 因为 R2 反序列化与 D1 返回值在类型上可能不一致，归一后再比较才不会触发假变化。
 */
function normalizeSignificantField(record: FollowedUserRecord | undefined, key: SignificantField): string {
  if (!record) return "";
  const raw: string | number | null | undefined = record[key];
  if (NUMERIC_SIGNIFICANT_FIELDS.has(key)) return String(Number(raw ?? 0) || 0);
  return String(raw ?? "");
}

/** 判断业务字段是否发生变化（新用户直接视为变化）；不含 last_seen_at 等每次刷新都会变的时间戳 */
function hasSignificantChange(prev: FollowedUserRecord | undefined, next: FollowedUserRecord): boolean {
  if (!prev) return true;
  return SIGNIFICANT_FIELDS.some(
    key => normalizeSignificantField(prev, key) !== normalizeSignificantField(next, key)
  );
}

async function readR2Map(
  bucket: any
): Promise<{ map: Record<string, FollowedUserRecord>; etag: string | null | undefined }> {
  if (!bucket) return { map: {}, etag: null };
  const obj = await bucket.get(R2_FOLLOWED_KEY);
  if (!obj) return { map: {}, etag: null };
  const text = await obj.text();
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid followed_users map in R2");
  }
  return {
    map: parsed as Record<string, FollowedUserRecord>,
    etag: readR2ObjectEtag(obj)
  };
}

async function writeR2Map(
  bucket: any,
  map: Record<string, FollowedUserRecord>,
  expectedEtag?: string | null
): Promise<void> {
  if (!bucket) return;
  const putOptions: any = {
    httpMetadata: { contentType: "application/json; charset=utf-8" }
  };
  if (expectedEtag === null) {
    putOptions.onlyIf = { etagDoesNotMatch: "*" };
  } else if (typeof expectedEtag === "string" && expectedEtag) {
    putOptions.onlyIf = { etagMatches: expectedEtag };
  }
  const putRes = await bucket.put(R2_FOLLOWED_KEY, JSON.stringify(map), putOptions);
  if (putRes === null) {
    throw new FollowedUsersConflictError();
  }
}

async function runWithFollowedUsersCas<T>(
  bucket: any,
  fn: (map: Record<string, FollowedUserRecord>, etag: string | null | undefined) => Promise<T>
): Promise<T> {
  return withKeyLock("followed_users_map", async () => {
    for (let attempt = 0; attempt <= FOLLOWED_MAX_CAS_RETRIES; attempt++) {
      const { map, etag } = await readFollowedUsersForWrite(bucket);
      try {
        return await fn(map, etag);
      } catch (err) {
        if (err instanceof FollowedUsersConflictError && attempt < FOLLOWED_MAX_CAS_RETRIES) {
          continue;
        }
        throw err;
      }
    }
    throw new FollowedUsersConflictError();
  });
}

async function mergeD1FollowedUsers(map: Record<string, FollowedUserRecord>): Promise<Record<string, FollowedUserRecord>> {
  try {
    const d1Rows = await db.prepare(`SELECT * FROM followed_users`).all<FollowedUserRecord>();
    for (const r of d1Rows) {
      if (!r?.url_token) continue;
      const existing = map[r.url_token];
      if (!existing) {
        map[r.url_token] = r;
      } else {
        // R2 (existing) 是 sync_mode 的权威最新源（每次切换均优先写 R2）
        const d1Newer = (r.last_seen_at || "") > (existing.last_seen_at || "");
        map[r.url_token] = {
          ...(d1Newer ? existing : r),
          ...(d1Newer ? r : existing),
          sync_mode: existing.sync_mode || r.sync_mode || "default",
          last_synced_at: existing.last_synced_at || r.last_synced_at || null,
          mode_updated_at: existing.mode_updated_at,
          resume_offset: existing.resume_offset ?? 0,
          history_done: Boolean(existing.history_done),
          last_checked_answer_id: existing.last_checked_answer_id || ""
        };
      }
    }
  } catch {
    // 表尚未创建时直接使用 R2 数据
  }
  return map;
}

/**
 * 写路径专用严格读取：R2 读取/解析异常直接向上抛出（fail-closed），
 * 绝不用缺少断点字段的 D1 行降级反写覆写 meta/followed_users.json。
 */
async function readFollowedUsersForWrite(
  bucket: any
): Promise<{ map: Record<string, FollowedUserRecord>; etag: string | null | undefined }> {
  const { map, etag } = await readR2Map(bucket);
  await mergeD1FollowedUsers(map);
  return { map, etag };
}

export async function getFollowedUsersMap(bucket: any): Promise<Record<string, FollowedUserRecord>> {
  let map: Record<string, FollowedUserRecord> = {};
  try {
    ({ map } = await readR2Map(bucket));
  } catch (err) {
    console.warn("[following] read R2 followed_users failed on read path:", err instanceof Error ? err.message : err);
  }
  return mergeD1FollowedUsers(map);
}

/**
 * 批量写入关注的人列表（D1 + R2 双写，保留已设置的 sync_mode）
 */
export async function upsertFollowedUsersSnapshot(
  bucket: any,
  users: Array<{
    urlToken: string;
    userId?: string;
    name: string;
    avatarUrl?: string;
    headline?: string;
    answerCount?: number;
    articlesCount?: number;
    followerCount?: number;
  }>,
  incremental = false
) {
  return runWithFollowedUsersCas(bucket, async (map, etag) => {
    const now = new Date().toISOString();
    const incomingTokens = new Set<string>();
    // 只记录真正需要落库的 token：空集合时 D1/R2 都不写，避免数据没变也产生写入放大
    const changedTokens = new Set<string>();

    for (const u of users) {
      const token = String(u.urlToken || "").trim();
      if (!token) continue;
      incomingTokens.add(token);
      const prev = map[token];
      const next: FollowedUserRecord = {
        url_token: token,
        user_id: u.userId || prev?.user_id || "",
        name: u.name || prev?.name || token,
        avatar_url: u.avatarUrl ?? prev?.avatar_url ?? "",
        headline: u.headline ?? prev?.headline ?? "",
        answer_count: Number(u.answerCount ?? prev?.answer_count ?? 0),
        articles_count: Number(u.articlesCount ?? prev?.articles_count ?? 0),
        follower_count: Number(u.followerCount ?? prev?.follower_count ?? 0),
        sync_mode: prev?.sync_mode === "full" ? "full" : "default",
        is_unfollowed: 0,
        first_seen_at: prev?.first_seen_at || now,
        // 先沿用旧的 last_seen_at；只有确认有变化时才在下面刷新为 now
        last_seen_at: prev?.last_seen_at || now,
        last_synced_at: prev?.last_synced_at ?? null,
        mode_updated_at: prev?.mode_updated_at,
        resume_offset: prev?.resume_offset ?? 0,
        history_done: Boolean(prev?.history_done),
        last_checked_answer_id: prev?.last_checked_answer_id || ""
      };
      if (hasSignificantChange(prev, next)) {
        // 新用户或业务字段有变：才算一次真实写入，last_seen_at 随之刷新
        next.last_seen_at = now;
        changedTokens.add(token);
      }
      map[token] = next;
    }

    if (!incremental && incomingTokens.size > 0) {
      for (const token of Object.keys(map)) {
        if (!incomingTokens.has(token)) {
          const rec = map[token];
          // 已是取关状态的不重复标记、不重复写；「未取关 -> 取关」算一次真实变化
          if (rec.is_unfollowed) continue;
          rec.is_unfollowed = 1;
          rec.last_seen_at = now;
          changedTokens.add(token);
        }
      }
    }

    // 没有任何变化时直接返回：不写 R2（省 Class A）、不发 D1 batch（省每日行写入额度）
    if (changedTokens.size === 0) {
      const allList = Object.values(map).filter(u => !u.is_unfollowed);
      return {
        ok: true,
        totalFollowed: allList.length,
        fullModeCount: allList.filter(u => u.sync_mode === "full").length
      };
    }

    // 1. 先按 R2 ETag CAS 写 R2（避免进度上报与模式切换跨 isolate 互相覆盖）
    await writeR2Map(bucket, map, etag);
    invalidateFollowedUsersStatsCache();

    // 2. 尝试同步写 D1（只写有变化的用户，迁移 0003 已建表，无需再执行 DDL）
    try {
      const stmts: any[] = [];
      for (const token of changedTokens) {
        const r = map[token];
        stmts.push(
          db.prepare(`
            INSERT INTO followed_users (
              url_token, user_id, name, avatar_url, headline,
              answer_count, articles_count, follower_count,
              sync_mode, is_unfollowed, first_seen_at, last_seen_at, last_synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(url_token) DO UPDATE SET
              user_id = excluded.user_id,
              name = excluded.name,
              avatar_url = excluded.avatar_url,
              headline = excluded.headline,
              answer_count = excluded.answer_count,
              articles_count = excluded.articles_count,
              follower_count = excluded.follower_count,
              sync_mode = excluded.sync_mode,
              is_unfollowed = excluded.is_unfollowed,
              last_seen_at = excluded.last_seen_at
          `).raw(
            r.url_token,
            r.user_id || "",
            r.name,
            r.avatar_url || "",
            r.headline || "",
            r.answer_count,
            r.articles_count,
            r.follower_count,
            r.sync_mode,
            r.is_unfollowed,
            r.first_seen_at,
            r.last_seen_at,
            r.last_synced_at ?? null
          )
        );
      }
      for (let i = 0; i < stmts.length; i += 50) {
        await db.batch(stmts.slice(i, i + 50));
      }
    } catch {
      // D1 配额满时静默跳过，R2 已完整保存
    }

    const allList = Object.values(map).filter(u => !u.is_unfollowed);
    return {
      ok: true,
      totalFollowed: allList.length,
      fullModeCount: allList.filter(u => u.sync_mode === "full").length
    };
  });
}

/**
 * 切换某个关注答主的备份模式：default（默认精选前 50 篇） vs full（全量备份）
 */
export async function setFollowedUserSyncMode(
  bucket: any,
  urlToken: string,
  syncMode: "default" | "full"
) {
  return runWithFollowedUsersCas(bucket, async (map, etag) => {
    const target = map[urlToken];
    if (!target) {
      return { ok: false, error: "未找到该关注用户" };
    }
    const now = new Date().toISOString();
    const modeChanged = target.sync_mode !== syncMode;
    target.sync_mode = syncMode;
    target.mode_updated_at = now;
    target.last_seen_at = now;
    if (modeChanged && syncMode === "full") {
      // 从默认模式切换为全量模式时，重置该答主的 history_done 标记，触发全量历史补抓
      target.history_done = false;
      target.resume_offset = 0;
    }
    map[urlToken] = target;

    await writeR2Map(bucket, map, etag);
    invalidateFollowedUsersStatsCache();

    try {
      // 迁移 0003 已建表，这里直接 UPDATE；D1 配额满时由 R2 持久化
      await db.prepare(
        `UPDATE followed_users SET sync_mode = ?, last_seen_at = ? WHERE url_token = ?`
      ).run(syncMode, now, urlToken);
    } catch {
      // D1 配额满时由 R2 持久化
    }

    const totalZhihu = (target.answer_count || 0) + (target.articles_count || 0);
    return {
      ok: true,
      url_token: urlToken,
      sync_mode: syncMode,
      total_zhihu_items: totalZhihu,
      planned_backup_items: syncMode === "full" ? totalZhihu : Math.min(totalZhihu, 50)
    };
  });
}

/**
 * 爬虫上报某位关注答主的历史扫描进度（断点 resume_offset 与是否完成历史存量扫描 history_done）
 */
export async function updateFollowedUserProgress(
  bucket: any,
  urlToken: string,
  progress: { resumeOffset: number; historyDone: boolean; lastCheckedAnswerId?: string }
) {
  return runWithFollowedUsersCas(bucket, async (map, etag) => {
    const target = map[urlToken];
    if (!target) return { ok: false };
    const rawOffset = Number(progress.resumeOffset);
    target.resume_offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.trunc(rawOffset) : 0;
    target.history_done = Boolean(progress.historyDone);
    if (progress.lastCheckedAnswerId) {
      target.last_checked_answer_id = String(progress.lastCheckedAnswerId);
    }
    target.last_synced_at = new Date().toISOString();
    map[urlToken] = target;
    await writeR2Map(bucket, map, etag);
    invalidateFollowedUsersStatsCache();
    return { ok: true };
  });
}

/**
 * 获取关注的人列表 + 统计每位答主在本地库已备份篇数、赞同篇数、收藏篇数与预计备份量
 */
export async function listFollowedUsers(
  bucket: any,
  params?: { q?: string; mode?: string; sort?: string }
) {
  const map = await getFollowedUsersMap(bucket);
  let users = Object.values(map).filter(u => !u.is_unfollowed);

  // 从 contents 表聚合每位活跃关注作者的统计（60s 短期缓存，写操作/切模式时自动失效）
  let authorStatsByToken = new Map<string, AuthorAggStat>();
  let authorStatsByName = new Map<string, AuthorAggStat>();

  if (users.length > 0) {
    const dbStore = dbContext.getStore();
    let d1ActiveTokens: Set<string> | null = null;
    try {
      const d1Rows = await db.prepare(`SELECT url_token FROM followed_users WHERE is_unfollowed = 0`).all<{ url_token: string }>();
      d1ActiveTokens = new Set(d1Rows.map(r => r.url_token).filter(Boolean));
    } catch {
      d1ActiveTokens = null;
    }
    const scopedToD1 = Boolean(d1ActiveTokens && users.every(u => d1ActiveTokens!.has(u.url_token)));

    const cached = dbStore && typeof dbStore === "object" ? followedAuthorStatsCache.get(dbStore) : undefined;
    if (
      cached &&
      cached.scopedToD1 === scopedToD1 &&
      Date.now() - cached.at < FOLLOWED_STATS_CACHE_TTL_MS
    ) {
      authorStatsByToken = cached.byToken;
      authorStatsByName = cached.byName;
    } else {
      try {
        const whereClause = scopedToD1
          ? `WHERE c.author_name IS NOT NULL AND c.author_name != '' AND ${FOLLOWED_EXISTS_SQL}`
          : `WHERE c.author_name IS NOT NULL AND c.author_name != ''`;
        const statRows = await db.prepare(`
          SELECT
            c.author_url_token,
            c.author_name,
            count(*) AS backed_cnt,
            sum(CASE WHEN u.content_pk IS NOT NULL THEN 1 ELSE 0 END) AS upvoted_cnt,
            sum(CASE WHEN fav.content_pk IS NOT NULL THEN 1 ELSE 0 END) AS faved_cnt,
            max(COALESCE(c.updated_time, c.created_time, c.last_seen_at)) AS latest_time
          FROM contents c
          LEFT JOIN upvotes u ON u.content_pk = c.pk
          ${FAV_JOIN_SQL}
          ${whereClause}
          GROUP BY c.author_url_token, c.author_name
        `).all<any>();

        for (const r of statRows) {
          const token = String(r.author_url_token || "").trim();
          const name = String(r.author_name || "").trim();
          const item = {
            backed: Number(r.backed_cnt) || 0,
            upvoted: Number(r.upvoted_cnt) || 0,
            faved: Number(r.faved_cnt) || 0,
            latest: r.latest_time || null
          };
          if (token) {
            const prev = authorStatsByToken.get(token);
            authorStatsByToken.set(token, {
              backed: (prev?.backed || 0) + item.backed,
              upvoted: (prev?.upvoted || 0) + item.upvoted,
              faved: (prev?.faved || 0) + item.faved,
              latest: !prev?.latest || (item.latest && item.latest > prev.latest) ? item.latest : prev.latest
            });
          } else if (name) {
            const prev = authorStatsByName.get(name);
            authorStatsByName.set(name, {
              backed: (prev?.backed || 0) + item.backed,
              upvoted: (prev?.upvoted || 0) + item.upvoted,
              faved: (prev?.faved || 0) + item.faved,
              latest: !prev?.latest || (item.latest && item.latest > prev.latest) ? item.latest : prev.latest
            });
          }
        }
        if (dbStore && typeof dbStore === "object") {
          followedAuthorStatsCache.set(dbStore, {
            at: Date.now(),
            scopedToD1,
            byToken: authorStatsByToken,
            byName: authorStatsByName
          });
        }
      } catch {
        // ignore
      }
    }
  }

  const enriched = users.map(u => {
    const byToken = authorStatsByToken.get(u.url_token);
    const byNameNoToken = authorStatsByName.get(u.name);
    const latestA = byToken?.latest || null;
    const latestB = byNameNoToken?.latest || null;
    const st = {
      backed: (byToken?.backed || 0) + (byNameNoToken?.backed || 0),
      upvoted: (byToken?.upvoted || 0) + (byNameNoToken?.upvoted || 0),
      faved: (byToken?.faved || 0) + (byNameNoToken?.faved || 0),
      latest: !latestA ? latestB : (!latestB || latestA > latestB ? latestA : latestB)
    };
    const totalZhihu = (u.answer_count || 0) + (u.articles_count || 0);
    const defaultQuota = Math.min(totalZhihu, 50);
    return {
      ...u,
      backed_up_count: st.backed,
      upvoted_count: st.upvoted,
      faved_count: st.faved,
      latest_content_time: st.latest,
      total_zhihu_items: totalZhihu,
      default_quota_items: defaultQuota,
      planned_backup_items: u.sync_mode === "full" ? totalZhihu : defaultQuota
    };
  });

  const q = (params?.q || "").trim().toLowerCase();
  let filtered = q
    ? enriched.filter(u =>
        u.name.toLowerCase().includes(q) ||
        (u.headline || "").toLowerCase().includes(q) ||
        u.url_token.toLowerCase().includes(q)
      )
    : enriched;

  if (params?.mode === "full") {
    filtered = filtered.filter(u => u.sync_mode === "full");
  } else if (params?.mode === "backed") {
    filtered = filtered.filter(u => u.backed_up_count > 0);
  }

  const sort = params?.sort || "backed";
  filtered.sort((a, b) => {
    if (sort === "zhihu_total") return b.total_zhihu_items - a.total_zhihu_items;
    if (sort === "full_first") {
      if (a.sync_mode !== b.sync_mode) return a.sync_mode === "full" ? -1 : 1;
      return b.backed_up_count - a.backed_up_count;
    }
    // 默认：全量开启优先 -> 已备份数倒序 -> 知乎总回答数倒序
    if (b.backed_up_count !== a.backed_up_count) return b.backed_up_count - a.backed_up_count;
    return b.total_zhihu_items - a.total_zhihu_items;
  });

  // 汇总全局配额预估
  const summary = {
    total_followed_users: enriched.length,
    full_mode_users: enriched.filter(u => u.sync_mode === "full").length,
    total_backed_up_items: enriched.reduce((s, u) => s + u.backed_up_count, 0),
    total_zhihu_all_items: enriched.reduce((s, u) => s + u.total_zhihu_items, 0),
    planned_total_items: enriched.reduce((s, u) => s + u.planned_backup_items, 0)
  };

  return { users: filtered, summary };
}

/**
 * 查看某位关注答主的详情与已备份回答/文章列表（附和谐风险评估）
 */
export async function getFollowedUserContents(
  bucket: any,
  urlToken: string,
  params?: { page?: number; onlyRisk?: boolean }
) {
  const map = await getFollowedUsersMap(bucket);
  const user = map[urlToken] || null;
  const parsedPage = Number(params?.page ?? 1);
  const page = Number.isFinite(parsedPage) ? Math.min(Math.max(Math.trunc(parsedPage), 1), 10000) : 1;
  const limit = 50;
  const offset = (page - 1) * limit;

  const whereSql = user?.name
    ? `(c.author_url_token = ? OR (c.author_name = ? AND (c.author_url_token IS NULL OR c.author_url_token = '')))`
    : `c.author_url_token = ?`;
  const bindArgs = user?.name ? [urlToken, user.name] : [urlToken];

  const countRow = await db.prepare(
    `SELECT count(*) AS c FROM contents c WHERE ${whereSql}`
  ).get<{ c: number }>(...bindArgs);
  const backedUpTotal = Number(countRow?.c ?? 0);

  if (!params?.onlyRisk) {
    const rows = await db.prepare(`
      ${FOLLOWED_CONTENT_SELECT_SQL}
      FROM contents c
      LEFT JOIN upvotes u ON u.content_pk = c.pk
      ${FAV_JOIN_SQL}
      WHERE ${whereSql}
      ORDER BY COALESCE(c.updated_time, c.created_time, c.last_seen_at) DESC
      LIMIT ? OFFSET ?
    `).all<any>(...bindArgs, limit, offset);
    const enriched = rows.map(r => ({
      ...r,
      ...evaluateContentRisk(r)
    }));
    return {
      user: user
        ? {
            ...user,
            backed_up_count: backedUpTotal,
            total_zhihu_items: (user.answer_count || 0) + (user.articles_count || 0),
            default_quota_items: Math.min((user.answer_count || 0) + (user.articles_count || 0), 50)
          }
        : { url_token: urlToken, name: rows[0]?.author_name || urlToken, answer_count: 0, articles_count: 0, backed_up_count: backedUpTotal, sync_mode: "default" },
      backed_up_count: backedUpTotal,
      total: backedUpTotal,
      data: enriched
    };
  }

  // onlyRisk 需要内存评估风险分并重排，在受控候选集窗口内扫描
  const rows = await db.prepare(`
    ${FOLLOWED_CONTENT_SELECT_SQL}
    FROM contents c
    LEFT JOIN upvotes u ON u.content_pk = c.pk
    ${FAV_JOIN_SQL}
    WHERE ${whereSql}
    ORDER BY COALESCE(c.updated_time, c.created_time, c.last_seen_at) DESC
    LIMIT ${USER_RISK_CANDIDATE_LIMIT}
  `).all<any>(...bindArgs);

  let enriched = rows
    .map(r => ({ ...r, ...evaluateContentRisk(r) }))
    .filter(r => r.risk_level === "high" || r.risk_level === "medium");
  enriched.sort((a, b) => b.risk_score - a.risk_score);

  return {
    user: user
      ? {
          ...user,
          backed_up_count: backedUpTotal,
          total_zhihu_items: (user.answer_count || 0) + (user.articles_count || 0),
          default_quota_items: Math.min((user.answer_count || 0) + (user.articles_count || 0), 50)
        }
      : { url_token: urlToken, name: rows[0]?.author_name || urlToken, answer_count: 0, articles_count: 0, backed_up_count: backedUpTotal, sync_mode: "default" },
    backed_up_count: backedUpTotal,
    total: enriched.length,
    data: enriched.slice(offset, offset + limit)
  };
}

/**
 * 关注的人混合动态流（展示所有已关注答主在库内的回答/文章，支持按高危易和谐过滤）
 */
export async function listFollowingFeed(
  bucket: any,
  params?: { page?: number; onlyRisk?: boolean; q?: string }
) {
  const map = await getFollowedUsersMap(bucket);
  const activeUsers = Object.values(map).filter(u => !u.is_unfollowed);
  if (activeUsers.length === 0) {
    return { data: [], total: 0 };
  }

  const parsedPage = Number(params?.page ?? 1);
  const page = Number.isFinite(parsedPage) ? Math.min(Math.max(Math.trunc(parsedPage), 1), 10000) : 1;
  const limit = 30;
  const offset = (page - 1) * limit;

  const rawQ = (params?.q ?? "").trim().slice(0, 100);
  const hasQ = rawQ.length > 0;
  const escapedQ = hasQ ? `%${rawQ.replace(/[\\%_]/g, "\\$&")}%` : "";
  const qClause = hasQ ? `AND (c.title LIKE ? ESCAPE '\\' OR c.excerpt LIKE ? ESCAPE '\\' OR c.author_name LIKE ? ESCAPE '\\')` : "";
  const bindArgs = hasQ ? [escapedQ, escapedQ, escapedQ] : [];

  const d1ActiveTokens = new Set<string>();
  try {
    const d1Rows = await db.prepare(`SELECT url_token FROM followed_users WHERE is_unfollowed = 0`).all<{ url_token: string }>();
    for (const r of d1Rows) {
      if (r?.url_token) d1ActiveTokens.add(r.url_token);
    }
  } catch {
    // followed_users 表未就绪时由下方参数化分块查询兜底
  }

  const activeTokenSet = new Set(activeUsers.map(u => u.url_token));
  const r2OnlyUsers = activeUsers.filter(u => !d1ActiveTokens.has(u.url_token));
  const staleD1Tokens = Array.from(d1ActiveTokens).filter(t => !activeTokenSet.has(t));

  // 主路径：无仅存于 R2 的答主且 D1 滞留未同步取关人数在单批排除阈值内，直接 EXISTS + 真实 SQL 分页
  if (r2OnlyUsers.length === 0 && staleD1Tokens.length <= FEED_CHUNK_PARAMS) {
    const existsSql = staleD1Tokens.length === 0
      ? FOLLOWED_EXISTS_SQL
      : `EXISTS (
          SELECT 1 FROM followed_users f
          WHERE f.is_unfollowed = 0
            AND f.url_token NOT IN (${staleD1Tokens.map(() => "?").join(",")})
            AND (
              f.url_token = c.author_url_token
              OR ((c.author_url_token IS NULL OR c.author_url_token = '') AND f.name = c.author_name)
            )
        )`;
    const fastBindArgs = staleD1Tokens.length === 0 ? bindArgs : [...staleD1Tokens, ...bindArgs];

    if (!params?.onlyRisk) {
      const totalRow = await db.prepare(`
        SELECT count(*) AS c
        FROM contents c
        WHERE ${existsSql}
        ${qClause}
      `).get<{ c: number }>(...fastBindArgs);
      const total = Number(totalRow?.c ?? 0);

      const rows = await db.prepare(`
        ${FOLLOWED_CONTENT_SELECT_SQL}
        FROM contents c
        LEFT JOIN upvotes u ON u.content_pk = c.pk
        ${FAV_JOIN_SQL}
        WHERE ${existsSql}
        ${qClause}
        ORDER BY COALESCE(c.updated_time, c.created_time, c.last_seen_at) DESC, c.pk DESC
        LIMIT ? OFFSET ?
      `).all<any>(...fastBindArgs, limit, offset);

      return {
        total,
        data: rows.map(r => ({ ...r, ...evaluateContentRisk(r) }))
      };
    }

    // onlyRisk 需要内存评估风险分并重排，在受控候选集窗口内扫描
    const rows = await db.prepare(`
      ${FOLLOWED_CONTENT_SELECT_SQL}
      FROM contents c
      LEFT JOIN upvotes u ON u.content_pk = c.pk
      ${FAV_JOIN_SQL}
      WHERE ${existsSql}
      ${qClause}
      ORDER BY COALESCE(c.updated_time, c.created_time, c.last_seen_at) DESC, c.pk DESC
      LIMIT ${RISK_FEED_CANDIDATE_LIMIT}
    `).all<any>(...fastBindArgs);

    const enriched = rows
      .map(r => ({ ...r, ...evaluateContentRisk(r) }))
      .filter(r => r.risk_level === "high" || r.risk_level === "medium");
    enriched.sort((a, b) => b.risk_score - a.risk_score || b.value_score - a.value_score);

    return {
      total: enriched.length,
      data: enriched.slice(offset, offset + limit)
    };
  }

  // 降级路径：存在仅存于 R2 的关注答主、D1 表未就绪或滞留已取关用户过多。
  // 用 SQLite 内置 json_each(?) 仅占用 2 个绑定参数精确限定合并后的 activeUsers，
  // 既绕开 D1 100 参数上限、自动排除 staleD1Tokens，又让普通 feed 走真实 SQL 分页而非 1500 截断。
  const activeTokens = Array.from(new Set(activeUsers.map(u => u.url_token).filter(Boolean)));
  const activeNames = Array.from(new Set(activeUsers.map(u => u.name).filter(Boolean)));
  const activeAuthorFilterSql = `(
    c.author_url_token IN (SELECT value FROM json_each(?))
    OR ((c.author_url_token IS NULL OR c.author_url_token = '') AND c.author_name IN (SELECT value FROM json_each(?)))
  )`;
  const activeBindArgs = [JSON.stringify(activeTokens), JSON.stringify(activeNames), ...bindArgs];

  if (!params?.onlyRisk) {
    const totalRow = await db.prepare(`
      SELECT count(*) AS c
      FROM contents c
      WHERE ${activeAuthorFilterSql}
      ${qClause}
    `).get<{ c: number }>(...activeBindArgs);
    const total = Number(totalRow?.c ?? 0);

    const rows = await db.prepare(`
      ${FOLLOWED_CONTENT_SELECT_SQL}
      FROM contents c
      LEFT JOIN upvotes u ON u.content_pk = c.pk
      ${FAV_JOIN_SQL}
      WHERE ${activeAuthorFilterSql}
      ${qClause}
      ORDER BY COALESCE(c.updated_time, c.created_time, c.last_seen_at) DESC, c.pk DESC
      LIMIT ? OFFSET ?
    `).all<any>(...activeBindArgs, limit, offset);

    return {
      total,
      data: rows.map(r => ({ ...r, ...evaluateContentRisk(r) }))
    };
  }

  const rows = await db.prepare(`
    ${FOLLOWED_CONTENT_SELECT_SQL}
    FROM contents c
    LEFT JOIN upvotes u ON u.content_pk = c.pk
    ${FAV_JOIN_SQL}
    WHERE ${activeAuthorFilterSql}
    ${qClause}
    ORDER BY COALESCE(c.updated_time, c.created_time, c.last_seen_at) DESC, c.pk DESC
    LIMIT ${RISK_FEED_CANDIDATE_LIMIT}
  `).all<any>(...activeBindArgs);

  const enriched = rows
    .map(r => ({ ...r, ...evaluateContentRisk(r) }))
    .filter(r => r.risk_level === "high" || r.risk_level === "medium");
  enriched.sort((a, b) => b.risk_score - a.risk_score || b.value_score - a.value_score);

  return {
    total: enriched.length,
    data: enriched.slice(offset, offset + limit)
  };
}
