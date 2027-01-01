/**
 * 我的回答 + 我的专栏文章抓取器（平台无关）。
 *
 * 新增量策略（核心升级）：
 * - 全列表分页扫（20 篇/页，1 次知乎请求拿到 20 篇正文 + comment_count + 折叠/闭评状态），不再用旧的「连续 20 条未变就截断」盲停；
 * - 每页先调用一次 POST /ingest/check-existing 批量比对 + 本地纯 Web Crypto 哈希预判：
 *   正文/标题/状态/评论数均未变化的条目 **0 上传、0 D1 写入、0 R2 写入**；
 * - 回答详情统计接口 `/api/v4/answers/{id}` 仅对「前 2 页近期回答」或「新入库/有实质变化的回答」调用，
 *   全量扫老回答时不额外逐篇打详情接口，彻底消除请求风暴。
 */

import type { CommentSyncContext } from "../comments.js";
import { syncCommentsIfNeeded } from "../comments.js";
import type { CrawlerStats, ExistingContentSummary, NormalizedSyncConfig, ZhihuTransport } from "../types.js";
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
  toIsoOrNull
} from "../zhihu-api.js";

export interface AnswersScraperContext {
  transport: ZhihuTransport;
  worker: WorkerClient;
  stats: CrawlerStats;
  cfg: NormalizedSyncConfig;
  zhihuUsername: string;
  isFast: boolean;
  runSeenContentPks: Set<string>;
  runPreExistingMap?: Map<string, ExistingContentSummary | undefined>;
  runChangedContentPks?: Set<string>;
  commentCtx: CommentSyncContext;
  sanitizeError: (err: unknown) => string;
}

const RECENT_STATS_REFRESH_PAGES = 2;

export async function runMyAnswersScraper(ctx: AnswersScraperContext): Promise<void> {
  console.log("🚀 开始同步我的回答（全列表轻量预检 + 本地哈希对比）...");
  const includeStr = encodeURIComponent(
    "data[*].is_normal,admin_closed_comment,collapse_reason,can_comment,comment_permission,comment_count,content,created_time,updated_time,question,excerpt,is_collapsed,is_labeled"
  );

  let offset = 0;
  let pageIndex = 0;
  let isEnd = false;
  let uploadedCount = 0;
  let skippedCount = 0;
  const seenIds = new Set<string>();

  while (!isEnd && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
    let json: any;
    try {
      json = (
        await ctx.transport.getJson(
          `https://www.zhihu.com/api/v4/members/${encodeURIComponent(ctx.zhihuUsername)}/answers?include=${includeStr}&offset=${offset}&limit=20&sort_by=created`,
          { label: "我的回答列表" }
        )
      ).json;
    } catch (e: unknown) {
      console.error(`❌ 获取我的回答列表失败: ${ctx.sanitizeError(e)}`);
      break;
    }

    const pageItems: any[] = Array.isArray(json?.data) ? json.data : [];
    if (pageItems.length === 0) break;

    const batchItems = pageItems.filter(item => {
      if (!item?.id) return false;
      const id = String(item.id);
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    const pks = batchItems.map(item => `answer:${item.id}`);
    let checkRes: Awaited<ReturnType<WorkerClient["checkExisting"]>>;
    try {
      checkRes = await ctx.worker.checkExisting(pks);
    } catch (e: unknown) {
      if (!ctx.stats.circuitBroken) ctx.stats.failed++;
      console.error(`❌ 我的回答批量预检失败: ${ctx.sanitizeError(e)}`);
      break;
    }
    const isRecentPage = pageIndex < RECENT_STATS_REFRESH_PAGES;

    for (const item of batchItems) {
      if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
      const sourceId = String(item.id);
      const pk = `answer:${sourceId}`;
      ctx.stats.checked++;

      const cleanedHtml = cleanHtml(item.content);
      const { sourceUrl, question } = resolveAnswerQuestionMeta(item.question, sourceId);
      const title = item.question?.title || "未知问题";
      let explicitCount = explicitCommentCount(item.comment_count);
      let commentCount = explicitCount ?? 0;
      const statusTags = extractContentStatusTags(item);
      const existing = checkRes.existing[pk];

      const favoriteCount = Number(item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0) || 0;
      const authorName = item.author?.name || ctx.zhihuUsername;
      const authorUrlToken = item.author?.url_token || ctx.zhihuUsername;
      const authorAvatar = item.author?.avatar_url || "";
      const authorHeadline = item.author?.headline || "";

      const diff = await inspectContentDiff(existing, {
        title,
        contentHtml: cleanedHtml,
        excerpt: item.excerpt || "",
        favoriteCount,
        commentCount,
        explicitCommentCount: explicitCount,
        authorName,
        authorUrlToken,
        authorAvatar,
        authorHeadline,
        isCollapsed: item.is_collapsed,
        collapseReason: statusTags.collapseReason,
        commentStatus: statusTags.commentStatus,
        commentStatusText: statusTags.commentStatusText,
        isLabeled: item.is_labeled
      });

      let voteupCount = Number(item.voteup_count ?? 0) || 0;
      let visitCount = Number(item.visit_count ?? 0) || 0;
      let shouldUpload = diff.needsUpload;

      // 仅对全新/有变化/近期前 2 页回答请求 /api/v4/answers/{id} 补全真实赞同数与浏览量
      if ((shouldUpload || isRecentPage || !ctx.isFast) && !ctx.stats.riskExhausted && !ctx.stats.circuitBroken) {
        const trueStats = await fetchAnswerTrueStats(ctx.transport, sourceId, ctx.sanitizeError);
        if (trueStats) {
          voteupCount = trueStats.voteupCount;
          visitCount = trueStats.visitCount;
          const trueExplicit = explicitCommentCount(trueStats.commentCount);
          if (trueExplicit !== undefined) {
            explicitCount = trueExplicit;
            commentCount = trueExplicit;
          }
          if (!shouldUpload && existing) {
            const recheck = await inspectContentDiff(
              existing,
              {
                title,
                contentHtml: cleanedHtml,
                excerpt: item.excerpt || "",
                voteupCount,
                favoriteCount,
                visitCount,
                commentCount,
                explicitCommentCount: explicitCount,
                authorName,
                authorUrlToken,
                authorAvatar,
                authorHeadline,
                isCollapsed: item.is_collapsed,
                collapseReason: statusTags.collapseReason,
                commentStatus: statusTags.commentStatus,
                commentStatusText: statusTags.commentStatusText,
                isLabeled: item.is_labeled
              },
              { checkVoteupDelta: true, checkVisitDelta: true }
            );
            shouldUpload = recheck.needsUpload;
          }
        }
      }

      let contentReady = false;
      if (shouldUpload && !ctx.stats.circuitBroken) {
        const contentInput = {
          sourceType: "answer" as const,
          sourceId,
          title,
          sourceUrl,
          author: {
            name: item.author?.name || ctx.zhihuUsername,
            urlToken: item.author?.url_token || ctx.zhihuUsername,
            avatarUrl: item.author?.avatar_url || "",
            headline: item.author?.headline || ""
          },
          question,
          contentHtml: cleanedHtml,
          contentMd: "",
          excerpt: item.excerpt || "",
          voteupCount,
          commentCount,
          favoriteCount: item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0,
          visitCount,
          isCollapsed: item.is_collapsed,
          ...statusTags,
          isLabeled: item.is_labeled,
          labelInfo: item.label_info ? JSON.stringify(item.label_info) : "",
          createdTime: toIsoOrNull(item.created_time),
          updatedTime: toIsoOrNull(item.updated_time)
        };
        try {
          await ctx.worker.sendContent(contentInput);
          ctx.runChangedContentPks?.add(pk);
          uploadedCount++;
          contentReady = true;
        } catch (err: unknown) {
          console.error(`❌ 保存我的回答失败 (${pk}): ${ctx.sanitizeError(err)}`);
          if (ctx.stats.circuitBroken) break;
        }
      } else if (!shouldUpload) {
        skippedCount++;
        ctx.stats.skippedUnchanged++;
        contentReady = true;
      }

      if (contentReady) {
        if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
          ctx.runPreExistingMap.set(pk, existing);
        }
        ctx.runSeenContentPks.add(pk);
        if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
          await syncCommentsIfNeeded(
            ctx.commentCtx,
            "answer",
            sourceId,
            commentCount,
            explicitCount,
            existing,
            ctx.cfg.commentsMyAnswers,
            ctx.isFast,
            checkRes.commentOffloadActive
          );
        }
      }
    }

    isEnd = Boolean(json.paging?.is_end);
    pageIndex++;
    const nextFromApi = resolveZhihuApiUrl(json.paging?.next);
    let nextOffset = offset + 20;
    if (nextFromApi) {
      try {
        const parsed = Number(new URL(nextFromApi).searchParams.get("offset"));
        if (Number.isFinite(parsed) && parsed > offset) nextOffset = parsed;
      } catch { /* ignore */ }
    }
    offset = nextOffset;
    if (!isEnd) await jitterSleep(700, 1300);
  }

  console.log(`🎉 我的回答同步完成（更新/入库 ${uploadedCount} 篇，哈希一致跳过 ${skippedCount} 篇）`);
}

export async function runMyArticlesScraper(ctx: AnswersScraperContext): Promise<void> {
  console.log("🚀 开始同步我的专栏文章（全列表轻量预检 + 本地哈希对比）...");
  const includeStr = encodeURIComponent(
    "data[*].content,voteup_count,comment_count,created,updated,title,excerpt,is_labeled;data[*].author.avatar_url,headline"
  );

  let nextUrl = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(ctx.zhihuUsername)}/articles?include=${includeStr}&offset=0&limit=20&sort_by=created`;
  let offset = 0;
  let isEnd = false;
  let uploadedCount = 0;
  let skippedCount = 0;
  const seenIds = new Set<string>();

  while (!isEnd && nextUrl && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
    let json: any;
    try {
      json = (await ctx.transport.getJson(nextUrl, { label: "我的文章列表" })).json;
    } catch (e: unknown) {
      console.error(`❌ 获取我的文章列表失败: ${ctx.sanitizeError(e)}`);
      break;
    }

    const pageItems: any[] = Array.isArray(json?.data) ? json.data : [];
    if (pageItems.length === 0) break;

    const batchItems = pageItems.filter(item => {
      if (!item?.id) return false;
      const id = String(item.id);
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    const pks = batchItems.map(item => `article:${item.id}`);
    let checkRes: Awaited<ReturnType<WorkerClient["checkExisting"]>>;
    try {
      checkRes = await ctx.worker.checkExisting(pks);
    } catch (e: unknown) {
      if (!ctx.stats.circuitBroken) ctx.stats.failed++;
      console.error(`❌ 我的文章批量预检失败: ${ctx.sanitizeError(e)}`);
      break;
    }

    for (const item of batchItems) {
      if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
      const sourceId = String(item.id);
      const pk = `article:${sourceId}`;
      ctx.stats.checked++;

      const cleanedHtml = cleanHtml(item.content);
      const title = item.title || "未知文章";
      const excerpt = item.excerpt || item.excerpt_title || "";
      const explicitCount = explicitCommentCount(item.comment_count);
      const commentCount = explicitCount ?? 0;
      const voteupCount = Number(item.voteup_count ?? 0) || 0;
      const favoriteCount = Number(item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0) || 0;
      const authorName = item.author?.name || ctx.zhihuUsername;
      const authorUrlToken = item.author?.url_token || ctx.zhihuUsername;
      const authorAvatar = item.author?.avatar_url || "";
      const authorHeadline = item.author?.headline || "";
      const statusTags = extractContentStatusTags(item);
      const existing = checkRes.existing[pk];

      const diff = await inspectContentDiff(
        existing,
        {
          title,
          contentHtml: cleanedHtml,
          excerpt,
          voteupCount,
          favoriteCount,
          commentCount,
          explicitCommentCount: explicitCount,
          authorName,
          authorUrlToken,
          authorAvatar,
          authorHeadline,
          isCollapsed: typeof item.is_collapsed === "boolean" ? item.is_collapsed : undefined,
          collapseReason: statusTags.collapseReason,
          commentStatus: statusTags.commentStatus,
          commentStatusText: statusTags.commentStatusText,
          isLabeled: typeof item.is_labeled === "boolean" ? item.is_labeled : undefined
        },
        { checkVoteupDelta: true }
      );

      let contentReady = false;
      if (diff.needsUpload && !ctx.stats.circuitBroken) {
        const contentInput = {
          sourceType: "article" as const,
          sourceId,
          title,
          sourceUrl: `https://zhuanlan.zhihu.com/p/${sourceId}`,
          author: {
            name: item.author?.name || ctx.zhihuUsername,
            urlToken: item.author?.url_token || ctx.zhihuUsername,
            avatarUrl: item.author?.avatar_url || "",
            headline: item.author?.headline || ""
          },
          contentHtml: cleanedHtml,
          contentMd: "",
          excerpt,
          voteupCount,
          commentCount,
          favoriteCount: item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0,
          visitCount: item.visit_count ?? 0,
          isCollapsed: typeof item.is_collapsed === "boolean" ? item.is_collapsed : undefined,
          ...statusTags,
          isLabeled: typeof item.is_labeled === "boolean" ? item.is_labeled : undefined,
          createdTime: toIsoOrNull(item.created ?? item.created_time),
          updatedTime: toIsoOrNull(item.updated ?? item.updated_time)
        };
        try {
          await ctx.worker.sendContent(contentInput);
          ctx.runChangedContentPks?.add(pk);
          uploadedCount++;
          contentReady = true;
        } catch (err: unknown) {
          console.error(`❌ 保存我的文章失败 (${pk}): ${ctx.sanitizeError(err)}`);
          if (ctx.stats.circuitBroken) break;
        }
      } else if (!diff.needsUpload) {
        skippedCount++;
        ctx.stats.skippedUnchanged++;
        contentReady = true;
      }

      if (contentReady) {
        if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(pk)) {
          ctx.runPreExistingMap.set(pk, existing);
        }
        ctx.runSeenContentPks.add(pk);
        if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
          await syncCommentsIfNeeded(
            ctx.commentCtx,
            "article",
            sourceId,
            commentCount,
            explicitCount,
            existing,
            ctx.cfg.commentsMyAnswers,
            ctx.isFast,
            checkRes.commentOffloadActive
          );
        }
      }
    }

    isEnd = Boolean(json.paging?.is_end);
    const resolvedNext = resolveZhihuApiUrl(json.paging?.next);
    if (!isEnd && resolvedNext && resolvedNext !== nextUrl) {
      let nextOffset = offset + (pageItems.length || 20);
      try {
        const parsed = Number(new URL(resolvedNext).searchParams.get("offset"));
        if (Number.isFinite(parsed) && parsed > offset) nextOffset = parsed;
      } catch { /* ignore */ }
      offset = nextOffset;
      nextUrl = resolvedNext;
    } else if (!isEnd) {
      offset += pageItems.length || 20;
      nextUrl = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(ctx.zhihuUsername)}/articles?include=${includeStr}&offset=${offset}&limit=20&sort_by=created`;
    }
    if (!isEnd) await jitterSleep(700, 1300);
  }

  console.log(`🎉 我的专栏文章同步完成（更新/入库 ${uploadedCount} 篇，哈希一致跳过 ${skippedCount} 篇）`);
}
