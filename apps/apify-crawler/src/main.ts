/**
 * Apify / 本地 Playwright 爬虫精简入口。
 * 所有平台无关的增量抓取、哈希预检、评论水位与关注答主过滤逻辑均已拆至 `src/core/`，
 * 本文件只负责绑定宿主运行时（Actor.getInput / 环境变量 / Playwright Transport / 信号保锁退出）。
 */

import { Actor, log } from "apify";
import { createInitialStats, runCrawlerEngine } from "./core/engine.js";
import type { InputSchema, RepairCommentSummary } from "./core/types.js";
import { WorkerClient } from "./core/worker-client.js";
import { CrawlerLifecycle } from "./runtime/lifecycle.js";
import { createPlaywrightZhihuTransport } from "./runtime/playwright-transport.js";

await Actor.init();
const input = await Actor.getInput<InputSchema>();
if (!input) throw new Error("Missing input");

const apiSecret = String(input.apiSecret || process.env.API_SECRET || "").trim();
const cookieString = String(input.cookieString || process.env.ZHIHU_COOKIE || "").trim();
const syncOwnerId = String(input.syncOwnerId || process.env.SYNC_OWNER_ID || "").trim();
const unlimitedLocalWrites =
  process.env.UNLIMITED_LOCAL_WRITES === "1" || process.env.UNLIMITED_LOCAL_WRITES === "true";

const stats = createInitialStats();
const lifecycle = new CrawlerLifecycle({
  apiUrl: input.apiUrl,
  apiSecret,
  cookieString,
  syncOwnerId,
  stats
});

const worker = new WorkerClient({
  apiUrl: input.apiUrl,
  apiSecret,
  syncOwnerId,
  unlimitedLocalWrites,
  stats,
  hooks: {
    isAbortRequested: () => lifecycle.isAbortRequested(),
    getAbortSignal: () => lifecycle.ingestAbortController.signal,
    onSyncLockLost: () => lifecycle.markSyncLockLost(),
    onUncertainWrite: () => lifecycle.markUncertainIngestWrite(),
    trackInFlightWrite: p => lifecycle.trackWrite(p),
    untrackInFlightWrite: p => lifecycle.untrackWrite(p),
    sanitizeError: lifecycle.sanitizeError
  }
});

let repairSummary: RepairCommentSummary | null = null;
let transport: Awaited<ReturnType<typeof createPlaywrightZhihuTransport>> | null = null;

try {
  transport = await createPlaywrightZhihuTransport({
    cookieString,
    stats,
    isAbortRequested: () => lifecycle.isAbortRequested(),
    onBrowserCreated: b => lifecycle.trackBrowser(b),
    onBrowserClosed: b => lifecycle.untrackBrowser(b),
    onLaunchPending: p => lifecycle.trackPendingLaunch(p),
    onLaunchSettled: p => lifecycle.untrackPendingLaunch(p)
  });

  const engineRes = await runCrawlerEngine({
    input,
    transport,
    worker,
    stats,
    unlimitedLocalWrites,
    sanitizeError: lifecycle.sanitizeError
  });
  repairSummary = engineRes.repairSummary;
} catch (e: unknown) {
  if (lifecycle.isAbortRequested()) {
    await lifecycle.handleAbortExitBeforeExit();
  }
  const errMsg = lifecycle.sanitizeError(e);
  log.error(errMsg);
  await transport?.close?.().catch(() => {});
  await lifecycle.releaseSyncLockBeforeExit({ status: "error", message: `crawler_error: ${errMsg}` });
  if (lifecycle.isLockRetained()) {
    await lifecycle.exitRetainingSyncLock(`crawler_error: ${errMsg}`);
  }
  await Actor.fail(`crawler_error: ${errMsg}`);
  process.exit(1);
} finally {
  await transport?.close?.().catch(() => {});
}

const savedForTerminal = repairSummary ? repairSummary.ok : stats.saved;

if (lifecycle.isAbortRequested()) {
  await lifecycle.handleAbortExitBeforeExit();
}

if (stats.circuitBroken) {
  const circuitMsg = lifecycle.isLockRetained()
    ? `本轮因同步锁失锁（409）或存在未确认写入保留云端锁（已保存 ${savedForTerminal} 条），退出 (131)`
    : `本轮触发熔断器暂停（已保存 ${savedForTerminal} 条，跳过未变更 ${stats.skippedUnchanged} 条，失败 ${stats.failed} 次），断点已保留`;
  log.warning(circuitMsg);
  await lifecycle.releaseSyncLockBeforeExit({ status: "error", message: `circuit_broken: ${circuitMsg}` });
  if (lifecycle.isLockRetained()) {
    await lifecycle.exitRetainingSyncLock(circuitMsg);
  }
  lifecycle.cleanupSignalListeners();
  await Actor.exit({ exitCode: 2 });
  process.exit(2);
}

// Cookie 失效（401/403）或账号级风控重试耗尽（40352）且本轮零数据入库：
// 绝不能因前几条命中 skippedUnchanged 而把死 Cookie 掩盖成 exit 0 成功！
if ((stats.authRejected > 0 || stats.riskExhausted) && savedForTerminal === 0) {
  const authFailMsg =
    `zhihu_auth_failed: 被知乎 401/403 拒绝 ${stats.authRejected} 次、疑似风控空页 ${stats.riskEmpty} 次、` +
    `风控重试耗尽 ${stats.riskExhausted ? "是" : "否"}（cookie 可能已失效或被风控），本轮零数据入库`;
  await lifecycle.releaseSyncLockBeforeExit({ status: "error", message: authFailMsg });
  if (lifecycle.isLockRetained()) {
    await lifecycle.exitRetainingSyncLock(authFailMsg);
  }
  await Actor.fail(authFailMsg);
  process.exit(1);
}

if (stats.riskEmpty > 0 && savedForTerminal === 0 && stats.skippedUnchanged === 0) {
  const riskEmptyMsg =
    `zhihu_auth_failed: 疑似风控空页 ${stats.riskEmpty} 次，本轮零数据入库且零有效跳过`;
  await lifecycle.releaseSyncLockBeforeExit({ status: "error", message: riskEmptyMsg });
  if (lifecycle.isLockRetained()) {
    await lifecycle.exitRetainingSyncLock(riskEmptyMsg);
  }
  await Actor.fail(riskEmptyMsg);
  process.exit(1);
}

if (savedForTerminal === 0 && stats.failed > 0) {
  const ingestFailMsg = `ingest_failed: Worker 回传 ${stats.failed} 次全部失败（检查 API_SECRET / WORKER_URL），本轮零数据入库`;
  await lifecycle.releaseSyncLockBeforeExit({ status: "error", message: ingestFailMsg });
  if (lifecycle.isLockRetained()) {
    await lifecycle.exitRetainingSyncLock(ingestFailMsg);
  }
  await Actor.fail(ingestFailMsg);
  process.exit(1);
}

if (savedForTerminal === 0 && stats.skippedUnchanged === 0 && stats.zhihuRejected > 0) {
  const zhihuFailMsg = `zhihu_request_failed: 知乎侧请求失败 ${stats.zhihuRejected} 次，本轮零数据入库`;
  await lifecycle.releaseSyncLockBeforeExit({ status: "error", message: zhihuFailMsg });
  if (lifecycle.isLockRetained()) {
    await lifecycle.exitRetainingSyncLock(zhihuFailMsg);
  }
  await Actor.fail(zhihuFailMsg);
  process.exit(1);
}

const partialRisk =
  stats.riskExhausted || stats.authRejected > 0 || stats.riskEmpty > 0 || stats.zhihuRejected > 0;
let finalStatusMessage: string | undefined;
if (partialRisk && (savedForTerminal > 0 || stats.skippedUnchanged > 0)) {
  const pauseSec = Math.round(stats.riskPauseMs / 1000);
  const unresolved = stats.authRejected + stats.riskEmpty + stats.zhihuRejected;
  const msg = repairSummary
    ? `partial_risk_controlled: 评论刷新/补采被风控中断，已完成 ${repairSummary.ok}/${repairSummary.total} 条（暂停 ${pauseSec} 秒）`
    : `partial_risk_controlled: 未恢复请求失败 ${unresolved} 次，已保存 ${savedForTerminal} 条、跳过未变更 ${stats.skippedUnchanged} 条（暂停 ${pauseSec} 秒）`;
  log.warning(msg);
  finalStatusMessage = msg.slice(0, 200);
}

log.info(
  `本轮完成：检查 ${stats.checked} 条，跳过未变更 ${stats.skippedUnchanged} 条，入库/更新 ${savedForTerminal} 次` +
    (stats.r2ThreadWrites > 0 ? `，楼中楼写入 ${stats.r2ThreadWrites} 次` : "") +
    (stats.failed > 0 ? `，入库失败 ${stats.failed} 次` : "")
);

await lifecycle.releaseSyncLockBeforeExit({ status: "success", message: finalStatusMessage });
lifecycle.cleanupSignalListeners();
if (lifecycle.isLockRetained()) {
  await lifecycle.exitRetainingSyncLock(finalStatusMessage);
}
if (finalStatusMessage) {
  await Actor.exit({ statusMessage: finalStatusMessage });
} else {
  await Actor.exit();
}
