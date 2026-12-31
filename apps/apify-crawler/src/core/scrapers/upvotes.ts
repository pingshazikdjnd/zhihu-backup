/**
 * 赞同记录同步器（平台无关）。
 *
 * 支持用户在设置页配置的 `upvotesIncrementalDays`（0 或 30）：
 * - 0 天（默认，省额度）：纯追新模式 —— 连续命中 3 条已赞同记录立即停下（若有历史断点则跳至断点续爬）；
 * - 30 天（本地无限写推荐）：追新 + 顺带复查近 30 天赞同的正文哈希/评论数变化，超出 30 天且连撞 3 条已赞同后停止；
 * - 保留 `content_need_truncated` 全文回源与断点续传游标机制。
 */

import type { CommentSyncContext } from "../comments.js";
import { isCommentModeSatisfiedThisRun, syncCommentsIfNeeded } from "../comments.js";
import type { CrawlerStats, ExistingContentSummary, NormalizedSyncConfig, ZhihuTransport } from "../types.js";
import type { WorkerClient } from "../worker-client.js";
import {
  cleanHtml,
  explicitCommentCount,
  extractContentStatusTags,
  fetchFullContentForUpvote,
  inspectContentDiff,
  isUpvotesTargetTruncated,
  jitterSleep,
  resolveAnswerQuestionMeta,
  resolveZhihuApiUrl,
  toIsoOrNull
} from "../zhihu-api.js";

export interface UpvotesScraperContext {
  transport: ZhihuTransport;
  worker: WorkerClient;
  stats: CrawlerStats;
  cfg: NormalizedSyncConfig;
  zhihuUsername: string;
  isFast: boolean;
  upvotesCursor?: string;
  runSeenContentPks: Set<string>;
  runPreExistingMap?: Map<string, ExistingContentSummary | undefined>;
  runChangedContentPks?: Set<string>;
  commentCtx: CommentSyncContext;
  sanitizeError: (err: unknown) => string;
}

const CONSECUTIVE_EXISTING_STOP = 3;

function hasReachedCursor(candidateUrl: string, savedCursor?: string): boolean {
  if (!savedCursor || !candidateUrl) return false;
  if (candidateUrl === savedCursor) return true;
  try {
    const u1 = new URL(candidateUrl);
    const u2 = new URL(savedCursor);
    const o1 = Number(u1.searchParams.get("offset"));
    const o2 = Number(u2.searchParams.get("offset"));
    if (Number.isFinite(o1) && Number.isFinite(o2) && o1 > 0 && o2 > 0) {
      return o1 <= o2;
    }
    const p1 = Number(u1.searchParams.get("page_num"));
    const p2 = Number(u2.searchParams.get("page_num"));
    if (Number.isFinite(p1) && Number.isFinite(p2) && p1 > 0 && p2 > 0 && p1 >= p2) return true;
  } catch { /* ignore */ }
  return false;
}

export async function runUpvotesScraper(ctx: UpvotesScraperContext): Promise<void> {
  const windowDays = ctx.cfg.upvotesIncrementalDays === 30 ? 30 : 0;
  console.log(
    `🚀 开始同步你的赞同记录（${ctx.isFast ? (windowDays > 0 ? `追新 + 近 ${windowDays} 天复查` : "纯追新 · 撞 3 条即停") : "全量历史模式"}）...`
  );

  const safeUpvotesCursor = resolveZhihuApiUrl(ctx.upvotesCursor);
  let nextUrl = `https://www.zhihu.com/api/v3/moments/${encodeURIComponent(ctx.zhihuUsername)}/activities?limit=20`;
  let resuming = false;
  let wantResume = false;
  let isEnd = false;
  let uploadedCount = 0;
  let skippedCount = 0;
  let consecutiveExisting = 0;
  let consecutiveFailures = 0;
  let pagesSinceCursorReport = 0;
  let pendingCursorUrl: string | null = null;
  const windowCutoffMs = windowDays > 0 ? Date.now() - windowDays * 86_400_000 : Number.POSITIVE_INFINITY;

  while (!isEnd && nextUrl && !ctx.stats.riskExhausted && !ctx.stats.circuitBroken) {
    let json: any;
    try {
      json = (await ctx.transport.getJson(nextUrl, { label: "赞同动态" })).json;
    } catch (e: any) {
      const status = Number(e?.status ?? 0);
      console.error(`❌ 获取赞同动态失败: ${ctx.sanitizeError(e)}`);
      if (resuming && (status === 400 || status === 404 || status === 410)) {
        pendingCursorUrl = null;
        pagesSinceCursorReport = 0;
        await ctx.worker.updateUpvotesCursor(null);
      }
      break;
    }

    const activities: any[] = Array.isArray(json?.data) ? json.data : [];
    if (activities.length === 0) {
      if (json.paging?.is_end) {
        pendingCursorUrl = null;
        pagesSinceCursorReport = 0;
        await ctx.worker.updateUpvotesCursor(null);
      }
      break;
    }

    // 先过滤出本页所有有效赞同项，一次批量 checkExisting(includeUpvotes: true)
    const upvoteEntries: Array<{
      item: any;
      target: any;
      sourceType: "answer" | "article";
      sourceId: string;
      pk: string;
    }> = [];

    for (const item of activities) {
      if (!item?.action_text || !item.action_text.includes("赞同")) continue;
      const target = item.target;
      if (!target || !target.id) continue;
      if (target.type !== "answer" && target.type !== "article") continue;
      const sourceType = target.type as "answer" | "article";
      const sourceId = String(target.id);
      upvoteEntries.push({ item, target, sourceType, sourceId, pk: `${sourceType}:${sourceId}` });
    }

    let checkRes: Awaited<ReturnType<WorkerClient["checkExisting"]>>;
    try {
      checkRes = await ctx.worker.checkExisting(
        upvoteEntries.map(e => e.pk),
        { includeUpvotes: true }
      );
    } catch (e: unknown) {
      if (!ctx.stats.circuitBroken) ctx.stats.failed++;
      console.error(`❌ 赞同记录批量预检失败: ${ctx.sanitizeError(e)}`);
      break;
    }
    const existingUpvotes = checkRes.upvotes || {};

    let pageFailures = 0;

    for (const entry of upvoteEntries) {
      if (ctx.stats.riskExhausted || ctx.stats.circuitBroken) break;
      const { item, target, sourceType, sourceId, pk } = entry;
      ctx.stats.checked++;

      const alreadyUpvoted = Boolean(existingUpvotes[pk]);
      const upvoteTimeSec = Number(item.created_time) || 0;
      const upvoteTimeMs = upvoteTimeSec > 0 ? upvoteTimeSec * 1000 : 0;
      const withinRecheckWindow =
        windowDays > 0 && upvoteTimeMs > 0 && upvoteTimeMs >= windowCutoffMs;

      const existing = checkRes.existing[pk];
      const cleanedTargetHtml = cleanHtml(target.content);
      const canBackfillMissingBody = Boolean(existing && existing.hasBody === false && cleanedTargetHtml);

      const applyExistingStopOrContinue = (): "break" | "continue" => {
        skippedCount++;
        ctx.stats.skippedUnchanged++;
        if (alreadyUpvoted && !resuming && !withinRecheckWindow && (ctx.isFast || Boolean(safeUpvotesCursor))) {
          consecutiveExisting++;
          if (consecutiveExisting >= CONSECUTIVE_EXISTING_STOP) {
            if (safeUpvotesCursor) {
              console.log(`🔁 赞同追新完成（连续 ${CONSECUTIVE_EXISTING_STOP} 条已入库），跳至历史断点继续补历史`);
              wantResume = true;
              consecutiveExisting = 0;
            } else {
              console.log(`🛑 连续 ${CONSECUTIVE_EXISTING_STOP} 条赞同已入库，本轮追新完成。`);
              isEnd = true;
            }
            return "break";
          }
        }
        return "continue";
      };

      // 在追新阶段（非 resuming）：已赞同且不在复查窗口内 → 累加连续命中：
      // - 有历史断点游标时（无论 fast/全量）连撞 3 条立刻跳至断点继续补旧历史；
      // - 无历史断点且 fast 模式时连撞 3 条立即停止！
      // 例外：库里已存在但正文缺失（hasBody === false）且本条自带可用正文时，放行至补全流程。
      if (
        alreadyUpvoted &&
        !canBackfillMissingBody &&
        !resuming &&
        !withinRecheckWindow &&
        (ctx.isFast || Boolean(safeUpvotesCursor))
      ) {
        if (applyExistingStopOrContinue() === "break") break;
        continue;
      }

      // 断点续爬或非复查窗口内命中已赞同且已有正文备份的旧条目：直接跳过，避免重复回源或拿截断正文覆盖全文
      if (alreadyUpvoted && existing && !canBackfillMissingBody && !withinRecheckWindow && (resuming || ctx.isFast)) {
        skippedCount++;
        ctx.stats.skippedUnchanged++;
        continue;
      }

      let title = "";
      let sourceUrl = "";
      let normalizedQuestion: { id: string; title: string } | undefined;
      if (sourceType === "answer") {
        title = target.question?.title || "未知问题";
        const resolved = resolveAnswerQuestionMeta(target.question, sourceId);
        sourceUrl = resolved.sourceUrl;
        normalizedQuestion = resolved.question;
      } else {
        title = target.title || "未知文章";
        sourceUrl = `https://zhuanlan.zhihu.com/p/${sourceId}`;
      }

      const alreadySyncedInRun = ctx.runSeenContentPks.has(pk);
      let contentHtml = cleanedTargetHtml;
      let effectiveExcerpt = target.excerpt || "";
      let voteupCount = Number(target.voteup_count || 0) || 0;
      let explicitCount = explicitCommentCount(target.comment_count);
      let commentCount = explicitCount ?? 0;
      let favoriteCount = target.favorite_count ?? target.reaction?.statistics?.favorites ?? 0;
      let visitCount = target.visit_count ?? 0;
      const statusTags = extractContentStatusTags(target);

      const wasTruncated = !alreadySyncedInRun && isUpvotesTargetTruncated(target, contentHtml);
      let truncatedUnresolved = false;
      if (wasTruncated && !ctx.stats.riskExhausted && !ctx.stats.circuitBroken) {
        const detail = await fetchFullContentForUpvote(ctx.transport, sourceType, sourceId, ctx.sanitizeError);
        if (detail) {
          contentHtml = detail.contentHtml;
          if (detail.excerpt) effectiveExcerpt = detail.excerpt;
          if (typeof detail.voteupCount === "number" && detail.voteupCount > 0) voteupCount = detail.voteupCount;
          if (typeof detail.commentCount === "number" && detail.commentCount > 0) {
            commentCount = detail.commentCount;
            explicitCount = detail.commentCount;
          } else if (explicitCount === undefined) {
            explicitCount = explicitCommentCount(detail.commentCount);
          }
          if (typeof detail.favoriteCount === "number" && detail.favoriteCount > 0) favoriteCount = detail.favoriteCount;
          if (typeof detail.visitCount === "number" && detail.visitCount > 0) visitCount = detail.visitCount;
        } else {
          truncatedUnresolved = true;
        }
      } else if (wasTruncated) {
        truncatedUnresolved = true;
      }
      // 防御兜底：若长正文被截断且详情回源失败，且库里已有完整备份，绝不用截断 HTML 覆盖原有正文
      const safeContentHtml = truncatedUnresolved && existing ? "" : contentHtml;
      // 补正文特例下若回源失败导致仍无可用正文（safeContentHtml === ""），按原早停/跳过规则计数
      if (canBackfillMissingBody && !safeContentHtml && alreadyUpvoted && !withinRecheckWindow && (resuming || ctx.isFast || Boolean(safeUpvotesCursor))) {
        if (applyExistingStopOrContinue() === "break") break;
        continue;
      }

      const diff = alreadySyncedInRun
        ? { needsUpload: false, bodyOrStatusChanged: false, commentCountIncreased: false, commentCountDecreased: false, localHash: "" }
        : await inspectContentDiff(
            existing,
            {
              title,
              contentHtml: safeContentHtml,
              excerpt: effectiveExcerpt,
              voteupCount,
              favoriteCount: Number(favoriteCount ?? 0) || 0,
              commentCount,
              explicitCommentCount: explicitCount,
              authorName: target.author?.name,
              authorUrlToken: target.author?.url_token,
              authorAvatar: target.author?.avatar_url,
              authorHeadline: target.author?.headline,
              isCollapsed: target.is_collapsed,
              collapseReason: statusTags.collapseReason,
              commentStatus: statusTags.commentStatus,
              commentStatusText: statusTags.commentStatusText,
              isLabeled: target.is_labeled
            },
            { checkVoteupDelta: true }
          );

      try {
        if (!alreadySyncedInRun && diff.needsUpload) {
          await ctx.worker.sendContent({
            sourceType,
            sourceId,
            title,
            sourceUrl,
            author: {
              name: target.author?.name,
              urlToken: target.author?.url_token,
              avatarUrl: target.author?.avatar_url,
              headline: target.author?.headline
            },
            question: normalizedQuestion,
            contentHtml: safeContentHtml,
            contentMd: "",
            excerpt: effectiveExcerpt,
            voteupCount,
            commentCount,
            favoriteCount,
            visitCount,
            isCollapsed: target.is_collapsed,
            ...statusTags,
            isLabeled: target.is_labeled,
            labelInfo: target.label_info ? JSON.stringify(target.label_info) : "",
            createdTime: toIsoOrNull(target.created ?? target.created_time),
            updatedTime: toIsoOrNull(target.updated ?? target.updated_time)
          });
          uploadedCount++;
          ctx.runChangedContentPks?.add(pk);
          if (alreadyUpvoted) consecutiveExisting = 0;
        } else if (!alreadySyncedInRun) {
          skippedCount++;
          ctx.stats.skippedUnchanged++;
        }

        if (!alreadySyncedInRun) {
          if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
            ctx.runPreExistingMap.set(pk, existing);
          }
          ctx.runSeenContentPks.add(pk);
        }
        if (
          ctx.cfg.commentsUpvotes !== "none" &&
          !ctx.stats.circuitBroken &&
          !ctx.stats.riskExhausted &&
          (!alreadySyncedInRun || !isCommentModeSatisfiedThisRun(ctx.commentCtx, pk, ctx.cfg.commentsUpvotes))
        ) {
          const effectiveExisting =
            alreadySyncedInRun && ctx.runPreExistingMap?.has(pk)
              ? ctx.runPreExistingMap.get(pk)
              : existing;
          const upgradeHotToFull =
            alreadySyncedInRun &&
            ctx.cfg.commentsUpvotes === "full" &&
            ctx.commentCtx.runSyncedCommentLevel?.get(pk) === "hot";
          await syncCommentsIfNeeded(
            ctx.commentCtx,
            sourceType,
            sourceId,
            commentCount,
            explicitCount,
            effectiveExisting,
            ctx.cfg.commentsUpvotes,
            ctx.isFast,
            checkRes.commentOffloadActive,
            upgradeHotToFull
          );
        }

        const upvoteTime = toIsoOrNull(upvoteTimeSec);
        if (upvoteTime && !alreadyUpvoted) {
          const upRes = await ctx.worker.sendUpvote(pk, upvoteTime);
          // 兼容老版本 Worker（/ingest/check-existing 返回 404 降级）：通过 sendUpvote().created 维持追新早停与跳断点
          if (upRes?.created === false && !resuming && !withinRecheckWindow && (ctx.isFast || Boolean(safeUpvotesCursor))) {
            consecutiveExisting++;
            if (consecutiveExisting >= CONSECUTIVE_EXISTING_STOP) {
              if (safeUpvotesCursor) {
                wantResume = true;
                consecutiveExisting = 0;
              } else {
                isEnd = true;
              }
              break;
            }
          } else if (upRes?.created === true) {
            consecutiveExisting = 0;
          }
        } else if (!alreadyUpvoted && !upvoteTime) {
          consecutiveExisting = 0;
        }
        consecutiveFailures = 0;
      } catch (err: unknown) {
        pageFailures++;
        consecutiveFailures++;
        console.error(`❌ 保存赞同失败 (${pk}): ${ctx.sanitizeError(err)}`);
        if (consecutiveFailures >= 5 || ctx.stats.circuitBroken) {
          console.error("🛑 连续入库失败，暂停赞同同步并保留断点游标。");
          break;
        }
      }
    }

    if (ctx.stats.riskExhausted || pageFailures > 0 || consecutiveFailures >= 5 || ctx.stats.circuitBroken) {
      break;
    }

    if (wantResume) {
      nextUrl = safeUpvotesCursor;
      wantResume = false;
      resuming = true;
    } else {
      if (!isEnd) isEnd = Boolean(json.paging?.is_end);
      const rawNext = typeof json.paging?.next === "string" ? json.paging.next.trim() : "";
      nextUrl = isEnd ? "" : resolveZhihuApiUrl(rawNext);
      if (!isEnd && rawNext && !nextUrl) {
        console.warn("⚠️ 赞同动态分页游标域名非知乎白名单，已停止继续请求");
        break;
      }
      if (safeUpvotesCursor && !resuming && hasReachedCursor(nextUrl, safeUpvotesCursor)) {
        resuming = true;
      }
      const inHeadBeforeResume = Boolean(safeUpvotesCursor) && !resuming && !isEnd;
      if (isEnd) {
        const hadCursor = Boolean(safeUpvotesCursor || pendingCursorUrl);
        pendingCursorUrl = null;
        pagesSinceCursorReport = 0;
        if (hadCursor) {
          await ctx.worker.updateUpvotesCursor(null);
        }
      } else if (nextUrl && !inHeadBeforeResume && (resuming || !ctx.isFast)) {
        pendingCursorUrl = nextUrl;
        pagesSinceCursorReport++;
        if (pagesSinceCursorReport >= 5) {
          pagesSinceCursorReport = 0;
          await ctx.worker.updateUpvotesCursor(pendingCursorUrl);
          pendingCursorUrl = null;
        }
      }
    }

    if (!isEnd) await jitterSleep(800, 1500);
  }

  if (pendingCursorUrl) {
    await ctx.worker.updateUpvotesCursor(pendingCursorUrl);
  }

  console.log(`🎉 赞同同步完成（更新/入库 ${uploadedCount} 条，跳过未变更 ${skippedCount} 条）`);
}
