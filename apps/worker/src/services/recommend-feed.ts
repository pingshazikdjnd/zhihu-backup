import { db } from "../db.js";
import { evaluateContentRisk } from "./risk.js";
import { getFollowedUsersMap } from "./following.js";
import type { Bindings } from "../types.js";

const FEED_CACHE_TTL_MS = 60_000;
const FEED_CACHE_MAX_ENTRIES = 32;
const SIMILAR_CACHE_TTL_MS = 5 * 60_000;
const SIMILAR_CACHE_MAX_ENTRIES = 128;
const SIMILAR_STAGE3_WINDOW_LIMIT = 800;

type BaseScoredCandidate = Record<string, any> & {
  _baseMixScore: number;
  _baseRiskRankScore: number;
  _baseClassicScore: number;
};

type ScoredPool = {
  expiresAt: number;
  stats: { candidate_pool: number; high_risk_count: number; medium_risk_count: number };
  items: BaseScoredCandidate[];
};

type RecommendDbState = {
  generation: number;
  scoredPool: ScoredPool | null;
  feedCache: Map<string, { at: number; data: any }>;
  similarCache: Map<string, { at: number; data: any }>;
};

const recommendStateMap = new WeakMap<object, RecommendDbState>();
const fallbackRecommendState: RecommendDbState = { generation: 0, scoredPool: null, feedCache: new Map(), similarCache: new Map() };

function getRecommendState(env?: Bindings): RecommendDbState {
  const key = env?.DB as object | undefined;
  if (!key || typeof key !== "object") return fallbackRecommendState;
  let st = recommendStateMap.get(key);
  if (!st) {
    st = { generation: 0, scoredPool: null, feedCache: new Map(), similarCache: new Map() };
    recommendStateMap.set(key, st);
  }
  return st;
}

/** 内容被手动删除后清空推荐与相似缓存，防止已删条目在 TTL 内继续出现 */
export function invalidateRecommendCache(env?: Bindings): void {
  if (!env) return;
  const st = getRecommendState(env);
  st.generation += 1;
  st.scoredPool = null;
  st.feedCache.clear();
  st.similarCache.clear();
}

function seededNoise(key: string, seed: number): number {
  let h = 2166136261 >>> 0;
  const text = `${seed >>> 0}:${key}`;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296 - 0.5;
}

async function buildScoredPool(env: Bindings): Promise<ScoredPool> {
  const followedMap = await getFollowedUsersMap(env.BUCKET);
  const followedTokens = new Set(
    Object.values(followedMap)
      .filter(u => !u.is_unfollowed)
      .map(u => u.url_token)
  );
  const followedNames = new Set(
    Object.values(followedMap)
      .filter(u => !u.is_unfollowed)
      .map(u => u.name)
  );

  let ownerUsername = String(env.ZHIHU_USERNAME || "").trim();
  if (!ownerUsername) {
    try {
      const row = await db.prepare(
        `SELECT value FROM app_settings WHERE key = 'zhihu_username'`
      ).get<{ value?: string }>();
      ownerUsername = String(row?.value || "").trim();
    } catch { /* ignore */ }
  }

  const authorFilterClause = ownerUsername
    ? `AND NOT (COALESCE(c.author_url_token, '') = ? OR (COALESCE(c.author_url_token, '') = '' AND COALESCE(c.author_name, '') = ?))`
    : "";
  // 用相关 EXISTS 走 idx_collection_items_content_removed 覆盖索引，避免 3 路并行查询各物化一次 collection_items 全表
  const selectCandidateCols = `
    SELECT c.pk, c.source_type, c.source_id, c.title, c.question_id, c.question_title,
           c.source_url, c.author_name, c.author_url_token, c.author_avatar, c.author_headline,
           c.excerpt, c.voteup_count, MAX(c.comment_count, COALESCE(c.archived_comment_count, 0)) AS comment_count, c.comment_count AS live_comment_count, c.archived_comment_count, c.favorite_count, c.visit_count,
           c.is_deleted, c.is_collapsed, c.is_labeled, c.label_info,
           c.created_time, c.updated_time, c.last_seen_at,
           u.upvote_time,
           CASE WHEN EXISTS (SELECT 1 FROM collection_items ci WHERE ci.content_pk = c.pk AND ci.is_removed = 0) THEN 1 ELSE 0 END AS in_favorites
    FROM contents c
    LEFT JOIN upvotes u ON u.content_pk = c.pk
  `;
  const bindAuthor = (stmt: any) =>
    ownerUsername ? stmt.all(ownerUsername, ownerUsername) : stmt.all();

  const [deletedRows, collapsedRows, topVoteRows] = await Promise.all([
    bindAuthor(db.prepare(`
      ${selectCandidateCols}
      WHERE c.is_deleted = 1 ${authorFilterClause}
      ORDER BY c.voteup_count DESC, c.last_seen_at DESC
      LIMIT 450
    `)),
    bindAuthor(db.prepare(`
      ${selectCandidateCols}
      WHERE c.is_deleted = 0 AND c.is_collapsed = 1 ${authorFilterClause}
      ORDER BY c.voteup_count DESC, c.last_seen_at DESC
      LIMIT 450
    `)),
    bindAuthor(db.prepare(`
      ${selectCandidateCols}
      WHERE c.is_deleted = 0 AND c.is_collapsed = 0 ${authorFilterClause}
      ORDER BY c.voteup_count DESC, c.last_seen_at DESC
      LIMIT 450
    `))
  ]) as [any[], any[], any[]];

  const rescuedSorted = [...deletedRows, ...collapsedRows].sort((a, b) => {
    const voteDiff = Number(b.voteup_count || 0) - Number(a.voteup_count || 0);
    if (voteDiff !== 0) return voteDiff;
    return String(b.last_seen_at || "").localeCompare(String(a.last_seen_at || ""));
  });
  // 配额保底：高存量库中已删/已折叠内容不得占满全部 450 上限而饿死正常高赞内容，
  // 先为删折抢救池预留 180，再由正常高赞补到 450（至少 270），最后若高赞不足再由删折池补齐。
  const POOL_CAP = 450;
  const RESCUED_QUOTA = 180;
  const candidateMap = new Map<string, any>();
  const addUpTo = (rows: any[], cap: number) => {
    for (const r of rows) {
      if (candidateMap.size >= cap) break;
      if (r?.pk && !candidateMap.has(r.pk)) candidateMap.set(r.pk, r);
    }
  };
  addUpTo(rescuedSorted, RESCUED_QUOTA);
  addUpTo(topVoteRows, POOL_CAP);
  addUpTo(rescuedSorted, POOL_CAP);
  const candidates = Array.from(candidateMap.values());

  const authorFreq = new Map<string, number>();
  for (const r of candidates) {
    const key = r.author_url_token || r.author_name || "";
    if (!key) continue;
    if (r.upvote_time || Number(r.in_favorites) === 1) {
      authorFreq.set(key, (authorFreq.get(key) || 0) + 1);
    }
  }

  const scored: BaseScoredCandidate[] = candidates.map(r => {
    const risk = evaluateContentRisk(r);
    const authorKey = r.author_url_token || r.author_name || "";
    const favAuthorCount = authorKey ? (authorFreq.get(authorKey) || 0) : 0;
    const isFollowed = r.author_url_token
      ? followedTokens.has(r.author_url_token)
      : Boolean(r.author_name && followedNames.has(r.author_name));

    let recommendReason = "✨ 精选回看";
    if (Number(r.is_deleted) === 1) {
      recommendReason = "💀 绝版抢救 · 原站已删除";
    } else if (Number(r.is_collapsed) === 1) {
      recommendReason = "⚠️ 防夹保护 · 原站已折叠";
    } else if (risk.risk_level === "high" && risk.value_score >= 20) {
      recommendReason = `🔴 高危易和谐 · ${risk.risk_tags[0] || "高敏高赞"}`;
    } else if (isFollowed && favAuthorCount >= 2) {
      recommendReason = `🔥 关注且偏爱的答主 (${r.author_name})`;
    } else if (isFollowed) {
      recommendReason = `👀 你关注的答主 (${r.author_name})`;
    } else if (favAuthorCount >= 3) {
      recommendReason = `❤️ 常看答主 · 已收录 TA ${favAuthorCount} 篇`;
    } else if (Number(r.in_favorites) === 1 && r.upvote_time) {
      recommendReason = "⭐ 赞同且收藏的双重精选";
    } else if (risk.value_score >= 45) {
      recommendReason = "💎 超高收藏比 · 硬核神贴";
    }

    return {
      ...r,
      ...risk,
      is_followed_author: Boolean(isFollowed),
      author_Positive_count: favAuthorCount,
      recommend_reason: recommendReason,
      _baseMixScore:
        risk.value_score * 0.55 +
        risk.risk_score * 0.35 +
        (isFollowed ? 18 : 0) +
        Math.min(favAuthorCount * 5, 20),
      _baseRiskRankScore: risk.risk_score * 0.65 + risk.value_score * 0.35,
      _baseClassicScore: risk.value_score + (Number(r.is_deleted) === 1 ? 30 : 0)
    };
  });

  return {
    expiresAt: Date.now() + FEED_CACHE_TTL_MS,
    stats: {
      candidate_pool: scored.length,
      high_risk_count: scored.filter(r => r.risk_level === "high").length,
      medium_risk_count: scored.filter(r => r.risk_level === "medium").length
    },
    items: scored
  };
}

async function getScoredPool(env: Bindings): Promise<ScoredPool> {
  const state = getRecommendState(env);
  const startGen = state.generation;
  if (state.scoredPool && state.scoredPool.expiresAt > Date.now()) return state.scoredPool;
  const pool = await buildScoredPool(env);
  if (state.generation === startGen) {
    state.scoredPool = pool;
  }
  return pool;
}

export async function getRecommendFeed(
  env: Bindings,
  params?: { channel?: string; seed?: number; limit?: number }
) {
  const state = getRecommendState(env);
  const startGen = state.generation;
  const channel = params?.channel || "mix";
  const seed = Number.isFinite(Number(params?.seed)) ? Number(params?.seed) : Date.now();
  const limit = Math.min(Math.max(Number(params?.limit) || 20, 5), 50);

  const cacheKey = `${channel}|${seed}|${limit}`;
  const cachedFeed = state.feedCache.get(cacheKey);
  if (cachedFeed && Date.now() - cachedFeed.at < FEED_CACHE_TTL_MS) {
    return cachedFeed.data;
  }

  const basePool = await getScoredPool(env);
  const scored: any[] = basePool.items.map(item => {
    const noise = seededNoise(item.pk, seed);
    return {
      ...item,
      _mixScore: item._baseMixScore + noise * 28,
      _riskRankScore: item._baseRiskRankScore + noise * 8,
      _classicScore: item._baseClassicScore + noise * 15
    };
  });

  let pool = scored;
  if (channel === "risk") {
    pool = scored
      .filter(r => r.risk_score >= 28 || Number(r.is_deleted) === 1 || Number(r.is_collapsed) === 1)
      .sort((a, b) => b._riskRankScore - a._riskRankScore);
  } else if (channel === "authors") {
    pool = scored
      .filter(r => r.is_followed_author || r.author_Positive_count >= 2)
      .sort((a, b) => b._mixScore - a._mixScore);
  } else if (channel === "classic") {
    pool = scored
      .filter(r => Number(r.is_deleted) === 1 || Number(r.is_collapsed) === 1 || r.value_score >= 35 || Number(r.in_favorites) === 1)
      .sort((a, b) => b._classicScore - a._classicScore);
  } else {
    pool = [...scored].sort((a, b) => b._mixScore - a._mixScore);
  }

  const selected: any[] = [];
  const usedAuthors = new Map<string, number>();
  const usedQuestions = new Set<string>();

  for (const item of pool) {
    if (selected.length >= limit) break;
    const aKey = item.author_url_token || item.author_name || "";
    const qKey = item.question_id || "";
    if (qKey && usedQuestions.has(qKey) && channel === "mix") continue;
    if (aKey && (usedAuthors.get(aKey) || 0) >= 2 && channel !== "authors") continue;
    selected.push(item);
    if (qKey) usedQuestions.add(qKey);
    if (aKey) usedAuthors.set(aKey, (usedAuthors.get(aKey) || 0) + 1);
  }

  const result = {
    channel,
    seed,
    stats: basePool.stats,
    data: selected.map(({
      _mixScore,
      _riskRankScore,
      _classicScore,
      _baseMixScore,
      _baseRiskRankScore,
      _baseClassicScore,
      ...rest
    }) => rest)
  };

  if (state.generation === startGen) {
    if (state.feedCache.size >= FEED_CACHE_MAX_ENTRIES) {
      const oldest = state.feedCache.keys().next().value;
      if (oldest) state.feedCache.delete(oldest);
    }
    state.feedCache.set(cacheKey, { at: Date.now(), data: result });
  }
  return result;
}

export async function getSimilarContents(pk: string, env?: Bindings) {
  const state = env ? getRecommendState(env) : null;
  const startGen = state ? state.generation : 0;
  if (state) {
    const cached = state.similarCache.get(pk);
    if (cached && Date.now() - cached.at < SIMILAR_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  const target = await db.prepare(`
    SELECT pk, title, question_id, question_title, author_name, author_url_token
    FROM contents WHERE pk = ?
  `).get<any>(pk);

  if (!target) return { data: [] };

  const MAX_SIMILAR = 6;
  const SELECT_SIMILAR_COLS = `
    SELECT c.pk, c.source_type, c.source_id, c.title, c.question_id, c.question_title,
           c.source_url, c.author_name, c.author_url_token, c.author_avatar, c.author_headline,
           c.excerpt, c.voteup_count, MAX(c.comment_count, COALESCE(c.archived_comment_count, 0)) AS comment_count, c.comment_count AS live_comment_count, c.archived_comment_count, c.favorite_count,
           c.is_deleted, c.is_collapsed, c.is_labeled, c.label_info,
           c.updated_time, c.last_seen_at
    FROM contents c
  `;

  const seenPks = new Set<string>([pk]);
  const collected: any[] = [];
  const pushUnique = (rows: any[]) => {
    for (const r of rows) {
      if (!r?.pk || seenPks.has(r.pk)) continue;
      seenPks.add(r.pk);
      collected.push(r);
      if (collected.length >= MAX_SIMILAR) break;
    }
  };

  const targetQuestionId = String(target.question_id || "").trim();
  const ANON_NAMES = new Set(["匿名用户", "知乎用户", "匿名", ""]);
  const validAuthorToken = String(target.author_url_token || "").trim();
  const rawAuthorName = String(target.author_name || "").trim();
  const validAuthorName = !validAuthorToken && !ANON_NAMES.has(rawAuthorName) ? rawAuthorName : "";

  if (targetQuestionId) {
    const sameQuestionRows = await db.prepare(`
      ${SELECT_SIMILAR_COLS}
      WHERE c.question_id = ? AND c.pk != ?
      ORDER BY c.voteup_count DESC
      LIMIT ?
    `).all<any>(targetQuestionId, pk, MAX_SIMILAR);
    pushUnique(sameQuestionRows);
  }

  if (collected.length < MAX_SIMILAR && (validAuthorToken || validAuthorName)) {
    const stage2Limit = MAX_SIMILAR + seenPks.size;
    const sameAuthorRows = validAuthorToken
      ? await db.prepare(`
          ${SELECT_SIMILAR_COLS}
          WHERE c.author_url_token = ? AND c.pk != ?
          ORDER BY c.voteup_count DESC
          LIMIT ?
        `).all<any>(validAuthorToken, pk, stage2Limit)
      : await db.prepare(`
          ${SELECT_SIMILAR_COLS}
          WHERE c.author_name = ? AND (c.author_url_token IS NULL OR c.author_url_token = '') AND c.pk != ?
          ORDER BY c.voteup_count DESC
          LIMIT ?
        `).all<any>(validAuthorName, pk, stage2Limit);
    pushUnique(sameAuthorRows);
  }

  if (collected.length < MAX_SIMILAR) {
    const titleText = String(target.question_title || target.title || "").trim();
    const words = (titleText.match(/[\u4e00-\u9fa5]{2,4}/g) || [])
      .filter(w => !["为什么", "如何看待", "怎么看", "有哪些", "是什么", "怎么", "是不是", "可以", "什么"].includes(w))
      .slice(0, 3);

    if (words.length > 0) {
      const likeClauses = words.map(() => `(c.title LIKE ? OR c.question_title LIKE ?)`).join(" OR ");
      const likeArgs: string[] = [];
      for (const w of words) likeArgs.push(`%${w}%`, `%${w}%`);
      const stage3Limit = MAX_SIMILAR + seenPks.size;
      // 3.4GB D1 保护：绝不对整张 contents 表做无界前导通配符 LIKE 扫描；
      // 先沿 idx_contents_voteup_last_seen 取有界高赞窗口，再在窗口内做标题词匹配。
      const likeRows = await db.prepare(`
        SELECT c.*
        FROM (
          ${SELECT_SIMILAR_COLS}
          WHERE c.pk != ?
          ORDER BY c.voteup_count DESC, c.last_seen_at DESC
          LIMIT ?
        ) c
        WHERE (${likeClauses})
        ORDER BY c.voteup_count DESC
        LIMIT ?
      `).all<any>(pk, SIMILAR_STAGE3_WINDOW_LIMIT, ...likeArgs, stage3Limit);
      pushUnique(likeRows);
    }
  }

  const result = {
    data: collected.map(r => ({
      ...r,
      ...evaluateContentRisk(r),
      relation_type:
        r.question_id && r.question_id === target.question_id
          ? "同问题回答"
          : (validAuthorToken && r.author_url_token === validAuthorToken) ||
            (validAuthorName && r.author_name === validAuthorName && !r.author_url_token)
          ? `同答主 (${r.author_name})`
          : "相似主题"
    }))
  };

  if (state && state.generation === startGen) {
    if (state.similarCache.size >= SIMILAR_CACHE_MAX_ENTRIES) {
      const oldest = state.similarCache.keys().next().value;
      if (oldest) state.similarCache.delete(oldest);
    }
    state.similarCache.set(pk, { at: Date.now(), data: result });
  }

  return result;
}
