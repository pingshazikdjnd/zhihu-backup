/**
 * 关注答主同步器（平台无关，零 Node/Playwright/Apify 依赖）。
 *
 * 完整保留原有核心能力并叠加本地哈希预检：
 * - 首次历史摸底（!historyDone）：voteups 最热 60 篇无条件保存（空页自动回退 created 前 60 篇）；
 * - 风险 + 价值规则评分（strict / standard / relaxed）+ Worker AI 批量复核；
 * - 单个答主全量备份模式（fullModeSet）断点续传；
 * - 日常 --fast 增量：沿 created 扫最新动态，撞到 `lastCheckedAnswerId` 或连续 3 条已存在立即早停，
 *   配合 `checkExisting` + 本地纯 Web Crypto 哈希预判实现未变更条目 0 上传。
 */

import type { CommentSyncContext } from "../comments.js";
import { isCommentModeSatisfiedThisRun, syncCommentsIfNeeded } from "../comments.js";
import type {
  CachedFollowedUser,
  CrawlerStats,
  ExistingContentSummary,
  FollowedUserProgress,
  FollowingAiCandidate,
  NormalizedSyncConfig,
  ZhihuTransport
} from "../types.js";
import type { WorkerClient } from "../worker-client.js";
import {
  cleanHtml,
  explicitCommentCount,
  extractContentStatusTags,
  fetchAnswerTrueStats,
  inspectContentDiff,
  jitterSleep,
  resolveAnswerQuestionMeta,
  resolveZhihuApiUrl,
  sanitizeReasonForLog,
  toIsoOrNull
} from "../zhihu-api.js";

const HIGH_RISK_KWS = [
  "审查", "封禁", "删帖", "河蟹", "和谐", "敏感", "禁评", "夹总", "小管家",
  "文革", "苏联", "解体", "政治", "政权", "意识形态", "官僚", "特权", "权贵", "既得利益",
  "阶级", "阶层固化", "剥削", "牛马", "人矿", "烂尾", "维权", "赋红码", "公信力",
  "人口崩塌", "生育率", "断交", "制裁", "房价崩盘", "失业率", "洗脑", "润学", "润出", "亡国",
  "贪腐", "腐败", "垄断", "内幕", "真相", "反思", "历史虚无", "拜金", "男女对立", "彩礼"
];

const MED_RISK_KWS = [
  "华为", "公知", "民族", "爱国", "资本家", "996", "劳动法", "工会", "裁员",
  "房地产", "土地财政", "城投", "地方债", "集采", "医保", "养老金", "延迟退休",
  "教育公平", "学区房", "考公", "编制", "国企", "央企", "体制内", "贫富差距",
  "俄乌", "中东", "以色列", "巴勒斯坦", "台海", "关税", "贸易战", "芯片封锁"
];

const MAX_AI_CANDIDATES_PER_USER = 10;
const AI_EXCERPT_MAX_CHARS = 300;
const INCREMENTAL_EARLY_STOP = 3;

export interface FollowingScraperContext {
  transport: ZhihuTransport;
  worker: WorkerClient;
  stats: CrawlerStats;
  cfg: NormalizedSyncConfig;
  zhihuUsername: string;
  isFast: boolean;
  unlimitedLocalWrites: boolean;
  fullModeSet: Set<string>;
  followedProgMap: Record<string, FollowedUserProgress>;
  runSeenContentPks: Set<string>;
  runPreExistingMap?: Map<string, ExistingContentSummary | undefined>;
  runChangedContentPks?: Set<string>;
  commentCtx: CommentSyncContext;
  cachedFollowedUsersRef: { users: CachedFollowedUser[] | null };
  aiEvalState: { calls: number };
  sanitizeError: (err: unknown) => string;
}

function followingRiskThreshold(sensitivity: NormalizedSyncConfig["followingSensitivity"]): number {
  return sensitivity === "strict" ? 40 : sensitivity === "relaxed" ? 18 : 25;
}

function effectiveVotes(item: any): number {
  const likeCount = Number(item?.reaction?.statistics?.like_count) || 0;
  const favorites = Number(item?.favorite_count ?? item?.reaction?.statistics?.favorites) || 0;
  return Number(item?.voteup_count ?? Math.max(likeCount * 10, favorites * 2)) || 0;
}

function evaluateForAutoBackup(
  item: any,
  rawHtml: string,
  sensitivity: NormalizedSyncConfig["followingSensitivity"]
): { shouldBackup: boolean; reason: string; riskScore: number; valueScore: number } {
  let risk = 0;
  let value = 0;
  const reasons: string[] = [];

  const voteup = effectiveVotes(item);
  const comments = Number(item?.comment_count) || 0;
  const favs = Number(item?.favorite_count ?? item?.reaction?.statistics?.favorites) || 0;
  const isCollapsed = Boolean(item?.is_collapsed);
  const isLabeled = Boolean(item?.is_labeled) || Boolean(item?.label_info);
  const text = `${item?.question?.title || ""} ${item?.title || ""} ${item?.excerpt || ""} ${rawHtml.slice(0, 1500)}`.toLowerCase();
  const textLen = rawHtml.replace(/<[^>]+>/g, "").trim().length;

  if (isCollapsed) { risk += 45; reasons.push("原站已折叠"); }
  if (isLabeled) { risk += 30; reasons.push("风险黄标"); }
  if (voteup >= 1000 && comments === 0) { risk += 35; reasons.push("千赞零评疑似禁评"); }
  else if (voteup >= 200 && comments === 0) { risk += 25; reasons.push("高赞零评疑似禁评"); }
  else if (voteup >= 1500 && comments > 0 && voteup / comments >= 80) { risk += 18; reasons.push("评论严控"); }

  let highHits = 0;
  for (const kw of HIGH_RISK_KWS) {
    if (text.includes(kw)) { highHits++; if (highHits >= 3) break; }
  }
  let medHits = 0;
  for (const kw of MED_RISK_KWS) {
    if (text.includes(kw)) { medHits++; if (medHits >= 3) break; }
  }
  if (highHits > 0) { risk += 22 + (highHits - 1) * 10; reasons.push("高敏议题"); }
  else if (medHits > 0) { risk += 14 + (medHits - 1) * 7; reasons.push("争议议题"); }

  if (voteup >= 5000) value += 40;
  else if (voteup >= 1000) value += 30;
  else if (voteup >= 300) value += 22;
  else if (voteup >= 80) value += 14;

  const favRatio = voteup >= 30 ? favs / voteup : 0;
  if (favRatio >= 0.45) { value += 28; risk += 10; reasons.push("极高收藏比神贴"); }
  else if (favRatio >= 0.25 || favs >= 500) { value += 18; reasons.push("高收藏干货"); }

  if (textLen >= 1200) value += 15;
  else if (textLen >= 500) value += 8;

  if ((highHits > 0 || medHits > 0) && (voteup >= 100 || textLen >= 400)) {
    risk += 10;
  }

  const riskThreshold = followingRiskThreshold(sensitivity);
  const valueThreshold = sensitivity === "strict" ? 50 : sensitivity === "relaxed" ? 24 : 38;
  const isHighRiskWorthSaving = risk >= riskThreshold && (value >= 8 || textLen >= 150 || isCollapsed || isLabeled);
  const isHighQuality = value >= valueThreshold;

  return {
    shouldBackup: isHighRiskWorthSaving || isHighQuality,
    reason: reasons.join("+") || (isHighQuality ? "高赞深度精品" : "常规"),
    riskScore: Math.min(100, risk),
    valueScore: Math.min(100, value)
  };
}

async function evaluateFollowingCandidatesWithAI(
  ctx: FollowingScraperContext,
  userName: string,
  candidates: FollowingAiCandidate[]
): Promise<FollowingAiCandidate[]> {
  const maxAiEvalCalls = ctx.unlimitedLocalWrites ? 500 : 3;
  const capped = candidates.slice(0, MAX_AI_CANDIDATES_PER_USER);
  const overflow = candidates.slice(MAX_AI_CANDIDATES_PER_USER);
  const threshold = followingRiskThreshold(ctx.cfg.followingSensitivity);

  const fallbackByRisk = (list: FollowingAiCandidate[] = capped): FollowingAiCandidate[] => {
    if (list.length === 0) return [];
    const kept = list.filter(c => c.riskScore >= threshold);
    console.log(
      `  ↩️ [${userName}] 本地规则兜底：${kept.length}/${list.length} 条候选风险>=${threshold} 保留`
    );
    return kept;
  };

  const overflowKept = fallbackByRisk(overflow);
  if (capped.length === 0) return overflowKept;
  if (ctx.aiEvalState.calls >= maxAiEvalCalls) {
    console.log(`  ⏭️ [${userName}] 本轮 AI 复核已达 ${maxAiEvalCalls} 次上限，${capped.length} 条候选转本地规则兜底`);
    return [...fallbackByRisk(capped), ...overflowKept];
  }

  try {
    const res = await ctx.worker.evaluateFollowingWithAI({
      sensitivity: ctx.cfg.followingSensitivity,
      items: capped.map(c => ({
        sourceId: c.sourceId,
        sourceType: c.sourceType,
        title: c.title,
        questionTitle: c.questionTitle,
        excerpt: typeof c.excerpt === "string" ? c.excerpt.slice(0, AI_EXCERPT_MAX_CHARS) : "",
        voteupCount: c.voteupCount,
        commentCount: c.commentCount,
        favoriteCount: c.favoriteCount,
        isCollapsed: c.isCollapsed,
        isLabeled: c.isLabeled,
        riskScore: c.riskScore,
        riskTags: c.riskTags
      }))
    });
    const rawResults: unknown = res?.results;
    if (!Array.isArray(rawResults)) {
      throw new Error("AI 复核响应缺少 results 数组");
    }
    ctx.aiEvalState.calls++;
    const worthMap = new Map<string, { risk: number; reason: string }>();
    for (const row of rawResults) {
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      const sid = typeof rec.sourceId === "string" ? rec.sourceId : "";
      if (!sid || rec.worth !== true) continue;
      const riskNum = Number(rec.risk);
      worthMap.set(sid, {
        risk: Number.isFinite(riskNum) ? riskNum : 0,
        reason: typeof rec.reason === "string" ? rec.reason : ""
      });
    }
    const kept: FollowingAiCandidate[] = [];
    for (const c of capped) {
      const verdict = worthMap.get(c.sourceId);
      if (!verdict) continue;
      console.log(`🤖 [AI判定值得备份] risk=${verdict.risk} reason=${sanitizeReasonForLog(verdict.reason)}: ${c.title}`);
      kept.push(c);
    }
    return [...kept, ...overflowKept];
  } catch (e: unknown) {
    console.warn(`⚠️ [${userName}] AI 复核调用失败，回退本地规则: ${ctx.sanitizeError(e)}`);
    return [...fallbackByRisk(capped), ...overflowKept];
  }
}

export async function runFollowingScraper(
  ctx: FollowingScraperContext,
  onlyList = false
): Promise<void> {
  console.log("🚀 开始同步你关注的人...");

  const followedUsers: CachedFollowedUser[] = [];
  if (!onlyList && ctx.cachedFollowedUsersRef.users && ctx.cachedFollowedUsersRef.users.length > 0) {
    followedUsers.push(...ctx.cachedFollowedUsersRef.users);
    console.log(`♻️ 复用本轮已同步的 ${followedUsers.length} 位关注答主名录，跳过重复拉取`);
  } else {
    let offset = 0;
    let isEnd = false;
    let fIncomplete = false;

    while (!isEnd && !ctx.stats.riskExhausted) {
      let json: any;
      try {
        json = (
          await ctx.transport.getJson(
            `https://www.zhihu.com/api/v4/members/${encodeURIComponent(ctx.zhihuUsername)}/followees?include=data%5B*%5D.answer_count,articles_count,follower_count,headline,avatar_url&limit=20&offset=${offset}`,
            { label: "关注列表" }
          )
        ).json;
      } catch (e: unknown) {
        console.error(`❌ 获取关注列表失败: ${ctx.sanitizeError(e)}`);
        fIncomplete = true;
        break;
      }
      if (!json.data || json.data.length === 0) break;

      for (const u of json.data) {
        if (!u.url_token || !u.name) continue;
        followedUsers.push({
          urlToken: String(u.url_token),
          userId: String(u.id || ""),
          name: String(u.name),
          avatarUrl: String(u.avatar_url || ""),
          headline: String(u.headline || ""),
          answerCount: Number(u.answer_count) || 0,
          articlesCount: Number(u.articles_count) || 0,
          followerCount: Number(u.follower_count) || 0
        });
      }

      isEnd = Boolean(json.paging?.is_end);
      offset += 20;
      if (!isEnd) await jitterSleep(350, 650);
    }

    if (followedUsers.length > 0) {
      try {
        await ctx.worker.sendFollowedUsers(followedUsers, fIncomplete);
        console.log(`✅ 已同步 ${followedUsers.length} 位关注答主名录`);
        if (!fIncomplete) {
          ctx.cachedFollowedUsersRef.users = [...followedUsers];
        }
      } catch (e: unknown) {
        console.error(`❌ 上报关注答主名录失败: ${ctx.sanitizeError(e)}`);
      }
    }
  }

  if (onlyList || ctx.stats.circuitBroken || ctx.stats.riskExhausted) return;

  const sortedUsers = [...followedUsers].sort((a, b) => {
    const aFull = ctx.fullModeSet.has(a.urlToken) ? 1 : 0;
    const bFull = ctx.fullModeSet.has(b.urlToken) ? 1 : 0;
    return bFull - aFull;
  });

  const includeStr = encodeURIComponent(
    "data[*].is_normal,admin_closed_comment,collapse_reason,can_comment,comment_permission,comment_count,content,created_time,updated_time,question,excerpt,is_collapsed,is_labeled"
  );
  const articleIncludeStr = encodeURIComponent(
    "data[*].content,voteup_count,comment_count,created,updated,title,excerpt,is_labeled"
  );

  const fillTrueAnswerStats = async (contentInput: Record<string, any>, answerId: string) => {
    if (ctx.stats.riskExhausted || ctx.stats.circuitBroken) return undefined;
    const trueStats = await fetchAnswerTrueStats(ctx.transport, answerId, ctx.sanitizeError);
    if (!trueStats) return undefined;
    contentInput.voteupCount = trueStats.voteupCount;
    contentInput.visitCount = trueStats.visitCount;
    const explicit = explicitCommentCount(trueStats.commentCount);
    if (explicit !== undefined) contentInput.commentCount = explicit;
    return explicit;
  };

  for (const u of sortedUsers) {
    if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
    if (u.answerCount <= 0 && u.articlesCount <= 0) continue;

    const isUserFull = ctx.fullModeSet.has(u.urlToken);
    const prog = ctx.followedProgMap[u.urlToken] || {
      resumeOffset: 0,
      historyDone: false,
      syncMode: "default" as const,
      lastCheckedAnswerId: ""
    };
    const isHistoryDone = Boolean(prog.historyDone);
    const lastMarkAnswerId = String(prog.lastCheckedAnswerId || "");
    let newestSeenAnswerId = "";
    const answerAiCandidates: FollowingAiCandidate[] = [];
    const articleAiCandidates: FollowingAiCandidate[] = [];
    let lastCommentOffloadActive: boolean | undefined;
    const seenAnswerIds = new Set<string>();
    const seenArticleIds = new Set<string>();

    if (ctx.unlimitedLocalWrites && !ctx.isFast && isHistoryDone) {
      console.log(`⏭️ 关注答主 [${u.name}] 已完成全量摸底，断点秒跳过`);
      continue;
    }

    const onlyIncrementalNow = ctx.isFast && isHistoryDone;
    const forceSaveTop60 = !isUserFull && !isHistoryDone;

    console.log(
      `👤 同步关注答主 [${u.name}] (${
        onlyIncrementalNow
          ? "日常增量 · 追新至标记点"
          : isUserFull
            ? `全量断点续传 · offset=${prog.resumeOffset || 0}`
            : "首次历史摸底 · 最热 60 篇"
      })...`
    );

    let completedAllPlans = true;
    let userGone410 = false;
    let fallbackCreatedTop60 = false;

    if (u.answerCount > 0 && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
      const plans: Array<{
        sortBy: "created" | "voteups";
        startOffset: number;
        maxScan: number;
        earlyStop: number;
        trackResume: boolean;
      }> = onlyIncrementalNow
        ? [{ sortBy: "created", startOffset: 0, maxScan: lastMarkAnswerId ? 400 : 40, earlyStop: INCREMENTAL_EARLY_STOP, trackResume: false }]
        : isUserFull
          ? [
              ...(prog.resumeOffset > 0
                ? [{ sortBy: "created" as const, startOffset: 0, maxScan: 20, earlyStop: INCREMENTAL_EARLY_STOP, trackResume: false }]
                : []),
              { sortBy: "created" as const, startOffset: prog.resumeOffset || 0, maxScan: 100000, earlyStop: 999999, trackResume: true }
            ]
          : [{ sortBy: "voteups", startOffset: 0, maxScan: 60, earlyStop: 999999, trackResume: false }];

      let planIndex = 0;
      while (planIndex < plans.length) {
        const plan = plans[planIndex++];
        if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) {
          completedAllPlans = false;
          break;
        }
        let aOffset = plan.startOffset;
        let aIsEnd = false;
        let unchanged = 0;
        let pagesSinceProgressReport = 0;
        let pendingResumeOffset: number | null = null;
        let top60Seen = 0;

        while (!aIsEnd && aOffset < plan.maxScan && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
          const batchLimit = Math.min(20, plan.maxScan - aOffset);
          let aJson: any;
          try {
            aJson = (
              await ctx.transport.getJson(
                `https://www.zhihu.com/api/v4/members/${encodeURIComponent(u.urlToken)}/answers?include=${includeStr}&limit=${batchLimit}&offset=${aOffset}&sort_by=${plan.sortBy}`,
                {
                  label: `[${u.name}] 回答列表(${plan.sortBy})`,
                  ...(plan.sortBy === "voteups" ? { allowEmptyPage: true } : {})
                }
              )
            ).json;
          } catch (e: any) {
            const status = Number(e?.status ?? 0);
            if (status === 410) {
              console.warn(`⏭️ [${u.name}] 账号已注销或不可见 (HTTP 410)，标记完成`);
              userGone410 = true;
              break;
            }
            console.error(`❌ [${u.name}] 获取回答列表失败: ${ctx.sanitizeError(e)}`);
            completedAllPlans = false;
            break;
          }

          const rawData: any[] = Array.isArray(aJson?.data) ? aJson.data : [];
          if (rawData.length === 0) {
            if (plan.sortBy === "voteups" && aOffset === 0 && u.answerCount > 0 && !onlyIncrementalNow && !isUserFull) {
              if (!fallbackCreatedTop60) {
                fallbackCreatedTop60 = true;
                plans.push({ sortBy: "created", startOffset: 0, maxScan: 60, earlyStop: 999999, trackResume: false });
              }
              break;
            }
            if (fallbackCreatedTop60 && plan.sortBy === "created" && aOffset === 0 && u.answerCount > 0) {
              completedAllPlans = false;
              break;
            }
            if (!aJson.paging) completedAllPlans = false;
            break;
          }

          const batchItems = rawData.filter(item => {
            if (!item?.id) return false;
            const id = String(item.id);
            if (seenAnswerIds.has(id)) return false;
            seenAnswerIds.add(id);
            return true;
          });

          let checkRes: Awaited<ReturnType<WorkerClient["checkExisting"]>>;
          try {
            checkRes = await ctx.worker.checkExisting(batchItems.map(item => `answer:${item.id}`));
          } catch (e: unknown) {
            if (!ctx.stats.circuitBroken) ctx.stats.failed++;
            completedAllPlans = false;
            console.error(`❌ [${u.name}] 回答批量预检失败: ${ctx.sanitizeError(e)}`);
            break;
          }
          if (checkRes.commentOffloadActive !== undefined) {
            lastCommentOffloadActive = checkRes.commentOffloadActive;
          }

          let pageFailed = false;
          for (const item of batchItems) {
            if (ctx.stats.riskExhausted || ctx.stats.circuitBroken) break;
            const itemIdStr = String(item.id);
            const pk = `answer:${itemIdStr}`;
            ctx.stats.checked++;

            if (plan.sortBy === "created" && aOffset === 0 && !newestSeenAnswerId) {
              newestSeenAnswerId = itemIdStr;
            }
            if (onlyIncrementalNow && lastMarkAnswerId && itemIdStr === lastMarkAnswerId) {
              aIsEnd = true;
              break;
            }

            const existing = checkRes.existing[pk];
            const cleanedHtml = cleanHtml(item.content);
            const forceSave = forceSaveTop60 && (plan.sortBy === "voteups" || fallbackCreatedTop60) && top60Seen < 60;
            if (forceSave) top60Seen++;
            const evalRes = isUserFull || forceSave ? null : evaluateForAutoBackup(item, cleanedHtml, ctx.cfg.followingSensitivity);

            const { sourceUrl: answerSourceUrl, question: normalizedQuestion } = resolveAnswerQuestionMeta(item.question, itemIdStr);
            const answerExplicitCommentCount = explicitCommentCount(item.comment_count);
            const statusTags = extractContentStatusTags(item);
            const contentInput: Record<string, any> = {
              sourceType: "answer" as const,
              sourceId: itemIdStr,
              title: item.question?.title || "未知问题",
              sourceUrl: answerSourceUrl,
              author: {
                name: item.author?.name || u.name,
                urlToken: item.author?.url_token || u.urlToken,
                avatarUrl: item.author?.avatar_url || u.avatarUrl,
                headline: item.author?.headline || u.headline
              },
              question: normalizedQuestion,
              contentHtml: cleanedHtml,
              contentMd: "",
              excerpt: item.excerpt || "",
              voteupCount: item.voteup_count ?? 0,
              commentCount: answerExplicitCommentCount ?? 0,
              favoriteCount: item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0,
              visitCount: item.visit_count ?? 0,
              isCollapsed: item.is_collapsed,
              ...statusTags,
              isLabeled: item.is_labeled,
              labelInfo: item.label_info ? JSON.stringify(item.label_info) : "",
              createdTime: toIsoOrNull(item.created_time),
              updatedTime: toIsoOrNull(item.updated_time)
            };

            if (evalRes && !evalRes.shouldBackup) {
              const plainTextLen = cleanedHtml.replace(/<[^>]+>/g, "").trim().length;
              const voteup = effectiveVotes(item);
              const isAiCandidate = voteup >= 100 || plainTextLen >= 600 || evalRes.riskScore >= 18;
              if (
                isAiCandidate &&
                !existing &&
                (answerAiCandidates.length < MAX_AI_CANDIDATES_PER_USER ||
                  evalRes.riskScore >= followingRiskThreshold(ctx.cfg.followingSensitivity))
              ) {
                answerAiCandidates.push({
                  sourceType: "answer",
                  sourceId: itemIdStr,
                  title: contentInput.title,
                  questionTitle: item.question?.title || "",
                  excerpt: item.excerpt || "",
                  voteupCount: voteup,
                  commentCount: answerExplicitCommentCount ?? 0,
                  explicitCommentCount: answerExplicitCommentCount,
                  favoriteCount: Number(item.favorite_count ?? item.reaction?.statistics?.favorites) || 0,
                  isCollapsed: Boolean(item.is_collapsed),
                  isLabeled: Boolean(item.is_labeled) || Boolean(item.label_info),
                  riskScore: evalRes.riskScore,
                  riskTags: evalRes.reason ? evalRes.reason.split("+").filter(Boolean) : [],
                  contentInput
                });
              }
              continue;
            }

            if (ctx.runSeenContentPks.has(pk)) {
              let syncedComments = false;
              if (
                ctx.cfg.commentsFollowing !== "none" &&
                !isCommentModeSatisfiedThisRun(ctx.commentCtx, pk, ctx.cfg.commentsFollowing) &&
                !ctx.stats.circuitBroken &&
                !ctx.stats.riskExhausted
              ) {
                const preExisting = ctx.runPreExistingMap?.has(pk)
                  ? ctx.runPreExistingMap.get(pk)
                  : existing;
                const effectiveExisting =
                  preExisting && existing
                    ? {
                        ...preExisting,
                        commentStatus: existing.commentStatus,
                        commentStatusText: existing.commentStatusText
                      }
                    : preExisting;
                const upgradeHotToFull =
                  ctx.cfg.commentsFollowing === "full" &&
                  ctx.commentCtx.runSyncedCommentLevel?.get(pk) === "hot";
                syncedComments = await syncCommentsIfNeeded(
                  ctx.commentCtx,
                  "answer",
                  itemIdStr,
                  contentInput.commentCount,
                  answerExplicitCommentCount,
                  effectiveExisting,
                  ctx.cfg.commentsFollowing,
                  ctx.isFast,
                  checkRes.commentOffloadActive,
                  upgradeHotToFull
                );
              }
              if (syncedComments || !existing || ctx.runChangedContentPks?.has(pk)) {
                unchanged = 0;
              } else {
                unchanged++;
                ctx.stats.skippedUnchanged++;
                if (unchanged >= plan.earlyStop) {
                  aIsEnd = true;
                  break;
                }
              }
              continue;
            }

            let diff = await inspectContentDiff(
              existing,
              {
                title: contentInput.title,
                contentHtml: cleanedHtml,
                excerpt: contentInput.excerpt,
                voteupCount: contentInput.voteupCount,
                favoriteCount: Number(contentInput.favoriteCount ?? 0) || 0,
                commentCount: contentInput.commentCount,
                explicitCommentCount: answerExplicitCommentCount,
                authorName: contentInput.author?.name,
                authorUrlToken: contentInput.author?.urlToken,
                authorAvatar: contentInput.author?.avatarUrl,
                authorHeadline: contentInput.author?.headline,
                isCollapsed: item.is_collapsed,
                collapseReason: statusTags.collapseReason,
                commentStatus: statusTags.commentStatus,
                commentStatusText: statusTags.commentStatusText,
                isLabeled: item.is_labeled
              },
              { checkVoteupDelta: true }
            );

            let trueStatsFilled = false;
            let finalExplicitCommentCount = answerExplicitCommentCount;
            if (!ctx.isFast && !diff.needsUpload && existing && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
              const trueCommentCount = await fillTrueAnswerStats(contentInput, itemIdStr);
              trueStatsFilled = true;
              if (trueCommentCount !== undefined) finalExplicitCommentCount = trueCommentCount;
              diff = await inspectContentDiff(
                existing,
                {
                  title: contentInput.title,
                  contentHtml: cleanedHtml,
                  excerpt: contentInput.excerpt,
                  voteupCount: contentInput.voteupCount,
                  favoriteCount: Number(contentInput.favoriteCount ?? 0) || 0,
                  visitCount: contentInput.visitCount,
                  commentCount: contentInput.commentCount,
                  explicitCommentCount: finalExplicitCommentCount,
                  authorName: contentInput.author?.name,
                  authorUrlToken: contentInput.author?.urlToken,
                  authorAvatar: contentInput.author?.avatarUrl,
                  authorHeadline: contentInput.author?.headline,
                  isCollapsed: item.is_collapsed,
                  collapseReason: statusTags.collapseReason,
                  commentStatus: statusTags.commentStatus,
                  commentStatusText: statusTags.commentStatusText,
                  isLabeled: item.is_labeled
                },
                { checkVoteupDelta: true, checkVisitDelta: true }
              );
            }

            if (!diff.needsUpload && existing) {
              ctx.stats.skippedUnchanged++;
              if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
                ctx.runPreExistingMap.set(pk, existing);
              }
              ctx.runSeenContentPks.add(pk);
              let syncedComments = false;
              if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
                syncedComments = await syncCommentsIfNeeded(
                  ctx.commentCtx,
                  "answer",
                  itemIdStr,
                  contentInput.commentCount,
                  finalExplicitCommentCount,
                  existing,
                  ctx.cfg.commentsFollowing,
                  ctx.isFast,
                  checkRes.commentOffloadActive
                );
              }
              if (!syncedComments) {
                unchanged++;
                if (unchanged >= plan.earlyStop) {
                  aIsEnd = true;
                  break;
                }
              } else {
                unchanged = 0;
              }
              continue;
            }

            try {
              const trueCommentCount = trueStatsFilled ? undefined : await fillTrueAnswerStats(contentInput, itemIdStr);
              if (trueCommentCount !== undefined) finalExplicitCommentCount = trueCommentCount;
              await ctx.worker.sendContent(contentInput);
              if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
                ctx.runPreExistingMap.set(pk, existing);
              }
              ctx.runSeenContentPks.add(pk);
              ctx.runChangedContentPks?.add(pk);
              unchanged = 0;
              if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
                await syncCommentsIfNeeded(
                  ctx.commentCtx,
                  "answer",
                  itemIdStr,
                  contentInput.commentCount,
                  finalExplicitCommentCount,
                  existing,
                  ctx.cfg.commentsFollowing,
                  ctx.isFast,
                  checkRes.commentOffloadActive
                );
              }
            } catch (err: unknown) {
              pageFailed = true;
              completedAllPlans = false;
              console.error(`❌ 保存关注答主回答失败 (${pk}): ${ctx.sanitizeError(err)}`);
              if (ctx.stats.circuitBroken) break;
            }
          }

          if (pageFailed || ctx.stats.circuitBroken || ctx.stats.riskExhausted) {
            completedAllPlans = false;
            break;
          }

          if (!aIsEnd) aIsEnd = Boolean(aJson.paging?.is_end);
          const nextFromApi = resolveZhihuApiUrl(aJson.paging?.next);
          let nextOffset = aOffset + batchLimit;
          if (nextFromApi) {
            try {
              const o = new URL(nextFromApi).searchParams.get("offset");
              if (o !== null && Number.isFinite(Number(o)) && Number(o) > aOffset) nextOffset = Number(o);
            } catch { /* ignore */ }
          }
          aOffset = nextOffset;
          if (plan.trackResume && !aIsEnd) {
            pendingResumeOffset = aOffset;
            pagesSinceProgressReport++;
            if (pagesSinceProgressReport >= 5) {
              pagesSinceProgressReport = 0;
              await ctx.worker.reportFollowedUserProgress(u.urlToken, pendingResumeOffset, false);
              pendingResumeOffset = null;
            }
          }
          if (!aIsEnd) await jitterSleep(800, 1500);
        }

        if (plan.trackResume && pendingResumeOffset !== null && !aIsEnd) {
          await ctx.worker.reportFollowedUserProgress(u.urlToken, pendingResumeOffset, false);
        }
      }

      if (answerAiCandidates.length > 0 && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
        const aiKept = await evaluateFollowingCandidatesWithAI(ctx, u.name, answerAiCandidates);
        for (const cand of aiKept) {
          if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
          const pk = `answer:${cand.sourceId}`;
          const alreadySynced = ctx.runSeenContentPks.has(pk);
          if (alreadySynced && isCommentModeSatisfiedThisRun(ctx.commentCtx, pk, ctx.cfg.commentsFollowing)) {
            continue;
          }
          try {
            let finalExplicit = cand.explicitCommentCount;
            if (!alreadySynced) {
              const trueCommentCount = await fillTrueAnswerStats(cand.contentInput, cand.sourceId);
              finalExplicit = trueCommentCount ?? cand.explicitCommentCount;
              await ctx.worker.sendContent(cand.contentInput);
              if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
                ctx.runPreExistingMap.set(pk, undefined);
              }
              ctx.runSeenContentPks.add(pk);
              ctx.runChangedContentPks?.add(pk);
            }
            if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
              const effectiveExisting = alreadySynced && ctx.runPreExistingMap?.has(pk)
                ? ctx.runPreExistingMap.get(pk)
                : undefined;
              const upgradeHotToFull =
                alreadySynced &&
                ctx.cfg.commentsFollowing === "full" &&
                ctx.commentCtx.runSyncedCommentLevel?.get(pk) === "hot";
              await syncCommentsIfNeeded(
                ctx.commentCtx,
                "answer",
                cand.sourceId,
                Number(cand.contentInput.commentCount ?? cand.commentCount) || 0,
                finalExplicit,
                effectiveExisting,
                ctx.cfg.commentsFollowing,
                ctx.isFast,
                lastCommentOffloadActive,
                upgradeHotToFull
              );
            }
          } catch (err: unknown) {
            completedAllPlans = false;
            console.error(`❌ 保存 AI 判定回答失败 (${pk}): ${ctx.sanitizeError(err)}`);
            if (ctx.stats.circuitBroken) break;
          }
        }
      }
    }

    // 专栏文章
    if (u.articlesCount > 0 && !userGone410 && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
      let artOffset = 0;
      let artIsEnd = false;
      let unchanged = 0;
      const maxArticles = isUserFull ? 100000 : onlyIncrementalNow ? (ctx.isFast ? 40 : 100000) : ctx.isFast ? 20 : 40;
      const artEarlyStop = ctx.isFast ? INCREMENTAL_EARLY_STOP : 999999;

      while (!artIsEnd && artOffset < maxArticles && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
        const batchLimit = Math.min(20, maxArticles - artOffset);
        let artJson: any;
        try {
          artJson = (
            await ctx.transport.getJson(
              `https://www.zhihu.com/api/v4/members/${encodeURIComponent(u.urlToken)}/articles?include=${articleIncludeStr}&limit=${batchLimit}&offset=${artOffset}`,
              { label: `[${u.name}] 文章列表` }
            )
          ).json;
        } catch (e: any) {
          if (Number(e?.status ?? 0) === 410) {
            userGone410 = true;
            break;
          }
          console.error(`❌ [${u.name}] 获取文章列表失败: ${ctx.sanitizeError(e)}`);
          completedAllPlans = false;
          break;
        }

        const rawArt: any[] = Array.isArray(artJson?.data) ? artJson.data : [];
        if (rawArt.length === 0) {
          if (!artJson.paging) completedAllPlans = false;
          break;
        }

        const batchItems = rawArt.filter(item => {
          if (!item?.id) return false;
          const id = String(item.id);
          if (seenArticleIds.has(id)) return false;
          seenArticleIds.add(id);
          return true;
        });

        let checkRes: Awaited<ReturnType<WorkerClient["checkExisting"]>>;
        try {
          checkRes = await ctx.worker.checkExisting(batchItems.map(item => `article:${item.id}`));
        } catch (e: unknown) {
          if (!ctx.stats.circuitBroken) ctx.stats.failed++;
          completedAllPlans = false;
          console.error(`❌ [${u.name}] 文章批量预检失败: ${ctx.sanitizeError(e)}`);
          break;
        }
        if (checkRes.commentOffloadActive !== undefined) {
          lastCommentOffloadActive = checkRes.commentOffloadActive;
        }

        let pageFailed = false;
        for (const item of batchItems) {
          if (ctx.stats.riskExhausted || ctx.stats.circuitBroken) break;
          const articleIdStr = String(item.id);
          const pk = `article:${articleIdStr}`;
          ctx.stats.checked++;

          const existing = checkRes.existing[pk];
          const cleanedHtml = cleanHtml(item.content);
          const evalRes = isUserFull ? null : evaluateForAutoBackup(item, cleanedHtml, ctx.cfg.followingSensitivity);
          const articleExplicitCommentCount = explicitCommentCount(item.comment_count);
          const voteupCount = Number(item.voteup_count ?? item.reaction?.statistics?.like_count ?? 0) || 0;
          const statusTags = extractContentStatusTags(item);

          const contentInput: Record<string, any> = {
            sourceType: "article" as const,
            sourceId: articleIdStr,
            title: item.title || "未知文章",
            sourceUrl: `https://zhuanlan.zhihu.com/p/${articleIdStr}`,
            author: {
              name: item.author?.name || u.name,
              urlToken: item.author?.url_token || u.urlToken,
              avatarUrl: item.author?.avatar_url || u.avatarUrl,
              headline: item.author?.headline || u.headline
            },
            contentHtml: cleanedHtml,
            contentMd: "",
            excerpt: item.excerpt || "",
            voteupCount,
            commentCount: articleExplicitCommentCount ?? 0,
            favoriteCount: item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0,
            visitCount: item.visit_count ?? 0,
            isCollapsed: typeof item.is_collapsed === "boolean" ? item.is_collapsed : undefined,
            ...statusTags,
            isLabeled: typeof item.is_labeled === "boolean" ? item.is_labeled : undefined,
            createdTime: toIsoOrNull(item.created || item.created_time),
            updatedTime: toIsoOrNull(item.updated || item.updated_time)
          };

          if (evalRes && !evalRes.shouldBackup) {
            const plainTextLen = cleanedHtml.replace(/<[^>]+>/g, "").trim().length;
            const isAiCandidate = voteupCount >= 100 || plainTextLen >= 600 || evalRes.riskScore >= 18;
            if (
              isAiCandidate &&
              !existing &&
              (articleAiCandidates.length < MAX_AI_CANDIDATES_PER_USER ||
                evalRes.riskScore >= followingRiskThreshold(ctx.cfg.followingSensitivity))
            ) {
              articleAiCandidates.push({
                sourceType: "article",
                sourceId: articleIdStr,
                title: contentInput.title,
                questionTitle: "",
                excerpt: item.excerpt || "",
                voteupCount,
                commentCount: articleExplicitCommentCount ?? 0,
                explicitCommentCount: articleExplicitCommentCount,
                favoriteCount: Number(item.favorite_count ?? item.reaction?.statistics?.favorites) || 0,
                isCollapsed: Boolean(item.is_collapsed),
                isLabeled: Boolean(item.is_labeled) || Boolean(item.label_info),
                riskScore: evalRes.riskScore,
                riskTags: evalRes.reason ? evalRes.reason.split("+").filter(Boolean) : [],
                contentInput
              });
            }
            continue;
          }

          if (ctx.runSeenContentPks.has(pk)) {
            let syncedComments = false;
            if (
              ctx.cfg.commentsFollowing !== "none" &&
              !isCommentModeSatisfiedThisRun(ctx.commentCtx, pk, ctx.cfg.commentsFollowing) &&
              !ctx.stats.circuitBroken &&
              !ctx.stats.riskExhausted
            ) {
              const preExisting = ctx.runPreExistingMap?.has(pk)
                ? ctx.runPreExistingMap.get(pk)
                : existing;
              const effectiveExisting =
                preExisting && existing
                  ? {
                      ...preExisting,
                      commentStatus: existing.commentStatus,
                      commentStatusText: existing.commentStatusText
                    }
                  : preExisting;
              const upgradeHotToFull =
                ctx.cfg.commentsFollowing === "full" &&
                ctx.commentCtx.runSyncedCommentLevel?.get(pk) === "hot";
              syncedComments = await syncCommentsIfNeeded(
                ctx.commentCtx,
                "article",
                articleIdStr,
                contentInput.commentCount,
                articleExplicitCommentCount,
                effectiveExisting,
                ctx.cfg.commentsFollowing,
                ctx.isFast,
                checkRes.commentOffloadActive,
                upgradeHotToFull
              );
            }
            if (syncedComments || !existing || ctx.runChangedContentPks?.has(pk)) {
              unchanged = 0;
            } else {
              unchanged++;
              ctx.stats.skippedUnchanged++;
              if (unchanged >= artEarlyStop) {
                artIsEnd = true;
                break;
              }
            }
            continue;
          }

          const diff = await inspectContentDiff(
            existing,
            {
              title: contentInput.title,
              contentHtml: cleanedHtml,
              excerpt: contentInput.excerpt,
              voteupCount,
              favoriteCount: Number(contentInput.favoriteCount ?? 0) || 0,
              commentCount: contentInput.commentCount,
              explicitCommentCount: articleExplicitCommentCount,
              authorName: contentInput.author?.name,
              authorUrlToken: contentInput.author?.urlToken,
              authorAvatar: contentInput.author?.avatarUrl,
              authorHeadline: contentInput.author?.headline,
              isCollapsed: contentInput.isCollapsed,
              collapseReason: statusTags.collapseReason,
              commentStatus: statusTags.commentStatus,
              commentStatusText: statusTags.commentStatusText,
              isLabeled: contentInput.isLabeled
            },
            { checkVoteupDelta: true }
          );

          if (!diff.needsUpload && existing) {
            ctx.stats.skippedUnchanged++;
            if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
              ctx.runPreExistingMap.set(pk, existing);
            }
            ctx.runSeenContentPks.add(pk);
            let syncedComments = false;
            if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
              syncedComments = await syncCommentsIfNeeded(
                ctx.commentCtx,
                "article",
                articleIdStr,
                contentInput.commentCount,
                articleExplicitCommentCount,
                existing,
                ctx.cfg.commentsFollowing,
                ctx.isFast,
                checkRes.commentOffloadActive
              );
            }
            if (!syncedComments) {
              unchanged++;
              if (unchanged >= artEarlyStop) {
                artIsEnd = true;
                break;
              }
            } else {
              unchanged = 0;
            }
            continue;
          }

          try {
            await ctx.worker.sendContent(contentInput);
            if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
              ctx.runPreExistingMap.set(pk, existing);
            }
            ctx.runSeenContentPks.add(pk);
            ctx.runChangedContentPks?.add(pk);
            unchanged = 0;
            if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
              await syncCommentsIfNeeded(
                ctx.commentCtx,
                "article",
                articleIdStr,
                contentInput.commentCount,
                articleExplicitCommentCount,
                existing,
                ctx.cfg.commentsFollowing,
                ctx.isFast,
                checkRes.commentOffloadActive
              );
            }
          } catch (err: unknown) {
            pageFailed = true;
            completedAllPlans = false;
            console.error(`❌ 保存关注答主文章失败 (${pk}): ${ctx.sanitizeError(err)}`);
            if (ctx.stats.circuitBroken) break;
          }
        }

        if (pageFailed || ctx.stats.circuitBroken || ctx.stats.riskExhausted) {
          completedAllPlans = false;
          break;
        }
        if (!artIsEnd) artIsEnd = Boolean(artJson.paging?.is_end);
        artOffset += rawArt.length || batchLimit;
        if (!artIsEnd) await jitterSleep(800, 1500);
      }

      if (articleAiCandidates.length > 0 && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
        const aiKept = await evaluateFollowingCandidatesWithAI(ctx, u.name, articleAiCandidates);
        for (const cand of aiKept) {
          if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
          const pk = `article:${cand.sourceId}`;
          const alreadySynced = ctx.runSeenContentPks.has(pk);
          if (alreadySynced && isCommentModeSatisfiedThisRun(ctx.commentCtx, pk, ctx.cfg.commentsFollowing)) {
            continue;
          }
          try {
            if (!alreadySynced) {
              await ctx.worker.sendContent(cand.contentInput);
              if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
                ctx.runPreExistingMap.set(pk, undefined);
              }
              ctx.runSeenContentPks.add(pk);
              ctx.runChangedContentPks?.add(pk);
            }
            if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
              const effectiveExisting = alreadySynced && ctx.runPreExistingMap?.has(pk)
                ? ctx.runPreExistingMap.get(pk)
                : undefined;
              const upgradeHotToFull =
                alreadySynced &&
                ctx.cfg.commentsFollowing === "full" &&
                ctx.commentCtx.runSyncedCommentLevel?.get(pk) === "hot";
              await syncCommentsIfNeeded(
                ctx.commentCtx,
                "article",
                cand.sourceId,
                Number(cand.contentInput.commentCount ?? cand.commentCount) || 0,
                cand.explicitCommentCount,
                effectiveExisting,
                ctx.cfg.commentsFollowing,
                ctx.isFast,
                lastCommentOffloadActive,
                upgradeHotToFull
              );
            }
          } catch (err: unknown) {
            completedAllPlans = false;
            console.error(`❌ 保存 AI 判定文章失败 (${pk}): ${ctx.sanitizeError(err)}`);
            if (ctx.stats.circuitBroken) break;
          }
        }
      }
    }

    if (
      completedAllPlans &&
      !ctx.stats.circuitBroken &&
      !ctx.stats.riskExhausted &&
      (!isHistoryDone || (newestSeenAnswerId && newestSeenAnswerId !== lastMarkAnswerId))
    ) {
      await ctx.worker.reportFollowedUserProgress(
        u.urlToken,
        onlyIncrementalNow ? prog.resumeOffset || 0 : 0,
        true,
        newestSeenAnswerId || lastMarkAnswerId || undefined
      );
    }
  }

  console.log("🎉 关注答主同步完成！");
}
