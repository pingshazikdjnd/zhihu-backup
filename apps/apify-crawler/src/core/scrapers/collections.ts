/**
 * 收藏夹同步器（平台无关）。
 *
 * 核心原则：
 * 1. 全列表扫所有收藏夹条目（20 条/页），每页批量 `checkExisting` + 本地纯 Web Crypto 哈希预判，
 *    未变更条目 **0 上传正文、0 重复刷写**；
 * 2. **永不自动移除收藏夹条目**：提交 `/ingest/collection-snapshot` 恒传 `incremental: true`；
 *    被删回答在知乎消失后依然完整保留在你的备份收藏夹里，只有你在网页端手动点击「移出收藏」才会移出。
 */

import type { CommentSyncContext } from "../comments.js";
import { isCommentModeSatisfiedThisRun, syncCommentsIfNeeded } from "../comments.js";
import type { CrawlerStats, ExistingContentSummary, NormalizedSyncConfig, ZhihuTransport } from "../types.js";
import type { WorkerClient } from "../worker-client.js";
import {
  KNOWN_CONTENT_TYPES,
  cleanHtml,
  explicitCommentCount,
  extractContentStatusTags,
  inspectContentDiff,
  jitterSleep,
  resolveAnswerQuestionMeta,
  toIsoOrNull
} from "../zhihu-api.js";

export interface CollectionsScraperContext {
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

export async function runCollectionsScraper(ctx: CollectionsScraperContext): Promise<void> {
  console.log("🚀 开始同步知乎收藏夹（全列表哈希预检 · 永不自动移出条目）...");

  const foundCollections: Array<{ id: string; title: string; updatedTime?: string }> = [];
  let offset = 0;
  let isEnd = false;

  while (!isEnd && !ctx.stats.riskExhausted) {
    let json: any;
    try {
      json = (
        await ctx.transport.getJson(
          `https://www.zhihu.com/api/v4/members/${encodeURIComponent(ctx.zhihuUsername)}/favlists?limit=20&offset=${offset}`,
          { label: "收藏夹列表" }
        )
      ).json;
    } catch (e: unknown) {
      console.error(`❌ 获取收藏夹列表失败: ${ctx.sanitizeError(e)}`);
      break;
    }
    if (!json.data || json.data.length === 0) break;

    for (const item of json.data) {
      if (item.id && item.title) {
        const updatedTime = item.updated_time ? new Date(item.updated_time * 1000).toISOString() : undefined;
        foundCollections.push({ id: String(item.id), title: item.title, updatedTime });
        console.log(`👀 发现收藏夹: ${item.title}`);
      }
    }
    isEnd = Boolean(json.paging?.is_end);
    offset += 20;
    if (!isEnd) await jitterSleep(700, 1200);
  }

  let totalUploaded = 0;
  let totalSkipped = 0;

  for (const coll of foundCollections) {
    if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
    console.log(`-> 正在扫描收藏夹: ${coll.title}`);

    const snapshotItems: Array<{
      sourceType: "answer" | "article" | "pin";
      sourceId: string;
      title: string;
      authorName: string;
      sourceUrl: string;
    }> = [];
    const seenItemPks = new Set<string>();
    let cOffset = 0;
    let cIsEnd = false;

    while (!cIsEnd && !ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
      let cJson: any;
      try {
        cJson = (
          await ctx.transport.getJson(
            `https://www.zhihu.com/api/v4/collections/${coll.id}/items?offset=${cOffset}&limit=20`,
            { label: `收藏夹 ${coll.title} 条目` }
          )
        ).json;
      } catch (e: unknown) {
        console.error(`❌ 收藏夹 [${coll.title}] 条目获取失败: ${ctx.sanitizeError(e)}`);
        break;
      }
      const rows: any[] = Array.isArray(cJson?.data) ? cJson.data : [];
      if (rows.length === 0) break;

      const validItems = rows
        .map(row => row?.content)
        .filter(item => {
          if (!item || !item.id || !KNOWN_CONTENT_TYPES.has(item.type)) return false;
          const pk = `${item.type}:${item.id}`;
          if (seenItemPks.has(pk)) return false;
          seenItemPks.add(pk);
          return true;
        });
      const pks = validItems.map(item => `${item.type}:${item.id}`);
      let checkRes: Awaited<ReturnType<WorkerClient["checkExisting"]>>;
      try {
        checkRes = await ctx.worker.checkExisting(pks);
      } catch (e: unknown) {
        if (!ctx.stats.circuitBroken) ctx.stats.failed++;
        console.error(`❌ 收藏夹 [${coll.title}] 批量预检失败: ${ctx.sanitizeError(e)}`);
        break;
      }

      for (const item of validItems) {
        if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) break;
        const sourceType = item.type as "answer" | "article" | "pin";
        const sourceId = String(item.id);
        const itemPk = `${sourceType}:${sourceId}`;
        ctx.stats.checked++;

        const answerMeta = sourceType === "answer" ? resolveAnswerQuestionMeta(item.question, sourceId) : null;
        const fallbackUrl = answerMeta
          ? answerMeta.sourceUrl
          : sourceType === "article"
            ? `https://zhuanlan.zhihu.com/p/${sourceId}`
            : `https://www.zhihu.com/pin/${sourceId}`;
        let sourceUrl = fallbackUrl;
        if (typeof item.url === "string" && item.url) {
          try {
            const u = new URL(item.url);
            if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname.toLowerCase() !== "api.zhihu.com") {
              sourceUrl = item.url;
            }
          } catch { /* fallback */ }
        }
        const title = item.question?.title || item.title || "无标题";

        if (!item.content) {
          console.warn(`⚠️ 收藏条目缺正文，跳过入库: ${itemPk}`);
          continue;
        }

        const rawContent = Array.isArray(item.content)
          ? (item.content as any[])
              .map(b => (typeof b?.content === "string" ? b.content : ""))
              .filter(Boolean)
              .join("\n")
          : item.content;
        const cleanedHtml = cleanHtml(rawContent);
        const excerpt = item.excerpt || item.excerpt_title || "";
        const explicitCount = explicitCommentCount(item.comment_count);
        const commentCount = explicitCount ?? 0;
        const voteupCount = Number(item.voteup_count || 0) || 0;
        const statusTags = extractContentStatusTags(item);
        const existing = checkRes.existing[itemPk];

        let contentReady = false;
        if (ctx.runSeenContentPks.has(itemPk)) {
          contentReady = true;
          let syncedComments = false;
          if (
            ctx.cfg.commentsCollections !== "none" &&
            !isCommentModeSatisfiedThisRun(ctx.commentCtx, itemPk, ctx.cfg.commentsCollections) &&
            !ctx.stats.circuitBroken &&
            !ctx.stats.riskExhausted
          ) {
            const preExisting = ctx.runPreExistingMap?.has(itemPk)
              ? ctx.runPreExistingMap.get(itemPk)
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
              ctx.cfg.commentsCollections === "full" &&
              ctx.commentCtx.runSyncedCommentLevel?.get(itemPk) === "hot";
            syncedComments = await syncCommentsIfNeeded(
              ctx.commentCtx,
              sourceType,
              sourceId,
              commentCount,
              explicitCount,
              effectiveExisting,
              ctx.cfg.commentsCollections,
              ctx.isFast,
              checkRes.commentOffloadActive,
              upgradeHotToFull
            );
            if (syncedComments) await jitterSleep(600, 1200);
          }
          if (!syncedComments) {
            totalSkipped++;
            ctx.stats.skippedUnchanged++;
          }
        } else {
          const diff = await inspectContentDiff(
            existing,
            {
              title,
              contentHtml: cleanedHtml,
              excerpt,
              voteupCount,
              favoriteCount: Number(item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0) || 0,
              commentCount,
              explicitCommentCount: explicitCount,
              authorName: item.author?.name,
              authorUrlToken: item.author?.url_token,
              authorAvatar: item.author?.avatar_url,
              authorHeadline: item.author?.headline,
              isCollapsed: item.is_collapsed,
              collapseReason: statusTags.collapseReason,
              commentStatus: statusTags.commentStatus,
              commentStatusText: statusTags.commentStatusText,
              isLabeled: item.is_labeled
            },
            { checkVoteupDelta: true }
          );

          if (diff.needsUpload) {
            try {
              await ctx.worker.sendContent({
                sourceType,
                sourceId,
                title,
                sourceUrl,
                author: {
                  name: item.author?.name,
                  urlToken: item.author?.url_token,
                  avatarUrl: item.author?.avatar_url,
                  headline: item.author?.headline
                },
                question: answerMeta?.question,
                contentHtml: cleanedHtml,
                contentMd: "",
                excerpt,
                voteupCount,
                commentCount,
                favoriteCount: item.favorite_count ?? item.reaction?.statistics?.favorites ?? 0,
                visitCount: item.visit_count ?? 0,
                isCollapsed: item.is_collapsed,
                ...statusTags,
                isLabeled: item.is_labeled,
                labelInfo: item.label_info ? JSON.stringify(item.label_info) : "",
                createdTime: toIsoOrNull(item.created ?? item.created_time),
                updatedTime: toIsoOrNull(item.updated ?? item.updated_time)
              });
              totalUploaded++;
              ctx.runChangedContentPks?.add(itemPk);
              contentReady = true;
            } catch (e: unknown) {
              console.error(`❌ 收藏条目入库失败 (${itemPk}): ${ctx.sanitizeError(e)}`);
              if (ctx.stats.circuitBroken) break;
            }
          } else {
            totalSkipped++;
            ctx.stats.skippedUnchanged++;
            contentReady = true;
          }

          if (contentReady) {
            if (ctx.runPreExistingMap && !ctx.runPreExistingMap.has(itemPk)) {
              ctx.runPreExistingMap.set(itemPk, existing);
            }
            ctx.runSeenContentPks.add(itemPk);
            if (!ctx.stats.circuitBroken && !ctx.stats.riskExhausted) {
              const syncedComments = await syncCommentsIfNeeded(
                ctx.commentCtx,
                sourceType,
                sourceId,
                commentCount,
                explicitCount,
                existing,
                ctx.cfg.commentsCollections,
                ctx.isFast,
                checkRes.commentOffloadActive
              );
              if (syncedComments) await jitterSleep(600, 1200);
            }
          }
        }

        if (contentReady) {
          snapshotItems.push({
            sourceType,
            sourceId,
            title,
            authorName: item.author?.name || "匿名",
            sourceUrl
          });
        }
      }

      cIsEnd = Boolean(cJson.paging?.is_end);
      cOffset += 20;
      if (!cIsEnd) await jitterSleep(800, 1500);
    }

    if (snapshotItems.length > 0 && !ctx.stats.circuitBroken) {
      // 永久 incremental: true —— 绝不自动把原站已删或未扫到的条目标记为移除！
      const MAX_ITEMS = 1000;
      try {
        for (let i = 0; i < snapshotItems.length; i += MAX_ITEMS) {
          if (ctx.stats.circuitBroken) break;
          await ctx.worker.sendCollectionSnapshot({
            collection: {
              id: coll.id,
              title: coll.title,
              ownerToken: ctx.zhihuUsername || "",
              updatedTime: coll.updatedTime || ""
            },
            incremental: true,
            items: snapshotItems.slice(i, i + MAX_ITEMS)
          });
        }
      } catch (e: unknown) {
        console.error(`❌ 收藏夹 [${coll.title}] 快照保存失败: ${ctx.sanitizeError(e)}`);
      }
    }
  }

  console.log(`🎉 收藏夹同步完成（更新/入库 ${totalUploaded} 篇，哈希一致跳过 ${totalSkipped} 篇）`);
}
