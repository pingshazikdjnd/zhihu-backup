/**
 * 平台无关的爬虫总控编排引擎（零 Node/Playwright/Apify 依赖）。
 * 未来浏览器扩展只需注入自己的 ZhihuTransport（如基于扩展 fetch）与 WorkerClient，即可直接复用全部同步策略。
 */

import type { CommentSyncContext, CommentSyncLevel } from "./comments.js";
import { runMyAnswersScraper, runMyArticlesScraper } from "./scrapers/answers.js";
import { runCollectionsScraper } from "./scrapers/collections.js";
import { runFollowingScraper } from "./scrapers/following.js";
import { runCommentRepairScraper, runRefreshQueueScraper } from "./scrapers/refresh-queue.js";
import { runUpvotesScraper } from "./scrapers/upvotes.js";
import type {
  CachedFollowedUser,
  CrawlerStats,
  ExistingContentSummary,
  InputSchema,
  NormalizedSyncConfig,
  RepairCommentSummary,
  ZhihuTransport
} from "./types.js";
import type { WorkerClient } from "./worker-client.js";

export const KNOWN_RUN_TYPES: ReadonlySet<string> = new Set([
  "all",
  "answers",
  "articles",
  "collections",
  "upvotes",
  "following",
  "following-list",
  "repair-comments",
  "refresh-queue"
]);

export function createInitialStats(): CrawlerStats {
  return {
    saved: 0,
    checked: 0,
    skippedUnchanged: 0,
    failed: 0,
    authRejected: 0,
    riskEmpty: 0,
    zhihuRejected: 0,
    riskFailStreak: 0,
    riskExhausted: false,
    riskPaused: false,
    riskPauseMs: 0,
    consecutiveFailures: 0,
    circuitBroken: false,
    estimatedWrites: 0,
    r2ThreadWrites: 0
  };
}

export function normalizeSyncConfig(input?: InputSchema["syncConfig"]): NormalizedSyncConfig {
  return {
    commentsMyAnswers: input?.commentsMyAnswers || "full",
    commentsCollections: input?.commentsCollections || "full",
    commentsUpvotes: input?.commentsUpvotes || "hot",
    commentsFollowing: input?.commentsFollowing || "hot",
    followingSensitivity: input?.followingSensitivity || "standard",
    upvotesIncrementalDays: Number(input?.upvotesIncrementalDays) === 30 ? 30 : 0
  };
}

export interface EngineRunOptions {
  input: InputSchema;
  transport: ZhihuTransport;
  worker: WorkerClient;
  stats: CrawlerStats;
  unlimitedLocalWrites: boolean;
  sanitizeError: (err: unknown) => string;
}

export interface EngineRunResult {
  repairSummary: RepairCommentSummary | null;
}

export async function runCrawlerEngine(opts: EngineRunOptions): Promise<EngineRunResult> {
  const { input, transport, worker, stats, unlimitedLocalWrites, sanitizeError } = opts;
  const runType = String(input.runType);
  if (!KNOWN_RUN_TYPES.has(runType)) {
    throw new Error(`Unknown runType: ${runType}`);
  }

  const cfg = normalizeSyncConfig(input.syncConfig);
  const fullModeSet = new Set(Array.isArray(input.fullModeUsers) ? input.fullModeUsers : []);
  const followedProgMap =
    input.followedProgress && typeof input.followedProgress === "object" ? input.followedProgress : {};
  const runSeenContentPks = new Set<string>();
  const runPreExistingMap = new Map<string, ExistingContentSummary | undefined>();
  const runChangedContentPks = new Set<string>();
  const runSyncedCommentLevel = new Map<string, CommentSyncLevel>();
  const commentSyncIncomplete = new Set<string>();
  const commentSyncConverged = new Set<string>();
  const refreshedThisRun = new Set<string>();
  const cachedFollowedUsersRef: { users: CachedFollowedUser[] | null } = { users: null };
  const aiEvalState = { calls: 0 };

  const commentCtx: CommentSyncContext = {
    transport,
    worker,
    stats,
    sanitizeError,
    commentSyncIncomplete,
    commentSyncConverged,
    refreshedThisRun,
    runSyncedCommentLevel
  };

  const refreshQueuePks = Array.isArray(input.commentRefreshQueue) ? input.commentRefreshQueue : [];
  let repairSummary: RepairCommentSummary | null = null;

  if (runType === "repair-comments") {
    const targets = Array.isArray(input.repairTargets) ? input.repairTargets : [];
    repairSummary = await runCommentRepairScraper({ worker, stats, commentCtx, sanitizeError }, targets);
    return { repairSummary };
  }

  if (runType === "refresh-queue") {
    repairSummary = await runRefreshQueueScraper({ worker, stats, commentCtx, sanitizeError }, refreshQueuePks);
    return { repairSummary };
  }

  // 常规同步：优先消化网页端点击「刷新评论」排队的条目（保证用户手动点的刷新第一时间生效）
  if (runType === "all" && refreshQueuePks.length > 0 && !stats.circuitBroken && !stats.riskExhausted) {
    await runRefreshQueueScraper({ worker, stats, commentCtx, sanitizeError }, refreshQueuePks);
  }

  const answersCtx = {
    transport,
    worker,
    stats,
    cfg,
    zhihuUsername: input.zhihuUsername,
    isFast: input.isFast,
    runSeenContentPks,
    runPreExistingMap,
    runChangedContentPks,
    commentCtx,
    sanitizeError
  };

  const followingCtx = {
    transport,
    worker,
    stats,
    cfg,
    zhihuUsername: input.zhihuUsername,
    isFast: input.isFast,
    unlimitedLocalWrites,
    fullModeSet,
    followedProgMap,
    runSeenContentPks,
    runPreExistingMap,
    runChangedContentPks,
    commentCtx,
    cachedFollowedUsersRef,
    aiEvalState,
    sanitizeError
  };

  if (runType === "following-list") {
    await runFollowingScraper(followingCtx, true);
  } else if (runType === "following") {
    await runFollowingScraper(followingCtx, false);
  } else if (runType === "all") {
    await runFollowingScraper(followingCtx, true);
    if (!stats.circuitBroken && !stats.riskExhausted) {
      await runMyAnswersScraper(answersCtx);
      if (!stats.circuitBroken && !stats.riskExhausted) {
        await runMyArticlesScraper(answersCtx);
      }
    }
    if (!stats.circuitBroken && !stats.riskExhausted) {
      await runCollectionsScraper(answersCtx);
    }
    if (!stats.circuitBroken && !stats.riskExhausted) {
      await runUpvotesScraper({ ...answersCtx, upvotesCursor: input.upvotesCursor });
    }
    if (!stats.circuitBroken && !stats.riskExhausted) {
      await runFollowingScraper(followingCtx, false);
    }
  } else {
    if (runType === "answers" && !stats.circuitBroken && !stats.riskExhausted) {
      await runMyAnswersScraper(answersCtx);
      if (!stats.circuitBroken && !stats.riskExhausted) {
        await runMyArticlesScraper(answersCtx);
      }
    }
    if (runType === "articles" && !stats.circuitBroken && !stats.riskExhausted) {
      await runMyArticlesScraper(answersCtx);
    }
    if (runType === "collections" && !stats.circuitBroken && !stats.riskExhausted) {
      await runCollectionsScraper(answersCtx);
    }
    if (runType === "upvotes" && !stats.circuitBroken && !stats.riskExhausted) {
      await runUpvotesScraper({ ...answersCtx, upvotesCursor: input.upvotesCursor });
    }
  }

  return { repairSummary };
}
