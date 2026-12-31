/**
 * 评论同步引擎（平台无关，零 Node/Playwright/Apify 依赖）。
 *
 * 两种核心模式：
 * 1. watermark（日常 --fast 增量）：拉取 Worker `sort=latest` 最新 50 条根评论 ID 水位，
 *    按知乎 `order_by=ts` 翻页，遇到连续 3 条已知最新根立即停下，只抓取新根及其楼中楼（partial=true）；
 * 2. full（首次入库 / 网页端「手动刷新评论」/ repair-comments / 非 fast 全量）：
 *    完整翻至 paging.is_end === true 并全量抓楼中楼，最后附带 allRootIds 做删除对账。
 */

import type {
  ChildComment,
  CommentSyncMode,
  CrawlerStats,
  ExistingContentSummary,
  RootCommentGroup,
  ZhihuTransport
} from "./types.js";
import type { StoredCommentState, WorkerClient } from "./worker-client.js";
import {
  jitterSleep,
  normalizeCommentImage,
  resolveZhihuApiUrl,
  toChildComment,
  toRootCommentGroup
} from "./zhihu-api.js";

const MAX_COMMENT_PAGES = 200;
const WATERMARK_CONSECUTIVE_KNOWN_STOP = 3;

export type CommentSyncLevel = "none" | "hot" | "full";
const COMMENT_LEVEL_RANK: Record<CommentSyncLevel, number> = { none: 0, hot: 1, full: 2 };

export interface CommentSyncContext {
  transport: ZhihuTransport;
  worker: WorkerClient;
  stats: CrawlerStats;
  sanitizeError: (err: unknown) => string;
  commentSyncIncomplete: Set<string>;
  commentSyncConverged: Set<string>;
  refreshedThisRun?: Set<string>;
  runSyncedCommentLevel?: Map<string, CommentSyncLevel>;
}

export function markCommentsSyncedThisRun(
  ctx: CommentSyncContext,
  pk: string,
  mode: "full" | "hot",
  outcome: "ok" | "closed" | "failed"
): void {
  if (!pk || ctx.stats.circuitBroken || outcome === "failed" || !ctx.runSyncedCommentLevel) return;
  const achieved: CommentSyncLevel = outcome === "closed" ? "full" : mode;
  const prev = ctx.runSyncedCommentLevel.get(pk) ?? "none";
  if (COMMENT_LEVEL_RANK[achieved] > COMMENT_LEVEL_RANK[prev]) {
    ctx.runSyncedCommentLevel.set(pk, achieved);
  }
}

export function isCommentModeSatisfiedThisRun(
  ctx: CommentSyncContext,
  pk: string,
  mode: CommentSyncLevel
): boolean {
  if (mode === "none") return true;
  if (ctx.commentSyncIncomplete.has(pk)) return false;
  if (!ctx.runSyncedCommentLevel) return false;
  const achieved = ctx.runSyncedCommentLevel.get(pk) ?? "none";
  return COMMENT_LEVEL_RANK[achieved] >= COMMENT_LEVEL_RANK[mode];
}

export type CommentSyncPlan =
  | { action: "skip" }
  | { action: "hot" }
  | { action: "full" }
  | { action: "watermark"; stored: StoredCommentState };

/**
 * 决定单篇内容本次是否需要同步评论以及采用何种策略。
 * 相比旧版「按热度拉 50 根 + 撞 10 根才停」，新版基于 sort=latest 水位：
 * - 未涨评且已有存档的旧内容：0 次知乎请求、0 次 Worker 写入；
 * - 涨评内容（--fast）：拉 sort=latest 最新 50 根水位，翻 1~2 页即停；
 * - 首次入库 / 无存档评论 / 非 fast 掉评：走 full 完整同步。
 */
export async function planCommentSync(
  ctx: CommentSyncContext,
  contentPk: string,
  incomingCount: number,
  existing: ExistingContentSummary | undefined,
  mode: CommentSyncMode,
  opts: { isFast: boolean; forceFull?: boolean; commentOffloadActive?: boolean }
): Promise<CommentSyncPlan> {
  if (mode === "none") return { action: "skip" };
  if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) return { action: "skip" };
  if (opts.forceFull) return { action: mode === "hot" ? "hot" : "full" };

  // 本轮 refresh-queue 已全量刷过的内容不再重复抓评；若随后观测到更高评论数则允许继续补抓
  if (ctx.refreshedThisRun?.has(contentPk) && existing && incomingCount <= existing.commentCount) {
    return { action: "skip" };
  }

  if (ctx.commentSyncIncomplete.has(contentPk)) {
    return { action: mode === "hot" ? "hot" : "full" };
  }
  if (ctx.commentSyncConverged.has(`${contentPk}:${incomingCount}`)) {
    return { action: "skip" };
  }

  // 全新内容
  if (!existing) {
    if (incomingCount <= 0) return { action: "skip" };
    return { action: mode === "hot" ? "hot" : "full" };
  }

  // 评论区已关闭且评论数未增长：直接跳过，避免无存档根评论时每轮死循环打知乎
  if (existing.commentStatus === "closed" && incomingCount <= existing.commentCount) {
    return { action: "skip" };
  }

  let cachedStoredState: StoredCommentState | null | undefined;
  let cachedStoredLimit = 0;
  const loadStoredState = async (limit: number) => {
    if (cachedStoredState !== undefined && cachedStoredLimit >= limit) return cachedStoredState;
    cachedStoredLimit = limit;
    cachedStoredState = await ctx.worker.fetchStoredCommentState(contentPk, { sort: "latest", limit });
    return cachedStoredState;
  };

  // 评论数归零：仅非 fast 全量模式且确实存在未清零的存活根时执行清零对账
  // （不可仅凭单调递增的 archivedCommentCount 永久反复触发）
  if (incomingCount <= 0) {
    if (!opts.isFast && mode === "full") {
      if (existing.commentCount > 0) {
        return { action: "full" };
      }
      const hasLiveMainRoots =
        typeof existing.mainRootCount === "number" ? existing.mainRootCount > 0 : existing.hasMainComments;
      if (hasLiveMainRoots) {
        return { action: "full" };
      }
      if (opts.commentOffloadActive && existing.archivedCommentCount > 0) {
        const stored = await loadStoredState(5);
        if (!stored || stored.degraded || stored.storedRoots > 0) {
          return { action: "full" };
        }
      }
    }
    return { action: "skip" };
  }

  // 评论数增加
  if (incomingCount > existing.commentCount) {
    if (mode === "hot") return { action: "hot" };
    if (!opts.isFast) return { action: "full" };
    const stored = await ctx.worker.fetchStoredCommentState(contentPk, { sort: "latest", limit: 50 });
    if (!stored || stored.degraded || stored.storedRoots === 0 || stored.hasIncompleteRoot) {
      return { action: "full" };
    }
    return { action: "watermark", stored };
  }

  // 主库存在未完成楼中楼线程（is_complete = 0）时，二次确认合并后的存活根状态；
  // 避免已软删根或外部分流切库残留的旧主库标记在 --fast 下反复触发全量抓（查询失败/降级保留重试）
  if (mode === "full" && existing.hasIncompleteMainComments) {
    const stored = await loadStoredState(5);
    if (!stored || stored.degraded || stored.hasIncompleteRoot) {
      return { action: "full" };
    }
  }

  // 评论数减少的掉评删除对账与已入库存活根多于知乎当前评论数时的补对账仅在非 fast 全量模式执行；
  // 稀疏根覆盖检查在 fast 模式同样执行，避免首次全量抓评中途中断遗留的旧根在定时 --fast 中永远无法补齐。
  // 注意：archivedCommentCount 是只增不减的高水位，绝不可直接用 incomingCount < archivedCommentCount 触发，否则掉评后会永久死循环重抓
  if (mode === "full") {
    if (
      !opts.isFast &&
      (incomingCount < existing.commentCount ||
        (!opts.commentOffloadActive &&
          typeof existing.mainRootCount === "number" &&
          existing.mainRootCount > incomingCount))
    ) {
      return { action: "full" };
    }
    if (
      !opts.commentOffloadActive &&
      incomingCount > 0 &&
      typeof existing.mainRootCount === "number" &&
      existing.mainRootCount < 50 &&
      existing.mainRootCount * 3 < incomingCount
    ) {
      const stored = await loadStoredState(50);
      if (stored && !stored.degraded) {
        if (stored.hasIncompleteRoot || stored.storedRoots === 0) {
          return { action: "full" };
        }
        let covered = 0;
        for (const rootId of stored.knownRootIds) {
          covered += 1 + (stored.knownRootChildCounts.get(rootId) ?? 0);
        }
        const noMoreRoots = stored.hasMore === false || stored.storedRoots < 50;
        if (noMoreRoots && covered < incomingCount) {
          return { action: "full" };
        }
      }
    }
  }

  // 评论数未增：主库无评论且未启用外部评论分流时探一次是否从未抓取过评论；
  // 若启用了外部评论分流且 --fast 模式已有 commentCount > 0，避免对每篇未变动内容发起外库 N+1 探测
  if (!existing.hasMainComments && !(opts.isFast && opts.commentOffloadActive && existing.commentCount > 0)) {
    const stored = await loadStoredState(5);
    if (stored && !stored.degraded && stored.storedRoots === 0) {
      return { action: mode === "hot" ? "hot" : "full" };
    }
    if (mode === "full" && stored?.hasIncompleteRoot) {
      return { action: "full" };
    }
  }

  return { action: "skip" };
}

export async function syncCommentsForContent(
  ctx: CommentSyncContext,
  sourceType: "answer" | "article" | "pin",
  sourceId: string,
  mode: CommentSyncMode,
  expectedCommentCount?: number,
  opts?: { watermarkState?: StoredCommentState; expectedDelta?: number; requireReconcile?: boolean }
): Promise<"ok" | "closed" | "failed"> {
  if (mode === "none") return "ok";
  if (sourceType !== "answer" && sourceType !== "article") return "closed";
  if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) return "failed";

  const contentPk = `${sourceType}:${sourceId}`;

  // 评论数确认清零且为 full 模式：直接空 roots 全量对账，不额外请求知乎
  if (mode === "full" && !opts?.watermarkState && expectedCommentCount === 0) {
    try {
      const res = await ctx.worker.postCommentsByRoot(contentPk, [], { partial: false, allRootIds: [] });
      if (!res.aborted) {
        ctx.commentSyncIncomplete.delete(contentPk);
        ctx.commentSyncConverged.add(`${contentPk}:0`);
        markCommentsSyncedThisRun(ctx, contentPk, mode, "ok");
        console.log(`🧹 评论已清零，完成删除对账 (${contentPk})`);
        return "ok";
      }
      ctx.commentSyncIncomplete.add(contentPk);
      return "failed";
    } catch (e: unknown) {
      ctx.commentSyncIncomplete.add(contentPk);
      console.warn(`⚠️ 评论清零对账失败 (${contentPk}): ${ctx.sanitizeError(e)}`);
      return "failed";
    }
  }

  const watermark = mode === "full" ? opts?.watermarkState : undefined;
  const isWatermarkIncremental = Boolean(watermark && watermark.knownRootIds.size > 0);
  const knownRootIds = watermark?.knownRootIds ?? new Set<string>();
  const knownRootChildCounts = watermark?.knownRootChildCounts ?? new Map<string, number>();
  const knownRootInfoById = watermark?.knownRootInfoById;

  const isArticle = sourceType === "article";
  const buildUrl = (offset: number, orderByOverride?: "ts" | "score") => {
    const orderBy = orderByOverride ?? (mode === "full" ? "ts" : "score");
    return isArticle
      ? `https://www.zhihu.com/api/v4/comment_v5/articles/${sourceId}/root_comment?order_by=${orderBy}&limit=20&offset=${offset === 0 ? "" : offset}`
      : `https://www.zhihu.com/api/v4/comment_v5/answers/${sourceId}/root_comment?order_by=${orderBy}&limit=20&offset=${offset === 0 ? "" : offset}`;
  };

  let cIncomplete = false;
  let cFailed = false;
  let cClosed = false;
  let cIsEnd = false;
  let fellBackToScore = false;
  let childPageLimited = false;
  let pagesFetched = 0;
  let watermarkStoppedEarly = false;

  try {
    let cOffset = 0;
    let currentOrderBy: "ts" | "score" = mode === "full" ? "ts" : "score";
    let nextUrl = buildUrl(cOffset, currentOrderBy);
    // 增量水位模式给安全上限 30 页（300 条最新根评论），防止水位全部被删时无界翻页
    let maxPages = mode === "full" ? (isWatermarkIncremental ? 30 : MAX_COMMENT_PAGES) : 1;
    let consecutiveKnownRoots = 0;
    let explainedDelta = 0;
    const expectedDelta = Math.max(0, Number(opts?.expectedDelta) || 0);
    const relaxedKnownStop = Math.min(Math.max(10, knownRootIds.size), 60);
    let detectedCommentStatus: "open" | "closed" | undefined;
    let detectedCommentStatusText: string | undefined;
    let statusSubmitted = false;
    const seenRootIds = new Set<string>();
    const allRootIds: string[] = [];
    let rootsBuffer: RootCommentGroup[] = [];

    const flushRoots = async (isLast: boolean) => {
      if (rootsBuffer.length === 0) return;
      const batch = isLast ? rootsBuffer : rootsBuffer.splice(0, 20);
      if (isLast) rootsBuffer = [];
      const canReconcile = isLast && mode === "full" && !isWatermarkIncremental && !cIncomplete && !fellBackToScore;
      const includeStatus = isLast && Boolean(detectedCommentStatus);
      const res = await ctx.worker.postCommentsByRoot(contentPk, batch, {
        ...(canReconcile ? { partial: false, allRootIds } : { partial: true }),
        ...(includeStatus
          ? { commentStatus: detectedCommentStatus, commentStatusText: detectedCommentStatusText }
          : {})
      });
      if (res.aborted || (res.r2PutFailures ?? 0) > 0) {
        cIncomplete = true;
        cFailed = true;
      } else if (includeStatus) {
        statusSubmitted = true;
      }
    };

    while (!cIsEnd && pagesFetched < maxPages && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
      let cJson: any;
      const canFallbackScore = mode === "full" && pagesFetched === 0 && currentOrderBy === "ts";
      try {
        const res = await ctx.transport.getJson(nextUrl, {
          label: `${sourceType} ${sourceId} 评论`,
          ...(isArticle ? { allow404: true } : {}),
          ...(canFallbackScore ? { allowEmptyPage: true } : {})
        });
        cJson = res.json;
        if (
          canFallbackScore &&
          Array.isArray(cJson?.data) &&
          cJson.data.length === 0 &&
          cJson.paging?.is_end !== true
        ) {
          console.log(`ℹ️ ${sourceType} ${sourceId} order_by=ts 首页空页（is_end=false），回退改用 order_by=score`);
          await jitterSleep(400, 750);
          fellBackToScore = true;
          currentOrderBy = "score";
          // score 排序下新 0 赞评论位于尾部，放宽页数上限确保能翻到 is_end 不漏新评
          maxPages = MAX_COMMENT_PAGES;
          nextUrl = buildUrl(0, "score");
          cJson = (
            await ctx.transport.getJson(nextUrl, {
              label: `${sourceType} ${sourceId} 评论(score)`,
              ...(isArticle ? { allow404: true } : {})
            })
          ).json;
        }
      } catch (e: unknown) {
        const errMsg = ctx.sanitizeError(e);
        if (/已关闭评论/.test(errMsg)) {
          if (pagesFetched > 0) cIncomplete = true;
          cClosed = true;
          detectedCommentStatus = "closed";
          const prefixMatch = /已关闭评论\s*\((?:[^()]|\([^()]*\))*\):\s*(.+)$/.exec(errMsg);
          const rawReason = (prefixMatch?.[1] || "").trim();
          let cleanReason = rawReason;
          if (/^HTTP\s+\d{3}\b/i.test(rawReason)) {
            const msgMatch = /"message"\s*:\s*("(?:\\.|[^"\\])*")/.exec(rawReason);
            let parsedMsg = "";
            if (msgMatch?.[1]) {
              try {
                parsedMsg = String(JSON.parse(msgMatch[1]) || "").trim();
              } catch {
                parsedMsg = "";
              }
            }
            cleanReason = parsedMsg || "评论区已关闭";
          }
          detectedCommentStatusText = (cleanReason || "评论区已关闭").slice(0, 120);
          console.log(`ℹ️ 评论区已关闭，跳过 (${sourceType}:${sourceId})`);
          if (pagesFetched === 0) {
            try {
              const statusRes = await ctx.worker.postCommentsByRoot(contentPk, [], {
                partial: true,
                commentStatus: "closed",
                commentStatusText: detectedCommentStatusText
              });
              if (statusRes.aborted) {
                cIncomplete = true;
                cFailed = true;
              } else {
                statusSubmitted = true;
              }
            } catch (statusErr: unknown) {
              cIncomplete = true;
              cFailed = true;
              console.warn(`⚠️ ${sourceType} ${sourceId} 闭评状态回写失败: ${ctx.sanitizeError(statusErr)}`);
            }
          }
          break;
        }
        console.warn(`⚠️ 抓取评论中断 (${sourceType}:${sourceId}): ${errMsg}`);
        cIncomplete = true;
        cFailed = true;
        break;
      }

      if (!Array.isArray(cJson?.data)) {
        console.warn(`⚠️ 抓取评论响应缺少 data 数组 (${sourceType}:${sourceId})，本轮标记失败`);
        cIncomplete = true;
        cFailed = true;
        break;
      }

      if (pagesFetched === 0 && cJson.comment_status && typeof cJson.comment_status === "object") {
        if (cJson.comment_status.type === 1) {
          detectedCommentStatus = "closed";
          detectedCommentStatusText = String(cJson.comment_status.text || "评论区已关闭").trim();
        } else if (cJson.comment_status.type === 0) {
          detectedCommentStatus = "open";
          detectedCommentStatusText = "";
        }
      }

      const pageData: any[] = cJson.data;
      if (pageData.length === 0) {
        const emptyIsEnd = cJson.paging?.is_end === true;
        if (pagesFetched === 0 && emptyIsEnd && !fellBackToScore && mode === "full" && !isWatermarkIncremental) {
          let confirmedEmpty = expectedCommentCount === 0;
          if (!confirmedEmpty) {
            try {
              await jitterSleep(300, 600);
              const confirmJson = (
                await ctx.transport.getJson(buildUrl(0, "ts"), {
                  label: `${sourceType} ${sourceId} 根评论空页二次确认`,
                  ...(isArticle ? { allow404: true } : {}),
                  allowEmptyPage: true
                })
              ).json;
              confirmedEmpty =
                Array.isArray(confirmJson?.data) &&
                confirmJson.data.length === 0 &&
                confirmJson.paging?.is_end === true;
            } catch (confirmErr: unknown) {
              console.warn(`⚠️ ${sourceType} ${sourceId} 空页二次确认失败: ${ctx.sanitizeError(confirmErr)}`);
              confirmedEmpty = false;
            }
          }
          if (!confirmedEmpty) {
            console.warn(`⚠️ ${sourceType} ${sourceId} 空页二次确认未通过，保留既有历史`);
            cIncomplete = true;
            cFailed = true;
            break;
          }
          try {
            const res = await ctx.worker.postCommentsByRoot(contentPk, [], {
              partial: false,
              allRootIds: [],
              ...(detectedCommentStatus
                ? { commentStatus: detectedCommentStatus, commentStatusText: detectedCommentStatusText }
                : {})
            });
            if (res.aborted || (res.r2PutFailures ?? 0) > 0) {
              cIncomplete = true;
              cFailed = true;
            } else if (detectedCommentStatus) {
              statusSubmitted = true;
            }
          } catch (e: unknown) {
            cIncomplete = true;
            cFailed = true;
            console.warn(`⚠️ ${sourceType} ${sourceId} 空页清零对账失败: ${ctx.sanitizeError(e)}`);
          }
        } else if (!emptyIsEnd || fellBackToScore) {
          cIncomplete = true;
          if (!emptyIsEnd) cFailed = true;
        }
        cIsEnd = emptyIsEnd;
        break;
      }

      for (const c of pageData) {
        if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
        const rootId = String(c.id);
        if (seenRootIds.has(rootId)) continue;
        seenRootIds.add(rootId);
        allRootIds.push(rootId);

        const isKnownRoot = knownRootIds.has(rootId);
        const knownChildCount = knownRootChildCounts.get(rootId) ?? 0;
        const knownInfo = knownRootInfoById?.get(rootId);
        const childCount = Number(c.child_comment_count) || 0;
        const isPinnedRoot = c.top === true || c.top === 1;
        let rootFieldsChanged = false;
        if (isKnownRoot && knownInfo) {
          const incomingContent = normalizeCommentImage(c.content, c).content;
          if (knownInfo.contentMd !== null && incomingContent !== knownInfo.contentMd) {
            rootFieldsChanged = true;
          } else if (typeof c.collapsed === "boolean" && c.collapsed !== knownInfo.isCollapsed) {
            rootFieldsChanged = true;
          } else if (typeof c.reviewing === "boolean" && c.reviewing !== knownInfo.isReviewing) {
            rootFieldsChanged = true;
          } else if (c.is_delete === true) {
            rootFieldsChanged = true;
          }
        }
        const effectiveKnownChildCount = knownInfo ? knownInfo.childCount : knownChildCount;
        if (!isKnownRoot) {
          explainedDelta += 1 + childCount;
        } else {
          explainedDelta += Math.max(0, childCount - effectiveKnownChildCount);
        }
        const isSettledKnownRoot =
          isKnownRoot &&
          !rootFieldsChanged &&
          childCount <= effectiveKnownChildCount &&
          (!knownInfo || (childCount === 0 ? !knownInfo.needsRetry : knownInfo.complete));

        if (isWatermarkIncremental && currentOrderBy === "ts") {
          if (isSettledKnownRoot) {
            // 置顶评论会排在 order_by=ts 头部，绝不能计入连续已知根计数，否则会提前截断真正的新评论
            if (!isPinnedRoot) {
              consecutiveKnownRoots++;
              const deltaExplained = expectedDelta === 0 || explainedDelta >= expectedDelta;
              const stopThreshold = deltaExplained ? WATERMARK_CONSECUTIVE_KNOWN_STOP : relaxedKnownStop;
              if (consecutiveKnownRoots >= stopThreshold) {
                watermarkStoppedEarly = true;
                break;
              }
            }
            continue;
          } else if (!isPinnedRoot) {
            consecutiveKnownRoots = 0;
          }
        }

        const children: ChildComment[] = [];
        const seenChildIds = new Set<string>();
        const pushChild = (child: any) => {
          const childId = String(child.id);
          if (seenChildIds.has(childId)) return;
          seenChildIds.add(childId);
          children.push(toChildComment(child, rootId));
        };
        if (Array.isArray(c.child_comments)) {
          for (const child of c.child_comments) pushChild(child);
        }

        let childrenComplete = childCount === 0 || (mode === "full" && children.length >= childCount);
        let childrenClosed = false;
        if (mode === "full" && childCount > children.length) {
          const buildChildUrl = (offset: number) =>
            `https://www.zhihu.com/api/v4/comment_v5/comment/${c.id}/child_comment?order_by=ts&limit=20&offset=${offset === 0 ? "" : offset}`;
          let chOffset = 0;
          let chIsEnd = false;
          let chClosed = false;
          let childFailed = false;
          let chPages = 0;
          let chNextUrl = buildChildUrl(chOffset);

          while (!chIsEnd && chPages < MAX_COMMENT_PAGES && !ctx.stats.riskExhausted && !ctx.stats.circuitBroken) {
            let chJson: any;
            try {
              chJson = (
                await ctx.transport.getJson(chNextUrl, {
                  label: `${sourceType} ${sourceId} 楼中楼 ${c.id}`,
                  ...(isArticle ? { allow404: true } : {})
                })
              ).json;
            } catch (e: unknown) {
              const errMsg = ctx.sanitizeError(e);
              if (/已关闭评论/.test(errMsg)) {
                console.log(`ℹ️ 评论 ${c.id} 楼中楼已关闭，跳过 (${errMsg})`);
                chClosed = true;
                break;
              }
              console.warn(`⚠️ 楼中楼抓取中断 (${sourceType}:${sourceId} 评论 ${c.id}): ${errMsg}`);
              childFailed = true;
              cIncomplete = true;
              cFailed = true;
              break;
            }

            const chData: any[] = Array.isArray(chJson.data) ? chJson.data : [];
            if (chData.length === 0) {
              chIsEnd = chJson.paging?.is_end === true;
              if (!chIsEnd) {
                cIncomplete = true;
                childFailed = true;
                cFailed = true;
              }
              break;
            }
            chPages++;
            for (const child of chData) pushChild(child);
            chIsEnd = chJson.paging?.is_end === true;
            if (!chIsEnd) {
              const resolvedNext = resolveZhihuApiUrl(chJson.paging?.next);
              if (resolvedNext && resolvedNext !== chNextUrl) {
                chNextUrl = resolvedNext;
              } else {
                chOffset += 20;
                chNextUrl = buildChildUrl(chOffset);
              }
              await jitterSleep(800, 1400);
            }
          }

          if (chPages > 0 && chIsEnd && !ctx.stats.riskExhausted && !ctx.stats.circuitBroken) {
            await jitterSleep(550, 950);
          }
          if (!chIsEnd && !chClosed && chPages >= MAX_COMMENT_PAGES) {
            cIncomplete = true;
            childPageLimited = true;
            console.warn(`⚠️ 评论 ${c.id} 楼中楼达到 ${MAX_COMMENT_PAGES} 页上限，本轮标记 partial`);
          }
          if (!chIsEnd && (ctx.stats.riskExhausted || ctx.stats.circuitBroken)) {
            childFailed = true;
          }
          childrenComplete = !chClosed && !childFailed && chIsEnd;
          childrenClosed = chClosed;
          if (childFailed) cFailed = true;
        }

        rootsBuffer.push(toRootCommentGroup(c, children, childrenComplete, childrenClosed));
        // 严格大于 20 时再切片刷出前 20 条，保留尾部交由 flushRoots(true) 一并附带 commentStatus / 全量对账
        if (rootsBuffer.length > 20) await flushRoots(false);
      }

      if (watermarkStoppedEarly) {
        cIsEnd = true;
        break;
      }

      if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) {
        cIncomplete = true;
        cFailed = true;
        break;
      }

      cIsEnd = Boolean(cJson.paging?.is_end);
      pagesFetched++;
      if (!cIsEnd) {
        const resolvedNext = resolveZhihuApiUrl(cJson.paging?.next);
        if (resolvedNext && resolvedNext !== nextUrl) {
          nextUrl = resolvedNext;
        } else {
          console.warn(`⚠️ ${sourceType} ${sourceId} 评论游标链断裂（paging.next 缺失/重复），本轮标记 partial`);
          cIncomplete = true;
          break;
        }
      }
      if (!cIsEnd && pagesFetched < maxPages) {
        await jitterSleep(1100, 2000);
      }
    }

    if (!cIsEnd && !isWatermarkIncremental) cIncomplete = true;
    if (mode === "full" && !isWatermarkIncremental && !cIsEnd && pagesFetched >= maxPages) {
      console.warn(`⚠️ ${sourceType} ${sourceId} 评论达到 ${maxPages} 页上限，本轮标记 partial`);
    }

    if (rootsBuffer.length > 0) {
      await flushRoots(true);
    } else if (mode === "full" && !isWatermarkIncremental && !cIncomplete && !fellBackToScore && allRootIds.length > 0) {
      const res = await ctx.worker.postCommentsByRoot(contentPk, [], {
        partial: false,
        allRootIds,
        ...(detectedCommentStatus
          ? { commentStatus: detectedCommentStatus, commentStatusText: detectedCommentStatusText }
          : {})
      });
      if (res.aborted || (res.r2PutFailures ?? 0) > 0) {
        cIncomplete = true;
        cFailed = true;
      } else if (detectedCommentStatus) {
        statusSubmitted = true;
      }
    } else if (detectedCommentStatus && !statusSubmitted && !cFailed && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
      const res = await ctx.worker.postCommentsByRoot(contentPk, [], {
        partial: true,
        commentStatus: detectedCommentStatus,
        commentStatusText: detectedCommentStatusText
      });
      if (res.aborted) {
        cIncomplete = true;
        cFailed = true;
      } else {
        statusSubmitted = true;
      }
    }
  } catch (e: unknown) {
    console.warn(`⚠️ 抓取评论跳过 (${sourceType}:${sourceId}): ${ctx.sanitizeError(e)}`);
    cFailed = true;
  }

  if (cFailed) {
    ctx.commentSyncIncomplete.add(contentPk);
    return "failed";
  }
  if (cClosed && pagesFetched === 0) {
    ctx.commentSyncIncomplete.delete(contentPk);
    if (typeof expectedCommentCount === "number") {
      ctx.commentSyncConverged.add(`${contentPk}:${expectedCommentCount}`);
    }
    markCommentsSyncedThisRun(ctx, contentPk, mode, "closed");
    return "closed";
  }
  if (isWatermarkIncremental) {
    // 水位模式撞 30 页上限未到达水位、或楼中楼超页上限、或中途降级不完整时绝不标记收敛；
    // 若因 order_by=ts 首页空页回退到 order_by=score 且 score 完整跑完（cIsEnd && !cIncomplete && !childPageLimited），视为本轮成功
    if (cIncomplete || childPageLimited || !cIsEnd) {
      ctx.commentSyncIncomplete.add(contentPk);
      return "failed";
    }
    ctx.commentSyncIncomplete.delete(contentPk);
    if (cIsEnd && !watermarkStoppedEarly && !fellBackToScore && typeof expectedCommentCount === "number") {
      ctx.commentSyncConverged.add(`${contentPk}:${expectedCommentCount}`);
    }
    markCommentsSyncedThisRun(ctx, contentPk, mode, "ok");
    return "ok";
  }
  if (mode === "full" && (cIncomplete || (fellBackToScore && opts?.requireReconcile))) {
    ctx.commentSyncIncomplete.add(contentPk);
    return "failed";
  }
  if (!cIncomplete) {
    ctx.commentSyncIncomplete.delete(contentPk);
    if (mode === "full" && !fellBackToScore && typeof expectedCommentCount === "number") {
      ctx.commentSyncConverged.add(`${contentPk}:${expectedCommentCount}`);
    }
  }
  markCommentsSyncedThisRun(ctx, contentPk, mode, "ok");
  return "ok";
}

/** 便捷包装：执行 planCommentSync → syncCommentsForContent */
export async function syncCommentsIfNeeded(
  ctx: CommentSyncContext,
  sourceType: "answer" | "article" | "pin",
  sourceId: string,
  incomingCount: number,
  explicitCount: number | undefined,
  existing: ExistingContentSummary | undefined,
  mode: CommentSyncMode,
  isFast: boolean,
  commentOffloadActive?: boolean,
  forceFull?: boolean
): Promise<boolean> {
  const pk = `${sourceType}:${sourceId}`;
  const plan = await planCommentSync(ctx, pk, incomingCount, existing, mode, {
    isFast,
    commentOffloadActive,
    forceFull
  });
  if (plan.action === "skip") return false;
  if (plan.action === "watermark") {
    await syncCommentsForContent(ctx, sourceType, sourceId, "full", explicitCount, {
      watermarkState: plan.stored,
      expectedDelta: existing ? Math.max(0, incomingCount - existing.commentCount) : 0
    });
    return true;
  }
  await syncCommentsForContent(ctx, sourceType, sourceId, plan.action, explicitCount);
  return true;
}
