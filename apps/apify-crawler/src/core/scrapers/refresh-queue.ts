/**
 * 评论定向全量刷新与存量补采（平台无关）：
 * 1. `runRefreshQueueScraper`：消费网页端点击「刷新评论」进入 `comment_refresh_queue` 的目标，
 *    全量重抓根评论+楼中楼并做删除对账，完成后立即调用 `ackRefreshQueue` 出队；
 * 2. `runCommentRepairScraper`：保持旧 `runType=repair-comments` 通道 100% 兼容。
 */

import type { CommentSyncContext } from "../comments.js";
import { syncCommentsForContent } from "../comments.js";
import type { CrawlerStats, RepairCommentSummary } from "../types.js";
import type { WorkerClient } from "../worker-client.js";
import { jitterSleep } from "../zhihu-api.js";

export interface RefreshQueueScraperContext {
  worker: WorkerClient;
  stats: CrawlerStats;
  commentCtx: CommentSyncContext;
  sanitizeError: (err: unknown) => string;
}

async function runCommentTargetsBatch(
  ctx: RefreshQueueScraperContext,
  rawTargets: string[],
  opts: { label: string; ackOnDone: boolean; logMode: "repair" | "refresh-queue" }
): Promise<RepairCommentSummary> {
  const uniqueTargets: string[] = [];
  const seenPk = new Set<string>();
  for (const raw of rawTargets) {
    const pk = String(raw || "").trim();
    if (!pk || seenPk.has(pk)) continue;
    seenPk.add(pk);
    uniqueTargets.push(pk);
  }

  let ok = 0;
  let skipped = 0;
  let failed = 0;
  let stopped = false;

  if (uniqueTargets.length === 0) {
    return { total: 0, ok: 0, skipped: 0, failed: 0, stopped: false };
  }

  console.log(`🔄 开始${opts.label}：目标 ${uniqueTargets.length} 条（full 全量对账模式）`);

  for (const pk of uniqueTargets) {
    if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) {
      stopped = true;
      break;
    }
    const sep = pk.indexOf(":");
    const sourceType = sep > 0 ? pk.slice(0, sep) : "";
    const sourceId = sep > 0 ? pk.slice(sep + 1) : "";
    if ((sourceType !== "answer" && sourceType !== "article") || !sourceId) {
      skipped++;
      if (opts.ackOnDone) await ctx.worker.ackRefreshQueue([pk]);
      continue;
    }

    const failureBefore = ctx.stats.authRejected + ctx.stats.riskEmpty + ctx.stats.zhihuRejected + ctx.stats.failed;
    let syncOutcome: "ok" | "closed" | "failed" = "ok";
    try {
      syncOutcome = await syncCommentsForContent(ctx.commentCtx, sourceType, sourceId, "full", undefined, {
        requireReconcile: opts.ackOnDone
      });
    } catch (e: unknown) {
      console.warn(`⚠️ ${opts.label}异常 (${pk}): ${ctx.sanitizeError(e)}`);
      syncOutcome = "failed";
    }
    const failureAfter = ctx.stats.authRejected + ctx.stats.riskEmpty + ctx.stats.zhihuRejected + ctx.stats.failed;

    let itemStatus: "ok" | "closed" | "failed";
    if (failureAfter > failureBefore || syncOutcome === "failed") {
      failed++;
      itemStatus = "failed";
    } else if (syncOutcome === "closed") {
      skipped++;
      itemStatus = "closed";
      ctx.commentCtx.refreshedThisRun?.add(pk);
      // 逐条及时出队：即使后续条目触发熔断/中断，已完成的条目也不会在下轮重复重爬
      if (opts.ackOnDone) await ctx.worker.ackRefreshQueue([pk]);
    } else {
      ok++;
      itemStatus = "ok";
      ctx.commentCtx.refreshedThisRun?.add(pk);
      if (opts.ackOnDone) await ctx.worker.ackRefreshQueue([pk]);
    }

    if (opts.logMode === "repair") {
      console.log(`🩹 评论补采进度 ${ok + skipped + failed}/${uniqueTargets.length}（${pk}）[status=${itemStatus}]`);
    } else {
      console.log(`🔄 ${opts.label}进度 ${ok + skipped + failed}/${uniqueTargets.length}（${pk}）`);
    }
    await jitterSleep(650, 1150);
  }

  if (ctx.stats.circuitBroken || ctx.stats.riskExhausted) stopped = true;
  const summary: RepairCommentSummary = {
    total: uniqueTargets.length,
    ok,
    skipped,
    failed,
    stopped
  };
  console.log(
    `📊 ${opts.label}完成：成功 ${ok} / 跳过 ${skipped} / 失败 ${failed} / 共 ${uniqueTargets.length}`
  );
  return summary;
}

export function runRefreshQueueScraper(
  ctx: RefreshQueueScraperContext,
  queuedPks: string[]
): Promise<RepairCommentSummary> {
  return runCommentTargetsBatch(ctx, queuedPks, {
    label: "网页端排队评论全量刷新",
    ackOnDone: true,
    logMode: "refresh-queue"
  });
}

export function runCommentRepairScraper(
  ctx: RefreshQueueScraperContext,
  repairTargets: string[]
): Promise<RepairCommentSummary> {
  return runCommentTargetsBatch(ctx, repairTargets, {
    label: "存量评论补采",
    ackOnDone: false,
    logMode: "repair"
  });
}
