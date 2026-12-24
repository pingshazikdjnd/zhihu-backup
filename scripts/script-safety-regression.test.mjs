/**
 * 脚本安全回归测试（纯静态 / vm 隔离执行，绝不 import 目标脚本）
 *
 * 目标脚本都带顶层副作用（读 .env.local、连本地 D1/R2、联网、拉起子进程），
 * 直接 import 会执行主程序。因此这里只做两件事：
 *   1. 读取源码做配置/顺序的静态断言；
 *   2. 用正则提取顶层纯函数，在 vm 沙箱里用假的 fs/process 执行真实逻辑。
 * 唯一会写盘的是 local-sync 锁行为测试，限定在系统临时目录并在 finally 清理。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function readScript(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

/** 提取顶层函数源码（以行首 `}` 结束，内部嵌套括号都带缩进） */
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `源码中缺少函数 ${name}`);
  const end = src.indexOf("\n}\n", start);
  assert.ok(end >= 0, `函数 ${name} 缺少顶层结束括号`);
  return src.slice(start, end + 3);
}

/** 提取简单字符串数组常量并求值（复制为宿主 realm 数组，避免跨 vm 原型比较失败） */
function extractConstArray(src, name) {
  const match = new RegExp(`const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*;`).exec(src);
  assert.ok(match, `源码中缺少数组常量 ${name}`);
  return Array.from(vm.runInNewContext(`[${match[1]}]`));
}

/** 把若干顶层函数（可附带依赖的 const 源码）放进隔离上下文执行 */
function loadPureFunctions(src, names, extraSource = "") {
  const code = [
    extraSource,
    ...names.map((name) => extractFunction(src, name)),
    `globalThis.__pure = { ${names.join(", ")} };`
  ]
    .filter(Boolean)
    .join("\n\n");
  const context = vm.createContext({});
  vm.runInContext(code, context);
  return context.__pure;
}

const uploadSrc = readScript("scripts/upload-to-cloudflare.mjs");
const verifySrc = readScript("scripts/verify-local-harvest.mjs");
const harvestSrc = readScript("scripts/full-local-harvest.mjs");
const localSyncSrc = readScript("scripts/local-sync.mjs");
const statsSrc = readScript("apps/worker/src/routes/stats.ts");

// ---------------------------------------------------------------------------
// upload-to-cloudflare：image_tasks 顺序
// ---------------------------------------------------------------------------
test("image_tasks 在导出/清空/导入行数三处都补齐且顺序正确", () => {
  const exportTables = extractConstArray(uploadSrc, "EXPORT_TABLES");
  const wipeOrder = extractConstArray(uploadSrc, "WIPE_ORDER");
  const importTables = extractConstArray(verifySrc, "IMPORT_ROW_TABLES");

  assert.ok(exportTables.includes("image_tasks"), "EXPORT_TABLES 必须包含 image_tasks");
  assert.equal(
    exportTables.indexOf("image_tasks"),
    exportTables.indexOf("contents") + 1,
    "EXPORT_TABLES 中 image_tasks 必须紧跟 contents（父→子）"
  );

  assert.ok(wipeOrder.includes("image_tasks"), "WIPE_ORDER 必须包含 image_tasks");
  assert.equal(
    wipeOrder.indexOf("image_tasks"),
    wipeOrder.indexOf("contents") - 1,
    "WIPE_ORDER 中 image_tasks 必须紧邻 contents 之前（子→父）"
  );

  assert.ok(importTables.includes("image_tasks"), "verify 的 IMPORT_ROW_TABLES 必须包含 image_tasks");
  assert.ok(importTables.indexOf("image_tasks") > importTables.indexOf("contents"));
});

// ---------------------------------------------------------------------------
// upload-to-cloudflare：app_settings 白名单 + wipe 保留键
// ---------------------------------------------------------------------------
test("app_settings 导出只允许 sync_config 白名单，wipe 保留远端运行态键", () => {
  const allowKeys = extractConstArray(uploadSrc, "APP_SETTINGS_EXPORT_KEYS");
  assert.deepEqual(allowKeys, ["sync_config"], "导出白名单必须只有 sync_config");
  assert.ok(!uploadSrc.includes("APP_SETTINGS_SKIP_EXPORT"), "不得保留黑名单式导出过滤");

  const keysSrc = /const\s+APP_SETTINGS_EXPORT_KEYS\s*=\s*\[[\s\S]*?\];/.exec(uploadSrc);
  assert.ok(keysSrc, "缺少 APP_SETTINGS_EXPORT_KEYS 定义");
  const { shouldExportAppSetting } = loadPureFunctions(
    uploadSrc,
    ["shouldExportAppSetting"],
    keysSrc[0]
  );

  assert.equal(shouldExportAppSetting("sync_config"), true);
  for (const key of [
    "zhihu_cookie",
    "fallback_ai_api_key",
    "cookie_write_token",
    "external_storage_targets",
    "apify_last_run",
    "upvotes_cursor",
    "sync_lock",
    "some_future_api_key"
  ]) {
    assert.equal(shouldExportAppSetting(key), false, `${key} 不得被导出`);
  }

  assert.match(uploadSrc, /!shouldExportAppSetting\(row\.key\)/, "导出循环必须走白名单函数");

  const preserve = extractConstArray(uploadSrc, "APP_SETTINGS_PRESERVE_ON_WIPE");
  assert.deepEqual(preserve, [
    "zhihu_cookie",
    "fallback_ai_api_key",
    "cookie_write_token",
    "external_storage_targets",
    "sync_config",
    "upvotes_cursor",
    "apify_last_run",
    "ai_daily_neuron_budget",
    "sync_lock"
  ]);
  assert.match(uploadSrc, /DELETE FROM app_settings WHERE key NOT IN/);
  assert.match(uploadSrc, /APP_SETTINGS_PRESERVE_ON_WIPE\.map/);
});

// ---------------------------------------------------------------------------
// upload-to-cloudflare：R2 续传 etag 严格匹配
// ---------------------------------------------------------------------------
test("R2 续传只在本地/远端 etag 均非空且去引号后一致时跳过", () => {
  const { normalizeR2Etag, isR2ObjectResumable } = loadPureFunctions(uploadSrc, [
    "normalizeR2Etag",
    "isR2ObjectResumable"
  ]);

  assert.equal(normalizeR2Etag('"abc"'), "abc");
  assert.equal(normalizeR2Etag("abc"), "abc");

  assert.equal(isR2ObjectResumable({ etag: '"abc"' }, { etag: "abc" }), true);
  assert.equal(isR2ObjectResumable({ etag: "abc" }, { etag: '"abc"' }), true);
  assert.equal(isR2ObjectResumable({ etag: "abc" }, { etag: "def" }), false, "etag 不同必须重传");
  assert.equal(isR2ObjectResumable({ etag: "abc", size: 10 }, { etag: "", size: 10 }), false, "远端 etag 缺失必须重传");
  assert.equal(isR2ObjectResumable({ etag: null, size: 10 }, { etag: "abc", size: 10 }), false, "本地 etag 缺失必须重传");
  assert.equal(isR2ObjectResumable({ etag: "   " }, { etag: "abc" }), false);
  assert.equal(isR2ObjectResumable({ etag: "abc" }, {}), false);

  assert.ok(!uploadSrc.includes("Number(obj.size) === Number(m.size)"), "不得仅凭 size 相同跳过");
  assert.match(uploadSrc, /if \(m && isR2ObjectResumable\(m, obj\)\)/);
});

// ---------------------------------------------------------------------------
// upload-to-cloudflare：R2 进度身份必须包含内容 etag
// ---------------------------------------------------------------------------
test("R2 进度身份含 etag：同 key 新内容、旧裸 key、无 etag 都必须重传", () => {
  const { r2ProgressIdentity, isR2DoneForManifest } = loadPureFunctions(uploadSrc, [
    "normalizeR2Etag",
    "r2ProgressIdentity",
    "isR2DoneForManifest"
  ]);

  const key = "childcomments/知乎 1:2.json";
  const oldRec = { key, etag: '"old-etag"' };
  const newRec = { key, etag: '"new-etag"' };
  const oldIdentity = r2ProgressIdentity(oldRec);
  assert.equal(oldIdentity, `${key}\nold-etag`, "身份必须是 key + 换行 + 去引号 etag（key 可含空格/中文/冒号）");

  const done = new Set([oldIdentity]);
  assert.equal(isR2DoneForManifest(oldRec, done), true, "同 key + 同 etag 可以跳过");
  assert.equal(isR2DoneForManifest(newRec, done), false, "同 key 新 etag 不得跳过");
  assert.equal(isR2DoneForManifest({ key, etag: '"old-etag"' }, oldIdentity), false, "仅字符串快照不是 identity Set");

  const legacyOnly = new Set([key]);
  assert.equal(
    isR2DoneForManifest(oldRec, legacyOnly),
    false,
    "旧版无 etag 的裸 key 进度不得匹配含有效 etag 的新 manifest"
  );
  assert.equal(isR2DoneForManifest({ key }, legacyOnly), false, "manifest 无 etag 不得跳过");
  assert.equal(isR2DoneForManifest({ key, etag: '""' }, legacyOnly), false, "空 etag 不得跳过");
  assert.equal(r2ProgressIdentity({ key }), "", "无 etag 不能构造身份");
  assert.equal(r2ProgressIdentity(null), "");
  assert.equal(isR2DoneForManifest(oldRec, new Set()), false);

  assert.match(
    uploadSrc,
    /const todo = manifest\.filter\(\(m\) => !isR2DoneForManifest\(m, r2Done\)\);/,
    "待上传清单必须按 key+etag 身份判断"
  );
  assert.match(uploadSrc, /markR2Done\(rec\.key, rec\.size, rec\.etag\)/, "上传成功后必须把 etag 传给 markR2Done");
  assert.match(uploadSrc, /r2Done\.add\(identity\);/, "远端 list 匹配后只能登记 key+etag 身份");
  assert.ok(!uploadSrc.includes("r2Done.add(obj.key)"), "不得再按裸 key 登记远端已完成对象");
});

test("R2_DONE_LOG 新格式 JSON Lines 可 round-trip，旧裸 key 行按无身份处理", () => {
  const { r2ProgressIdentity, formatR2DoneLogLine, parseR2DoneLogLine } = loadPureFunctions(uploadSrc, [
    "normalizeR2Etag",
    "r2ProgressIdentity",
    "formatR2DoneLogLine",
    "parseR2DoneLogLine"
  ]);

  const rec = { key: "childcomments/知乎 1:2.json", etag: '"abc123"' };
  const line = formatR2DoneLogLine(rec);
  assert.equal(line, JSON.stringify({ key: rec.key, etag: "abc123" }));
  assert.equal(parseR2DoneLogLine(line), r2ProgressIdentity(rec), "新格式日志必须能还原出同一身份");
  assert.equal(parseR2DoneLogLine(` ${line} `), r2ProgressIdentity(rec), "读取时应容忍行首尾空白");

  assert.equal(parseR2DoneLogLine(rec.key), "", "旧格式裸 key 行必须按无身份处理");
  assert.equal(parseR2DoneLogLine(JSON.stringify({ key: rec.key })), "", "旧 JSON 无 etag 行必须按无身份处理");
  assert.equal(parseR2DoneLogLine(JSON.stringify({ key: rec.key, etag: '""' })), "", "空 etag 行必须按无身份处理");
  assert.equal(parseR2DoneLogLine("{broken json"), "", "损坏的新格式行不得被当成旧 key");
  assert.equal(parseR2DoneLogLine(""), "");
  assert.equal(formatR2DoneLogLine({ key: rec.key }), "", "无 etag 不得写入日志行");
});

// ---------------------------------------------------------------------------
// verify-local-harvest：异常汇总纯函数
// ---------------------------------------------------------------------------
test("verify 异常汇总覆盖所有已检查项，未抓完线程不计入损坏", () => {
  const { summarizeReconAnomalies } = loadPureFunctions(verifySrc, ["summarizeReconAnomalies"]);

  const empty = summarizeReconAnomalies({});
  assert.equal(empty.total, 0);
  assert.equal(empty.damaged, false);

  const recon = {
    html: { missing: 2, missingLikelyInFlight: 1, zeroSize: 1, blobMissing: 3, sizeMismatch: 4 },
    threads: {
      missing: 5,
      missingLikelyInFlight: 2,
      zeroSize: 6,
      blobMissing: 7,
      parseFailures: 8,
      childCountMismatch: 9
    },
    childJsonSample: { missingBlob: 10, parseFailures: 11 }
  };
  const summary = summarizeReconAnomalies(recon);
  assert.equal(summary.html.total, 10);
  assert.equal(summary.threads.total, 35);
  assert.equal(summary.childJsonSample.total, 21);
  assert.equal(summary.total, 66);
  assert.equal(summary.inFlightHint, 3, "在途只作提示，不改变异常统计");
  assert.equal(summary.damaged, true);

  // 未抓子评论的未完成线程不在检查范围：额外字段不得被当成损坏
  const unfinished = summarizeReconAnomalies({
    html: {},
    threads: { threadsTotal: 78000, unfinished: 78000, child_count_zero: 78000 },
    childJsonSample: {}
  });
  assert.equal(unfinished.total, 0);
  assert.equal(unfinished.damaged, false);
});

test("verify 结论只在零异常时声称 100% 落盘/具备上云条件", () => {
  assert.match(verifySrc, /const reconCritical = reconSummary\.total;/);
  assert.match(verifySrc, /属于损坏或数据不一致，当前状态不可用于打包上云/);
  assert.match(verifySrc, /summary: reconSummary/);
  assert.ok(!verifySrc.includes("个对象在途未落盘"), "不得把异常全部归因于在途");
});

// ---------------------------------------------------------------------------
// full-local-harvest + stats.ts：fresh 旁路与 followed_users 指标
// ---------------------------------------------------------------------------
test("stats 请求路径 fresh=1 绕过缓存，且只在 statsBefore/statsAfter 使用", () => {
  const { statsPath } = loadPureFunctions(harvestSrc, ["statsPath"]);
  assert.equal(statsPath(true), "/api/stats?fresh=1");
  assert.equal(statsPath(false), "/api/stats");
  assert.equal(statsPath(), "/api/stats");

  assert.equal(
    (harvestSrc.match(/await fetchStats\(ctx\.secret, true\)/g) || []).length,
    2,
    "statsBefore 与 statsAfter 必须显式 fresh"
  );
  assert.match(harvestSrc, /async function localHealthy\(\)[\s\S]*?\/api\/stats[\s\S]*?5_000/);
  assert.match(harvestSrc, /localRequest\(statsPath\(fresh\)/);

  assert.match(statsSrc, /c\.req\.query\("fresh"\) === "1"/);
  assert.match(statsSrc, /if \(!fresh && cachedStats\)/);
  assert.match(statsSrc, /SELECT count\(\*\) as c FROM followed_users/);
  assert.match(statsSrc, /total_followed_users: followedUsersCount\.c/);
});

test("stats 解析把缺失的 followed_users 视为未知而非 0", () => {
  const { parseStatsPayload } = loadPureFunctions(harvestSrc, ["parseStatsPayload"]);

  const withFollowed = parseStatsPayload({ total_contents: 3, total_followed_users: 7 });
  assert.equal(withFollowed.contents, 3);
  assert.equal(withFollowed.followed_users, 7);

  const missing = parseStatsPayload({ total_contents: 3 });
  assert.equal(missing.followed_users, null, "旧版 Worker 缺少字段时必须为 null");

  const explicitNull = parseStatsPayload({ total_followed_users: null });
  assert.equal(explicitNull.followed_users, null);

  assert.equal(parseStatsPayload(null), null);
});

test("diffStatsProgress 把 followed_users 纳入增长，未知指标不按 0 比较", () => {
  const progressKeysSrc = /const\s+STATS_PROGRESS_KEYS\s*=\s*\[[\s\S]*?\];/.exec(harvestSrc);
  assert.ok(progressKeysSrc, "缺少 STATS_PROGRESS_KEYS");
  const { diffStatsProgress } = loadPureFunctions(
    harvestSrc,
    ["diffStatsProgress"],
    progressKeysSrc[0]
  );

  const before = { contents: 1, comments: 2, collection_items: 3, upvotes: 4, followed_users: 10 };
  const after = { contents: 2, comments: 2, collection_items: 3, upvotes: 4, followed_users: 13 };
  const grown = diffStatsProgress(before, after);
  assert.deepEqual([...grown.grown].sort(), ["contents+1", "followed_users+3"]);
  assert.equal(grown.comparable, true);

  // after 缺字段：不得把未知当 0 产生 followed_users-10 的假结论
  const unknownAfter = diffStatsProgress(before, {
    contents: 2,
    comments: 2,
    collection_items: 3,
    upvotes: 4,
    followed_users: null
  });
  assert.equal(unknownAfter.comparable, true);
  assert.ok(!unknownAfter.grown.some((item) => item.startsWith("followed_users")));

  const unknownBefore = diffStatsProgress(
    { ...before, followed_users: undefined },
    after
  );
  assert.ok(!unknownBefore.grown.some((item) => item.startsWith("followed_users")));

  // 所有指标都未知时不宣称可比（避免把未知误判成 0 增长）
  const allUnknown = diffStatsProgress({ contents: null }, { contents: "" });
  assert.equal(allUnknown.comparable, false);
  assert.deepEqual([...allUnknown.grown], []);

  const beforeUnavailable = diffStatsProgress(null, after);
  assert.deepEqual(
    { grown: [...beforeUnavailable.grown], comparable: beforeUnavailable.comparable },
    { grown: ["stats_unavailable_before"], comparable: false }
  );
  const afterUnavailable = diffStatsProgress(before, null);
  assert.deepEqual(
    { grown: [...afterUnavailable.grown], comparable: afterUnavailable.comparable },
    { grown: [], comparable: false }
  );
});

// ---------------------------------------------------------------------------
// local-sync：wx 原子锁行为与代码顺序
// ---------------------------------------------------------------------------
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode ?? 1);
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve(code ?? 1));
  });
}

/** 子进程写完结果后可能瞬间存在空文件：轮询到可解析为止 */
function readJsonWhenReady(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      if (Date.now() > deadline) throw new Error(`等待 JSON 文件超时: ${file}`);
      sleepSync(20);
    }
  }
}

function spawnLockHarness(harnessPath, args) {
  return spawn(process.execPath, [harnessPath, ...args], {
    cwd: path.dirname(harnessPath),
    stdio: "ignore"
  });
}

const LOCK_FUNCTION_NAMES = [
  "isPidAlive",
  "readLocalLock",
  "releaseLocalLock",
  "tryCreateLocalLock",
  "acquireLocalLock"
];

/** 提取生产锁函数源码，供 vm / 子进程 harness 复用（不 import 真实 local-sync 主脚本） */
function lockFunctionSources() {
  return LOCK_FUNCTION_NAMES.map(name => extractFunction(localSyncSrc, name)).join("\n");
}

/** 用生产锁函数源码生成独立子进程 harness，用文件同步模拟 runMain 的进入/持有/释放 */
function buildLockChildHarness(lockFile) {
  return [
    `"use strict";`,
    `const fs = require("node:fs");`,
    `const LOCK_FILE = ${JSON.stringify(lockFile)};`,
    "let lockWritten = false;",
    "let localLockToken = null;",
    "const LOCK_TTL_MS = 12 * 60 * 60 * 1000;",
    lockFunctionSources(),
    `
const role = process.argv[2];
const readyPath = process.argv[3];
const goPath = process.argv[4];
const resultPath = process.argv[5];
const releasePath = process.argv[6];
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitFor(file) {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error("timeout waiting for " + file);
    sleepSync(20);
  }
}
function writeResult(record) {
  fs.writeFileSync(resultPath, JSON.stringify(record));
}
try {
  waitFor(goPath);
  if (role === "exception") {
    const state = acquireLocalLock();
    try {
      if (!state.ok) throw new Error("异常场景抢锁失败: " + JSON.stringify(state));
      throw new Error("模拟 runMain 异常");
    } finally {
      if (state.owned) releaseLocalLock();
    }
  }
  const state = acquireLocalLock();
  const record = {
    ok: state.ok,
    owned: state.owned,
    enteredRunMain: state.ok && state.owned,
    pid: process.pid
  };
  writeResult(record);
  if (state.owned) {
    fs.writeFileSync(readyPath, "acquired");
    waitFor(releasePath);
    releaseLocalLock();
    record.released = !fs.existsSync(LOCK_FILE);
    writeResult(record);
  }
} catch (err) {
  try { writeResult({ error: String(err && err.stack || err), pid: process.pid }); } catch {}
  process.exitCode = 1;
}
`
  ].join("\n");
}

function createLockHarness(lockFile) {
  const logs = [];
  const code = [
    "let lockWritten = false;",
    "let localLockToken = null;",
    "const LOCK_TTL_MS = 12 * 60 * 60 * 1000;",
    lockFunctionSources(),
    "globalThis.__lock = {",
    "  acquire() { return acquireLocalLock(); },",
    "  release() { return releaseLocalLock(); },",
    "  state() { return { lockWritten, localLockToken }; },",
    "  setState(written, token) { lockWritten = written; localLockToken = token; },",
    "  setEnv(name, value) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }",
    "};"
  ].join("\n");
  const context = vm.createContext({
    fs,
    LOCK_FILE: lockFile,
    console: {
      log: (...args) => logs.push(args.map(String).join(" ")),
      warn: (...args) => logs.push(args.map(String).join(" ")),
      error: (...args) => logs.push(args.map(String).join(" "))
    },
    process: {
      pid: process.pid,
      env: {},
      kill: (pid, signal) => process.kill(pid, signal)
    }
  });
  vm.runInContext(code, context);
  return { lock: context.__lock, logs };
}

test("local-sync 锁：wx 原子占位、EEXIST 跳过、只释放自己的锁", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-lock-"));
  const lockFile = path.join(dir, ".local-sync.lock");
  try {
    const { lock, logs } = createLockHarness(lockFile);

    const first = lock.acquire();
    assert.deepEqual({ ok: first.ok, owned: first.owned }, { ok: true, owned: true });
    assert.equal(lock.state().lockWritten, true);
    assert.equal(fs.existsSync(lockFile), true);
    const ownRaw = fs.readFileSync(lockFile, "utf8");
    const own = JSON.parse(ownRaw);
    assert.deepEqual(Object.keys(own).sort(), ["pid", "startedAt", "token"]);
    assert.equal(own.pid, process.pid);

    const second = lock.acquire();
    assert.deepEqual({ ok: second.ok, owned: second.owned }, { ok: false, owned: false });
    assert.equal(fs.readFileSync(lockFile, "utf8"), ownRaw, "EEXIST 不得改写已有锁");

    lock.release();
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(lock.state().lockWritten, false);

    // 其他进程持有：release 不能误删
    const foreignRaw = JSON.stringify({
      pid: process.pid + 1,
      startedAt: new Date().toISOString(),
      token: "foreign"
    });
    fs.writeFileSync(lockFile, foreignRaw, "utf8");
    lock.setState(true, "mine");
    lock.release();
    assert.equal(fs.readFileSync(lockFile, "utf8"), foreignRaw, "不得删除其他进程的锁");

    // 活跃锁（当前 PID + 新 startedAt）：友好跳过，日志说明 PID
    const liveRaw = JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: "live"
    });
    fs.writeFileSync(lockFile, liveRaw, "utf8");
    logs.length = 0;
    const live = lock.acquire();
    assert.deepEqual({ ok: live.ok, owned: live.owned }, { ok: false, owned: false });
    assert.equal(fs.readFileSync(lockFile, "utf8"), liveRaw);
    assert.ok(
      logs.some(line => line.includes("已有本地同步任务正在运行") && line.includes(String(process.pid))),
      "活跃锁必须给出友好跳过提示"
    );

    // 父进程已持锁时子进程直接继承，不重复创建文件
    fs.rmSync(lockFile, { force: true });
    lock.setEnv("__LOCAL_SYNC_LOCK_INHERITED", "1");
    const inherited = lock.acquire();
    assert.deepEqual({ ok: inherited.ok, owned: inherited.owned }, { ok: true, owned: false });
    assert.equal(fs.existsSync(lockFile), false, "继承锁不得重复创建 canonical 锁");
    lock.setEnv("__LOCAL_SYNC_LOCK_INHERITED", undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local-sync 锁：陈旧/损坏/超 TTL 活锁一律安全拒绝且原样保留锁文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-stale-"));
  const lockFile = path.join(dir, ".local-sync.lock");
  const cases = [
    {
      name: "PID 不存活的陈旧锁",
      raw: JSON.stringify({ pid: 2147483647, startedAt: "2000-01-01T00:00:00.000Z", token: "dead" }),
      reason: "进程已不存活"
    },
    {
      name: "PID 存活但超过 TTL",
      raw: JSON.stringify({ pid: process.pid, startedAt: "2000-01-01T00:00:00.000Z", token: "old-live" }),
      reason: "进程仍存活"
    },
    {
      name: "损坏锁",
      raw: "{not-json",
      reason: "无法解析或读取锁内容"
    }
  ];
  try {
    const { lock, logs } = createLockHarness(lockFile);
    for (const item of cases) {
      fs.writeFileSync(lockFile, item.raw, "utf8");
      logs.length = 0;
      const state = lock.acquire();
      assert.deepEqual(
        { ok: state.ok, owned: state.owned },
        { ok: false, owned: false },
        `${item.name}：必须安全拒绝`
      );
      assert.equal(fs.readFileSync(lockFile, "utf8"), item.raw, `${item.name}：canonical 锁内容必须原样保留`);
      assert.ok(logs.some(line => line.includes(item.reason)), `${item.name}：日志必须说明拒绝原因`);
      assert.ok(logs.some(line => line.includes(lockFile)), `${item.name}：日志必须打印锁文件完整路径`);
      assert.ok(
        logs.some(line => line.includes("手动删除") && line.includes(".local-sync.lock")),
        `${item.name}：日志必须给出人工处理提示`
      );
      assert.deepEqual(fs.readdirSync(dir), [".local-sync.lock"], `${item.name}：不得产生 stale/隔离文件`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local-sync 锁：真实多进程同时抢无锁路径，只有一个进入 runMain", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-race-"));
  const lockFile = path.join(dir, ".local-sync.lock");
  const harnessPath = path.join(dir, "lock-harness.cjs");
  const goPath = path.join(dir, "go");
  const releasePath = path.join(dir, "release");
  const resultPaths = Array.from({ length: 4 }, (_, i) => path.join(dir, `result-${i}.json`));
  const children = [];
  try {
    fs.writeFileSync(harnessPath, buildLockChildHarness(lockFile), "utf8");
    resultPaths.forEach((resultPath, i) => {
      children.push(
        spawnLockHarness(harnessPath, ["race", path.join(dir, `ready-${i}`), goPath, resultPath, releasePath])
      );
    });
    fs.writeFileSync(goPath, "go");

    const results = resultPaths.map(resultPath => readJsonWhenReady(resultPath));
    for (const record of results) assert.equal(record.error, undefined, `子进程异常: ${record.error}`);

    const winners = results.filter(record => record.enteredRunMain);
    assert.equal(winners.length, 1, "同一时刻只能有一个进程进入 runMain");
    assert.ok(results.every(record => record.ok === record.owned), "没拿到锁的进程必须安全拒绝");

    const winnerIndex = results.indexOf(winners[0]);
    const held = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    assert.equal(held.pid, children[winnerIndex].pid, "canonical 锁必须属于唯一赢家");
    assert.ok(held.token, "锁必须带 token");
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes(".stale-")), [], "不得产生 stale 文件");

    fs.writeFileSync(releasePath, "release");
    const exits = await Promise.all(children.map(waitForExit));
    assert.deepEqual(exits, [0, 0, 0, 0], "所有子进程都必须正常退出");
    assert.equal(fs.existsSync(lockFile), false, "赢家释放后不得残留 canonical 锁");
    assert.equal(
      JSON.parse(fs.readFileSync(resultPaths[winnerIndex], "utf8")).released,
      true,
      "赢家必须在模拟 runMain 结束后释放自己的锁"
    );
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local-sync 锁：启动前已有陈旧锁时多进程全部安全拒绝且锁文件完全不变", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-stale-race-"));
  const lockFile = path.join(dir, ".local-sync.lock");
  const harnessPath = path.join(dir, "lock-harness.cjs");
  const goPath = path.join(dir, "go");
  const staleRaw = JSON.stringify({
    pid: 2147483647,
    startedAt: "2000-01-01T00:00:00.000Z",
    token: "stale"
  });
  const resultPaths = Array.from({ length: 4 }, (_, i) => path.join(dir, `result-${i}.json`));
  const children = [];
  try {
    fs.writeFileSync(lockFile, staleRaw, "utf8");
    const beforeStat = fs.statSync(lockFile);
    fs.writeFileSync(harnessPath, buildLockChildHarness(lockFile), "utf8");
    resultPaths.forEach(resultPath => {
      children.push(spawnLockHarness(harnessPath, ["stale", "", goPath, resultPath, ""]));
    });
    fs.writeFileSync(goPath, "go");

    const exits = await Promise.all(children.map(waitForExit));
    assert.deepEqual(exits, [0, 0, 0, 0], "安全拒绝必须正常退出");
    const results = resultPaths.map(resultPath => JSON.parse(fs.readFileSync(resultPath, "utf8")));
    for (const record of results) {
      assert.equal(record.error, undefined, `子进程异常: ${record.error}`);
      assert.equal(record.ok, false);
      assert.equal(record.owned, false);
      assert.equal(record.enteredRunMain, false, "陈旧锁存在时任何进程都不得进入 runMain");
    }

    assert.equal(fs.readFileSync(lockFile, "utf8"), staleRaw, "canonical 锁内容必须逐字节不变");
    assert.equal(fs.statSync(lockFile).size, beforeStat.size, "canonical 锁文件大小必须不变");
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes(".stale-")), [], "不得产生任何 stale 文件");
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local-sync 锁：runMain 异常时 finally 仍释放自己的锁", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-exception-"));
  const lockFile = path.join(dir, ".local-sync.lock");
  const harnessPath = path.join(dir, "lock-harness.cjs");
  const goPath = path.join(dir, "go");
  const resultPath = path.join(dir, "result.json");
  let child = null;
  try {
    fs.writeFileSync(harnessPath, buildLockChildHarness(lockFile), "utf8");
    child = spawnLockHarness(harnessPath, ["exception", "", goPath, resultPath, ""]);
    fs.writeFileSync(goPath, "go");
    const exitCode = await waitForExit(child);
    assert.equal(exitCode, 1, "模拟异常必须以非零状态退出");
    const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    assert.match(result.error, /模拟 runMain 异常/);
    assert.equal(fs.existsSync(lockFile), false, "异常退出路径必须释放本进程的锁");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local-sync 在拿锁前不做任何网络/输入/编译操作，且不自动接管已有锁", () => {
  const mainStart = localSyncSrc.indexOf("async function main() {");
  const runMainStart = localSyncSrc.indexOf("async function runMain() {");
  assert.ok(runMainStart > 0 && mainStart > runMainStart, "缺少 runMain/main 包装结构");

  const runMainBody = localSyncSrc.slice(runMainStart, mainStart);
  const wrapper = localSyncSrc.slice(mainStart);

  // 所有副作用都在 runMain 内，而 runMain 只被 wrapper 的 try 调用一次
  assert.ok(runMainBody.includes("fs.rmSync(INPUT_JSON_PATH, { force: true })"));
  assert.ok(runMainBody.includes("isProxyReachable(process.env.HTTPS_PROXY)"));
  assert.ok(runMainBody.includes("/ingest/sync-lock/acquire"));
  assert.ok(runMainBody.includes("/ingest/sync-state"));
  assert.ok(runMainBody.includes("spawn(process.execPath, [tscBin]"));
  assert.ok(!runMainBody.includes("acquireLocalLock()"), "runMain 内不得再抢锁");
  assert.ok(!runMainBody.includes("writeFileSync(LOCK_FILE"), "runMain 内不得再写锁");
  assert.equal((localSyncSrc.match(/await runMain\(\)/g) || []).length, 1);

  const acquireAt = wrapper.indexOf("acquireLocalLock()");
  const runMainAt = wrapper.indexOf("await runMain()");
  const releaseAt = wrapper.indexOf("releaseLocalLock()");
  assert.ok(acquireAt > 0, "wrapper 必须先抢锁");
  assert.ok(acquireAt < runMainAt, "锁必须先于 runMain（INPUT/代理/网络/编译）");
  assert.ok(runMainAt < releaseAt, "释放必须在 runMain 之后");
  assert.match(wrapper, /try \{\s*await runMain\(\);\s*\} finally \{/);

  assert.match(localSyncSrc, /flag: "wx"/, "本地锁必须用 wx 原子创建");
  assert.match(localSyncSrc, /err\?\.code === "EEXIST"/);
  assert.match(localSyncSrc, /__LOCAL_SYNC_LOCK_INHERITED/);
  assert.match(localSyncSrc, /if \(lockState\.owned && !retainLocalLockOnExit\) releaseLocalLock\(\);/);
  assert.ok(!localSyncSrc.includes("if (lockWritten) {"), "旧的内层锁释放必须移除");

  // 不得再保留 rename/quarantine/恢复式自动接管；EEXIST 后只读诊断
  assert.ok(!localSyncSrc.includes("quarantine"), "不得保留 quarantine 隔离实现");
  assert.ok(!localSyncSrc.includes("takeoverStaleLocalLock"), "不得保留自动接管实现");
  assert.ok(!localSyncSrc.includes("restoreQuarantinedLock"), "不得保留恢复隔离文件实现");
  assert.ok(!localSyncSrc.includes("lockIdentity"), "不得保留 rename 身份校验辅助函数");
  assert.ok(!localSyncSrc.includes(".stale-"), "锁模块不得生成 stale 隔离文件名");

  const acquireBody = extractFunction(localSyncSrc, "acquireLocalLock");
  assert.ok(
    !/fs\.(unlinkSync|renameSync|copyFileSync)/.test(acquireBody),
    "EEXIST 后不得删除/移动/恢复 canonical 锁文件"
  );
  assert.match(acquireBody, /readLocalLock\(\)/, "EEXIST 后必须只读检查现有锁");
  assert.match(acquireBody, /isPidAlive\(lockData\.pid\)/, "必须区分 PID 是否存活");
  assert.match(acquireBody, /LOCK_FILE/, "人工处理提示必须包含完整锁文件路径");
  assert.match(acquireBody, /手动删除/, "陈旧/损坏锁必须提示人工删除");
  assert.match(acquireBody, /\.local-sync\.lock/, "提示必须点名 .local-sync.lock");
  assert.equal(
    (localSyncSrc.match(/fs\.writeFileSync\(\s*LOCK_FILE,/g) || []).length,
    1,
    "canonical 锁只允许 tryCreateLocalLock 用 wx 创建一次"
  );

  // 锁内容只允许 pid/startedAt/token，绝不带 cookie/apiSecret
  const lockWriteBody = extractFunction(localSyncSrc, "tryCreateLocalLock");
  assert.match(lockWriteBody, /JSON\.stringify\(\{ pid: process\.pid, startedAt: new Date\(\)\.toISOString\(\), token \}\)/);
  assert.ok(!/cookie|apiSecret|zhihu/i.test(lockWriteBody), "锁文件不得写入任何凭据");

  const releaseBody = extractFunction(localSyncSrc, "releaseLocalLock");
  assert.match(releaseBody, /data\.pid !== process\.pid/);
  assert.match(releaseBody, /data\.token !== token/);
  assert.equal((releaseBody.match(/fs\.unlinkSync\(LOCK_FILE\)/g) || []).length, 1);
});

// ---------------------------------------------------------------------------
// full-local-harvest：评论补采候选覆盖「第一页 20 条」截断
// ---------------------------------------------------------------------------
test("评论补采候选同时覆盖 roots*3<评论数 与 评论数>20 且 roots=20，且不泛化", () => {
  // REPAIR_CANDIDATE_SQL 以 .join("\n") 收尾，不能用只认 `];` 的 extractConstArray
  const sqlArray = /const\s+REPAIR_CANDIDATE_SQL\s*=\s*(\[[\s\S]*?\])\s*\.join/.exec(harvestSrc);
  assert.ok(sqlArray, "缺少 REPAIR_CANDIDATE_SQL 数组定义");
  const sql = Array.from(vm.runInNewContext(sqlArray[1])).join("\n");

  // 原判定必须保留（roots=0 只可能从这里命中，不会被新分支宽泛纳入）
  assert.match(sql, /COALESCE\(r\.roots, 0\) \* 3 < c\.comment_count/, "原判定必须保留");
  assert.match(sql, /COALESCE\(r\.roots, 0\) < 50/, "原判定的 roots<50 上限必须保留");
  // 新判定：精确的 20 条截断签名
  assert.match(sql, /c\.comment_count > 20 AND COALESCE\(r\.roots, 0\) = 20/, "必须覆盖第一页 20 条截断");
  assert.ok(!/roots, 0\) <= 20/.test(sql), "不得把截断判定放宽成 <=20");
  assert.ok(
    !/COALESCE\(r\.roots, 0\) < c\.comment_count(?! \* 3)/.test(sql),
    "不得泛化成「根评论 < 评论总数就重抓」"
  );

  // 用内存 SQLite 按真实数据形态验证候选集合（不触碰任何本地/远端 D1 文件）
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE contents (
        pk TEXT PRIMARY KEY, source_type TEXT NOT NULL, comment_count INTEGER NOT NULL, is_deleted INTEGER NOT NULL
      );
      CREATE TABLE comments (
        id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, is_deleted INTEGER NOT NULL
      );
    `);
    const insertContent = db.prepare(
      "INSERT INTO contents (pk, source_type, comment_count, is_deleted) VALUES (?, ?, ?, ?)"
    );
    const insertRoot = db.prepare(
      "INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, ?, NULL, 0)"
    );
    const insertReply = db.prepare(
      "INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, ?, ?, 0)"
    );
    const seed = (pk, type, commentCount, roots, deleted = 0) => {
      insertContent.run(pk, type, commentCount, deleted);
      for (let i = 0; i < roots; i += 1) insertRoot.run(`${pk}-r${i}`, pk);
    };

    seed("answer:1", "answer", 21, 20); // 命中新判定
    seed("answer:2", "answer", 20, 20); // 未超过 20，不命中
    seed("answer:3", "answer", 5, 0); // 仅命中原判定（roots=0 不应被新分支纳入）
    seed("answer:4", "answer", 100, 40); // 回复占比高，120<100 不成立
    seed("answer:5", "answer", 130, 40); // 命中原判定
    seed("answer:6", "answer", 1000, 60); // roots<50 不成立
    seed("article:7", "article", 30, 20); // 文章同样覆盖
    seed("answer:8", "answer", 21, 21); // roots 不是 20，不命中
    seed("pin:9", "pin", 21, 20); // 非 answer/article
    seed("answer:10", "answer", 21, 20, 1); // 已删除
    seed("answer:11", "answer", 100, 20); // 真实 20 条根评论 + 大量回复：已知可接受误报，会重抓一次
    // 楼中楼不计入 roots
    for (let i = 0; i < 10; i += 1) insertReply.run(`answer:1-c${i}`, "answer:1", "answer:1-r0");

    const pks = db.prepare(sql).all().map((row) => row.pk);
    assert.deepEqual(pks, ["answer:1", "answer:11", "answer:3", "answer:5", "article:7"]);
  } finally {
    db.close();
  }
});

test("full-local-harvest --repair-images 在拿实例锁前转交独立脚本，且不改写阶段进度", () => {
  assert.match(harvestSrc, /if \(opts\.repairImages\)/, "必须提供 --repair-images 分流");
  assert.match(harvestSrc, /repair-local-images\.mjs/, "必须转交独立脚本");
  const branchAt = harvestSrc.indexOf("if (opts.repairImages)");
  const lockAt = harvestSrc.indexOf("if (!acquireInstanceLock())");
  assert.ok(branchAt > 0 && lockAt > branchAt, "图片补采必须在实例锁之前分流");
  const branch = harvestSrc.slice(branchAt, lockAt);
  assert.match(branch, /runRepairImagesMode\(\)/);
  assert.ok(!branch.includes("repairMax"), "图片补采不能被 --repair-max 限制");
  assert.ok(!branch.includes("writeProgress"), "图片补采不得写阶段进度");

  // 图片参数由独立的转交函数透传（不与评论补采/阶段状态机共用参数）
  const delegate = extractFunction(harvestSrc, "runRepairImagesMode");
  assert.match(delegate, /repair-local-images\.mjs/);
  assert.match(delegate, /--image-batch-size=\$\{opts\.imageBatchSize\}/);
  assert.match(delegate, /--image-max-batches=\$\{opts\.imageMaxBatches\}/);
  assert.match(delegate, /opts\.imageScanOnly/);
  assert.match(delegate, /opts\.dryRun/);
  assert.ok(!delegate.includes("repairMax"), "图片补采不能被 --repair-max 限制");

  // 评论补采的风控中断仍必须以非零退出（不能被当成成功）
  assert.match(harvestSrc, /process\.exitCode = ok \? 0 : 1;/);
});

// ---------------------------------------------------------------------------
// repair-local-images：与 Worker 生产图片身份规则逐字一致
// ---------------------------------------------------------------------------
const repairImagesSrc = readScript("scripts/repair-local-images.mjs");
const imagesProductionSrc = readScript("apps/worker/src/services/images.ts");

/** 提取 `const NAME = ...;` 源码片段（可跨行，不含裸分号） */
function extractConstSource(src, name) {
  const match = new RegExp(`const\\s+${name}\\s*=\\s*[^;]+;`).exec(src);
  assert.ok(match, `源码中缺少常量 ${name}`);
  return match[0];
}

/** 提取 `const NAME = <expr>;` 的右值并在独立上下文求值 */
function evalConstRhs(src, name) {
  const match = new RegExp(`const\\s+${name}\\s*=\\s*`).exec(src);
  assert.ok(match, `源码中缺少常量 ${name}`);
  const start = match.index + match[0].length;
  const end = src.indexOf(";", start);
  assert.ok(end > start, `常量 ${name} 缺少结束分号`);
  return vm.runInNewContext(`(${src.slice(start, end)})`);
}

function loadRepairImagePure() {
  const extraSource = [
    "IMAGE_KEY_PREFIX",
    "IMAGE_API_PREFIX",
    "MAX_IMAGES_PER_CONTENT",
    "ALLOWED_IMAGE_EXTENSIONS",
    "LOCAL_IMAGE_SRC_RE"
  ]
    .map((name) => extractConstSource(repairImagesSrc, name))
    .join("\n");
  const names = [
    "isZhihuImageUrl",
    "imageIdentity",
    "extensionFromUrl",
    "toFetchableUrl",
    "extractImgSources",
    "sha256Hex",
    "imageObjectKeyForUrl",
    "localImageObjectName",
    "planContentImageTasks",
    "clampImageBatchSize",
    "clampImageMaxBatches",
    "assertLocalWorkerUrl",
    "normalizeBatchResult"
  ];
  const code = [
    extraSource,
    ...names.map((name) => extractFunction(repairImagesSrc, name)),
    `globalThis.__pure = { ${names.join(", ")} };`
  ].join("\n\n");
  const context = vm.createContext({ createHash, URL });
  vm.runInContext(code, context);
  return context.__pure;
}

test("图片身份规则与 Worker 生产实现逐字等价（常量/正则/扩展名归一）", () => {
  // 允许扩展名集合、单篇上限、R2/站内路径前缀必须完全一致
  assert.deepEqual(
    [...evalConstRhs(repairImagesSrc, "ALLOWED_IMAGE_EXTENSIONS")].sort(),
    [...evalConstRhs(imagesProductionSrc, "ALLOWED_EXTENSIONS")].sort(),
    "允许的图片扩展名必须与生产一致"
  );
  assert.equal(
    evalConstRhs(repairImagesSrc, "MAX_IMAGES_PER_CONTENT"),
    evalConstRhs(imagesProductionSrc, "MAX_IMAGES_PER_CONTENT"),
    "单篇图片上限必须与生产一致"
  );
  assert.equal(
    evalConstRhs(repairImagesSrc, "IMAGE_KEY_PREFIX"),
    evalConstRhs(imagesProductionSrc, "IMAGE_KEY_PREFIX"),
    "R2 图片对象前缀必须与生产一致"
  );
  assert.equal(
    evalConstRhs(repairImagesSrc, "IMAGE_API_PREFIX"),
    evalConstRhs(imagesProductionSrc, "IMAGE_API_PREFIX"),
    "站内图片路径前缀必须与生产一致"
  );

  // 身份串/扩展名/可抓取 URL/图片提取四条规则必须逐字沿用生产实现
  const identityChain = '.replace(/^\\/+/, "").replace(/_\\d+w(?=\\.[^./]+$)/i, "")';
  const extMatch = "pathname.match(/\\.([a-z0-9]+)$/i)";
  const jpegRule = 'ext === "jpeg" ? "jpg" : ext';
  // 生产实现已增强为兼容数字/十六进制字符引用（&#38; / &#x26;）；本地脚本仍沿用旧规则
  const ampRule = 'src.trim().replace(/&(?:amp|#38|#x0*26);/gi, "&")';
  const ampRuleLocal = 'src.trim().replace(/&amp;/gi, "&")';
  const imgTagRe = "const tagRe = /<img\\b[^>]*>/gi;";
  const imgSrcAttrRe = `const srcAttrRe = /\\ssrc\\s*=\\s*(?:"([^"]*)"|'([^']*)')/i;`;
  const hostRule = 'host === "zhimg.com" || host.endsWith(".zhimg.com")';
  for (const snippet of [identityChain, extMatch, jpegRule, imgTagRe, imgSrcAttrRe, hostRule]) {
    assert.ok(imagesProductionSrc.includes(snippet), `生产图片规则缺少预期片段：${snippet}`);
    assert.ok(repairImagesSrc.includes(snippet), `本地脚本必须沿用生产片段：${snippet}`);
  }
  assert.ok(imagesProductionSrc.includes(ampRule), "生产图片规则必须兼容 &#38; / &#x26; 数字字符引用");
  assert.ok(repairImagesSrc.includes(ampRuleLocal), "本地脚本仍沿用 &amp; 还原规则");
  assert.ok(imagesProductionSrc.includes('parsed.protocol !== "https:"'));
  assert.ok(repairImagesSrc.includes('parsed.protocol !== "https:"'));

  // sha256 必须是 UTF-8 小写 hex（与 Worker utils/hash.ts 的 crypto.subtle 结果一致）
  const pure = loadRepairImagePure();
  assert.equal(pure.sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(pure.sha256Hex("v2-abc.jpg"), "52ad864b4bd98cc6f92dd9863da543cd7e1f92c6512cd562bb7a5c8e0c4263d0");
  assert.equal(
    pure.imageObjectKeyForUrl("https://pic1.zhimg.com/v2-abc_720w.jpg?source=1"),
    "images/52ad864b4bd98cc6f92dd9863da543cd7e1f92c6512cd562bb7a5c8e0c4263d0.jpg"
  );
  assert.equal(pure.imageIdentity("https://picx.zhimg.com/v2-abc_720w.jpg?x=1"), "v2-abc.jpg");
});

test("图片任务规划：外链按身份去重入队，站内路径绝不二次哈希", () => {
  const pure = loadRepairImagePure();
  const url = "https://pic1.zhimg.com/v2-abc_720w.jpg?source=1";
  const expectedKey = pure.imageObjectKeyForUrl(url);

  // 1) 对象缺失 → 生成一条任务
  const missing = pure.planContentImageTasks(`<p>a<img src="${url}">b</p>`, {
    objectExists: () => false,
    findTask: () => null
  });
  assert.equal(missing.tasks.length, 1);
  assert.equal(missing.tasks[0].objectKey, expectedKey);
  assert.equal(missing.tasks[0].imageUrl, url);
  assert.equal(missing.counts.externalUrls, 1);
  assert.equal(missing.counts.newTasks, 1);

  // 2) 对象已存在 → 不入队
  const backedUp = pure.planContentImageTasks(`<img src="${url}">`, {
    objectExists: (key) => key === expectedKey,
    findTask: () => null
  });
  assert.equal(backedUp.tasks.length, 0);
  assert.equal(backedUp.counts.externalBackedUp, 1);

  // 3) 同一路径不同子域/尺寸只算一张
  const duplicated = pure.planContentImageTasks(
    '<img src="https://pic1.zhimg.com/v2-abc_720w.jpg?source=1"><img src="https://picx.zhimg.com/v2-abc.jpg?sign=2">',
    { objectExists: () => false, findTask: () => null }
  );
  assert.equal(duplicated.tasks.length, 1);
  assert.equal(duplicated.counts.externalUrls, 2);

  // 4) 已改写的站内路径缺对象且没有任务行：不可恢复，跳过且绝不生成新对象名
  const localName = `${"a".repeat(64)}.jpg`;
  const localMissing = pure.planContentImageTasks(`<img src="/api/images/${localName}">`, {
    objectExists: () => false,
    findTask: () => null
  });
  assert.equal(localMissing.tasks.length, 0);
  assert.equal(localMissing.counts.localPaths, 1);
  assert.equal(localMissing.counts.skipped["local-path-no-task"], 1);
  assert.ok(!JSON.stringify(localMissing.tasks).includes("/api/images/"), "站内路径不得被当成外链");

  // 5) 站内路径缺对象但本地任务行是 pending：交给现有队列消费
  const localPending = pure.planContentImageTasks(`<img src="/api/images/${localName}">`, {
    objectExists: () => false,
    findTask: () => ({ imageUrl: url, status: "pending" })
  });
  assert.equal(localPending.tasks.length, 0);
  assert.equal(localPending.counts.localTaskPending, 1);

  // 6) failed / done 的旧行不会本次复活，单独计入跳过
  const localFailed = pure.planContentImageTasks(`<img src="/api/images/${localName}">`, {
    objectExists: () => false,
    findTask: () => ({ imageUrl: url, status: "failed" })
  });
  assert.equal(localFailed.counts.skipped["local-path-failed-task"], 1);
  const localDone = pure.planContentImageTasks(`<img src="/api/images/${localName}">`, {
    objectExists: () => false,
    findTask: () => ({ imageUrl: url, status: "done" })
  });
  assert.equal(localDone.counts.skipped["local-path-done-without-object"], 1);

  // 7) 外链已有 failed 行：不重复入队，等生产冷却逻辑处理
  const externalFailed = pure.planContentImageTasks(`<img src="${url}">`, {
    objectExists: () => false,
    findTask: () => ({ imageUrl: url, status: "failed" })
  });
  assert.equal(externalFailed.tasks.length, 0);
  assert.equal(externalFailed.counts.skipped["external-failed-task"], 1);
});

test("图片任务规划：协议相对地址被还原、无扩展名/非知乎域名/超上限都只统计不猜", () => {
  const pure = loadRepairImagePure();

  // 协议相对地址补 https: 后才可抓取
  const protocolRelative = pure.planContentImageTasks(
    '<img src="//pic1.zhimg.com/v2-rel.png?x=1&amp;y=2">',
    { objectExists: () => false, findTask: () => null }
  );
  assert.equal(protocolRelative.tasks.length, 1);
  assert.ok(protocolRelative.tasks[0].imageUrl.startsWith("https://pic1.zhimg.com/"));
  assert.ok(protocolRelative.tasks[0].imageUrl.includes("&y=2"), "&amp; 必须还原成 &");

  // 无扩展名：保留现状（不猜 Content-Type、不生成对象名）
  const noExt = pure.planContentImageTasks('<img src="https://pic1.zhimg.com/v2-noext">', {
    objectExists: () => false,
    findTask: () => null
  });
  assert.equal(noExt.tasks.length, 0);
  assert.equal(noExt.counts.skipped["no-extension"], 1);

  // 非知乎域名 / 非 https 一律跳过
  const other = pure.planContentImageTasks(
    '<img src="https://evil.example.com/a.jpg"><img src="http://pic1.zhimg.com/v2-http.jpg">',
    { objectExists: () => false, findTask: () => null }
  );
  assert.equal(other.tasks.length, 0);
  assert.equal(other.counts.skipped["non-zhihu"], 2);

  // 超过 50 张时与生产一致：只处理前 50 个候选，其余计入 over-limit
  const many = Array.from({ length: 55 }, (_, i) => `<img src="https://pic1.zhimg.com/v2-${i}.jpg">`).join("");
  const capped = pure.planContentImageTasks(many, { objectExists: () => false, findTask: () => null });
  assert.equal(capped.tasks.length, 50);
  assert.equal(capped.counts.externalUrls, 50);
  assert.equal(capped.counts.skipped["over-limit"], 5);

  // 空正文/无图片直接返回空计划
  assert.equal(pure.planContentImageTasks("", { objectExists: () => false, findTask: () => null }).tasks.length, 0);
  assert.equal(
    pure.planContentImageTasks("<p>no image</p>", { objectExists: () => false, findTask: () => null }).tasks.length,
    0
  );
});

test("图片补采参数收敛：batch-size 1..100、max-batches >=0、只允许 loopback Worker", () => {
  const pure = loadRepairImagePure();
  assert.equal(pure.clampImageBatchSize(20), 20);
  assert.equal(pure.clampImageBatchSize(0), 1);
  assert.equal(pure.clampImageBatchSize(101), 100);
  assert.equal(pure.clampImageBatchSize(Number.NaN), 20);
  assert.equal(pure.clampImageBatchSize("30"), 30);

  assert.equal(pure.clampImageMaxBatches(0), 0);
  assert.equal(pure.clampImageMaxBatches(5), 5);
  assert.equal(pure.clampImageMaxBatches(-3), 0);
  assert.equal(pure.clampImageMaxBatches(Number.NaN), 0);

  assert.equal(pure.assertLocalWorkerUrl("http://127.0.0.1:18787"), "http://127.0.0.1:18787");
  assert.equal(pure.assertLocalWorkerUrl("http://localhost:18787"), "http://localhost:18787");
  assert.throws(() => pure.assertLocalWorkerUrl("https://zhihu-backup.pages.dev"), /拒绝非 loopback/);

  // vm 里创建的对象原型属于另一个 realm，逐字段比较而不是 deepEqual
  const batch = pure.normalizeBatchResult({ claimed: 20, done: 19, failed: 0, retry: 1 });
  assert.equal(batch.claimed, 20);
  assert.equal(batch.done, 19);
  assert.equal(batch.failed, 0);
  assert.equal(batch.retry, 1);
  for (const empty of [pure.normalizeBatchResult({}), pure.normalizeBatchResult(null)]) {
    assert.equal(empty.claimed, 0);
    assert.equal(empty.done, 0);
    assert.equal(empty.failed, 0);
    assert.equal(empty.retry, 0);
  }
});

test("repair-local-images 只写本地 image_tasks、只连 loopback、临时 SQL 必清理", () => {
  const src = repairImagesSrc;

  // 绝不出现远端执行标志，且唯一硬编码的地址是 loopback
  assert.ok(!src.includes("--remote"), "源码不得出现任何远端执行标志");
  assert.ok(!/https:\/\//.test(src), "源码不得硬编码任何远端地址");
  assert.equal((src.match(/http:\/\//g) || []).length, 1, "唯一允许的地址是 loopback Worker");
  assert.match(src, /const LOCAL_WORKER_URL = "http:\/\/127\.0\.0\.1:\d+";/);
  assert.match(src, /assertLocalWorkerUrl\(LOCAL_WORKER_URL\)/);
  assert.equal((src.match(/\bfetch\(/g) || []).length, 1, "只允许一个 fetch 出口");
  assert.match(src, /fetchJson\(`\$\{LOCAL_WORKER_URL\}\$\{pathname\}`/);

  // 只写 image_tasks，且必须幂等
  assert.match(src, /INSERT OR IGNORE INTO image_tasks/);
  assert.match(src, /\(content_pk, image_url, object_key, status, attempts, created_at, updated_at\)/);
  assert.ok(!/INTO\s+contents\b/i.test(src), "不得写 contents");
  assert.ok(!/UPDATE\s+contents\b/i.test(src), "不得改 contents");
  assert.ok(!/content_hash\s*=/i.test(src), "不得改 content_hash");
  assert.ok(!/\/ingest\/content/.test(src), "不得重新入库正文");

  // 写库走 wrangler 本地 SQL 文件，且 SQL 文件与临时目录都在 finally 清理
  assert.match(src, /"d1", "execute", DB_NAME, "--local", "--yes", `--file=\$\{sqlPath\}`/);
  assert.match(src, /fs\.rmSync\(sqlPath, \{ force: true \}\)/);
  assert.match(src, /fs\.rmSync\(tempDir, \{ recursive: true, force: true \}\)/);
  assert.match(src, /fs\.mkdtempSync\(path\.join\(os\.tmpdir\(\)/);

  // 显式模式标记 + 只读打开的本地库
  assert.match(src, /if \(!opts\.repairImages\)/);
  assert.match(src, /readonly: true, fileMustExist: true/);
  assert.match(src, /query_only = ON/);

  // 日志里不得出现图片外链 / HTML / 正文 / cookie
  assert.ok(!/cookie/i.test(src), "脚本不得处理 cookie");
  const logLines = src.split("\n").filter((line) => /console\.(log|error|warn)\(|(^|\s)log\(/.test(line));
  for (const line of logLines) {
    assert.ok(!line.includes("imageUrl"), `日志不得打印图片外链: ${line.trim()}`);
    assert.ok(!line.includes("image_url"), `日志不得打印外链字段: ${line.trim()}`);
  }
  assert.ok(!/JSON\.stringify\([^)]*tasks/.test(src), "不得把任务外链序列化进日志");
  assert.ok(!/JSON\.stringify\([^)]*html/.test(src), "不得把 HTML 序列化进日志");

  // 只有两个带鉴权的本地端点；健康检查走 /api/stats
  const endpoints = [...src.matchAll(/localRequest\(\s*"([^"]+)"/g)].map((match) => match[1]).sort();
  assert.deepEqual(endpoints, ["/ingest/image-batch", "/ingest/sync-state"]);
  assert.match(src, /fetchJson\(`\$\{LOCAL_WORKER_URL\}\/api\/stats`/);
});

// ---------------------------------------------------------------------------
// run-comment-repair / repair-upvotes-and-gaps / crawler 安全回归
// ---------------------------------------------------------------------------
test("run-comment-repair 对非风控单条告警使用进程内 sessionDeferredSet 延后，既不写死 skippedPks 也不原地死循环", () => {
  const repairSrc = readScript("scripts/run-comment-repair.mjs");
  assert.match(repairSrc, /const sessionDeferredSet = new Set\(\)/);
  assert.match(repairSrc, /!sessionDeferredSet\.has\(x\.pk\)/);
  assert.match(repairSrc, /sessionDeferredSet\.add\(pk\)/);
  assert.ok(!repairSrc.includes("progress.skippedPks.push(pk)"), "单条瞬时告警不得永久写入 skippedPks");
});

test("crawler 与补抓脚本统一过滤无效 question.id 并处理楼中楼关闭/空页", () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const gapRepairSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");

  const metaFns = loadPureFunctions(
    crawlerSrc.replace("function resolveAnswerQuestionMeta(question: any, answerId: string | number)", "function resolveAnswerQuestionMeta(question, answerId)"),
    ["resolveAnswerQuestionMeta"]
  );
  for (const badQ of [{ id: undefined, title: "T" }, { id: "undefined", title: "T" }, { id: "null", title: "T" }]) {
    const res = metaFns.resolveAnswerQuestionMeta(badQ, "123");
    assert.equal(res.sourceUrl, "https://www.zhihu.com/answer/123");
    assert.equal(res.question, undefined);
  }
  const validMeta = metaFns.resolveAnswerQuestionMeta({ id: 456, title: "有效问题" }, "123");
  assert.equal(validMeta.sourceUrl, "https://www.zhihu.com/question/456/answer/123");
  assert.equal(validMeta.question.id, "456");
  assert.equal(metaFns.resolveAnswerQuestionMeta({ id: 456, title: null }, "123").question.title, "");

  // 确认不再残留裸拼 /question/${...question?.id}/answer/
  assert.ok(!crawlerSrc.includes("${item.question?.id}/answer/"));
  assert.ok(!crawlerSrc.includes("${target.question?.id}/answer/"));
  assert.match(gapRepairSrc, /qId !== "undefined" && qId !== "null"/);
  assert.match(gapRepairSrc, /typeof item\.question\?\.title === "string"/);

  // syncHotCommentsForContent 楼中楼需识别闭评错误且在非 is_end 空页置位 cIncomplete
  const syncBody = crawlerSrc.slice(crawlerSrc.indexOf("export async function syncHotCommentsForContent("));
  const childLoop = syncBody.slice(0, syncBody.indexOf("rootsBuffer.push("));
  assert.match(childLoop, /\/已关闭评论\/\.test\(errMsg\)/);
  assert.match(childLoop, /if \(!chIsEnd\) cIncomplete = true;/);

  // 1) fetchStoredCommentState + shouldSyncCommentsDeep：0 子评论根、闭评冻结(is_complete=2)与足够评论总量不反复重抓
  assert.match(crawlerSrc, /Number\(row\.child_count\) > 0 && Number\(row\.is_complete \?\? 0\) === 0/);
  assert.match(crawlerSrc, /if \(state\.storedComments >= expected\) return false;/);

  // 2) postCommentsByRoot 只因 circuitBroken 中断（含空 roots 全量对账），不在 riskExhausted 时丢弃内存已抓批次
  const postRootBlock = crawlerSrc.slice(
    crawlerSrc.indexOf("async function postCommentsByRoot("),
    crawlerSrc.indexOf("function shouldSyncComments(")
  );
  assert.match(postRootBlock, /if \(stats\.circuitBroken\)/);
  assert.match(postRootBlock, /if \(!partial\) \{\s*if \(stats\.circuitBroken\)/);
  assert.ok(!postRootBlock.includes("stats.riskExhausted"));
  assert.match(crawlerSrc, /if \(\/已关闭评论\/\.test\(errMsg\)\)[\s\S]{0,180}if \(rootPages === 0\) \{\s*rootEnded = true;\s*\} else \{\s*cIncomplete = true;\s*\}/);
  assert.match(syncBody, /const res = await postCommentsByRoot\(contentPk, \[\], \{ partial: false, allRootIds \}\);\s*if \(res\.aborted\)/);

  // 3) 关注答主分页跟随 paging.next 或步长 batchLimit，不再按 data.length 跃迁
  const followAnswersSection = crawlerSrc.slice(crawlerSrc.indexOf("async function runFollowingScraperBody("));
  assert.ok(!followAnswersSection.includes("aOffset += (aJson.data?.length"), "不得再用 data.length 推进服务端分页 offset");

  // 4) zhihu-fetch 网络重试耗尽必须传 isLastAttempt 计入 riskExhausted
  const fetchSrc = readScript("apps/apify-crawler/src/zhihu-fetch.ts");
  assert.match(fetchSrc, /throw recordFailure\(\s*"network",\s*0,\s*label,[\s\S]{0,120}\bisLastAttempt\b/);
});

test("upload / local-sync / repair-comments / download-images 安全回归", () => {
  // 1) upload-to-cloudflare 分片切换后必须重置 pendingText，避免跨分片重复行
  assert.match(uploadSrc, /flushChunk\(\);\s*\/\/[^\n]*\n\s*pendingText = rowSql;\s*pendingBytes =/);

  // 2) local-sync runMain 内注册 SIGINT/SIGTERM 清理并在 finally 解绑；等待子进程退出并先放云锁再放本地锁
  //    必须用 process.on：等待子进程优雅退出期间收到二次信号时，once 已注销会让 Node 直接强杀本进程
  assert.match(localSyncSrc, /process\.on\("SIGINT", handleSignal\)/);
  assert.match(localSyncSrc, /process\.on\("SIGTERM", handleSignal\)/);
  assert.doesNotMatch(localSyncSrc, /process\.once\("SIGINT", handleSignal\)/);
  assert.match(localSyncSrc, /process\.off\("SIGINT", handleSignal\)/);
  assert.match(localSyncSrc, /childToStop\.once\("close", onChildClose\)/);
  assert.match(
    localSyncSrc,
    /await emergencyReleaseCloudLock\(\)[\s\S]{0,600}else if \(ownsLocalLock\) \{\s*\n\s*releaseLocalLock\(\);/
  );
  assert.match(localSyncSrc, /spawn\(process\.execPath, \[tscBin\][\s\S]{0,120}activeChild = p;/);

  // 3) run-comment-repair 分离 stdout/stderr 行缓冲并解析显式 status 标签
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  assert.match(repairCommentsSrc, /let stdoutBuf = "";\s*let stderrBuf = "";/);
  assert.match(repairCommentsSrc, /\\\[status=\(ok\|closed\|failed\)\\\]/);

  // 4) download-images-direct 对 --retry-failed 重置起点 attempts=0 并写回 nextAttempts
  const dlDirectSrc = readScript("scripts/download-images-direct.mjs");
  assert.match(dlDirectSrc, /row\.status === "failed"\s*\?\s*0\s*:/);
  assert.match(dlDirectSrc, /const nextAttempts = t\.attempts \+ 1;/);
});

// ---------------------------------------------------------------------------
// 新增回归：P0-2 / P1-2 / P1-3 / P1-6 / P1-7 / P1-8 / P2-3 / P2-4 / P2-7
// ---------------------------------------------------------------------------
test("[P0-2][P1-8][P2-3][P2-4][P2-7] crawler/main.ts 与补抓脚本安全回归", () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const gapRepairSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");

  // P0-2 / 4A P0-2：runScraperBody 与 syncHotCommentsForContent 子评论遇闭评/报错绝不置 chIsEnd=true，且严格仅凭 !chClosed && !childFailed && chIsEnd 判定 childrenComplete
  assert.equal(
    (crawlerSrc.match(/childrenComplete = !chClosed && !childFailed && chIsEnd;/g) || []).length,
    2,
    "runScraperBody 与 syncHotCommentsForContent 必须统一使用 !chClosed && !childFailed && chIsEnd 门控 childrenComplete"
  );
  assert.ok(
    !/if\s*\(\/已关闭评论\/\.test\(errMsg\)\)\s*\{\s*console\.log\([^\n]*子评论[^\n]*\);\s*chIsEnd = true;/m.test(crawlerSrc),
    "子评论闭评不得再置 chIsEnd = true"
  );

  // P1-8：runScraperBody 支持 order_by=ts 首页空页回退 order_by=score 与第 0 页空页清零对账
  const scraperBody = crawlerSrc.slice(
    crawlerSrc.indexOf("async function runScraperBody("),
    crawlerSrc.indexOf("export async function runArticleScraper(")
  );
  assert.match(scraperBody, /const canFallbackScore = cfg\.commentsMyAnswers === "full" && rootPages === 0 && currentOrderBy === "ts";/);
  assert.match(scraperBody, /\.\.\.\(canFallbackScore \? \{ allowEmptyPage: true \} : \{\}\)/);
  assert.match(scraperBody, /fellBackToScore = true;\s*cIncomplete = true;\s*currentOrderBy = "score";\s*cNextUrl = buildRootCommentsUrl\(0, "score"\);/);
  assert.match(scraperBody, /if \(rootPages === 0 && emptyIsEnd && !fellBackToScore && cfg\.commentsMyAnswers === "full"\)[\s\S]{0,2000}postCommentsByRoot\(contentPk, \[\], \{ partial: false, allRootIds: \[\] \}\)/);

  // P2-3：hasReachedCursor 优先时间维度 offset，不被浅层 page_num 误导
  const cursorStart = crawlerSrc.indexOf("  function hasReachedCursor(");
  assert.ok(cursorStart >= 0, "main.ts 缺少 hasReachedCursor");
  const cursorEnd = crawlerSrc.indexOf("\n  }\n", cursorStart);
  assert.ok(cursorEnd >= 0, "hasReachedCursor 缺少结束括号");
  const cursorFnSrc = crawlerSrc
    .slice(cursorStart, cursorEnd + 4)
    .replace("function hasReachedCursor(candidateUrl: string, savedCursor?: string): boolean", "function hasReachedCursor(candidateUrl, savedCursor)");
  const hasReachedCursor = vm.runInNewContext(`(${cursorFnSrc})`, { URL });
  assert.equal(
    hasReachedCursor(
      "https://www.zhihu.com/api/v3/moments/u/activities?page_num=5&offset=1735000000000",
      "https://www.zhihu.com/api/v3/moments/u/activities?page_num=3&offset=1700000000000"
    ),
    false,
    "offset 仍比断点更晚时，不得因 page_num 较大而提前判追平"
  );
  assert.equal(
    hasReachedCursor(
      "https://www.zhihu.com/api/v3/moments/u/activities?page_num=2&offset=1690000000000",
      "https://www.zhihu.com/api/v3/moments/u/activities?page_num=10&offset=1700000000000"
    ),
    true,
    "offset 已追平/越过断点时必须返回 true"
  );
  assert.equal(
    hasReachedCursor(
      "https://www.zhihu.com/api/v3/moments/u/activities?page_num=4",
      "https://www.zhihu.com/api/v3/moments/u/activities?page_num=3"
    ),
    true,
    "无 offset 时退回比较 page_num"
  );

  // P2-4：缺省 is_collapsed / is_labeled 透传 undefined
  assert.match(gapRepairSrc, /isCollapsed: typeof item\.is_collapsed === "boolean" \? item\.is_collapsed : undefined,/);
  assert.match(gapRepairSrc, /isLabeled: typeof item\.is_labeled === "boolean" \? item\.is_labeled : undefined,/);
  assert.match(crawlerSrc, /isCollapsed: typeof art\.is_collapsed === "boolean" \? art\.is_collapsed : undefined,/);
  assert.match(crawlerSrc, /isLabeled: typeof art\.is_labeled === "boolean" \? art\.is_labeled : undefined,/);
  assert.match(crawlerSrc, /isCollapsed: typeof item\.is_collapsed === "boolean" \? item\.is_collapsed : undefined,/);
  assert.match(crawlerSrc, /isLabeled: typeof item\.is_labeled === "boolean" \? item\.is_labeled : undefined,/);

  // P2-7：爬虫终态退出前调用 releaseSyncLockBeforeExit 并透传终态 status
  assert.match(
    crawlerSrc,
    /async function releaseSyncLockBeforeExit\(\s*opts\?:\s*\{\s*status\?:\s*"success"\s*\|\s*"error";\s*message\?:\s*string\s*\}\s*\): Promise<void>/
  );
  assert.ok(
    (crawlerSrc.match(/await releaseSyncLockBeforeExit\(/g) || []).length >= 7,
    "所有终态退出路径前必须尝试释放云端锁"
  );
  assert.ok(
    (crawlerSrc.match(/releaseSyncLockBeforeExit\(\{\s*status:\s*"error"/g) || []).length >= 6,
    "全部 6 条异常/中止/熔断/零入库退出路径必须传入 status: 'error'"
  );
  assert.match(
    crawlerSrc,
    /await releaseSyncLockBeforeExit\(\{\s*status:\s*"success",\s*message:\s*finalStatusMessage\s*\}\);/
  );
});

test("[P1-2][P1-3][P2-7] local-sync / full-local-harvest 信号退出码与 run-comment-repair 跨平台停机", () => {
  // P1-2：local-sync close 回调不得把信号中止（null）归为 0，且 tsc 返回后及启动爬虫前检查 signalHandled
  assert.ok(!localSyncSrc.includes("resolve(exitCode ?? 0)"));
  assert.ok(!localSyncSrc.includes("resolve(c ?? 0)"));
  assert.equal((localSyncSrc.match(/if \(signalHandled\) return;/g) || []).length, 5);
  assert.match(localSyncSrc, /const isProxyParent = !emergencyReleaseCloudLock;/);

  // P1-3：full-local-harvest runChild 信号中止不得返回 0，且仅 !signal 时才标 completed
  assert.ok(!harvestSrc.includes("resolve({ code: code ?? 0"));
  assert.match(harvestSrc, /code: code !== null \? code : \(signal \? 128 : 1\),\s*signal: signal \|\| null,/);
  assert.match(harvestSrc, /if \(code === 0 && !signal && cursorSettled && !riskTerminal\)/);

  // P2-7：run-comment-repair stopLocalWorker 跨平台停机
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  assert.match(repairCommentsSrc, /process\.platform === "win32"/);
  assert.match(repairCommentsSrc, /proc\.kill\("SIGTERM"\)/);
});

test("[P1-6] download-images-direct 读取 meta/sync_config.json 并与 D1 按时间戳择新", () => {
  const dlDirectSrc = readScript("scripts/download-images-direct.mjs");
  assert.ok(!dlDirectSrc.includes("config/sync_config.json"), "不得再查错误键 config/sync_config.json");
  assert.match(dlDirectSrc, /meta\/sync_config\.json/);

  const validConst = extractConstSource(dlDirectSrc, "VALID_IMAGE_QUALITIES");
  // 注入真实 fs/path 到沙箱以读取隔离临时目录下的 blob
  const sandbox = { fs, path };
  const context = vm.createContext(sandbox);
  vm.runInContext(
    `${validConst}\n${extractFunction(dlDirectSrc, "readImageQuality")}\nglobalThis.__read = readImageQuality;`,
    context
  );
  const readFn = context.__read;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-dl-cfg-"));
  const d1 = new Database(":memory:");
  const r2 = new Database(":memory:");
  try {
    d1.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);");
    r2.exec("CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, uploaded INTEGER);");

    // 1) R2 更新时间较新（模拟 D1 满额写入失败后仅写到 R2）→ 必须采用 R2 配置
    fs.writeFileSync(path.join(tmpDir, "blob-r2"), JSON.stringify({ imageQuality: "compressed", updatedAt: "2026-11-20T10:00:00.000Z" }));
    r2.prepare("INSERT INTO _mf_objects VALUES (?, ?, ?)").run("meta/sync_config.json", "blob-r2", Date.parse("2026-11-20T10:00:00.000Z"));
    d1.prepare("INSERT INTO app_settings VALUES (?, ?, ?)").run("sync_config", JSON.stringify({ imageQuality: "original", updatedAt: "2026-11-19T10:00:00.000Z" }), "2026-11-19T10:00:00.000Z");
    assert.equal(readFn(d1, r2, tmpDir), "compressed");

    // 2) D1 更新时间较新 → 采用 D1 配置
    d1.prepare("UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'sync_config'").run(
      JSON.stringify({ imageQuality: "high", updatedAt: "2026-11-21T10:00:00.000Z" }),
      "2026-11-21T10:00:00.000Z"
    );
    assert.equal(readFn(d1, r2, tmpDir), "high");
  } finally {
    d1.close();
    r2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[P1-7] run-comment-repair scanCandidates 不得因已软删根或未抓全楼中楼而跳过残缺内容", () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  const { scanCandidates } = loadPureFunctions(repairCommentsSrc, ["scanCandidates"]);
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE contents (pk TEXT PRIMARY KEY, source_type TEXT NOT NULL, comment_count INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
      CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, is_deleted INTEGER NOT NULL, child_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, child_count INTEGER NOT NULL, is_complete INTEGER NOT NULL);
    `);

    // 场景 A：comment_count=30, 仅 5 条有效根；另有 1 条已软删旧根对应的 thread child_count=30（旧 SQL 会误算 5+30>=30 并跳过）
    db.prepare("INSERT INTO contents VALUES ('answer:1', 'answer', 30, 0)").run();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, 'answer:1', NULL, 0)").run(`r1-${i}`);
    }
    db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES ('r1-deleted', 'answer:1', NULL, 1)").run();
    db.prepare("INSERT INTO comment_threads VALUES ('r1-deleted', 'answer:1', 30, 1)").run();

    // 场景 B：comment_count=30, 5 条有效根，其中 1 条根 child_count=30 但 is_complete=0（旧 SQL 会误算 5+30>=30 并跳过）
    db.prepare("INSERT INTO contents VALUES ('answer:2', 'answer', 30, 0)").run();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, 'answer:2', NULL, 0)").run(`r2-${i}`);
    }
    db.prepare("INSERT INTO comment_threads VALUES ('r2-1', 'answer:2', 30, 0)").run();

    // 场景 C：真正完整（5 条有效根 + is_complete=1 的 25 条现网子评论 >= 30，无未完成线程）→ 应正确跳过
    db.prepare("INSERT INTO contents VALUES ('answer:3', 'answer', 30, 0)").run();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, 'answer:3', NULL, 0)").run(`r3-${i}`);
    }
    db.prepare("UPDATE comments SET child_count = 25 WHERE id = 'r3-1'").run();
    db.prepare("INSERT INTO comment_threads VALUES ('r3-1', 'answer:3', 25, 1)").run();

    // 场景 D [P2-4]：闭评冻结（5 条有效根 + is_complete=2 的 25 条现网子评论 >= 30，无未完成线程）→ 应跳过不再重抓
    db.prepare("INSERT INTO contents VALUES ('answer:4', 'answer', 30, 0)").run();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, 'answer:4', NULL, 0)").run(`r4-${i}`);
    }
    db.prepare("UPDATE comments SET child_count = 25 WHERE id = 'r4-1'").run();
    db.prepare("INSERT INTO comment_threads VALUES ('r4-1', 'answer:4', 25, 2)").run();

    const scan = scanCandidates(db);
    assert.equal(scan.skippedAlreadyComplete, 2, "真正完整与闭评冻结(is_complete=2)的内容都应被跳过");
    assert.deepEqual(Array.from(scan.targets, t => t.pk), ["answer:1", "answer:2"]);
  } finally {
    db.close();
  }
});

test("[P1-8] run-comment-repair 完整性比较必须使用现网 r.child_count，不得被已删归档历史掩盖", () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  const { scanCandidates } = loadPureFunctions(repairCommentsSrc, ["scanCandidates"]);
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE contents (pk TEXT PRIMARY KEY, source_type TEXT NOT NULL, comment_count INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
      CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, is_deleted INTEGER NOT NULL, child_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, child_count INTEGER NOT NULL, is_complete INTEGER NOT NULL);
    `);

    // 场景 E：comment_count=30，5 条存活根 + 1 条现网回复（r.child_count=1），
    // 但 comment_threads.child_count=100 保留了已删归档历史（is_complete=1）。
    // 旧 SQL 会按 5+100>=30 跳过；新 SQL 必须用现网 1 条回复判断为残缺并继续补采。
    db.prepare("INSERT INTO contents VALUES ('answer:5', 'answer', 30, 0)").run();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, 'answer:5', NULL, 0)").run(`r5-${i}`);
    }
    db.prepare("UPDATE comments SET child_count = 1 WHERE id = 'r5-1'").run();
    db.prepare("INSERT INTO comment_threads VALUES ('r5-1', 'answer:5', 100, 1)").run();

    // 场景 F：comment_count=30，5 条存活根；1 条根有 25 条现网回复且归档完成，
    // 另 1 条根 r.child_count=0 但归档失败（ct.is_complete=0）。
    // 旧 SQL 会按 5+25>=30 跳过；新 SQL 必须因 incompleteThreads=1 保留待补采。
    db.prepare("INSERT INTO contents VALUES ('answer:6', 'answer', 30, 0)").run();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO comments (id, content_pk, parent_comment_id, is_deleted) VALUES (?, 'answer:6', NULL, 0)").run(`r6-${i}`);
    }
    db.prepare("UPDATE comments SET child_count = 25 WHERE id = 'r6-1'").run();
    db.prepare("INSERT INTO comment_threads VALUES ('r6-1', 'answer:6', 25, 1)").run();
    db.prepare("INSERT INTO comment_threads VALUES ('r6-2', 'answer:6', 0, 0)").run();

    const scan = scanCandidates(db);
    assert.equal(scan.skippedAlreadyComplete, 0, "归档历史或 0 活回复失败都不得被判定为已完整");
    assert.deepEqual(
      Array.from(scan.targets, t => t.pk),
      ["answer:5", "answer:6"],
      "现网子评论不足或存在未完成线程的内容必须保留在待补采 targets 中"
    );
  } finally {
    db.close();
  }
});

test("[P2-4] crawler fetchStoredCommentState / shouldSyncCommentsDeep 对 is_complete=2 不触发重复补抓", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  assert.equal((crawlerSrc.match(/toRootCommentGroup\(c, children, childrenComplete, childrenClosed\)/g) || []).length, 2);

  // 用 TypeScript transpile 剥离类型注解后再在 vm 执行 fetchStoredCommentState + shouldSyncCommentsDeep
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnBlock = [
    extractFunction(crawlerJs, "shouldSyncComments"),
    extractFunction(crawlerJs, "isStoredRootCommentRow"),
    "async " + extractFunction(crawlerJs, "fetchStoredCommentState"),
    "async " + extractFunction(crawlerJs, "shouldSyncCommentsDeep")
  ].join("\n");

  let returnedJson = { data: [] };
  const ctx = vm.createContext({
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    commentSyncIncomplete: new Set(),
    fetch: async () => ({
      ok: true,
      json: async () => returnedJson
    })
  });
  vm.runInContext(`${fnBlock}\nglobalThis.__state = fetchStoredCommentState;\nglobalThis.__deep = shouldSyncCommentsDeep;`, ctx);

  // 1) is_complete = 2 视为已冻结：incompleteRoots = 0，且 storedComments 包含已知子评数
  returnedJson = { data: [
    { child_count: 10, is_complete: 2 },
    { child_count: 5, is_complete: 1 }
  ] };
  const frozenState = await ctx.__state("answer:p24");
  assert.equal(frozenState.incompleteRoots, 0, "is_complete=2 不得计入 incompleteRoots");
  assert.equal(frozenState.storedComments, 17);
  assert.equal(await ctx.__deep("answer:p24", 17, 17, "full"), false, "闭评冻结后不应再重复触发补抓");

  // 2) is_complete = 0 仍计入 incompleteRoots 并触发补抓
  returnedJson = { data: [{ child_count: 10, is_complete: 0 }] };
  const retryState = await ctx.__state("answer:p24-retry");
  assert.equal(retryState.incompleteRoots, 1);
  assert.equal(await ctx.__deep("answer:p24-retry", 11, 11, "full"), true);

  // 2.1) 第 50 根之后的失败归档：当前页 50 条全 complete，但 Worker 返回 has_incomplete_roots=true，
  //      必须强制 incompleteRoots>=1 并触发重抓（否则低赞根永远不在前 50 条里被发现）
  const fiftyCompleteRows = Array.from({ length: 50 }, (_, i) => ({
    child_count: 0,
    is_complete: 1,
    needs_thread_retry: 0
  }));
  returnedJson = { data: fiftyCompleteRows, has_incomplete_roots: true };
  const beyondPageRetryState = await ctx.__state("answer:beyond-page");
  assert.equal(beyondPageRetryState.roots, 50);
  assert.equal(beyondPageRetryState.incompleteRoots, 1, "has_incomplete_roots=true 必须保证 incompleteRoots>=1");
  assert.equal(await ctx.__deep("answer:beyond-page", 50, 50, "full"), true, "第 50 根之后的待重试线程必须触发重抓");

  // 2.2) 同一批 50 条根归档完成后 has_incomplete_roots=false：不触发重抓
  returnedJson = { data: fiftyCompleteRows, has_incomplete_roots: false };
  const beyondPageDoneState = await ctx.__state("answer:beyond-page-done");
  assert.equal(beyondPageDoneState.incompleteRoots, 0);
  assert.equal(await ctx.__deep("answer:beyond-page-done", 50, 50, "full"), false);

  // 3) [防删归档] is_deleted = 1 的已删除归档根评论必须被爬虫忽略，不计入 liveRoots / storedComments / incompleteRoots
  returnedJson = { data: [
    { child_count: 10, is_complete: 0, is_deleted: 1 },
    { child_count: 3, is_complete: 1, is_deleted: 0 }
  ] };
  const archivedState = await ctx.__state("answer:archived-roots");
  assert.equal(archivedState.roots, 1);
  assert.equal(archivedState.storedComments, 4);
  assert.equal(archivedState.incompleteRoots, 0);
});

test("[P0-1][P1-4] crawler score 回退不触发全量删对账，畸形响应与非确认空页不误清零", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "runScraperBody"),
    "async " + extractFunction(crawlerJs.replace("export async function syncHotCommentsForContent(", "async function syncHotCommentsForContent("), "syncHotCommentsForContent")
  ].join("\n");

  const makeRoots = (prefix, count, startIdx = 0) =>
    Array.from({ length: count }, (_, idx) => {
      const n = startIdx + idx;
      return {
        id: `${prefix}-${n}`,
        content: `comment ${n}`,
        author: { name: `U${n}`, avatar_url: "" },
        vote_count: n,
        child_comment_count: 0,
        child_comments: []
      };
    });

  let zhihuHandler;
  let postRootCalls = [];
  let incompleteSet = new Set();
  const makeStats = () => ({
    saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
    riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
    consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0
  });
  const sandbox = {
    URL,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    MAX_COMMENT_PAGES: 200,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: makeStats(),
    get commentSyncIncomplete() { return incompleteSet; },
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    resolveAnswerQuestionMeta: (q, id) => ({ sourceUrl: `https://www.zhihu.com/question/1/answer/${id}`, question: q }),
    cleanHtml: s => String(s || ""),
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ created: false, changed: false, prevCommentCount: 0 }),
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async (ctx, url, opts) => zhihuHandler(ctx, url, opts),
    postCommentsByRoot: async (contentPk, roots, opts = {}) => {
      postRootCalls.push({ contentPk, count: roots.length, opts });
      return { batches: 1, roots: roots.length, children: 0, aborted: false };
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${fnCode}\nglobalThis.__run = runScraperBody;\nglobalThis.__syncHot = syncHotCommentsForContent;`, ctx);

  // 1) P0-1 runScraperBody: order_by=ts 首页空页 is_end=false 回退 order_by=score 返回 200 根 + is_end=true
  //    断言全部 postCommentsByRoot 调用均为 partial: true 且无 allRootIds（绝不触发 201~N 删除对账）
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-p01", type: "answer", comment_count: 300, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    if (url.includes("order_by=ts")) {
      return { json: { data: [], paging: { is_end: false } } };
    }
    const u = new URL(url);
    const pageIdx = Number(u.searchParams.get("offset") || "0");
    const nextIdx = pageIdx + 1;
    return {
      json: {
        data: makeRoots("score", 20, pageIdx * 20),
        paging: nextIdx < 10
          ? { is_end: false, next: `https://www.zhihu.com/api/v4/comment_v5/answers/ans-p01/root_comment?order_by=score&limit=20&offset=${nextIdx}` }
          : { is_end: true }
      }
    };
  };
  await ctx.__run({});
  assert.ok(postRootCalls.length >= 10, "200 根应分多批提交");
  assert.equal(postRootCalls.every(c => c.opts?.partial === true && c.opts?.allRootIds === undefined), true, "score 回退全批必须强制 partial:true 且不带 allRootIds");

  // 2) P0-1 syncHotCommentsForContent: 200 根回退 score 同样不得在尾部补发 partial:false 全量对账
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  zhihuHandler = async (_c, url) => {
    if (url.includes("order_by=ts")) {
      return { json: { data: [], paging: { is_end: false } } };
    }
    const u = new URL(url);
    const pageIdx = Number(u.searchParams.get("offset") || "0");
    const nextIdx = pageIdx + 1;
    return {
      json: {
        data: makeRoots("art-score", 20, pageIdx * 20),
        paging: nextIdx < 10
          ? { is_end: false, next: `https://www.zhihu.com/api/v4/comment_v5/articles/art-p01/root_comment?order_by=score&limit=20&offset=${nextIdx}` }
          : { is_end: true }
      }
    };
  };
  await ctx.__syncHot({}, "article", "art-p01", "full");
  assert.equal(postRootCalls.length, 10);
  assert.equal(postRootCalls.every(c => c.opts?.partial === true && c.opts?.allRootIds === undefined), true);

  // 3) P1-4: 缺失 data 数组的畸形响应 { paging: { is_end: true } } 不得误判清零
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-mal", type: "answer", comment_count: 10, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    return { json: { paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(postRootCalls.length, 0, "缺失 data 数组不得触发任何清零提交");
  assert.equal(incompleteSet.has("answer:ans-mal"), true);

  // 4) P1-4: commentCount > 0 时首页单次空页 is_end=true 必须走 zhihuJson 二次确认；二次确认不通过则绝不清零
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  let tsCalls = 0;
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-confirm-fail", type: "answer", comment_count: 25, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    tsCalls++;
    if (tsCalls === 1) return { json: { data: [], paging: { is_end: true } } };
    return { json: { data: makeRoots("recover", 1), paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(tsCalls, 2, "commentCount > 0 时必须复用 zhihuJson 发起二次确认");
  assert.equal(postRootCalls.length, 0, "二次确认仍有评论/未确认清空时不得提交 allRootIds: []");
  assert.equal(incompleteSet.has("answer:ans-confirm-fail"), true);

  // 5) P1-4: 二次确认仍为空且 is_end=true 时放行清零
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  tsCalls = 0;
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-confirm-ok", type: "answer", comment_count: 25, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    tsCalls++;
    return { json: { data: [], paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(tsCalls, 2);
  assert.equal(postRootCalls.length, 1);
  assert.deepEqual(Array.from(postRootCalls[0].opts.allRootIds), []);
  assert.equal(postRootCalls[0].opts.partial, false);
});

test("[P1-7][P2-9] local-sync 代理 IPC 软停/等 close 再放锁/幂等、crawler aborting 钩子与 run-comment-repair 进程组停机", async () => {
  const http = await import("node:http");
  const net = await import("node:net");
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");

  // 1) 静态与行为校验：crawler/main.ts 已挂载 Actor.on("aborting") 与 SIGINT/SIGTERM，且并发释放严格幂等
  assert.match(crawlerSrc, /Actor\.on\("aborting"/);
  assert.match(crawlerSrc, /process\.on\("SIGINT", handleCrawlerSignal\)/);
  assert.match(crawlerSrc, /process\.on\("SIGTERM", handleCrawlerSignal\)/);

  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const releaseFnCode = "async " + extractFunction(crawlerJs, "releaseSyncLockBeforeExit");
  let resolveFetch;
  let fetchCalls = 0;
  const relCtx = vm.createContext({
    AbortSignal,
    syncOwnerId: "owner-1",
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    syncLockReleasePromise: null,
    syncLockSkippedOnAbort: false,
    lastUncertainIngestWriteAt: 0,
    UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS: 60_000,
    console: { warn() {} },
    fetch: () => {
      fetchCalls++;
      return new Promise(r => { resolveFetch = r; });
    }
  });
  vm.runInContext(`${releaseFnCode}\nglobalThis.__rel = releaseSyncLockBeforeExit;`, relCtx);
  let p1Done = false;
  let p2Done = false;
  const p1 = relCtx.__rel().then(() => { p1Done = true; });
  const p2 = relCtx.__rel().then(() => { p2Done = true; });
  assert.equal(fetchCalls, 1, "并发调用 releaseSyncLockBeforeExit 只允许发出 1 次释放请求");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(p1Done || p2Done, false, "未收到释放响应前两个调用方都必须等待同一在途 Promise");
  resolveFetch({ ok: true });
  await Promise.all([p1, p2]);
  assert.equal(p1Done && p2Done, true);

  // 2) 静态检查：local-sync 默认超时推导公式、IPC 通道、connected 校验与 process.disconnect()
  assert.match(localSyncSrc, /DEFAULT_PROXY_SHUTDOWN_TIMEOUT_MS\s*=\s*CRAWLER_STOP_TIMEOUT_MS\s*\+\s*FORCE_KILL_CLOSE_WAIT_MS\s*\+\s*CLOUD_LOCK_RELEASE_TIMEOUT_MS\s*\+\s*2_000/);
  assert.match(localSyncSrc, /resolveTimeoutMs\(\s*"LOCAL_SYNC_SHUTDOWN_TIMEOUT_MS",\s*DEFAULT_PROXY_SHUTDOWN_TIMEOUT_MS\s*\)/);
  assert.match(localSyncSrc, /stdio:\s*\["inherit",\s*"inherit",\s*"inherit",\s*"ipc"\]/);
  assert.match(localSyncSrc, /childToStop\.connected/);
  assert.match(localSyncSrc, /type:\s*"graceful-shutdown"/);
  assert.match(localSyncSrc, /process\.disconnect\(\)/);
  assert.match(localSyncSrc, /allowedNodeEnvironmentFlags\?\.has\("--use-env-proxy"\)/);

  // 3) 真实代理父子进程联调（全程限定在 os.tmpdir()）：验证 IPC 软停、等 close 再放锁、叠加信号幂等、超时强杀等 close
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-ipc-"));
  const scriptsDir = path.join(dir, "scripts");
  const crawlerDir = path.join(dir, "apps", "apify-crawler");
  const distDir = path.join(crawlerDir, "dist");
  const lockFile = path.join(crawlerDir, ".local-sync.lock");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  // 测试副本仅在环境变量显式存在时把信号文件转成父/子进程内信号事件（解决 Windows 下 kill() 无信号句柄的跨平台测试限制）
  const instrumentedLocalSync = `${localSyncSrc}
if (!process.env.__LOCAL_SYNC_PROXY_BOOTSTRAPPED && process.env.__TEST_PARENT_SIGNAL_FILE) {
  const sigFile = process.env.__TEST_PARENT_SIGNAL_FILE;
  const t = setInterval(() => {
    if (fs.existsSync(sigFile)) {
      clearInterval(t);
      const sig = fs.readFileSync(sigFile, "utf8").trim() || "SIGTERM";
      process.emit(sig, sig);
    }
  }, 15);
  t.unref();
}
if (process.env.__LOCAL_SYNC_PROXY_BOOTSTRAPPED && process.env.__TEST_CHILD_SIGNAL_FILE) {
  const sigFile = process.env.__TEST_CHILD_SIGNAL_FILE;
  const t = setInterval(() => {
    if (fs.existsSync(sigFile)) {
      clearInterval(t);
      const sig = fs.readFileSync(sigFile, "utf8").trim() || "SIGINT";
      process.emit(sig, sig);
    }
  }, 15);
  t.unref();
}
`;
  const testScriptPath = path.join(scriptsDir, "local-sync.mjs");
  fs.writeFileSync(testScriptPath, instrumentedLocalSync, "utf8");
  fs.writeFileSync(
    path.join(distDir, "main.js"),
    `import fs from "node:fs";
     if (process.env.__TEST_CRAWLER_READY_FILE) fs.writeFileSync(process.env.__TEST_CRAWLER_READY_FILE, String(process.pid));
     process.on("message", m => { if (m && m.type === "graceful-shutdown") process.exit(0); });
     setInterval(() => {}, 1000);`,
    "utf8"
  );

  let releaseDelayMs = 150;
  let releaseCalls = 0;
  let lockExistsDuringRelease = [];
  const proxyServer = net.createServer(sock => sock.end());
  await new Promise(resolve => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxyServer.address().port;

  let hangRelease = false;
  const openReleaseResponses = [];
  const workerServer = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/ingest/sync-lock/acquire") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && req.url === "/ingest/sync-state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cookieString: "z_c0=test", zhihuUsername: "tester", syncConfig: {} }));
      return;
    }
    if (req.method === "POST" && req.url === "/ingest/sync-lock/release") {
      releaseCalls++;
      lockExistsDuringRelease.push(fs.existsSync(lockFile));
      if (hangRelease) {
        openReleaseResponses.push(res);
        return;
      }
      await new Promise(r => setTimeout(r, releaseDelayMs));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, released: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => workerServer.listen(0, "127.0.0.1", resolve));
  const workerPort = workerServer.address().port;

  const spawnWithLogs = extraEnv => {
    const cleanEnv = { ...process.env };
    for (const k of ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "https_proxy"]) {
      delete cleanEnv[k];
    }
    const proc = spawn(process.execPath, [testScriptPath], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...cleanEnv,
        WORKER_URL: `http://127.0.0.1:${workerPort}`,
        API_SECRET: "sec",
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
        ...extraEnv
      }
    });
    let output = "";
    const append = chunk => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    };
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    return { proc, getOutput: () => output.trim() };
  };

  const waitUntilFile = async (file, proc, getOutput, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!fs.existsSync(file)) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(
          `process exited before creating ${file} (exit=${proc.exitCode}, signal=${proc.signalCode}):\n${getOutput()}`
        );
      }
      if (Date.now() > deadline) {
        throw new Error(`timeout waiting for ${file}:\n${getOutput()}`);
      }
      await new Promise(r => setTimeout(r, 20));
    }
  };

  let spawnedProc = null;
  try {
    // 场景 A：代理父进程发 IPC 软停，子进程耗时 150ms 放云锁并 process.disconnect() 迅速退出；
    //         子进程关闭前绝不可删除 .local-sync.lock
    releaseDelayMs = 150;
    releaseCalls = 0;
    lockExistsDuringRelease = [];
    const readyA = path.join(dir, "ready-a");
    const parentSigA = path.join(dir, "parent-sig-a");
    const procA = spawnWithLogs({
      LOCAL_SYNC_SHUTDOWN_TIMEOUT_MS: "6000",
      __TEST_CRAWLER_READY_FILE: readyA,
      __TEST_PARENT_SIGNAL_FILE: parentSigA
    });
    spawnedProc = procA.proc;
    await waitUntilFile(readyA, procA.proc, procA.getOutput);
    assert.equal(fs.existsSync(lockFile), true);
    const tStartA = Date.now();
    fs.writeFileSync(parentSigA, "SIGTERM");
    const exitA = await waitForExit(spawnedProc);
    const elapsedA = Date.now() - tStartA;
    spawnedProc = null;
    assert.equal(exitA, 130);
    assert.equal(releaseCalls, 1, "子进程必须执行一次 /ingest/sync-lock/release");
    assert.deepEqual(lockExistsDuringRelease, [true], "子进程释放云锁且 close 前，父进程不得删除 .local-sync.lock");
    assert.equal(fs.existsSync(lockFile), false, "子进程 close 后父进程必须清理 .local-sync.lock");
    assert.ok(elapsedA < 4000, `process.disconnect() 应使子进程迅速退出而不等待 6000ms 超时，实际=${elapsedA}ms`);

    // 场景 B：叠加信号（子进程同时收到 SIGINT 与父进程 IPC graceful-shutdown）严格幂等只释放一次云锁
    releaseDelayMs = 120;
    releaseCalls = 0;
    lockExistsDuringRelease = [];
    const readyB = path.join(dir, "ready-b");
    const parentSigB = path.join(dir, "parent-sig-b");
    const childSigB = path.join(dir, "child-sig-b");
    const procB = spawnWithLogs({
      LOCAL_SYNC_SHUTDOWN_TIMEOUT_MS: "5000",
      __TEST_CRAWLER_READY_FILE: readyB,
      __TEST_PARENT_SIGNAL_FILE: parentSigB,
      __TEST_CHILD_SIGNAL_FILE: childSigB
    });
    spawnedProc = procB.proc;
    await waitUntilFile(readyB, procB.proc, procB.getOutput);
    fs.writeFileSync(childSigB, "SIGINT");
    fs.writeFileSync(parentSigB, "SIGINT");
    const exitB = await waitForExit(spawnedProc);
    spawnedProc = null;
    assert.equal(exitB, 130);
    assert.equal(releaseCalls, 1, "叠加 SIGINT 与 IPC 必须幂等只释放一次云端锁");
    assert.equal(fs.existsSync(lockFile), false);

    // 场景 C：可注入短超时兜底（250ms），令解锁请求永久挂起以区分强杀与自然退出
    hangRelease = true;
    releaseCalls = 0;
    const readyC = path.join(dir, "ready-c");
    const parentSigC = path.join(dir, "parent-sig-c");
    const procC = spawnWithLogs({
      LOCAL_SYNC_SHUTDOWN_TIMEOUT_MS: "250",
      LOCAL_SYNC_FORCE_KILL_WAIT_MS: "1000",
      __TEST_CRAWLER_READY_FILE: readyC,
      __TEST_PARENT_SIGNAL_FILE: parentSigC
    });
    spawnedProc = procC.proc;
    await waitUntilFile(readyC, procC.proc, procC.getOutput);
    const tStartC = Date.now();
    fs.writeFileSync(parentSigC, "SIGTERM");
    const exitC = await waitForExit(spawnedProc);
    const elapsedC = Date.now() - tStartC;
    spawnedProc = null;
    assert.equal(exitC, 132, "代理父进程被强杀（孙进程未确认退出）必须以 LOCAL_LOCK_RETAINED_EXIT_CODE 退出");
    assert.ok(elapsedC >= 200 && elapsedC < 2000, `超时强杀应落在 200..2000ms 区间而非自然退出或长时间卡死，实际=${elapsedC}ms`);
    assert.equal(
      fs.existsSync(lockFile),
      true,
      "代理父进程被强杀时必须保留 .local-sync.lock（其孙进程可能仍在写库），由人工确认后手动删除"
    );
  } finally {
    hangRelease = false;
    for (const res of openReleaseResponses) {
      try { res.destroy(); } catch {}
    }
    if (spawnedProc && spawnedProc.exitCode === null && spawnedProc.signalCode === null) {
      spawnedProc.kill();
    }
    proxyServer.close();
    workerServer.closeAllConnections?.();
    workerServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4) P2-9: run-comment-repair startLocalWorker detached 与 stopLocalWorker 非 Windows 进程组停机
  assert.match(repairCommentsSrc, /detached:\s*process\.platform !== "win32"/);
  const stopCalls = [];
  let failGroupKill = false;
  const stopSrc = extractFunction(repairCommentsSrc, "stopLocalWorker");
  const stopCtx = vm.createContext({
    execFileSync: () => {},
    process: {
      platform: "linux",
      kill: (pid, sig) => {
        stopCalls.push({ kind: "process.kill", pid, sig });
        if (failGroupKill) throw new Error("ESRCH");
      }
    }
  });
  vm.runInContext(`${stopSrc}\nglobalThis.__stop = stopLocalWorker;`, stopCtx);

  const procMock = {
    pid: 4321,
    kill: sig => stopCalls.push({ kind: "proc.kill", pid: 4321, sig })
  };
  stopCtx.__stop(procMock);
  assert.deepEqual(Array.from(stopCalls), [{ kind: "process.kill", pid: -4321, sig: "SIGTERM" }]);

  stopCalls.length = 0;
  failGroupKill = true;
  stopCtx.__stop(procMock);
  assert.deepEqual(Array.from(stopCalls), [
    { kind: "process.kill", pid: -4321, sig: "SIGTERM" },
    { kind: "proc.kill", pid: 4321, sig: "SIGTERM" }
  ]);
});

// ---------- M1 / M2 / M3 / M4 / M8 / M9 / M15 回归测试 ----------

test("[M1] crawler 中止停写、排空在途写入后再放锁，并在途挂死时不提前释锁", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  // Actor.on("aborting") 必须 await stopWorkAndReleaseSyncLock() 且绝不调 process.exit(130)
  assert.match(crawlerSrc, /Actor\.on\("aborting",\s*async \(\) => \{\s*await stopWorkAndReleaseSyncLock\(\);\s*\}\);/);
  assert.match(crawlerSrc, /stopWorkAndReleaseSyncLock\(\)\.finally\(\(\) => \{\s*process\.exit\(syncLockSkippedOnAbort \? 131 : 130\);\s*\}\);/);

  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = [
    extractFunction(crawlerJs, "sanitizeErrorForLog"),
    "async " + extractFunction(crawlerJs, "releaseSyncLockBeforeExit"),
    extractFunction(crawlerJs, "waitForInFlightIngestWrites"),
    "async " + extractFunction(crawlerJs, "closeActiveBrowsers"),
    "async " + extractFunction(crawlerJs, "stopWorkAndReleaseSyncLock"),
    "async " + extractFunction(crawlerJs, "post"),
    "async " + extractFunction(crawlerJs, "postCommentsByRoot")
  ].join("\n");

  const runScenario = async ({ hangInFlight, hangBrowser = false }) => {
    let releaseCalls = 0;
    const writeCalls = [];
    let resolveInFlight;
    let firstWriteStarted;
    const firstWriteStartedPromise = new Promise(r => { firstWriteStarted = r; });
    const abortSignals = [];
    const ctx = vm.createContext({
      AbortController,
      AbortSignal,
      Promise,
      Set,
      Array,
      Math,
      Number,
      String,
      Error,
      setTimeout,
      clearTimeout,
      console: { log() {}, warn() {}, error() {} },
      apiUrl: "https://worker.example",
      apiSecret: "sec",
      syncOwnerId: "owner-m1",
      UNLIMITED_LOCAL_WRITES: true,
      MAX_DAILY_ESTIMATED_WRITES: 100000,
      stats: { saved: 0, failed: 0, consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0 },
      fetch: (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/ingest/sync-lock/release")) {
          releaseCalls++;
          return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
        }
        writeCalls.push(u);
        if (init.signal) abortSignals.push(init.signal);
        firstWriteStarted();
        if (hangInFlight) {
          return new Promise(() => {});
        }
        return new Promise(resolve => { resolveInFlight = resolve; });
      }
    });
    const patchedPrefix = `
      let syncLockReleasePromise = null;
      let abortRequested = false;
      const ingestAbortController = new AbortController();
      const inFlightIngestWrites = new Set();
      const INGEST_ABORT_DRAIN_TIMEOUT_MS = 40;
      const INGEST_ABORT_CANCEL_GRACE_MS = 25;
      const BROWSER_CLOSE_TIMEOUT_MS = 30;
      const activeBrowsers = new Set();
      const pendingBrowserLaunches = new Set();
      let stopAndReleasePromise = null;
      let syncLockSkippedOnAbort = false;
      let lastUncertainIngestWriteAt = 0;
      const UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS = 60_000;
      const markUncertainIngestWrite = () => {
        lastUncertainIngestWriteAt = Date.now();
        if (abortRequested) syncLockSkippedOnAbort = true;
      };
    `;
    vm.runInContext(
      `${patchedPrefix}\n${fnCode}\nglobalThis.__stop = stopWorkAndReleaseSyncLock;\nglobalThis.__post = post;\nglobalThis.__postRoots = postCommentsByRoot;\nglobalThis.__getStats = () => stats;\nglobalThis.__getAbortReq = () => abortRequested;\nglobalThis.__getSkipped = () => syncLockSkippedOnAbort;\nglobalThis.__activeBrowsers = activeBrowsers;\nglobalThis.__pendingLaunches = pendingBrowserLaunches;`,
      ctx
    );

    let browserClosed = false;
    const mockBrowser = {
      close: async () => {
        if (hangBrowser) {
          return new Promise(() => {});
        }
        browserClosed = true;
      }
    };
    ctx.__activeBrowsers.add(mockBrowser);

    // 发起一个在途写请求并等其进入 fetch
    const inFlightPromise = ctx.__post("/ingest/content", { pk: "answer:1" });
    await firstWriteStartedPromise;
    assert.equal(writeCalls.length, 1);

    // 触发中止协调：立即阻断新写；未结束前不得释放云锁
    const stopPromise = ctx.__stop();
    assert.equal(ctx.__getAbortReq(), true);
    assert.equal(ctx.__getStats().circuitBroken, true);
    await assert.rejects(() => ctx.__post("/ingest/content", { pk: "answer:2" }), /abort_requested/);
    const rootAborted = await ctx.__postRoots("answer:2", [], { partial: false, allRootIds: [] });
    assert.equal(rootAborted.aborted, true);
    assert.equal(writeCalls.length, 1, "中止后不得再发出任何新 fetch");
    assert.equal(releaseCalls, 0, "在途写入结束前绝不可释放云端锁");

    if (!hangInFlight) {
      resolveInFlight({
        ok: true,
        status: 200,
        json: async () => ({ created: true }),
        text: async () => ""
      });
      await inFlightPromise;
      await stopPromise;
      assert.equal(releaseCalls, 1, "全部在途写入结束后才释放 1 次云端锁");
      assert.equal(ctx.__getSkipped(), false);
      assert.equal(browserClosed, true, "正常中止时活跃浏览器必须被关闭");
    } else {
      await stopPromise;
      assert.equal(abortSignals.length, 1);
      assert.equal(abortSignals[0].aborted, true, "超时后必须调用 ingestAbortController.abort()");
      assert.equal(releaseCalls, 0, "仍有未确认结束的挂死写入时绝不可提前释放云端锁");
      assert.equal(ctx.__getSkipped(), true, "强制 abort 后必须置 syncLockSkippedOnAbort=true 以退出 131");
      assert.equal(browserClosed, false, "挂死的 browser.close() 受超时约束不阻塞退出");
    }
  };

  await runScenario({ hangInFlight: false, hangBrowser: false });
  await runScenario({ hangInFlight: true, hangBrowser: true });
});

test("[M2][M3] crawler hot 模式不传 partial:false、score 回退保留在 commentSyncIncomplete、syncHotCommentsForContent 空页二次确认", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "runScraperBody"),
    "async " + extractFunction(crawlerJs.replace("export async function syncHotCommentsForContent(", "async function syncHotCommentsForContent("), "syncHotCommentsForContent")
  ].join("\n");

  const makeRoots = (prefix, count, startIdx = 0) =>
    Array.from({ length: count }, (_, idx) => {
      const n = startIdx + idx;
      return {
        id: `${prefix}-${n}`,
        content: `comment ${n}`,
        author: { name: `U${n}`, avatar_url: "" },
        vote_count: n,
        child_comment_count: 0,
        child_comments: []
      };
    });

  let zhihuHandler;
  let postRootCalls = [];
  let postRootAborted = false;
  let incompleteSet = new Set();
  const makeStats = () => ({
    saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
    riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
    consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0
  });
  const sandbox = {
    URL,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    MAX_COMMENT_PAGES: 200,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: makeStats(),
    get commentSyncIncomplete() { return incompleteSet; },
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    resolveAnswerQuestionMeta: (q, id) => ({ sourceUrl: `https://www.zhihu.com/question/1/answer/${id}`, question: q }),
    cleanHtml: s => String(s || ""),
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ created: false, changed: false, prevCommentCount: 0 }),
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async (ctx, url, opts) => zhihuHandler(ctx, url, opts),
    postCommentsByRoot: async (contentPk, roots, opts = {}) => {
      postRootCalls.push({ contentPk, count: roots.length, opts });
      return { batches: 1, roots: roots.length, children: 0, aborted: postRootAborted };
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${fnCode}\nglobalThis.__run = runScraperBody;\nglobalThis.__syncHot = syncHotCommentsForContent;`, ctx);

  // 1) M2: hot 模式在 runScraperBody 下即使根评论不足 1 页，绝不提交 partial: false
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.cfg.commentsMyAnswers = "hot";
  sandbox.stats = makeStats();
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-hot", type: "answer", comment_count: 5, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    return { json: { data: makeRoots("hot", 2), paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(postRootCalls.length, 1);
  assert.equal(postRootCalls[0].opts.partial, true, "hot 模式绝不允许提交 partial: false");

  // 2) M2: full 模式 score 回退抓满 200 根后：
  //    - runScraperBody 与 syncHotCommentsForContent 收尾严格对齐：完整翻到 is_end、无失败、
  //      无楼中楼页数截断时不再登记 commentSyncIncomplete（避免补采死循环）；
  //    - syncHotCommentsForContent 在完整翻到 is_end 无失败时保持 partial: true 不做删除对账，但不再置 failed 引发补采死循环
  sandbox.cfg.commentsMyAnswers = "full";
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-score-200", type: "answer", comment_count: 300, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    if (url.includes("order_by=ts")) return { json: { data: [], paging: { is_end: false } } };
    const pageIdx = Number(new URL(url).searchParams.get("offset") || "0");
    return {
      json: {
        data: makeRoots("s", 20, pageIdx * 20),
        paging: pageIdx + 1 < 10
          ? { is_end: false, next: `https://www.zhihu.com/api/v4/comment_v5/answers/ans-score-200/root_comment?order_by=score&limit=20&offset=${pageIdx + 1}` }
          : { is_end: true }
      }
    };
  };
  await ctx.__run({});
  assert.equal(
    incompleteSet.has("answer:ans-score-200"),
    false,
    "runScraperBody score 回退完整翻到 is_end 且无失败/无楼中楼页数截断时不得登记 commentSyncIncomplete（与 syncHotCommentsForContent 对齐）"
  );

  postRootCalls = [];
  incompleteSet = new Set();
  const hotScoreOutcome = await ctx.__syncHot({}, "article", "art-score-200", "full");
  assert.equal(hotScoreOutcome, "ok", "syncHotCommentsForContent score 回退且翻到 is_end 无失败时不再返回 failed 触发补采死循环");
  assert.equal(postRootCalls.every(c => c.opts?.partial === true && c.opts?.allRootIds === undefined), true, "score 回退仍必须全程 partial: true 且不做删除对账");
  assert.equal(incompleteSet.has("article:art-score-200"), false, "完整 score 回退无失败时不登记 commentSyncIncomplete");

  // 3) M3: syncHotCommentsForContent full 模式首页空页二次确认（非 0 预期或未知预期时）
  postRootCalls = [];
  incompleteSet = new Set();
  let emptyCalls = 0;
  zhihuHandler = async () => {
    emptyCalls++;
    if (emptyCalls === 1) return { json: { data: [], paging: { is_end: true } } };
    return { json: { data: makeRoots("rec", 1), paging: { is_end: true } } };
  };
  const failConfirmRes = await ctx.__syncHot({}, "answer", "ans-empty-fail", "full");
  assert.equal(failConfirmRes, "failed");
  assert.equal(emptyCalls, 2);
  assert.equal(postRootCalls.length, 0, "二次确认未通过绝不得清零");
  assert.equal(incompleteSet.has("answer:ans-empty-fail"), true);

  // 确认两次均空，但 postCommentsByRoot 返回 aborted=true 时必须标 failed
  postRootCalls = [];
  incompleteSet = new Set();
  emptyCalls = 0;
  postRootAborted = true;
  zhihuHandler = async () => {
    emptyCalls++;
    return { json: { data: [], paging: { is_end: true } } };
  };
  const abortedEmptyRes = await ctx.__syncHot({}, "answer", "ans-empty-aborted", "full");
  assert.equal(abortedEmptyRes, "failed");
  assert.equal(emptyCalls, 2);
  assert.equal(postRootCalls.length, 1);
  assert.equal(incompleteSet.has("answer:ans-empty-aborted"), true);

  // 明确传入 expectedCommentCount = 0 时免二次确认直接清零
  postRootCalls = [];
  incompleteSet = new Set();
  emptyCalls = 0;
  postRootAborted = false;
  const zeroExpectedRes = await ctx.__syncHot({}, "answer", "ans-empty-zero", "full", 0);
  assert.equal(zeroExpectedRes, "ok");
  assert.equal(emptyCalls, 1);
  assert.equal(postRootCalls.length, 1);
  assert.deepEqual(Array.from(postRootCalls[0].opts.allRootIds), []);
});

test("[M4] repair-local-images 在服务端钳制 limit=12 时连续消费 25 条图片任务直至清空", async () => {
  const http = await import("node:http");
  let remainingTasks = 25;
  const batchSizesClaimed = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/ingest/image-batch") {
      let bodyText = "";
      for await (const chunk of req) bodyText += chunk;
      const body = JSON.parse(bodyText || "{}");
      const effectiveLimit = Math.min(Number(body.limit) || 6, 12);
      const claimed = Math.min(effectiveLimit, remainingTasks);
      remainingTasks -= claimed;
      batchSizesClaimed.push(claimed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ claimed, done: claimed, failed: 0, retry: 0, limit: effectiveLimit }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const fnCode = [
      extractFunction(repairImagesSrc, "normalizeBatchResult"),
      "async " + extractFunction(repairImagesSrc, "consumeImageBatches")
    ].join("\n");
    const ctx = vm.createContext({
      opts: { imageBatchSize: 20, imageMaxBatches: 0 },
      IMAGE_BATCH_TIMEOUT_MS: 5000,
      // 模块级信号状态：consumeImageBatches 循环会检查 stopRequested
      stopRequested: false,
      log() {},
      localRequest: async (pathname, init) => {
        const res = await fetch(`http://127.0.0.1:${port}${pathname}`, init);
        const json = await res.json();
        return { res, json };
      }
    });
    vm.runInContext(`${fnCode}\nglobalThis.__consume = consumeImageBatches;`, ctx);
    await ctx.__consume({ value: "sec" });
    assert.equal(remainingTasks, 0, "25 条待消费任务必须在连续批中全部消费完");
    assert.deepEqual(batchSizesClaimed, [12, 12, 1, 0], "服务端钳制 12 时不应因 12 < 20 而早停");
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("[M8][M9][M15] local-sync 代理透传与双向强杀等待、run-comment-repair 启动期清理与 SIGHUP、full-local-harvest 清 signal", async () => {
  // M8: local-sync 两处无条件 NODE_USE_ENV_PROXY=1 且 !isProxyParent 超时同样 SIGKILL + forceKillTimer
  assert.match(localSyncSrc, /\.\.\.\(process\.env\.HTTPS_PROXY \? \{ NODE_USE_ENV_PROXY: "1" \} : \{\}\),/);
  assert.match(localSyncSrc, /const hasHttpsProxy = Boolean\(process\.env\.HTTPS_PROXY\);[\s\S]{0,400}NODE_USE_ENV_PROXY: hasHttpsProxy \? "1" : \(process\.env\.NODE_USE_ENV_PROXY \|\| ""\),/);
  assert.doesNotMatch(localSyncSrc, /if \(isProxyParent\) \{\s*try \{ childToStop\.kill\("SIGKILL"\)/);
  assert.match(localSyncSrc, /try \{ childToStop\.kill\("SIGKILL"\); \} catch \{ \/\* ignore \*\/ \}\s*forceKillTimer = setTimeout/);

  // M9: run-comment-repair 启动中登记 startingWorkerProc 并在失败/信号时停进程组，非 Windows 监听并解绑 SIGHUP
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  assert.match(repairCommentsSrc, /if \(process\.platform !== "win32"\) process\.on\("SIGHUP", handleSignal\)/);
  assert.match(repairCommentsSrc, /if \(process\.platform !== "win32"\) process\.off\("SIGHUP", handleSignal\)/);
  assert.match(repairCommentsSrc, /if \(startingWorkerProc\)/);

  const spawnedProcs = [];
  const stoppedProcs = [];
  const startWorkerSrc = extractFunction(repairCommentsSrc, "startLocalWorker");
  const repairCtx = vm.createContext({
    WORKER_DIR: ".",
    WRANGLER_BIN: "wrangler",
    process: { execPath: "node", platform: "linux" },
    spawn: () => {
      const p = { pid: 5566, on() {}, stderr: { on() {} } };
      spawnedProcs.push(p);
      return p;
    },
    stopLocalWorker: p => stoppedProcs.push(p),
    fetch: async () => { throw new Error("boot fail"); },
    sleep: async () => {},
    Date: { now: (() => { let t = 0; return () => (t += 65_000); })() }
  });
  vm.runInContext(`async ${startWorkerSrc}\nglobalThis.__start = startLocalWorker;`, repairCtx);
  let recordedSpawn = null;
  await assert.rejects(
    () => repairCtx.__start(18787, proc => { recordedSpawn = proc; }),
    /启动失败/
  );
  assert.equal(recordedSpawn, spawnedProcs[0], "spawn 后必须立即通过回调登记 proc");
  assert.equal(stoppedProcs[0], spawnedProcs[0], "启动失败时必须调用 stopLocalWorker 清理 proc");

  // M15: full-local-harvest 模板、resetProgress 与 runStageWithCooldown 均置 entry.signal = null
  const stageConst = /const STAGES = \[[\s\S]*?\n\];/.exec(harvestSrc)[0];
  const policyConst = /const GOLDEN_POLICY = Object\.freeze\(\{[\s\S]*?\}\);/.exec(harvestSrc)[0];
  const harvestPure = loadPureFunctions(
    harvestSrc,
    ["emptyProgress", "resetProgress"],
    `const LOCAL_WORKER_URL = "http://127.0.0.1:18787";\nfunction writeProgress() {}\n${stageConst}\n${policyConst}`
  );
  const prog = harvestPure.emptyProgress();
  for (const id of Object.keys(prog.stages)) {
    assert.equal(prog.stages[id].signal, null, `emptyProgress stages.${id}.signal 必须为 null`);
    prog.stages[id].signal = "SIGTERM";
  }
  harvestPure.resetProgress(prog);
  for (const id of Object.keys(prog.stages)) {
    assert.equal(prog.stages[id].signal, null, `resetProgress 必须清零 stages.${id}.signal`);
  }
  assert.match(harvestSrc, /entry\.exitCode = null;\s*entry\.signal = null;/);
});

test("[PR2-2][PR2-5] fetchStoredCommentState 带 live_only=1；缺失 comment_count 不归一为 0 跳过二次确认", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  // 1) 静态检查：所有 syncHotCommentsForContent 与 pendingCommentsQueue 均通过 explicitCommentCount 传递显式数字或 undefined
  assert.match(crawlerSrc, /function explicitCommentCount\(raw: unknown\): number \| undefined/);
  assert.match(crawlerSrc, /root-comments\?limit=50&live_only=1/);
  assert.match(crawlerSrc, /if \(task\.explicitCommentCount === 0\) \{/);
  assert.match(crawlerSrc, /let confirmedEmpty = task\.explicitCommentCount === 0;/);
  assert.doesNotMatch(
    crawlerSrc,
    /syncHotCommentsForContent\([^;\n]*,\s*contentInput\.commentCount\s*\)/,
    "不得再把已归零的 contentInput.commentCount 直接传给 syncHotCommentsForContent"
  );
  assert.doesNotMatch(
    crawlerSrc,
    /syncHotCommentsForContent\([^;\n]*\|\|\s*0\s*\)/,
    "不得再把 || 0 传给 syncHotCommentsForContent"
  );

  // 2) VM 行为验证：explicitCommentCount、fetchStoredCommentState(?live_only=1) 与 syncHotCommentsForContent(undefined) 二次确认
  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "isStoredRootCommentRow"),
    extractFunction(crawlerJs, "shouldSyncComments"),
    "async " + extractFunction(crawlerJs, "fetchStoredCommentState"),
    "async " + extractFunction(crawlerJs, "shouldSyncCommentsDeep"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs.replace("export async function syncHotCommentsForContent(", "async function syncHotCommentsForContent("), "syncHotCommentsForContent")
  ].join("\n");

  const requestedUrls = [];
  let zhihuCalls = 0;
  let postRootCalls = [];
  const sandbox = {
    URL,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    apiUrl: "http://127.0.0.1:8787",
    apiSecret: "sec",
    MAX_COMMENT_PAGES: 200,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: {
      saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
      riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
      consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0
    },
    commentSyncIncomplete: new Set(),
    jitterSleep: async () => {},
    sanitizeErrorForLog: e => String(e?.message || e),
    fetch: async (url) => {
      requestedUrls.push(String(url));
      // 模拟服务端按 live_only=1 过滤掉 50 条已删归档根后，直接返回全部 10 条存活根评论
      const liveRows = Array.from({ length: 10 }, () => ({ is_deleted: 0, child_count: 0, is_complete: 1 }));
      return { ok: true, json: async () => ({ data: liveRows }) };
    },
    zhihuJson: async () => {
      zhihuCalls++;
      return { json: { data: [], paging: { is_end: true } } };
    },
    postCommentsByRoot: async (contentPk, roots, opts = {}) => {
      postRootCalls.push({ contentPk, count: roots.length, opts });
      return { batches: 1, roots: roots.length, children: 0, aborted: false };
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    `${fnCode}
    globalThis.__explicit = explicitCommentCount;
    globalThis.__deep = shouldSyncCommentsDeep;
    globalThis.__syncHot = syncHotCommentsForContent;`,
    ctx
  );

  assert.equal(ctx.__explicit(undefined), undefined);
  assert.equal(ctx.__explicit(null), undefined);
  assert.equal(ctx.__explicit(NaN), undefined);
  assert.equal(ctx.__explicit(-1), undefined);
  assert.equal(ctx.__explicit("0"), undefined);
  assert.equal(ctx.__explicit(0), 0);
  assert.equal(ctx.__explicit(12), 12);

  // live_only=1 拿到 10 条存活根评论（10 * 3 >= 20 且 10 * 2 >= 20）→ 不触发无限重抓
  const needSync = await ctx.__deep("answer:123", 20, 20, "full");
  assert.equal(needSync, false);
  assert.match(requestedUrls[0], /\/api\/contents\/answer%3A123\/root-comments\?limit=50&live_only=1$/);

  // 缺失 comment_count（undefined）即使第 1 页返回空数组 + is_end=true，也必须发起二次确认（2 次请求）
  const syncRes = await ctx.__syncHot({}, "answer", "ans-missing-cc", "full", ctx.__explicit(undefined));
  assert.equal(syncRes, "ok");
  assert.equal(zhihuCalls, 2, "缺失 comment_count 时绝不能跳过空页二次确认");
  assert.equal(postRootCalls.length, 1);
  assert.deepEqual(Array.from(postRootCalls[0].opts.allRootIds), []);
});

test("[PR2-6][PR2-9] run-comment-repair finally 容错清理并最后解绑信号；local-sync 提示 Node >= 22.21 / >= 24.0", async () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs").replace(/\r\n/g, "\n");

  // 1) run-comment-repair：saveProgress 抛错时仍执行 cleanupWorker/rmSync/releaseLock，最后才 process.off
  const finallyStart = repairCommentsSrc.indexOf("  } finally {\n    try {\n      if (progressDirty) saveProgress(progress);");
  assert.ok(finallyStart >= 0, "run-comment-repair finally 必须先 try/catch saveProgress");
  const finallyBlock = repairCommentsSrc.slice(finallyStart, repairCommentsSrc.indexOf("\n}\n\nmain().catch", finallyStart));
  assert.ok(finallyBlock.indexOf("saveProgress(progress)") < finallyBlock.indexOf("cleanupWorker()"));
  assert.ok(finallyBlock.indexOf("cleanupWorker()") < finallyBlock.indexOf("releaseLock()"));
  assert.ok(finallyBlock.indexOf("releaseLock()") < finallyBlock.indexOf('process.off("SIGINT"'));
  assert.ok(finallyBlock.indexOf("releaseLock()") < finallyBlock.indexOf('process.off("SIGHUP"'));

  // 行为验证：把 main() 末尾 outer finally 逻辑抽到隔离 VM，注入抛错 saveProgress，验证执行顺序与完整清理
  const events = [];
  const offCalls = [];
  const outerFinallyMarker = "  } finally {\n    try {\n      if (progressDirty) saveProgress(progress);";
  const outerFinallyStart = "  } finally {";
  const outerFinallyIdx = repairCommentsSrc.indexOf(outerFinallyMarker);
  const outerFinallyEnd = repairCommentsSrc.indexOf("\n}\n\nmain().catch", outerFinallyIdx);
  assert.ok(outerFinallyIdx >= 0 && outerFinallyEnd > outerFinallyIdx, "应定位到 run-comment-repair 末尾 outer finally");
  const outerFinallyRaw = repairCommentsSrc.slice(outerFinallyIdx + outerFinallyStart.length, outerFinallyEnd).trimEnd();
  assert.ok(outerFinallyRaw.endsWith("}"), "outer finally 必须以 } 结束");
  const outerFinallyBody = outerFinallyRaw.slice(0, -1);
  const cleanCtx = vm.createContext({
    progressDirty: true,
    progress: {},
    INPUT_JSON_PATH: "fake-input.json",
    handleSignal: () => {},
    log: msg => events.push(`log:${msg}`),
    saveProgress: () => { events.push("save"); throw new Error("EPERM"); },
    cleanupWorker: () => { events.push("cleanupWorker"); },
    fs: { rmSync: () => { events.push("rmInput"); } },
    releaseLock: () => { events.push("releaseLock"); },
    process: {
      platform: "linux",
      off: sig => { events.push(`off:${sig}`); offCalls.push(sig); }
    }
  });
  vm.runInContext(`(function(){ try {} finally { ${outerFinallyBody} } })()`, cleanCtx);
  assert.ok(events.includes("save"));
  assert.ok(events.includes("cleanupWorker"), "saveProgress 抛错后仍必须调用 cleanupWorker");
  assert.ok(events.includes("rmInput"), "saveProgress 抛错后仍必须清理 INPUT.json");
  assert.ok(events.includes("releaseLock"), "saveProgress 抛错后仍必须调用 releaseLock");
  assert.deepEqual(offCalls, ["SIGINT", "SIGTERM", "SIGHUP"]);
  assert.ok(
    events.indexOf("releaseLock") < events.indexOf("off:SIGINT"),
    "信号处理器必须在全部清理完成后才注销"
  );

  // 2) local-sync：Node 20 代理降级文案修正，不阻断启动
  assert.match(localSyncSrc, /原生 fetch 不支持 --use-env-proxy \/ NODE_USE_ENV_PROXY/);
  assert.match(localSyncSrc, /本次将直连 Worker/);
  assert.match(localSyncSrc, /Node >= 22\.21 或 >= 24\.0/);
  assert.doesNotMatch(localSyncSrc, /仍设置 NODE_USE_ENV_PROXY=1|22\.16/);
});

test("[AUDIT-8] run-comment-repair 收到 SIGTERM/SIGHUP 时先停止并等待活动爬虫退出，再清理 INPUT.json、Worker 与锁", async () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs").replace(/\r\n/g, "\n");
  assert.match(repairCommentsSrc, /stopCrawlerChild/);
  assert.match(repairCommentsSrc, /let activeCrawlerChild = null;/);
  assert.match(repairCommentsSrc, /onSpawn:\s*\(child\)\s*=>\s*\{/);

  // 行为验证：隔离验证 handleSignal 对 activeCrawlerChild 的停机与清理先后顺序
  const events = [];
  let emitChildClose;
  const fakeChild = {
    exitCode: null,
    signalCode: null,
    once(ev, cb) { if (ev === "close") emitChildClose = cb; },
    off() {},
    kill(sig) {
      events.push(`crawler.kill:${sig}`);
      setTimeout(() => {
        fakeChild.exitCode = 130;
        events.push("crawler.close");
        emitChildClose?.(130, null);
      }, 30);
    }
  };
  let exitedCode = null;
  const stopFnSrc = extractFunction(repairCommentsSrc, "stopCrawlerChild");
  const sigCtx = vm.createContext({
    clearTimeout,
    setTimeout,
    CRAWLER_STOP_TIMEOUT_MS: 500,
    CRAWLER_FORCE_KILL_WAIT_MS: 100,
    INPUT_JSON_PATH: "fake-input.json",
    LOCK_PATH: "fake-repair.lock",
    activeCrawlerChild: fakeChild,
    signalCleanupPromise: null,
    cleaningUp: false,
    progressDirty: true,
    progress: {},
    log: () => {},
    saveProgress: () => events.push("saveProgress"),
    fs: { rmSync: () => events.push("rmInput") },
    cleanupWorker: () => events.push("cleanupWorker"),
    releaseLock: () => events.push("releaseLock"),
    process: { exit: code => { exitedCode = code; events.push(`exit:${code}`); } }
  });
  // 提取 handleSignal 函数体并放到隔离上下文中驱动 SIGTERM 与 SIGHUP
  const handleStart = repairCommentsSrc.indexOf("  const handleSignal = (signal) => {");
  const handleEnd = repairCommentsSrc.indexOf('  process.on("SIGINT", handleSignal);', handleStart);
  assert.ok(handleStart >= 0 && handleEnd > handleStart);
  const handleSrc = repairCommentsSrc.slice(handleStart, handleEnd);
  vm.runInContext(`${stopFnSrc}\n${handleSrc}\nglobalThis.__handleSignal = handleSignal;`, sigCtx);

  sigCtx.__handleSignal("SIGTERM");
  await sigCtx.signalCleanupPromise;
  assert.equal(exitedCode, 143, "SIGTERM 必须以 143 退出");
  assert.deepEqual(events, ["crawler.kill:SIGTERM", "crawler.close", "saveProgress", "rmInput", "cleanupWorker", "releaseLock", "exit:143"]);

  // 同时验证 SIGHUP 走同一路径
  const eventsHup = [];
  let emitHupClose;
  const fakeChildHup = {
    exitCode: null,
    signalCode: null,
    once(ev, cb) { if (ev === "close") emitHupClose = cb; },
    off() {},
    kill(sig) {
      eventsHup.push(`crawler.kill:${sig}`);
      setTimeout(() => {
        fakeChildHup.exitCode = 130;
        eventsHup.push("crawler.close");
        emitHupClose?.(130, null);
      }, 20);
    }
  };
  const hupCtx = vm.createContext({
    clearTimeout,
    setTimeout,
    CRAWLER_STOP_TIMEOUT_MS: 500,
    CRAWLER_FORCE_KILL_WAIT_MS: 100,
    INPUT_JSON_PATH: "fake-input.json",
    LOCK_PATH: "fake-repair.lock",
    activeCrawlerChild: fakeChildHup,
    signalCleanupPromise: null,
    cleaningUp: false,
    progressDirty: false,
    progress: {},
    log: () => {},
    saveProgress: () => eventsHup.push("saveProgress"),
    fs: { rmSync: () => eventsHup.push("rmInput") },
    cleanupWorker: () => eventsHup.push("cleanupWorker"),
    releaseLock: () => eventsHup.push("releaseLock"),
    process: { exit: code => { eventsHup.push(`exit:${code}`); } }
  });
  vm.runInContext(`${stopFnSrc}\n${handleSrc}\nglobalThis.__handleSignal = handleSignal;`, hupCtx);
  hupCtx.__handleSignal("SIGHUP");
  await hupCtx.signalCleanupPromise;
  assert.deepEqual(eventsHup, ["crawler.kill:SIGTERM", "crawler.close", "rmInput", "cleanupWorker", "releaseLock", "exit:129"]);
});

test("[AUDIT-9] local-sync 在强杀或子进程退出码 131 时不释放云端锁，正常排空退出 130 时释放", async () => {
  const http = await import("node:http");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-retain-lock-"));
  const scriptsDir = path.join(dir, "scripts");
  const crawlerDir = path.join(dir, "apps", "apify-crawler");
  const distDir = path.join(crawlerDir, "dist");
  const lockFile = path.join(crawlerDir, ".local-sync.lock");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  const testScriptPath = path.join(scriptsDir, "local-sync.mjs");
  fs.writeFileSync(testScriptPath, localSyncSrc, "utf8");

  let releaseCalls = 0;
  const workerServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/ingest/sync-lock/acquire") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && req.url === "/ingest/sync-state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cookieString: "z_c0=test", zhihuUsername: "tester", syncConfig: {} }));
      return;
    }
    if (req.method === "POST" && req.url === "/ingest/sync-lock/release") {
      releaseCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => workerServer.listen(0, "127.0.0.1", resolve));
  const workerPort = workerServer.address().port;

  const runSub = (extraEnv = {}) => {
    const cleanEnv = { ...process.env };
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      delete cleanEnv[k];
    }
    return spawn(process.execPath, [testScriptPath], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...cleanEnv,
        WORKER_URL: `http://127.0.0.1:${workerPort}`,
        API_SECRET: "sec",
        ...extraEnv
      }
    });
  };

  try {
    // 1) 真实子进程：crawler 进程直接以 131 退出 → local-sync 保留云端锁（不调 release）并清理本地锁
    releaseCalls = 0;
    fs.writeFileSync(path.join(distDir, "main.js"), `process.exit(131);`, "utf8");
    const proc131 = runSub();
    const code131 = await waitForExit(proc131);
    assert.equal(code131, 131);
    assert.equal(releaseCalls, 0, "子进程退出码 131 时 local-sync 绝不可覆盖并释放云端锁");
    assert.equal(fs.existsSync(lockFile), false);

    // 2) 真实子进程：crawler 进程正常退出 0 → local-sync 正常释放云端锁
    releaseCalls = 0;
    fs.writeFileSync(path.join(distDir, "main.js"), `process.exit(0);`, "utf8");
    const proc0 = runSub();
    const code0 = await waitForExit(proc0);
    assert.equal(code0, 0);
    assert.equal(releaseCalls, 1, "子进程正常退出 0 时 local-sync 必须释放 1 次云端锁");
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    workerServer.closeAllConnections?.();
    workerServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3) 跨平台确定性验证 handleSignal 分支：SIGKILL 强杀 / 子进程退出 131 / 子进程正常排空退出 130
  const sigStart = localSyncSrc.indexOf("  let activeChild = null;");
  const sigEnd = localSyncSrc.indexOf('  process.on("SIGINT", handleSignal);', sigStart);
  assert.ok(sigStart >= 0 && sigEnd > sigStart, "应能定位 local-sync handleSignal 代码段");
  const sigSnippet = localSyncSrc.slice(sigStart, sigEnd);

  const runSignalScenario = async ({ onKill }) => {
    let relCalls = 0;
    let exitCodeSeen = null;
    const kills = [];
    const listeners = new Map();
    const childMock = {
      exitCode: null,
      signalCode: null,
      once(ev, fn) { listeners.set(ev, fn); },
      off(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
      kill(sig) {
        kills.push(sig);
        onKill(sig, childMock, (code, sigCode = null) => {
          childMock.exitCode = code;
          if (sigCode) childMock.signalCode = sigCode;
          const fn = listeners.get("close");
          listeners.delete("close");
          fn?.(code, sigCode);
        });
      }
    };
    const ctx = vm.createContext({
      setTimeout,
      clearTimeout,
      CRAWLER_STOP_TIMEOUT_MS: 40,
      PROXY_SHUTDOWN_TIMEOUT_MS: 40,
      FORCE_KILL_CLOSE_WAIT_MS: 20,
      CRAWLER_LOCK_RETAINED_EXIT_CODE: 131,
      LOCAL_LOCK_RETAINED_EXIT_CODE: 132,
      retainCloudLockOnExit: false,
      retainLocalLockOnExit: false,
      INPUT_JSON_PATH: "fake-input.json",
      ownsLocalLock: true,
      console: { log() {}, warn() {}, error() {} },
      fs: { rmSync() {} },
      releaseLocalLock: () => {},
      disconnectIpcSafely: () => {},
      emergencyReleaseCloudLock: async () => { relCalls++; },
      process: {
        platform: "linux",
        exit: code => { exitCodeSeen = code; }
      }
    });
    vm.runInContext(
      `${sigSnippet}
      activeChild = globalThis.__child;
      globalThis.__trigger = handleSignal;
      globalThis.__shouldRetain = shouldRetainCloudLock;`,
      Object.assign(ctx, { __child: childMock })
    );
    await ctx.__trigger("SIGTERM");
    return { relCalls, exitCodeSeen, kills, retained: ctx.__shouldRetain() };
  };

  // 3a) 子进程忽略 SIGTERM 直到触发超时 SIGKILL → 跳过释放云端锁
  const resKill = await runSignalScenario({
    onKill: (sig, _child, emitClose) => {
      if (sig === "SIGKILL") setTimeout(() => emitClose(null), 5);
    }
  });
  assert.deepEqual(resKill.kills, ["SIGTERM", "SIGKILL"]);
  assert.equal(resKill.retained, true);
  assert.equal(resKill.relCalls, 0, "触发 SIGKILL 强杀子进程后绝不可释放云端锁");
  assert.equal(resKill.exitCodeSeen, 131, "保留云端锁时必须以 131 退出，让外层父进程识别");

  // 3b) 子进程收到 SIGTERM 后自身放弃放锁并以 131 退出 → 跳过释放云端锁
  const res131 = await runSignalScenario({
    onKill: (sig, _child, emitClose) => {
      if (sig === "SIGTERM") setTimeout(() => emitClose(131), 5);
    }
  });
  assert.deepEqual(res131.kills, ["SIGTERM"]);
  assert.equal(res131.retained, true);
  assert.equal(res131.relCalls, 0, "子进程返回 131 保留云端锁时绝不可释放云端锁");
  assert.equal(res131.exitCodeSeen, 131, "保留云端锁时必须以 131 退出");

  // 3c) 子进程收到 SIGTERM 后正常排空并以 130 退出 → 正常释放云端锁
  const res130 = await runSignalScenario({
    onKill: (sig, _child, emitClose) => {
      if (sig === "SIGTERM") setTimeout(() => emitClose(130), 5);
    }
  });
  assert.deepEqual(res130.kills, ["SIGTERM"]);
  assert.equal(res130.retained, false);
  assert.equal(res130.relCalls, 1, "子进程正常排空退出 130 时必须释放 1 次云端锁");
  assert.equal(res130.exitCodeSeen, 130);

  // 3d) 子进程被外部 SIGKILL 杀死（close 事件携带 sig="SIGKILL"）：保留云端锁
  const resExternalKill = await runSignalScenario({
    onKill: (_sig, child, emitClose) => {
      child.signalCode = "SIGKILL";
      setTimeout(() => emitClose(null, "SIGKILL"), 5);
    }
  });
  assert.equal(resExternalKill.retained, true, "子进程被外部 SIGKILL 杀死时必须保留云端锁");
  assert.equal(resExternalKill.relCalls, 0, "子进程被外部 SIGKILL 杀死时绝不可释放云端锁");

  // 4) 验证主循环的两个 close handler 都包含 sig === "SIGKILL" 条件（外部直接 SIGKILL 杀掉子进程时保留云端锁）
  const proxyCloseMatch = localSyncSrc.match(/child\.on\("close",\s*\(exitCode,\s*sig\)\s*=>\s*\{[^}]*SIGKILL/s);
  assert.ok(proxyCloseMatch, "代理子进程 close handler 必须包含 sig === 'SIGKILL' 分支");
  const crawlerCloseMatch = localSyncSrc.match(/runProc\.on\("close",\s*\(c,\s*sig\)\s*=>\s*\{[^}]*SIGKILL/s);
  assert.ok(crawlerCloseMatch, "爬虫子进程 close handler 必须包含 sig === 'SIGKILL' 分支");
});

test("[AUDIT-10] repair-local-images 在 retry > 0 时短暂退避并继续消费下一批；crawler 0 评论清零 aborted 时记入 incomplete", async () => {
  // 1) repair-local-images retry 退避
  let batchNo = 0;
  const delays = [];
  const fnCode = [
    extractFunction(repairImagesSrc, "normalizeBatchResult"),
    "async " + extractFunction(repairImagesSrc, "consumeImageBatches")
  ].join("\n");
  const ctx = vm.createContext({
    opts: { imageBatchSize: 10, imageMaxBatches: 0 },
    IMAGE_BATCH_TIMEOUT_MS: 5000,
    stopRequested: false,
    process: { env: { REPAIR_IMAGE_RETRY_BACKOFF_MS: "25" } },
    setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, ms); },
    log() {},
    localRequest: async () => {
      batchNo++;
      if (batchNo === 1) {
        return { res: { ok: true }, json: { claimed: 10, done: 8, failed: 0, retry: 2 } };
      }
      if (batchNo === 2) {
        return { res: { ok: true }, json: { claimed: 2, done: 2, failed: 0, retry: 0 } };
      }
      return { res: { ok: true }, json: { claimed: 0, done: 0, failed: 0, retry: 0 } };
    }
  });
  vm.runInContext(`${fnCode}\nglobalThis.__consume = consumeImageBatches;`, ctx);
  await ctx.__consume({ value: "sec" });
  assert.equal(batchNo, 3, "retry > 0 时不应中止消费，应继续拉完后续批次");
  assert.deepEqual(delays, [25], "retry > 0 且继续下一批前必须执行退避等待");

  // 1b) REPAIR_IMAGE_RETRY_BACKOFF_MS 为纯空白字符串时回退默认 1500ms
  let batchNoB = 0;
  const delaysB = [];
  const ctxB = vm.createContext({
    opts: { imageBatchSize: 10, imageMaxBatches: 2 },
    IMAGE_BATCH_TIMEOUT_MS: 5000,
    stopRequested: false,
    process: { env: { REPAIR_IMAGE_RETRY_BACKOFF_MS: "   " } },
    setTimeout: (fn, ms) => { delaysB.push(ms); return setTimeout(fn, 0); },
    log() {},
    localRequest: async () => {
      batchNoB++;
      if (batchNoB === 1) {
        return { res: { ok: true }, json: { claimed: 5, done: 4, failed: 0, retry: 1 } };
      }
      return { res: { ok: true }, json: { claimed: 0, done: 0, failed: 0, retry: 0 } };
    }
  });
  vm.runInContext(`${fnCode}\nglobalThis.__consumeB = consumeImageBatches;`, ctxB);
  await ctxB.__consumeB({ value: "sec" });
  assert.deepEqual(delaysB, [1500], "REPAIR_IMAGE_RETRY_BACKOFF_MS 为空白字符串时必须回退默认 1500ms");

  // 2) crawler explicitCommentCount === 0 被 aborted 时登记 commentSyncIncomplete
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const runBodyCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "runScraperBody")
  ].join("\n");
  const incompleteSet = new Set();
  const cCtx = vm.createContext({
    URL, Set, Map, Array, Number, String, Boolean, Math, encodeURIComponent, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    MAX_COMMENT_PAGES: 200,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: {
      saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
      riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
      consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0
    },
    commentSyncIncomplete: incompleteSet,
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    resolveAnswerQuestionMeta: (q, id) => ({ sourceUrl: `https://www.zhihu.com/question/1/answer/${id}`, question: q }),
    cleanHtml: s => String(s || ""),
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ created: false, changed: false, prevCommentCount: 10 }),
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async () => ({
      json: {
        data: [{ id: "ans-zero-abort", type: "answer", comment_count: 0, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
        paging: { is_end: true }
      }
    }),
    postCommentsByRoot: async () => ({ batches: 0, roots: 0, children: 0, aborted: true })
  });
  vm.runInContext(`${runBodyCode}\nglobalThis.__run = runScraperBody;`, cCtx);
  await cCtx.__run({});
  assert.equal(incompleteSet.has("answer:ans-zero-abort"), true, "0 评论快捷清零返回 aborted 时必须记入 commentSyncIncomplete");
});

// ---------- 审查修复专项回归用例 ----------

test("crawler setupBrowser 在 abortRequested=true 时拒绝启动，且 launch 期间触发中止时立即关闭浏览器并抛错", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = [
    "async " + extractFunction(crawlerJs, "setupBrowser"),
    "async " + extractFunction(crawlerJs, "withBrowser")
  ].join("\n");

  let chromiumLaunchCalls = 0;
  let browserClosed = false;
  let launchResolve;
  const mockChromium = {
    launch: async () => {
      chromiumLaunchCalls++;
      return new Promise(resolve => {
        launchResolve = resolve;
      });
    }
  };

  const ctx = vm.createContext({
    chromium: mockChromium,
    Error,
    Set,
    Array,
    Promise,
    console: { log() {}, warn() {}, error() {} }
  });

  const prefix = `
    let abortRequested = false;
    const activeBrowsers = new Set();
    const pendingBrowserLaunches = new Set();
  `;

  vm.runInContext(
    `${prefix}\n${fnCode}
    globalThis.__setup = setupBrowser;
    globalThis.__with = withBrowser;
    globalThis.__setAbort = v => { abortRequested = v; };
    globalThis.__active = activeBrowsers;
    globalThis.__pending = pendingBrowserLaunches;`,
    ctx
  );

  // 1) abortRequested=true 时 setupBrowser 必须直接拒绝，不启动 Chromium
  ctx.__setAbort(true);
  await assert.rejects(
    () => ctx.__setup(),
    /browser_launch_aborted/,
    "已请求中止时必须拒绝启动新浏览器"
  );
  assert.equal(chromiumLaunchCalls, 0, "已中止时绝不调用 chromium.launch");

  // 2) launch 期间变为 abortRequested=true，resolve 后必须立即关闭浏览器并抛错
  ctx.__setAbort(false);
  const launchPromise = ctx.__setup();
  assert.equal(chromiumLaunchCalls, 1);
  assert.equal(ctx.__pending.size, 1, "launch 中必须加入 pendingBrowserLaunches");

  ctx.__setAbort(true);
  launchResolve({
    close: async () => { browserClosed = true; }
  });

  await assert.rejects(
    () => launchPromise,
    /browser_launch_aborted/,
    "launch 期间中止必须抛出中止错误"
  );
  assert.equal(browserClosed, true, "launch resolve 后必须立即调用 browser.close()");
  assert.equal(ctx.__pending.size, 0, "launch 结束必须从 pendingBrowserLaunches 移除");

  // 3) withBrowser 正确管理 activeBrowsers 集合并在 finally 中清理
  ctx.__setAbort(false);
  let insideActiveCount = 0;
  let withBrowserClosed = false;
  const mockBrowserInstance = {
    close: async () => { withBrowserClosed = true; }
  };
  mockChromium.launch = async () => mockBrowserInstance;
  await ctx.__with(async b => {
    insideActiveCount = ctx.__active.size;
    assert.equal(ctx.__active.has(b), true);
  });
  assert.equal(insideActiveCount, 1, "运行中浏览器应存在于 activeBrowsers");
  assert.equal(ctx.__active.size, 0, "运行结束后从 activeBrowsers 移除");
  assert.equal(withBrowserClosed, true, "运行结束后关闭浏览器");
});

test("crawler 顶层 abortRequested=true + syncLockSkippedOnAbort=true 时绝不调用 releaseSyncLockBeforeExit，也不落入 circuitBroken -> exit(2)", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = [
    "async " + extractFunction(crawlerJs, "handleAbortExitBeforeExit")
  ].join("\n");

  let exitCalledWith = null;
  let actorExitCode = null;
  let actorFailCalled = false;
  let releaseCalls = 0;

  const ctx = vm.createContext({
    Error,
    Promise,
    console: { log() {}, warn() {}, error() {} },
    process: {
      exit: code => { exitCalledWith = code; }
    },
    Actor: {
      exit: async opts => { actorExitCode = opts?.exitCode; },
      fail: async () => { actorFailCalled = true; }
    },
    stopWorkAndReleaseSyncLock: async () => {},
    releaseSyncLockBeforeExit: async () => { releaseCalls++; }
  });

  const prefix = `
    let abortRequested = true;
    let syncLockSkippedOnAbort = true;
    let abortSignalHandled = false;
  `;

  vm.runInContext(
    `${prefix}\n${fnCode}
    globalThis.__handleAbort = handleAbortExitBeforeExit;
    globalThis.__setSignalHandled = v => { abortSignalHandled = v; };
    globalThis.__setSkipped = v => { syncLockSkippedOnAbort = v; };`,
    ctx
  );

  // 1) 平台触发 aborting（未走信号）：保留云锁退出 131，绝不调 releaseSyncLockBeforeExit / Actor.fail / exit(2)
  await ctx.__handleAbort();
  assert.equal(actorExitCode, 131, "保留云锁时 Actor.exit 必须为 131");
  assert.equal(exitCalledWith, 131, "保留云锁时 process.exit 必须为 131");
  assert.equal(releaseCalls, 0, "绝不可调用 releaseSyncLockBeforeExit");
  assert.equal(actorFailCalled, false, "绝不可误报 Actor.fail");

  // 2) 平台触发 aborting 且未跳过云锁：正常退出 0
  exitCalledWith = null;
  actorExitCode = null;
  ctx.__setSkipped(false);
  await ctx.__handleAbort();
  assert.equal(actorExitCode, 0);
  assert.equal(exitCalledWith, 0);
  assert.equal(releaseCalls, 0);
});

test("crawler fetchStoredCommentState 采信服务端显式 has_incomplete_roots: false 且兼容缺省行为", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnBlock = [
    extractFunction(crawlerJs, "shouldSyncComments"),
    extractFunction(crawlerJs, "isStoredRootCommentRow"),
    "async " + extractFunction(crawlerJs, "fetchStoredCommentState"),
    "async " + extractFunction(crawlerJs, "shouldSyncCommentsDeep")
  ].join("\n");

  let returnedJson = { data: [] };
  const ctx = vm.createContext({
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    commentSyncIncomplete: new Set(),
    fetch: async () => ({
      ok: true,
      json: async () => returnedJson
    })
  });
  vm.runInContext(`${fnBlock}\nglobalThis.__state = fetchStoredCommentState;\nglobalThis.__deep = shouldSyncCommentsDeep;`, ctx);

  // 1) 收到 { data: [{ child_count: 1, is_complete: 0, needs_thread_retry: 1 }], has_incomplete_roots: false }
  //    服务端显式 false 权威清零，返回 incompleteRoots: 0 且不触发重抓
  returnedJson = {
    data: [{ child_count: 1, is_complete: 0, needs_thread_retry: 1 }],
    has_incomplete_roots: false
  };
  const offloadCleanState = await ctx.__state("answer:offload-converged");
  assert.equal(offloadCleanState.incompleteRoots, 0, "服务端显式 has_incomplete_roots: false 时权威清零");
  assert.equal(
    await ctx.__deep("answer:offload-converged", 2, 2, "full"),
    false,
    "incompleteRoots=0 且已存量与预期一致时不触发重抓"
  );

  // 2) 缺失 has_incomplete_roots 字段（兼容旧版 Worker）：保持逐行统计 incompleteRoots = 1
  returnedJson = {
    data: [{ child_count: 1, is_complete: 0, needs_thread_retry: 1 }]
  };
  const legacyState = await ctx.__state("answer:legacy-worker");
  assert.equal(legacyState.incompleteRoots, 1, "缺失 has_incomplete_roots 时保持逐行统计");
  assert.equal(await ctx.__deep("answer:legacy-worker", 2, 2, "full"), true, "旧版 Worker 待重试根触发重抓");

  // 3) 显式 has_incomplete_roots: true：强制 incompleteRoots >= 1 并触发重抓
  returnedJson = {
    data: [{ child_count: 0, is_complete: 1, needs_thread_retry: 0 }],
    has_incomplete_roots: true
  };
  const incompleteState = await ctx.__state("answer:explicit-incomplete");
  assert.equal(incompleteState.incompleteRoots, 1, "服务端显式 has_incomplete_roots: true 强制 >= 1");
  assert.equal(await ctx.__deep("answer:explicit-incomplete", 2, 2, "full"), true);
});

test("releaseSyncLockBeforeExit 在 syncLockSkippedOnAbort=true 时直接 0 次 fetch 返回，且 abortSignalHandled=true 时绝不调用 Actor.exit", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = [
    "async " + extractFunction(crawlerJs, "releaseSyncLockBeforeExit"),
    "async " + extractFunction(crawlerJs, "handleAbortExitBeforeExit")
  ].join("\n");

  let fetchCalls = 0;
  let actorExitCalls = 0;
  let actorExitCode = null;
  let actorFailCalls = 0;
  let processExitCalls = 0;

  const ctx = vm.createContext({
    AbortSignal,
    Error,
    Promise,
    syncOwnerId: "owner-test",
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    syncLockReleasePromise: null,
    fetch: async () => {
      fetchCalls++;
      return { ok: true, json: async () => ({ ok: true }) };
    },
    Actor: {
      exit: async opts => {
        actorExitCalls++;
        actorExitCode = opts?.exitCode;
      },
      fail: async () => {
        actorFailCalls++;
      }
    },
    process: {
      exit: () => {
        processExitCalls++;
      }
    },
    stopWorkAndReleaseSyncLock: async () => {}
  });

  const prefix = `
    let abortRequested = true;
    let syncLockSkippedOnAbort = false;
    let abortSignalHandled = false;
    let lastUncertainIngestWriteAt = 0;
    const UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS = 60_000;
  `;

  vm.runInContext(
    `${prefix}\n${fnCode}
    globalThis.__release = releaseSyncLockBeforeExit;
    globalThis.__handleAbort = handleAbortExitBeforeExit;
    globalThis.__setSkipped = v => { syncLockSkippedOnAbort = v; };
    globalThis.__setSignalHandled = v => { abortSignalHandled = v; };`,
    ctx
  );

  // 1) 验证 releaseSyncLockBeforeExit() 在 syncLockSkippedOnAbort = true 时直接 0 次 fetch 返回
  fetchCalls = 0;
  ctx.__setSkipped(true);
  await ctx.__release();
  assert.equal(fetchCalls, 0, "syncLockSkippedOnAbort=true 时调用 releaseSyncLockBeforeExit 必须产生 0 次 fetch");

  // 对照组：syncLockSkippedOnAbort = false 时会正常发出 1 次 fetch 释放请求
  fetchCalls = 0;
  ctx.__setSkipped(false);
  await ctx.__release();
  assert.equal(fetchCalls, 1, "syncLockSkippedOnAbort=false 时正常发起 1 次 release fetch");

  // 2) 验证 abortSignalHandled = true 时 handleAbortExitBeforeExit() 绝不调用 Actor.exit / Actor.fail / process.exit
  actorExitCalls = 0;
  actorFailCalls = 0;
  processExitCalls = 0;
  ctx.__setSignalHandled(true);

  // handleAbortExitBeforeExit 在 abortSignalHandled=true 时会等待 handleCrawlerSignal 的退出
  // 用短定时器等待，确保微任务队列执行后仍绝不调用 Actor.exit
  ctx.__handleAbort();
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(actorExitCalls, 0, "abortSignalHandled=true 时绝不可调用 Actor.exit（交由信号钩子 process.exit）");
  assert.equal(actorFailCalls, 0, "abortSignalHandled=true 时绝不可调用 Actor.fail");
  assert.equal(processExitCalls, 0, "abortSignalHandled=true 时不在 handleAbort 内部重复调用 process.exit");
});

test("[AUDIT-TIMEOUT-OVERFLOW] resolveRepairTimeoutMs 与 resolveTimeoutMs 遇到 2147483648 溢出值时回退默认值", async () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  const localSyncSrc = readScript("scripts/local-sync.mjs");

  const repairFnSrc = extractFunction(repairCommentsSrc, "resolveRepairTimeoutMs");
  const localSyncFnSrc = extractFunction(localSyncSrc, "resolveTimeoutMs");

  const ctx = vm.createContext({
    process: { env: {} },
    Math,
    Number,
    Boolean
  });

  vm.runInContext(
    `const MAX_NODE_TIMEOUT_MS = 2_147_483_647;\n${repairFnSrc}\n${localSyncFnSrc}\nglobalThis.resolveRepair = resolveRepairTimeoutMs;\nglobalThis.resolveSync = resolveTimeoutMs;`,
    ctx
  );

  // 1) 溢出值 2147483648 (MAX_NODE_TIMEOUT_MS + 1) 回退 fallbackMs
  ctx.process.env.TEST_TIMEOUT = "2147483648";
  assert.equal(ctx.resolveRepair("TEST_TIMEOUT", 5000), 5000, "resolveRepairTimeoutMs 遇 2147483648 溢出值必须回退默认值");
  assert.equal(ctx.resolveSync("TEST_TIMEOUT", 3000), 3000, "resolveTimeoutMs 遇 2147483648 溢出值必须回退默认值");

  // 2) 边界值 2147483647 正常解析
  ctx.process.env.TEST_TIMEOUT = "2147483647";
  assert.equal(ctx.resolveRepair("TEST_TIMEOUT", 5000), 2147483647);
  assert.equal(ctx.resolveSync("TEST_TIMEOUT", 3000), 2147483647);

  // 3) 非数字、负数、零等非法值回退默认值
  ctx.process.env.TEST_TIMEOUT = "-1";
  assert.equal(ctx.resolveRepair("TEST_TIMEOUT", 5000), 5000);
  assert.equal(ctx.resolveSync("TEST_TIMEOUT", 3000), 3000);

  ctx.process.env.TEST_TIMEOUT = "invalid";
  assert.equal(ctx.resolveRepair("TEST_TIMEOUT", 5000), 5000);
  assert.equal(ctx.resolveSync("TEST_TIMEOUT", 3000), 3000);
});

test("crawler getCookiesArray 自动过滤 BEC、__Host-/__Secure- 与控制字符并保留有效登录 Cookie", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const fnCode = extractFunction(crawlerJs, "getCookiesArray");
  const parseWith = (cookieStr, zc0) => {
    const ctx = vm.createContext({
      Error,
      ZHIHU_COOKIE_STRING: cookieStr,
      ZHIHU_COOKIE_Z_C0: zc0
    });
    vm.runInContext(`${fnCode}\nglobalThis.__getCookies = getCookiesArray;`, ctx);
    // 将 vm 沙箱对象映射为宿主对象，避免 node:assert/strict deepEqual 因跨 realm 原型不同报错
    return Array.from(ctx.__getCookies(), c => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path
    }));
  };

  // 1) BEC 位于中间/首部/尾部时全部过滤，不误伤含 '=' 的值或非 BEC 键
  const parsed = parseWith(
    "BEC=first; _xsrf=abc; d_c0=QtZ|178; __Host-x=1; __Secure-y=2; z_c0=2|1:0|sig; bad=has\nctrl; custom=BEC=1; BEC=tail",
    undefined
  );
  assert.deepEqual(
    parsed.map(c => `${c.name}=${c.value}`),
    ["_xsrf=abc", "d_c0=QtZ|178", "z_c0=2|1:0|sig", "custom=BEC=1"]
  );
  assert.ok(parsed.every(c => c.domain === ".zhihu.com" && c.path === "/"));

  // 2) 仅含 BEC（无其它有效 Cookie）时抛出空结果异常
  assert.throws(() => parseWith("BEC=only", undefined), /解析结果为空/);

  // 3) ZHIHU_COOKIE_STRING 为空时回退 ZHIHU_COOKIE_Z_C0
  assert.deepEqual(parseWith("", "fallback_zc0"), [
    { name: "z_c0", value: "fallback_zc0", domain: ".zhihu.com", path: "/" }
  ]);
});

test("[AUDIT-R1-PR9] releaseSyncLockBeforeExit 透传 status/message 且 worker deploy 不清理并行 dev 的 .wrangler/tmp", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const releaseFnCode = "async " + extractFunction(crawlerJs, "releaseSyncLockBeforeExit");

  const capturedPayloads = [];
  const ctx = vm.createContext({
    AbortSignal,
    syncOwnerId: "owner-status-test",
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    syncLockSkippedOnAbort: false,
    syncLockReleasePromise: null,
    lastUncertainIngestWriteAt: 0,
    UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS: 60_000,
    console: { warn() {} },
    fetch: async (_url, init = {}) => {
      capturedPayloads.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  vm.runInContext(`${releaseFnCode}\nglobalThis.__rel = releaseSyncLockBeforeExit;`, ctx);
  await ctx.__rel({ status: "error", message: `crawler_error: ${"x".repeat(600)}` });
  assert.equal(capturedPayloads.length, 1);
  assert.equal(capturedPayloads[0].ownerId, "owner-status-test");
  assert.equal(capturedPayloads[0].status, "error");
  assert.equal(capturedPayloads[0].message.length, 500);

  // 独立测试正常完成路径：透传 status: "success" 与 message
  ctx.syncLockReleasePromise = null;
  await ctx.__rel({ status: "success", message: "completed 10 items" });
  assert.equal(capturedPayloads.length, 2);
  assert.equal(capturedPayloads[1].ownerId, "owner-status-test");
  assert.equal(capturedPayloads[1].status, "success");
  assert.equal(capturedPayloads[1].message, "completed 10 items");

  const workerPkg = JSON.parse(readScript("apps/worker/package.json"));
  assert.ok(workerPkg.scripts["clean:tmp"], "clean:tmp 辅助脚本应保留");
  assert.ok(!String(workerPkg.scripts.deploy || "").includes("clean:tmp"), "deploy 不得调用 clean:tmp 误伤并行 dev");
});

// ---------------------------------------------------------------------------
// Round 4 (4A Apify 爬虫 + 4B 本地主控与 Cloudflare 上云) 回归测试
// ---------------------------------------------------------------------------
async function compileCrawlerForTest() {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  return { crawlerSrc, crawlerJs };
}

test("[AUDIT-R4-1] upload-to-cloudflare 保护 R2 运行态、处理空 blob_id / null r2File / 100KB 上限 / --yes / 429 Retry-After 退避", async () => {
  // 1) R2 运行态保留规则纯函数 & 在 --export-only 与 A2 wipe 中的使用
  const exactSrc = /const\s+R2_PRESERVED_EXACT_KEYS\s*=\s*\[[\s\S]*?\];/.exec(uploadSrc);
  const prefixSrc = /const\s+R2_PRESERVED_PREFIXES\s*=\s*\[[\s\S]*?\];/.exec(uploadSrc);
  assert.ok(exactSrc && prefixSrc, "缺少 R2 运行态保留常量定义");
  const { isPreservedRemoteR2Key } = loadPureFunctions(
    uploadSrc,
    ["isPreservedRemoteR2Key"],
    `${exactSrc[0]}\n${prefixSrc[0]}`
  );
  assert.equal(isPreservedRemoteR2Key("meta/external_storage_targets.json"), true);
  assert.equal(isPreservedRemoteR2Key("meta/sync_config.json"), true);
  assert.equal(isPreservedRemoteR2Key("meta/ai-budget/2026-12-21.json"), true);
  assert.equal(isPreservedRemoteR2Key("meta/ai-fail/foo.json"), true);
  assert.equal(isPreservedRemoteR2Key("meta/followed_users.json"), false, "关注快照随用户库导出更新");
  assert.equal(isPreservedRemoteR2Key("html/answer:1/abc"), false);

  assert.match(uploadSrc, /const remote = remoteAll\.filter\(\(obj\) => !isPreservedRemoteR2Key\(obj\?\.key\)\);/);
  assert.match(uploadSrc, /if \(isPreservedRemoteR2Key\(row\.key\)\) \{\s*skippedPreservedR2 \+= 1;\s*continue;\s*\}/);

  // 2) 步骤 A1 不得带 --yes（wrangler 3.x migrations apply 不支持）、runWrangler 设 stdio: ignore stdin、
  //    r2File 判空、空 blob_id & st.isFile() 校验
  assert.match(uploadSrc, /runWrangler\(\["d1", "migrations", "apply", DB_NAME, "--remote"\]/);
  assert.doesNotMatch(uploadSrc, /"d1", "migrations", "apply"[^\n]*"--yes"/, "migrations apply 不得带 --yes");
  assert.match(uploadSrc, /\["d1", "execute", DB_NAME, "--remote", "--file", WIPE_SQL_PATH, "--yes"\]/, "d1 execute 仍保留 --yes");
  assert.match(uploadSrc, /stdio:\s*\["ignore",\s*"pipe",\s*"pipe"\]/);
  assert.match(uploadSrc, /const r2 = r2File \? openReadonly\(r2File\.file\) : null;/);
  assert.match(uploadSrc, /if \(!blobId\) \{\s*missingBlobs\.push/);
  assert.match(
    uploadSrc,
    /const st = fs\.statSync\(blobPath\);[\s\S]{0,700}reason: !st\.isFile\(\) \? "not_a_file" : "size_mismatch"/,
    "必须校验磁盘 blob 尺寸与 _mf_objects.size 一致"
  );

  // 3) 导出单行超 98KB 阻断校验（从源码提取 export-only 的 makeChunkWriter 逻辑在 VM 执行）
  const mwStart = uploadSrc.indexOf("  function makeChunkWriter(table, cols) {");
  const mwEnd = uploadSrc.indexOf("  try {\n    for (const table of EXPORT_TABLES)", mwStart);
  assert.ok(mwStart >= 0 && mwEnd > mwStart);
  const mwSrc = uploadSrc.slice(mwStart, mwEnd);
  const tmpExportDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r4-chunk-"));
  try {
    const mwCtx = vm.createContext({
      Buffer,
      crypto,
      fs,
      path,
      CHUNK_DIR: tmpExportDir,
      MAX_STATEMENT_BYTES: 90 * 1024,
      MAX_SINGLE_STATEMENT_HARD_BYTES: 98 * 1024,
      CHUNK_BYTES: 5 * 1024 * 1024,
      opts: { chunkRows: 2000 },
      chunkMeta: [],
      chunkSeq: 0,
      exportedRows: 0,
      exportedBytes: 0,
      quoteIdent: id => `"${id}"`
    });
    vm.runInContext(`${mwSrc}\nglobalThis.__make = makeChunkWriter;`, mwCtx);
    const writer = mwCtx.__make("contents", [{ name: "pk" }, { name: "body" }]);
    const hugeVal = `'a', '${"x".repeat(99 * 1024)}'`;
    assert.throws(() => writer.addRow(hugeVal), /超过 D1 100 KB 上限/);
  } finally {
    fs.rmSync(tmpExportDir, { recursive: true, force: true });
  }

  // 4) 429 先取消 res.body，并按 Retry-After 退避等待
  const retryFnsSrc = [
    "async " + extractFunction(uploadSrc, "withRetry"),
    extractFunction(uploadSrc, "parseRetryAfterMs"),
    extractFunction(uploadSrc, "shortErr"),
    "async " + extractFunction(uploadSrc, "cfApi")
  ].join("\n");
  const sleepCalls = [];
  let cancelCalls = 0;
  let fetchAttempt = 0;
  const cfCtx = vm.createContext({
    AbortSignal,
    CF_API_BASE: "https://api.cloudflare.com/client/v4",
    API_TOKEN: "tok",
    console: { warn() {}, log() {}, error() {} },
    sleep: async ms => { sleepCalls.push(ms); },
    fetch: async () => {
      fetchAttempt++;
      if (fetchAttempt === 1) {
        return {
          status: 429,
          ok: false,
          headers: new Map([["retry-after", "3"]]),
          body: { cancel: async () => { cancelCalls++; } }
        };
      }
      return {
        status: 200,
        ok: true,
        headers: new Map(),
        json: async () => ({ success: true, result: [] })
      };
    }
  });
  vm.runInContext(`${retryFnsSrc}\nglobalThis.__cfApi = cfApi;`, cfCtx);
  const apiRes = await cfCtx.__cfApi("GET", "/accounts/acc/r2/buckets");
  assert.equal(apiRes.success, true);
  assert.equal(fetchAttempt, 2);
  assert.equal(cancelCalls, 1, "429 必须先取消响应体 res.body");
  assert.deepEqual(Array.from(sleepCalls), [3000], "withRetry 必须按 Retry-After=3 等待 3000ms");
});

test("[AUDIT-R4-2] apify-crawler schema 密文标识、日志脱敏、post() 409 熔断/失锁不释放与超时控制", async () => {
  // 1) INPUT_SCHEMA.json 校验
  const schema = JSON.parse(readScript("apps/apify-crawler/.actor/INPUT_SCHEMA.json"));
  assert.equal(schema.properties.cookieString.isSecret, true, "cookieString 必须标记 isSecret: true");
  assert.ok(schema.properties.runType.enum.includes("repair-comments"), "runType.enum 必须包含 repair-comments");
  assert.equal(schema.properties.repairTargets.type, "array", "INPUT_SCHEMA 必须定义 repairTargets 数组属性");

  // 2) sanitizeErrorForLog & safeText 脱敏
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const fetchSrc = readScript("apps/apify-crawler/src/zhihu-fetch.ts");
  const fetchJs = (await (async () => {
    const { createRequire } = await import("node:module");
    const { pathToFileURL } = await import("node:url");
    const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
    const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
    const ts = tsMod.default ?? tsMod;
    return ts.transpileModule(fetchSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
    }).outputText;
  })());
  const { safeText } = loadPureFunctions(fetchJs, ["safeText"]);
  const redactedSafeText = safeText("GET ?session=secret_sess z_c0=2|1:0|mycookie; Bearer top_secret_tok");
  assert.ok(!redactedSafeText.includes("secret_sess"));
  assert.ok(!redactedSafeText.includes("mycookie"));
  assert.ok(!redactedSafeText.includes("top_secret_tok"));
  assert.ok(redactedSafeText.includes("z_c0=[REDACTED]") && redactedSafeText.includes("Bearer [REDACTED]"));

  const postBlock = [
    extractFunction(crawlerJs, "sanitizeErrorForLog"),
    "async " + extractFunction(crawlerJs, "releaseSyncLockBeforeExit"),
    "async " + extractFunction(crawlerJs, "post"),
    "async " + extractFunction(crawlerJs, "postCommentsByRoot")
  ].join("\n");

  let releaseFetches = 0;
  let ingestFetches = 0;
  const ctx = vm.createContext({
    AbortController,
    AbortSignal,
    Promise,
    Set,
    Array,
    Math,
    Number,
    String,
    Error,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    apiUrl: "https://worker.example",
    apiSecret: "my-api-secret-xyz",
    cookieString: "z_c0=cookie_val_abc; d_c0=other",
    syncOwnerId: "owner-r4",
    UNLIMITED_LOCAL_WRITES: true,
    MAX_DAILY_ESTIMATED_WRITES: 100000,
    stats: { saved: 0, failed: 0, consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0, r2ThreadWrites: 0 },
    fetch: async (url) => {
      if (String(url).endsWith("/ingest/sync-lock/release")) {
        releaseFetches++;
        return { ok: true, json: async () => ({ ok: true }) };
      }
      ingestFetches++;
      return {
        ok: false,
        status: 409,
        body: { cancel: async () => {} },
        text: async () => JSON.stringify({ error: "sync lock lost", bearer: "Bearer leakedTok", secret: "my-api-secret-xyz", z: "z_c0=rawSecretCookie" })
      };
    }
  });
  vm.runInContext(
    `let syncLockReleasePromise = null;
     let abortRequested = false;
     const ingestAbortController = new AbortController();
     const inFlightIngestWrites = new Set();
     let syncLockSkippedOnAbort = false;
     let lastUncertainIngestWriteAt = 0;
     const UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS = 60_000;
     const markUncertainIngestWrite = () => {
       lastUncertainIngestWriteAt = Date.now();
       if (abortRequested) syncLockSkippedOnAbort = true;
     };
     ${postBlock}
     globalThis.__sanitize = sanitizeErrorForLog;
     globalThis.__post = post;
     globalThis.__postRoots = postCommentsByRoot;
     globalThis.__release = releaseSyncLockBeforeExit;
     globalThis.__getState = () => ({ circuitBroken: stats.circuitBroken, skipped: syncLockSkippedOnAbort });`,
    ctx
  );

  const sanitizedMsg = ctx.__sanitize("auth failed z_c0=secret_val Bearer tok999 secret=my-api-secret-xyz raw=z_c0=cookie_val_abc; d_c0=other");
  assert.ok(!sanitizedMsg.includes("secret_val") && !sanitizedMsg.includes("tok999") && !sanitizedMsg.includes("my-api-secret-xyz") && !sanitizedMsg.includes("cookie_val_abc"));

  // 3) /ingest/* 返回 409 立即熔断且 syncLockSkippedOnAbort=true；postCommentsByRoot 不再重发；退出时不调用 release
  await assert.rejects(() => ctx.__post("/ingest/content", { pk: "answer:1" }), /sync_lock_lost/);
  const stAfter409 = ctx.__getState();
  assert.deepEqual({ circuitBroken: stAfter409.circuitBroken, skipped: stAfter409.skipped }, { circuitBroken: true, skipped: true });
  const abortedRes = await ctx.__postRoots("answer:1", [{ id: "r1", children: [] }], { partial: true });
  assert.equal(abortedRes.aborted, true);
  assert.equal(ingestFetches, 1, "409 熔断后 postCommentsByRoot 绝不得重发");
  await ctx.__release();
  assert.equal(releaseFetches, 0, "409 失锁后退出绝不得误调 sync-lock/release");

  // 4) fetchStoredCommentState 带超时信号 & post() 使用 AbortSignal.any
  assert.match(crawlerSrc, /AbortSignal\.any\(\[ingestAbortController\.signal,\s*AbortSignal\.timeout\(30_000\)\]\)/);
  assert.match(crawlerSrc, /fetchStoredCommentState[\s\S]{0,600}AbortSignal\.timeout\(20_000\)/);
});

test("[AUDIT-R4-3] 子评论不因滞后 child_comment_count=20 且 is_end=false 提前截断，中途报错不标 isChildrenComplete=true", async () => {
  const { crawlerJs } = await compileCrawlerForTest();
  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "runScraperBody"),
    "async " + extractFunction(crawlerJs.replace("export async function syncHotCommentsForContent(", "async function syncHotCommentsForContent("), "syncHotCommentsForContent")
  ].join("\n");

  const makeChildren = (prefix, count, startIdx = 0) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}-${startIdx + i}`,
      content: `reply ${startIdx + i}`,
      author: { name: `C${startIdx + i}`, avatar_url: "" },
      vote_count: 1
    }));

  let handler;
  let capturedRoots = [];
  const makeStats = () => ({
    saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
    riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
    consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0, r2ThreadWrites: 0
  });
  const sandbox = {
    URL, Set, Map, Array, Number, String, Boolean, Math, encodeURIComponent, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    MAX_COMMENT_PAGES: 200,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: makeStats(),
    commentSyncIncomplete: new Set(),
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    resolveAnswerQuestionMeta: (q, id) => ({ sourceUrl: `https://www.zhihu.com/question/1/answer/${id}`, question: q }),
    cleanHtml: s => String(s || ""),
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ created: false, changed: false, prevCommentCount: 0 }),
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async (c, url, opts) => handler(c, url, opts),
    postCommentsByRoot: async (_pk, roots) => {
      capturedRoots.push(...roots);
      return { batches: 1, roots: roots.length, children: 0, aborted: false };
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${fnCode}\nglobalThis.__run = runScraperBody;\nglobalThis.__syncHot = syncHotCommentsForContent;`, ctx);

  // 1) syncHotCommentsForContent：child_comment_count=20，第 1 页返回 20 条且 is_end=false → 必须继续翻第 2 页！
  let childPagesHit = 0;
  capturedRoots = [];
  sandbox.stats = makeStats();
  handler = async (_c, url) => {
    if (url.includes("/root_comment")) {
      return {
        json: {
          data: [{ id: "root-lag", content: "root", author: { name: "A" }, child_comment_count: 20, child_comments: makeChildren("c", 2) }],
          paging: { is_end: true }
        }
      };
    }
    if (url.includes("child_comments")) {
      childPagesHit++;
      if (childPagesHit === 1) {
        return {
          json: {
            data: makeChildren("p1", 18),
            paging: { is_end: false, next: "https://www.zhihu.com/api/v4/comments/root-lag/child_comments?offset=20&limit=20" }
          }
        };
      }
      return {
        json: {
          data: makeChildren("p2", 5),
          paging: { is_end: true }
        }
      };
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const okOutcome = await ctx.__syncHot({}, "answer", "ans-lag", "full");
  assert.equal(okOutcome, "ok");
  assert.equal(childPagesHit, 2, "children.length 达到 20 但 is_end=false 时必须继续翻第 2 页");
  assert.equal(capturedRoots[0].children.length, 25);
  assert.equal(capturedRoots[0].isChildrenComplete, true);

  // 2) 第 2 页子评论报错 → isChildrenComplete 必须为 false（绝不把未抓完楼中楼误标删除）
  childPagesHit = 0;
  capturedRoots = [];
  sandbox.stats = makeStats();
  handler = async (_c, url) => {
    if (url.includes("/root_comment")) {
      return {
        json: {
          data: [{ id: "root-fail", content: "root", author: { name: "A" }, child_comment_count: 20, child_comments: makeChildren("c", 2) }],
          paging: { is_end: true }
        }
      };
    }
    childPagesHit++;
    if (childPagesHit === 1) {
      return {
        json: {
          data: makeChildren("p1", 18),
          paging: { is_end: false, next: "https://www.zhihu.com/api/v4/comments/root-fail/child_comments?offset=20&limit=20" }
        }
      };
    }
    throw new Error("simulated child page 2 failure");
  };
  const failOutcome = await ctx.__syncHot({}, "answer", "ans-lag-fail", "full");
  assert.equal(failOutcome, "failed");
  assert.equal(capturedRoots[0].isChildrenComplete, false, "第 2 页报错时 isChildrenComplete 绝不得为 true");
});

test("[AUDIT-R4-4] 收藏夹 zvideo 对账/过滤 api.zhihu.com、AI 配额耗尽/溢出走 fallbackByRisk、hot 只打 1 页、非 zhihu.com 游标拒收", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();

  // 1) cfg.commentsCollections 默认为 full；UNLIMITED_LOCAL_WRITES 仅在 !isFast 跳过；关注文章补 pageFailed；cleanHtml 忽略大小写与单双引号
  assert.match(crawlerSrc, /commentsCollections:\s*syncConfig\?\.commentsCollections\s*\|\|\s*"full"/);
  assert.match(crawlerSrc, /if\s*\(UNLIMITED_LOCAL_WRITES\s*&&\s*!isFast\s*&&\s*isHistoryDone\)/);
  assert.match(crawlerSrc, /if\s*\(pageFailed\s*\|\|\s*stats\.circuitBroken\s*\|\|\s*stats\.riskExhausted\)/);

  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "resolveAnswerQuestionMeta"),
    extractFunction(crawlerJs, "isUpvotesTargetTruncated"),
    extractFunction(crawlerJs, "cleanHtml"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "followingRiskThreshold"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "evaluateFollowingCandidatesWithAI"),
    "async " + extractFunction(crawlerJs, "runScraperBody"),
    "async " + extractFunction(crawlerJs, "runCollectionScraperBody"),
    "async " + extractFunction(crawlerJs, "runUpvotesScraperBody")
  ].join("\n");

  let handler;
  let postCalls = [];
  let rootPageCalls = 0;
  let upvotesFetchedUrls = [];
  const makeStats = () => ({
    saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
    riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
    consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0, r2ThreadWrites: 0
  });
  const sandbox = {
    URL, Set, Map, Array, Number, String, Boolean, Math, JSON, encodeURIComponent, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    KNOWN_TYPES: new Set(["answer", "article", "pin"]),
    MAX_COMMENT_PAGES: 200,
    MAX_AI_CANDIDATES_PER_USER: 10,
    MAX_AI_EVAL_CALLS: 3,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    upvotesCursor: "https://evil.example/hijack",
    cfg: { commentsMyAnswers: "hot", commentsCollections: "none", commentsUpvotes: "none", commentsFollowing: "hot", followingSensitivity: "standard" },
    stats: makeStats(),
    commentSyncIncomplete: new Set(),
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    fetchFullContentForUpvote: async () => null,
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ pk: "answer:1", created: true, changed: true, prevCommentCount: 0 }),
    sendCollectionSnapshot: async b => { postCalls.push({ path: "/ingest/collection-snapshot", body: b }); return { ok: true }; },
    post: async (p, b) => { postCalls.push({ path: p, body: b }); return { ok: true, created: true }; },
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async (c, url, opts) => {
      if (String(url).includes("/root_comment")) rootPageCalls++;
      if (String(url).includes("moments") || String(url).includes("evil.example")) upvotesFetchedUrls.push(String(url));
      return handler(c, url, opts);
    },
    postCommentsByRoot: async () => ({ batches: 1, roots: 1, children: 0, aborted: false })
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    `let aiEvalCalls = 3;
     ${fnCode}
     globalThis.__resolveUrl = resolveZhihuApiUrl;
     globalThis.__cleanHtml = cleanHtml;
     globalThis.__evalAI = evaluateFollowingCandidatesWithAI;
     globalThis.__runAnswers = runScraperBody;
     globalThis.__runColls = runCollectionScraperBody;
     globalThis.__runUpvotes = runUpvotesScraperBody;
     globalThis.__setAiCalls = n => { aiEvalCalls = n; };`,
    ctx
  );

  // 2) cleanHtml 支持单引号与大小写不敏感 IMG 标签；resolveZhihuApiUrl 仅允许 https://*.zhihu.com
  assert.equal(ctx.__cleanHtml(`<IMG DATA-ORIGINAL='https://pic1.zhimg.com/a.jpg' src='' data-pid='123'>`), `<img DATA-ORIGINAL='https://pic1.zhimg.com/a.jpg' src="https://pic1.zhimg.com/a.jpg">`);
  assert.equal(ctx.__resolveUrl("/api/v4/next"), "https://www.zhihu.com/api/v4/next");
  assert.equal(ctx.__resolveUrl("http://www.zhihu.com/api/v4/next"), "");
  assert.equal(ctx.__resolveUrl("https://evil.example/api/next"), "");

  // 3) 收藏夹含 zvideo 仍发 incremental: false，且 api.zhihu.com item.url 回退网页 URL
  postCalls = [];
  sandbox.stats = makeStats();
  handler = async (_c, url) => {
    if (url.includes("/favlists")) {
      return { json: { data: [{ id: "col1", title: "测试收藏" }], paging: { is_end: true } } };
    }
    return {
      json: {
        data: [
          { content: { id: "vid1", type: "zvideo", title: "视频" } },
          { content: { id: "ans1", type: "answer", url: "https://api.zhihu.com/answers/ans1", content: "<p>ok</p>", question: { id: "q1", title: "Q" }, comment_count: 0 } }
        ],
        paging: { is_end: true }
      }
    };
  };
  await ctx.__runColls({});
  const snapCall = postCalls.find(c => c.path === "/ingest/collection-snapshot");
  assert.ok(snapCall, "应提交收藏夹快照");
  assert.equal(snapCall.body.incremental, false, "含永久不支持类型 zvideo 的收藏夹仍必须允许 incremental: false 对账");
  assert.equal(snapCall.body.items[0].sourceUrl, "https://www.zhihu.com/question/q1/answer/ans1", "api.zhihu.com 必须回退到规范网页 URL");

  // 4) evaluateFollowingCandidatesWithAI：aiEvalCalls 已达上限且有 >10 超限候选时，高危条目走 fallbackByRisk 保留
  const mkCand = (id, riskScore) => ({
    sourceType: "answer", sourceId: id, title: `T${id}`, questionTitle: "Q", excerpt: "E",
    voteupCount: 10, commentCount: 0, favoriteCount: 0, isCollapsed: false, isLabeled: false,
    riskScore, riskTags: [], contentInput: {}
  });
  ctx.__setAiCalls(3);
  const cands = [
    ...Array.from({ length: 10 }, (_, i) => mkCand(`c${i}`, i === 0 ? 35 : 5)),
    mkCand("overflow-high-risk", 40),
    mkCand("overflow-low-risk", 10)
  ];
  const keptOnQuotaFull = Array.from(await ctx.__evalAI("u1", cands), c => c.sourceId);
  assert.deepEqual(keptOnQuotaFull, ["c0", "overflow-high-risk"], "AI 配额满与超单人上限的候选都必须走 fallbackByRisk 保留高危条目");

  // 5) hot 模式只打 1 页根评论（即使 is_end: false）
  rootPageCalls = 0;
  sandbox.stats = makeStats();
  handler = async (_c, url) => {
    if (url.includes("/answers")) {
      return { json: { data: [{ id: "a-hot", type: "answer", comment_count: 100, content: "<p>body</p>", question: { id: 1, title: "Q" } }], paging: { is_end: true } } };
    }
    return {
      json: {
        data: [{ id: "r1", content: "hi", author: { name: "A" }, child_comment_count: 0 }],
        paging: { is_end: false, next: "https://www.zhihu.com/api/v4/comment_v5/answers/a-hot/root_comment?offset=20" }
      }
    };
  };
  await ctx.__runAnswers({});
  assert.equal(rootPageCalls, 1, "hot 模式严格只请求 1 页根评论，不得多打第 2 页");

  // 6) 赞同段拒绝非 zhihu.com 的 upvotesCursor 与 paging.next
  upvotesFetchedUrls = [];
  postCalls = [];
  sandbox.stats = makeStats();
  handler = async () => ({
    json: {
      data: [{ action_text: "赞同了回答", target: { id: "u1", type: "answer", question: { id: 1, title: "Q" }, content: "<p>x</p>" } }],
      paging: { is_end: false, next: "https://evil.example/steal-cookie" }
    }
  });
  await ctx.__runUpvotes({});
  assert.equal(upvotesFetchedUrls.some(u => u.includes("evil.example")), false, "绝不得向非 zhihu.com 域名的游标/paging.next 发起带 cookie 请求");
});

test("[AUDIT-R4-5] full-local-harvest：wx+token 原子锁、信号清理 INPUT.json/锁/子进程、sync-state 失败不误标 completed", async () => {
  assert.match(harvestSrc, /flag:\s*"wx"/);
  assert.match(harvestSrc, /holder\?\.token === token/);

  // 1) runStageWithCooldown：stage5_upvotes_all 退出 0 但 fetchLocalSyncState 失败 → 不得标为 completed
  const stageConst = /const STAGES = \[[\s\S]*?\n\];/.exec(harvestSrc)[0];
  const stageFnSrc = "async " + extractFunction(harvestSrc, "runStageWithCooldown");
  const writtenStatuses = [];
  const stageCtx = vm.createContext({
    Date, Math, Number, String, Boolean, Array, JSON,
    opts: { cooldownSeconds: 0 },
    MAX_COOLDOWN_ROUNDS: 1,
    IMMEDIATE_RISK_MS: 300_000,
    shuttingDown: false,
    log() {},
    sleep: async () => {},
    writeProgress: p => { writtenStatuses.push(p.stages.stage5_upvotes_all.status); },
    formatStats: () => "ok",
    fetchLocalSyncState: async () => { throw new Error("worker unreachable"); },
    fetchStats: async () => ({ contents: 1, comments: 0, collection_items: 0, upvotes: 1, followed_users: 0 }),
    runCrawlerStage: async () => ({ code: 0, signal: null, tail: "" }),
    detectRiskTerminal: () => false,
    isPartialRisk: () => false,
    diffStatsProgress: () => ({ grown: [], comparable: true }),
    isUnhumanRisk: () => false,
    humanVerificationHint: () => ""
  });
  vm.runInContext(`${stageConst}\n${stageFnSrc}\nglobalThis.__runStage = runStageWithCooldown;`, stageCtx);
  const progress = { currentStage: null, latestStats: null, stages: { stage5_upvotes_all: {} } };
  const res = await stageCtx.__runStage(
    { id: "stage5_upvotes_all", runType: "upvotes", title: "upvotes", note: "" },
    { secret: "s", upvotesCursor: "https://www.zhihu.com/api/v3/moments/u/activities?offset=1" },
    progress
  );
  assert.equal(res.ok, false);
  assert.notEqual(progress.stages.stage5_upvotes_all.status, "completed", "fetchLocalSyncState 失败时绝不能把赞同阶段误标为 completed");

  // 2) handleHarvestSignal：终止 activeChild → 删 INPUT_JSON_PATH → 释放 LOCK_PATH
  const sigDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-harvest-sig-"));
  const fakeInput = path.join(sigDir, "INPUT.json");
  const fakeLock = path.join(sigDir, "full-harvest.lock");
  fs.writeFileSync(fakeInput, "secret", "utf8");
  fs.writeFileSync(fakeLock, JSON.stringify({ pid: process.pid, token: "tok-h" }), "utf8");
  const events = [];
  const sigFns = [
    extractFunction(harvestSrc, "stopActiveChild"),
    extractFunction(harvestSrc, "handleHarvestSignal"),
    extractFunction(harvestSrc, "releaseInstanceLock")
  ].join("\n");
  let closeCb;
  const fakeChild = {
    exitCode: null,
    signalCode: null,
    once(ev, cb) { if (ev === "close") closeCb = cb; },
    off() {},
    kill(sig) {
      events.push(`kill:${sig}`);
      setTimeout(() => { fakeChild.exitCode = 0; closeCb?.(0, null); }, 15);
    }
  };
  const hCtx = vm.createContext({
    fs, setTimeout, clearTimeout,
    process: { pid: process.pid, exit: code => events.push(`exit:${code}`) },
    INPUT_JSON_PATH: fakeInput,
    LOCK_PATH: fakeLock,
    stopHeartbeat: () => events.push("stopHeartbeat")
  });
  try {
    vm.runInContext(
      `let activeChild = null;
       let shuttingDown = false;
       let signalShutdownPromise = null;
       let lockAcquired = true;
       let instanceLockToken = "tok-h";
       ${sigFns}
       activeChild = globalThis.__child;
       globalThis.__handleSig = handleHarvestSignal;`,
      Object.assign(hCtx, { __child: fakeChild })
    );
    await hCtx.__handleSig("SIGTERM");
    assert.equal(fs.existsSync(fakeInput), false, "信号清理必须删除 INPUT.json");
    assert.equal(fs.existsSync(fakeLock), false, "信号清理必须释放实例锁");
    assert.deepEqual(events, ["kill:SIGTERM", "stopHeartbeat", "exit:143"]);
  } finally {
    fs.rmSync(sigDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R4-6] local-sync：spawn error 时清理 INPUT.json 与锁；win32 强杀子进程不释放云端锁", async () => {
  // 1) 三处 spawn 都必须挂载 .once("error", ...) 且 INPUT.json 以 0600 写出、upvotesCursor 脱敏打印
  assert.equal((localSyncSrc.match(/\.once\("error",/g) || []).length >= 3, true, "三处 spawn 都必须监听 error 事件");
  assert.match(localSyncSrc, /mode:\s*0o600/);
  assert.match(localSyncSrc, /safeCursorLog/);

  // 2) 当 spawn(dist/main.js) 触发 ENOENT error 时，真实 local-sync 必须退出非零且清理 INPUT.json 和 .local-sync.lock
  const http = await import("node:http");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-local-sync-err-"));
  const scriptsDir = path.join(dir, "scripts");
  const crawlerDir = path.join(dir, "apps", "apify-crawler");
  const kvDir = path.join(crawlerDir, "storage", "key_value_stores", "default");
  const lockFile = path.join(crawlerDir, ".local-sync.lock");
  const inputFile = path.join(kvDir, "INPUT.json");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(crawlerDir, { recursive: true });

  // 注入一个仅在 __TEST_INJECT_SPAWN_ERROR=1 时模拟 spawn(dist/main.js) 触发 ENOENT 的前置钩子（不改正常路径）
  const errTestScript = localSyncSrc.replace(
    'import { spawn } from "node:child_process";',
    `import { spawn as realSpawn } from "node:child_process";
     import { EventEmitter } from "node:events";
     function spawn(cmd, args, opts) {
       if (process.env.__TEST_INJECT_SPAWN_ERROR === "1" && Array.isArray(args) && args.some(a => String(a).includes("dist/main.js"))) {
         const fake = new EventEmitter();
         fake.exitCode = null;
         fake.signalCode = null;
         setTimeout(() => fake.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })), 10);
         return fake;
       }
       return realSpawn(cmd, args, opts);
     }`
  );
  const testScriptPath = path.join(scriptsDir, "local-sync.mjs");
  fs.writeFileSync(testScriptPath, errTestScript, "utf8");

  let relCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/ingest/sync-lock/acquire") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && req.url === "/ingest/sync-state") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cookieString: "z_c0=t", zhihuUsername: "tester" }));
      return;
    }
    if (req.method === "POST" && req.url === "/ingest/sync-lock/release") {
      relCalls++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const cleanEnv = { ...process.env };
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      delete cleanEnv[k];
    }
    const child = spawn(process.execPath, [testScriptPath], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...cleanEnv, WORKER_URL: `http://127.0.0.1:${port}`, API_SECRET: "sec", __TEST_INJECT_SPAWN_ERROR: "1" }
    });
    const code = await waitForExit(child);
    assert.equal(code, 1, "spawn error 后进程应退出 1");
    assert.equal(fs.existsSync(inputFile), false, "spawn error 后 finally 必须清理 INPUT.json");
    assert.equal(fs.existsSync(lockFile), false, "spawn error 后 finally 必须清理 .local-sync.lock");
    assert.equal(relCalls, 1, "未曾启动成功而触发 spawn error 时应释放云端同步锁");
  } finally {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3) win32 强杀子进程（无可用 IPC 时回退 kill）不得释放云端锁
  const sigStart = localSyncSrc.indexOf("  let activeChild = null;");
  const sigEnd = localSyncSrc.indexOf('  process.on("SIGINT", handleSignal);', sigStart);
  const sigSnippet = localSyncSrc.slice(sigStart, sigEnd);
  let cloudReleaseOnWinKill = 0;
  const listeners = new Map();
  const winChild = {
    connected: false,
    exitCode: null,
    signalCode: null,
    once(ev, fn) { listeners.set(ev, fn); },
    off() {},
    kill() {
      setTimeout(() => {
        winChild.signalCode = "SIGTERM";
        listeners.get("close")?.(null, "SIGTERM");
      }, 10);
    }
  };
  const winCtx = vm.createContext({
    setTimeout, clearTimeout,
    CRAWLER_STOP_TIMEOUT_MS: 50,
    PROXY_SHUTDOWN_TIMEOUT_MS: 50,
    FORCE_KILL_CLOSE_WAIT_MS: 20,
    CRAWLER_LOCK_RETAINED_EXIT_CODE: 131,
    LOCAL_LOCK_RETAINED_EXIT_CODE: 132,
    retainCloudLockOnExit: false,
    retainLocalLockOnExit: false,
    INPUT_JSON_PATH: "fake-input.json",
    ownsLocalLock: true,
    console: { log() {}, warn() {}, error() {} },
    fs: { rmSync() {} },
    releaseLocalLock: () => {},
    disconnectIpcSafely: () => {},
    emergencyReleaseCloudLock: async () => { cloudReleaseOnWinKill++; },
    process: { platform: "win32", exit: () => {} }
  });
  vm.runInContext(
    `${sigSnippet}
     activeChild = globalThis.__child;
     activeChildKind = "crawler";
     globalThis.__trigger = handleSignal;
     globalThis.__shouldRetain = shouldRetainCloudLock;`,
    Object.assign(winCtx, { __child: winChild })
  );
  await winCtx.__trigger("SIGTERM");
  assert.equal(winCtx.__shouldRetain(), true, "win32 强杀爬虫子进程必须保留云端同步锁");
  assert.equal(cloudReleaseOnWinKill, 0, "win32 强杀爬虫子进程绝不得提前释放云端锁");

  // 3b) win32 编译期（tsc，无 IPC）收到信号后及时关闭：不得保留云锁，必须正常释放，
  //     否则操作员立即重试会一直撞 409 直到 15 分钟租约过期
  const tscListeners = new Map();
  let cloudReleaseOnTsc = 0;
  const tscChild = {
    connected: false,
    exitCode: null,
    signalCode: null,
    once(ev, fn) { tscListeners.set(ev, fn); },
    off() {},
    kill() {
      setTimeout(() => {
        tscChild.signalCode = "SIGTERM";
        tscListeners.get("close")?.(null, "SIGTERM");
      }, 10);
    }
  };
  const tscCtx = vm.createContext({
    setTimeout, clearTimeout,
    CRAWLER_STOP_TIMEOUT_MS: 50,
    PROXY_SHUTDOWN_TIMEOUT_MS: 50,
    FORCE_KILL_CLOSE_WAIT_MS: 20,
    CRAWLER_LOCK_RETAINED_EXIT_CODE: 131,
    LOCAL_LOCK_RETAINED_EXIT_CODE: 132,
    retainCloudLockOnExit: false,
    retainLocalLockOnExit: false,
    INPUT_JSON_PATH: "fake-input.json",
    ownsLocalLock: true,
    console: { log() {}, warn() {}, error() {} },
    fs: { rmSync() {} },
    releaseLocalLock: () => {},
    disconnectIpcSafely: () => {},
    emergencyReleaseCloudLock: async () => { cloudReleaseOnTsc++; },
    process: { platform: "win32", exit: () => {} }
  });
  vm.runInContext(
    `${sigSnippet}
     activeChild = globalThis.__child;
     activeChildKind = "tsc";
     globalThis.__trigger = handleSignal;
     globalThis.__shouldRetain = shouldRetainCloudLock;`,
    Object.assign(tscCtx, { __child: tscChild })
  );
  await tscCtx.__trigger("SIGTERM");
  assert.equal(tscCtx.__shouldRetain(), false, "win32 编译进程及时关闭后不得保留云端同步锁");
  assert.equal(cloudReleaseOnTsc, 1, "win32 编译进程及时关闭后必须正常释放云端锁");
});

test("[AUDIT-R4C-1] run-comment-repair：startLocalWorker 不留未消费 stdout 管道，runCrawlerBatch 遇 spawn error 清理 INPUT.json，锁不删活锁且验活不跟重定向", async () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");
  const { EventEmitter } = await import("node:events");

  // 1) 静态：stdio 忽略 stdout、INPUT.json 0600 写出、acquireLock EEXIST 不盲删旧锁
  assert.match(repairCommentsSrc, /stdio:\s*\[\s*"ignore",\s*"ignore",\s*"pipe"\s*\]/);
  assert.match(repairCommentsSrc, /INPUT_JSON_PATH,[\s\S]{0,120}mode:\s*0o600/);
  const lockBody = extractFunction(repairCommentsSrc, "acquireLock");
  assert.ok(!/fs\.(rmSync|unlinkSync)\(\s*LOCK_PATH/.test(lockBody), "acquireLock EEXIST 后绝不得删除现有锁文件");

  // 2) startLocalWorker 遇 spawn error 立即退出就绪轮询并调用 stopLocalWorker
  const stoppedProcs = [];
  const startWorkerSrc = extractFunction(repairCommentsSrc, "startLocalWorker");
  const startCtx = vm.createContext({
    WORKER_DIR: ".",
    WRANGLER_BIN: "wrangler",
    Date,
    process: { execPath: "node", platform: "linux" },
    spawn: () => {
      const p = new EventEmitter();
      p.pid = 7788;
      p.stderr = new EventEmitter();
      setTimeout(() => p.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" })), 10);
      return p;
    },
    stopLocalWorker: p => stoppedProcs.push(p),
    fetch: async () => { throw new Error("unreachable"); },
    sleep: ms => new Promise(r => setTimeout(r, ms))
  });
  vm.runInContext(`async ${startWorkerSrc}\nglobalThis.__start = startLocalWorker;`, startCtx);
  await assert.rejects(() => startCtx.__start(18789), /spawn failed/);
  assert.equal(stoppedProcs.length, 1);

  // 3) runCrawlerBatch 遇 spawn error 清理 INPUT.json 且返回 code=1 不抛未捕获异常
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-repair-4c-"));
  const inputPath = path.join(tmpDir, "INPUT.json");
  const lockPath = path.join(tmpDir, "repair.lock");
  try {
    const batchFnSrc = extractFunction(repairCommentsSrc, "runCrawlerBatch");
    const batchCtx = vm.createContext({
      fs,
      ROOT: tmpDir,
      KV_DEFAULT_DIR: tmpDir,
      INPUT_JSON_PATH: inputPath,
      CRAWLER_ENTRY: "missing-crawler.js",
      STORAGE_DIR: tmpDir,
      process: { execPath: "node", env: {}, stdout: { write() {} }, stderr: { write() {} } },
      spawn: () => {
        const c = new EventEmitter();
        c.stdout = new EventEmitter();
        c.stderr = new EventEmitter();
        setTimeout(() => c.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })), 10);
        return c;
      }
    });
    vm.runInContext(`${batchFnSrc}\nglobalThis.__runBatch = runCrawlerBatch;`, batchCtx);
    const batchRes = await batchCtx.__runBatch(["answer:1"], {
      baseUrl: "http://127.0.0.1:18789",
      secret: "sec",
      username: "u",
      cookie: "z_c0=1"
    });
    assert.equal(batchRes.code, 1);
    assert.match(batchRes.tail, /ENOENT/);
    assert.equal(fs.existsSync(inputPath), false, "spawn error 时必须删除 INPUT.json");

    // 4) acquireLock 在 EEXIST 时原样保留已有锁并拒绝进入
    const existingLock = JSON.stringify({ pid: 2147483647, startedAt: "2000-01-01T00:00:00.000Z", token: "other" });
    fs.writeFileSync(lockPath, existingLock, "utf8");
    const lockCtx = vm.createContext({
      fs,
      path,
      LOCK_PATH: lockPath,
      Date,
      Math,
      JSON,
      process: { pid: process.pid, kill: (pid, sig) => process.kill(pid, sig) }
    });
    vm.runInContext(
      `let lockToken = ""; let lockAcquired = false;\n${lockBody}\nglobalThis.__acq = acquireLock;`,
      lockCtx
    );
    assert.throws(() => lockCtx.__acq(), /手动删除/);
    assert.equal(fs.readFileSync(lockPath, "utf8"), existingLock, "EEXIST 不得删改旧锁");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5) verifyCookieValid 使用 redirect: "manual"，网络异常返回 valid: false, networkError: true
  const verifySrc = extractFunction(repairCommentsSrc, "verifyCookieValid");
  let fetchOpts = null;
  let canceled = false;
  const verifyCtx = vm.createContext({
    AbortSignal,
    fetch: async (_u, o) => {
      fetchOpts = o;
      if (o?.headers?.cookie === "neterr") throw new Error("ECONNRESET");
      return { status: 302, body: { cancel: async () => { canceled = true; } } };
    }
  });
  vm.runInContext(`async ${verifySrc}\nglobalThis.__verify = verifyCookieValid;`, verifyCtx);
  const redirRes = await verifyCtx.__verify("z_c0=1");
  assert.equal(fetchOpts.redirect, "manual");
  assert.equal(canceled, true);
  assert.equal(redirRes.valid, false);
  assert.equal(redirRes.networkError, false);
  const netErrRes = await verifyCtx.__verify("neterr");
  assert.equal(netErrRes.valid, false);
  assert.equal(netErrRes.networkError, true);
});

test("[AUDIT-R4C-2] download-images-direct：拒绝非 .svg 收到 image/svg+xml、安全 MIME 归一化与单 worker 失败安全停机", async () => {
  const dlDirectSrc = readScript("scripts/download-images-direct.mjs");
  const nodeCrypto = await import("node:crypto");
  assert.match(dlDirectSrc, /flag:\s*"wx"/, "download-images-direct 必须启用单实例原子文件锁");

  const constSnippets = [
    extractConstSource(dlDirectSrc, "IMAGE_KEY_PREFIX"),
    extractConstSource(dlDirectSrc, "MAX_IMAGE_BYTES"),
    extractConstSource(dlDirectSrc, "CONTENT_TYPE_BY_EXT"),
    extractConstSource(dlDirectSrc, "SAFE_INLINE_IMAGE_TYPES")
  ].join("\n");
  const fnSnippets = [
    extractFunction(dlDirectSrc, "contentTypeForImageName"),
    extractFunction(dlDirectSrc, "normalizeStoredImageContentType"),
    extractFunction(dlDirectSrc, "composeRequestSignal"),
    "async " + extractFunction(dlDirectSrc, "readResponseWithLimit"),
    "async " + extractFunction(dlDirectSrc, "fetchSingleCandidate"),
    extractFunction(dlDirectSrc, "buildR2Row")
  ].join("\n");

  let canceledSvg = false;
  const ctx = vm.createContext({
    URL,
    Set,
    Buffer,
    Number,
    String,
    Math,
    Date,
    JSON,
    crypto: nodeCrypto,
    AbortSignal,
    shutdownController: new AbortController(),
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/svg+xml; charset=utf-8" }),
      body: {
        cancel: async () => { canceledSvg = true; },
        getReader: () => { throw new Error("should not read svg body for .jpg"); }
      }
    })
  });
  vm.runInContext(
    `${constSnippets}\n${fnSnippets}\nglobalThis.__fetchOne = fetchSingleCandidate;\nglobalThis.__buildRow = buildR2Row;`,
    ctx
  );

  // 1) .jpg URL 返回 image/svg+xml → 拒绝并 cancel body
  const svgRes = await ctx.__fetchOne("https://pic1.zhimg.com/v2-abc.jpg?source=1", 5000, "jpg");
  assert.equal(svgRes.ok, false);
  assert.equal(canceledSvg, true, "拒绝 SVG 时必须 cancel 响应流");
  assert.match(svgRes.reason, /image\/svg\+xml/);

  // 2) buildR2Row 对非白名单 MIME 回退到扩展名安全 MIME
  const rowSvgSpoof = ctx.__buildRow(
    `images/${"a".repeat(64)}.jpg`,
    "b1",
    Buffer.from("jpeg-bytes"),
    "image/svg+xml",
    "original",
    "https://pic1.zhimg.com/a.jpg"
  );
  assert.equal(JSON.parse(rowSvgSpoof.http_metadata).contentType, "image/jpeg");

  // 3) 并发下载中单 worker 抛错：置位 stopRequested、等待在途 worker、先 flush 再 close DB，绝不向已关闭 DB 写入
  const mainSrc = "async " + extractFunction(dlDirectSrc, "main");
  const IMAGE_OBJECT_KEY_RE = extractConstSource(dlDirectSrc, "IMAGE_OBJECT_KEY_RE");
  const MAX_IMAGE_TASK_ATTEMPTS = extractConstSource(dlDirectSrc, "MAX_IMAGE_TASK_ATTEMPTS");
  const PROCESSING_STALE_MS = extractConstSource(dlDirectSrc, "PROCESSING_STALE_MS");
  const events = [];
  let dbClosed = false;
  let wroteAfterClose = false;
  let downloadCalls = 0;

  const makeMockDb = (kind) => ({
    pragma() {},
    prepare(sql) {
      return {
        all() {
          if (dbClosed) wroteAfterClose = true;
          if (sql.includes("FROM image_tasks")) {
            return Array.from({ length: 4 }, (_, i) => ({
              id: i + 1,
              image_url: `https://pic1.zhimg.com/v2-${i}.jpg`,
              object_key: `images/${String(i).padStart(64, "0")}.jpg`,
              status: "pending",
              attempts: 0
            }));
          }
          if (sql.includes("FROM _mf_objects")) return [];
          return [];
        },
        run() {
          if (dbClosed) wroteAfterClose = true;
        }
      };
    },
    transaction(fn) {
      return (items) => {
        if (dbClosed) wroteAfterClose = true;
        events.push(`flush:${kind}:${items.length}`);
        return fn(items);
      };
    },
    close() {
      dbClosed = true;
      events.push(`close:${kind}`);
    }
  });

  const poolCtx = vm.createContext({
    opts: { help: false, dryRun: false, skipReconcile: true, reconcileOnly: false, retryFailed: false, limit: 0, concurrency: 2, timeoutMs: 5000 },
    D1_STATE_DIR: "d1",
    R2_DB_DIR: "r2",
    IMAGE_KEY_PREFIX: "images/",
    IMAGE_OBJECT_KEY_RE: /^images\/[a-f0-9]{64}\.[a-z0-9]{2,5}$/,
    MAX_IMAGE_TASK_ATTEMPTS: 3,
    PROCESSING_STALE_MS: 600000,
    discoverSqlite: () => "mock.sqlite",
    discoverR2BlobDir: () => "mock-blobs",
    assertNoWorkerdRunning: () => {},
    acquireInstanceLock: () => events.push("lock:acquire"),
    releaseInstanceLock: () => events.push("lock:release"),
    Database: function (_p) {
      return _p.includes("r2") || events.some(e => e === "db:d1")
        ? makeMockDb("r2")
        : (events.push("db:d1"), makeMockDb("d1"));
    },
    readImageQuality: () => "original",
    downloadGroupImage: async (group) => {
      downloadCalls += 1;
      const n = downloadCalls;
      if (n === 2) await new Promise(r => setTimeout(r, 30));
      return { ok: true, buffer: Buffer.from("img"), contentType: "image/jpeg", sourceUrl: group.urls[0] };
    },
    buildBlobId: () => "blob1",
    writeBlobAtomic: (_dir, _id, _buf) => {
      if (events.filter(e => e === "writeBlob").length === 0) {
        events.push("writeBlob");
        throw new Error("simulated ENOSPC");
      }
      events.push("writeBlob-after-error");
    },
    buildR2Row: (key) => ({ key, size: 3, etag: "e", http_metadata: '{"contentType":"image/jpeg"}' }),
    log: () => {},
    console: { log() {}, warn() {}, error() {} },
    process: { platform: "linux", once() {}, on() {}, off() {}, exitCode: 0 },
    shutdownController: new AbortController(),
    Date, Map, Set, Array, Math, Promise, JSON, Error, String, Number
  });
  vm.runInContext(`${IMAGE_OBJECT_KEY_RE}\n${MAX_IMAGE_TASK_ATTEMPTS}\n${PROCESSING_STALE_MS}\n${mainSrc}\nglobalThis.__main = main;`, poolCtx);
  await assert.rejects(() => poolCtx.__main(), /simulated ENOSPC/);
  assert.equal(wroteAfterClose, false, "worker 失败停机后绝不得向已关闭 SQLite 写入");
  assert.ok(!events.includes("writeBlob-after-error"), "首错发生后，在途 worker 不得再写孤儿 blob");
  assert.ok(events.includes("close:d1") && events.includes("close:r2"), "异常退出时 finally 必须关闭 d1/r2");
  assert.ok(events.includes("lock:release"), "异常退出时 finally 必须释放单实例锁");
});

test("[AUDIT-R4C-3] repair-upvotes-and-gaps：拒绝非 zhihu.com 与重定向、200 非 JSON 重试、过滤 BEC 与检出缺失 blob", async () => {
  const gapRepairSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");
  assert.ok(!gapRepairSrc.includes("yang-xu-heng-94"), "不得硬编码个人知乎账号");
  assert.match(gapRepairSrc, /fs\.renameSync\(tmpPath,\s*PROGRESS_PATH\)/, "saveProgress 必须原子写入");

  const pureFns = [
    extractFunction(gapRepairSrc, "resolveZhihuApiUrl"),
    extractFunction(gapRepairSrc, "sanitizeCookieHeader"),
    "async " + extractFunction(gapRepairSrc, "zhihuFetchJson"),
    extractFunction(gapRepairSrc, "scanCandidates")
  ].join("\n");

  const sentCookies = [];
  let fetchMode = "ok";
  let retryAttempt = 0;
  let canceledBody = false;
  const ctx = vm.createContext({
    fs, path, URL, Set, RegExp, String, Number, Boolean, Error,
    UA: "test-ua",
    EMPTY_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    opts: { includeWithPunct: false },
    AbortSignal,
    log: () => {},
    sleep: async () => {},
    fetch: async (url, init) => {
      sentCookies.push({ url, cookie: init.headers.cookie, redirect: init.redirect });
      if (fetchMode === "redirect") {
        return { status: 302, ok: false, body: { cancel: async () => { canceledBody = true; } } };
      }
      if (fetchMode === "html200") {
        retryAttempt += 1;
        if (retryAttempt === 1) {
          return {
            status: 200,
            ok: true,
            body: { cancel: async () => {} },
            json: async () => { throw new SyntaxError("Unexpected token <"); }
          };
        }
        return { status: 200, ok: true, json: async () => ({ data: [{ id: 1 }] }) };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    }
  });
  vm.runInContext(
    `${pureFns}
     globalThis.__resolveUrl = resolveZhihuApiUrl;
     globalThis.__cleanCookie = sanitizeCookieHeader;
     globalThis.__fetchJson = zhihuFetchJson;
     globalThis.__scan = scanCandidates;`,
    ctx
  );

  // 1) paging.next 与非 zhihu.com 校验 + 相对路径补全
  assert.equal(ctx.__resolveUrl("/api/v3/moments/u/activities"), "https://www.zhihu.com/api/v3/moments/u/activities");
  assert.equal(ctx.__resolveUrl("https://evil.example/steal"), "");
  await assert.rejects(() => ctx.__fetchJson("https://evil.example/api", "z_c0=secret"), /拒绝非知乎/);
  assert.equal(sentCookies.length, 0, "非知乎域名请求在发包前即被拦截");

  // 2) 过滤 BEC Cookie
  assert.equal(ctx.__cleanCookie("BEC=abc; z_c0=keep; _xsrf=1"), "z_c0=keep; _xsrf=1");

  // 3) 拒绝 3xx 重定向并取消 body
  fetchMode = "redirect";
  await assert.rejects(() => ctx.__fetchJson("https://www.zhihu.com/api/v4/me", "BEC=bad; z_c0=1"), /拒绝重定向/);
  assert.equal(canceledBody, true);
  assert.equal(sentCookies[0].redirect, "manual");
  assert.equal(sentCookies[0].cookie, "z_c0=1");

  // 4) 200 非 JSON 走冷却重试并最终成功
  fetchMode = "html200";
  const htmlRetryRes = await ctx.__fetchJson("https://www.zhihu.com/api/v4/me", "z_c0=1");
  assert.equal(retryAttempt, 2);
  assert.equal(htmlRetryRes.json.data[0].id, 1);

  // 5) scanCandidates 检出 _mf_objects 行存在但磁盘 blob 缺失的正文
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-gap-blob-"));
  const d1 = new Database(":memory:");
  const r2 = new Database(":memory:");
  try {
    d1.exec(`
      CREATE TABLE contents (pk TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, excerpt TEXT, content_hash TEXT, content_md TEXT, is_deleted INTEGER);
      CREATE TABLE upvotes (content_pk TEXT, upvote_time TEXT);
    `);
    r2.exec(`CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, size INTEGER);`);

    d1.prepare("INSERT INTO contents VALUES (?, 'answer', '100', '', ?, 'body', 0)").run("answer:100", "hash-missing");
    r2.prepare("INSERT INTO _mf_objects VALUES (?, ?, NULL)").run("html/answer:100/hash-missing", "non-existent-blob");

    d1.prepare("INSERT INTO contents VALUES (?, 'answer', '101', '', ?, 'body', 0)").run("answer:101", "hash-ok");
    fs.writeFileSync(path.join(tmpDir, "valid-blob"), "<p>ok</p>", "utf8");
    r2.prepare("INSERT INTO _mf_objects VALUES (?, ?, NULL)").run("html/answer:101/hash-ok", "valid-blob");

    const scan = ctx.__scan(d1, r2, tmpDir);
    assert.deepEqual(Array.from(scan.missingHtml, x => x.pk), ["answer:100"]);
  } finally {
    d1.close();
    r2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R4C-4] repair-local-images：首批全永久失败(404)继续消费后续批次，全临时重试仍即停，sqlLiteral 剔除 NUL", async () => {
  const { sqlLiteral } = loadPureFunctions(repairImagesSrc, ["sqlLiteral"]);
  assert.equal(sqlLiteral("a\u0000b'c"), "'ab''c'");
  assert.match(repairImagesSrc, /SQLITE_BUSY|database is locked/);
  assert.match(repairImagesSrc, /process\.on\("SIGINT",\s*onSignal\)/);
  assert.match(repairImagesSrc, /process\.on\("SIGTERM",\s*onSignal\)/);
  assert.doesNotMatch(repairImagesSrc, /process\.once\("SIGINT",\s*onSignal\)/);

  const fnCode = [
    extractFunction(repairImagesSrc, "normalizeBatchResult"),
    "async " + extractFunction(repairImagesSrc, "consumeImageBatches")
  ].join("\n");

  // 1) 第 1 批全永久失败 (done=0, failed=6, retry=0)，第 2 批成功消费 6 条，第 3 批空队列结束
  let batchNo = 0;
  const ctxA = vm.createContext({
    opts: { imageBatchSize: 6, imageMaxBatches: 0 },
    IMAGE_BATCH_TIMEOUT_MS: 5000,
    stopRequested: false,
    process: { env: { REPAIR_IMAGE_RETRY_BACKOFF_MS: "0" } },
    setTimeout,
    log() {},
    localRequest: async () => {
      batchNo += 1;
      if (batchNo === 1) return { res: { ok: true }, json: { claimed: 6, done: 0, failed: 6, retry: 0 } };
      if (batchNo === 2) return { res: { ok: true }, json: { claimed: 6, done: 6, failed: 0, retry: 0 } };
      return { res: { ok: true }, json: { claimed: 0, done: 0, failed: 0, retry: 0 } };
    }
  });
  vm.runInContext(`${fnCode}\nglobalThis.__consumeA = consumeImageBatches;`, ctxA);
  await ctxA.__consumeA({ value: "sec" });
  assert.equal(batchNo, 3, "单批全永久 404 后必须继续消费后续有效批次");

  // 2) 全批临时重试 (done=0, retry=6, failed=0) 仍立即停止消费
  let batchNoB = 0;
  const ctxB = vm.createContext({
    opts: { imageBatchSize: 6, imageMaxBatches: 0 },
    IMAGE_BATCH_TIMEOUT_MS: 5000,
    stopRequested: false,
    process: { env: { REPAIR_IMAGE_RETRY_BACKOFF_MS: "0" } },
    setTimeout,
    log() {},
    localRequest: async () => {
      batchNoB += 1;
      return { res: { ok: true }, json: { claimed: 6, done: 0, failed: 0, retry: 6 } };
    }
  });
  vm.runInContext(`${fnCode}\nglobalThis.__consumeB = consumeImageBatches;`, ctxB);
  await ctxB.__consumeB({ value: "sec" });
  assert.equal(batchNoB, 1, "全批临时重试时仍须立即停止消费避免打图床");
});

test("[AUDIT-R4C-5] smoke-test.sh：d1_exec 含 --yes 且注册 trap cleanup EXIT 恢复真实 Cookie", () => {
  const smokeSrc = readScript("scripts/smoke-test.sh");
  assert.match(smokeSrc, /wrangler d1 execute zhihu-backup --local --yes --command "\$1"/);
  assert.match(smokeSrc, /cleanup\(\)\s*\{/);
  assert.match(smokeSrc, /trap cleanup EXIT/);
  assert.match(smokeSrc, /DROP TABLE IF EXISTS _smoke_app_settings_backup;/);
});

// ---------------------------------------------------------------------------
// cubic 复审修复（R5C）：高危项回归
// ---------------------------------------------------------------------------
test("[AUDIT-R5C] main.ts：fellBackToScore 快路径不得洗白子评论撞页上限（L1933 红线不变）", () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");

  // 红线：hot 模式不得因内联楼中楼齐全就标记 childrenComplete（防删归档）
  assert.match(
    crawlerSrc,
    /let childrenComplete = childCount === 0 \|\| \(mode === "full" && children\.length >= childCount\);/,
    "防删归档红线不得改动"
  );
  assert.match(crawlerSrc, /let childPageLimited = false;/);
  assert.match(
    crawlerSrc,
    /if \(!chIsEnd && !chClosed && chPages >= MAX_COMMENT_PAGES\) \{\s*\n\s*cIncomplete = true;\s*\n\s*childPageLimited = true;/
  );

  // 直接执行源码里的快路径条件表达式
  const fastPathLine = crawlerSrc
    .split("\n")
    .find(l => l.includes("if (fellBackToScore && cIsEnd && !cFailed && !childPageLimited) {"));
  assert.ok(fastPathLine, "score 回退快路径必须排除子评论撞页上限");
  const fastPathExpr = fastPathLine.slice(fastPathLine.indexOf("if (") + 4, fastPathLine.lastIndexOf(") {"));
  const evalCond = o => vm.runInNewContext(`(${fastPathExpr})`, o);
  assert.equal(
    evalCond({ fellBackToScore: true, cIsEnd: true, cFailed: false, childPageLimited: true }),
    false,
    "子评论未抓全时不得返回 ok"
  );
  assert.equal(evalCond({ fellBackToScore: true, cIsEnd: true, cFailed: false, childPageLimited: false }), true);
  assert.equal(evalCond({ fellBackToScore: true, cIsEnd: false, cFailed: false, childPageLimited: false }), false);
  assert.equal(evalCond({ fellBackToScore: false, cIsEnd: true, cFailed: false, childPageLimited: false }), false);
  assert.equal(evalCond({ fellBackToScore: true, cIsEnd: true, cFailed: true, childPageLimited: false }), false);
});

test("[AUDIT-R5C] download-images-direct：R2 事务失败不得丢待写项，也不得误标 D1 done", () => {
  const dlDirectSrc = readScript("scripts/download-images-direct.mjs");

  // 嵌套函数：按大括号配平提取真实实现
  const header = /function\s+flushPendingCommits\s*\(/.exec(dlDirectSrc);
  assert.ok(header, "源码中缺少 flushPendingCommits");
  const braceStart = dlDirectSrc.indexOf("{", header.index + header[0].length);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < dlDirectSrc.length; i++) {
    if (dlDirectSrc[i] === "{") depth++;
    else if (dlDirectSrc[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > 0, "flushPendingCommits 未闭合");
  const fnSrc = dlDirectSrc.slice(header.index, end + 1);
  assert.doesNotMatch(fnSrc, /splice\(/, "不得先 splice 再提交");

  const makeCtx = ({ r2Throws }) => {
    const r2Writes = [];
    const d1Ops = [];
    const ctx = vm.createContext({
      pendingR2Commits: [{ key: "a" }, { key: "b" }],
      pendingD1Commits: [{ ok: true, tasks: [{ id: 1, attempts: 0 }], now: "t" }],
      MAX_IMAGE_TASK_ATTEMPTS: 3,
      r2: {
        transaction: fn => rows => {
          if (r2Throws) throw new Error("R2 tx failed");
          fn(rows);
        }
      },
      d1: { transaction: fn => ops => fn(ops) },
      stmtPutR2: { run: row => r2Writes.push(row.key) },
      stmtMarkDone: { run: (attempts, now, id) => d1Ops.push(`done:${id}`) },
      stmtMarkFailed: { run: (attempts, reason, now, id) => d1Ops.push(`failed:${id}`) },
      stmtMarkRetry: { run: (attempts, reason, now, id) => d1Ops.push(`retry:${id}`) }
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__flush = flushPendingCommits;`, ctx);
    return { ctx, r2Writes, d1Ops };
  };

  // 1) R2 事务抛错：待写项必须保留，且不得执行任何 D1 核销
  const failing = makeCtx({ r2Throws: true });
  assert.throws(() => failing.ctx.__flush(), /R2 tx failed/);
  assert.equal(failing.ctx.pendingR2Commits.length, 2, "R2 失败后待写项不得被清空");
  assert.equal(failing.ctx.pendingD1Commits.length, 1, "R2 失败后 D1 待写项不得被清空");
  assert.deepEqual(failing.d1Ops, [], "R2 失败时绝不得把任务行标成 done/retry/failed");

  // 2) 正常路径：提交成功后清空
  const ok = makeCtx({ r2Throws: false });
  ok.ctx.__flush();
  assert.deepEqual(ok.r2Writes, ["a", "b"]);
  assert.deepEqual(ok.d1Ops, ["done:1"]);
  assert.equal(ok.ctx.pendingR2Commits.length, 0);
  assert.equal(ok.ctx.pendingD1Commits.length, 0);

  // 3) 收尾 flush 只在无 worker 错误时执行
  assert.match(
    dlDirectSrc,
    /if \(!firstWorkerError\) \{[\s\S]{0,160}flushPendingCommits\(\);/,
    "有 worker 错误时不得再收尾提交"
  );
});

test("[AUDIT-R5C] full-local-harvest：损坏/不可读锁一律视为持有绝不删锁；子进程未确认退出时保留锁", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-harvest-lock-"));
  const lockPath = path.join(dir, "full-harvest.lock");
  const acquireSrc = extractFunction(harvestSrc, "acquireInstanceLock");
  const releaseSrc = extractFunction(harvestSrc, "releaseInstanceLock");
  const stopSrc = extractFunction(harvestSrc, "stopActiveChild");
  const handleSrc = extractFunction(harvestSrc, "handleHarvestSignal");
  const makeLockCtx = exitHandlers =>
    vm.createContext({
      fs,
      path,
      LOGS_DIR: dir,
      LOCK_PATH: lockPath,
      process: {
        pid: process.pid,
        kill: (p, s) => process.kill(p, s),
        once: (ev, fn) => {
          if (ev === "exit") exitHandlers.push(fn);
        },
        // SIGINT/SIGTERM 必须是 process.on（等待子进程退出期间二次信号不得强杀本进程）
        on: () => {}
      },
      console: { error: () => {}, warn: () => {}, log: () => {} }
    });
  const lockPreamble = `let lockAcquired = false; let instanceLockToken = null; let retainLockOnExit = false;\n${releaseSrc}\n${acquireSrc}\nglobalThis.__acq = acquireInstanceLock;\nglobalThis.__setRetain = v => { retainLockOnExit = v; };`;

  try {
    // 1) 损坏 / 无效 pid 的锁：一律拒绝启动，且锁文件原样保留
    for (const corrupt of ['{"pid": 12', "not json at all", JSON.stringify({ pid: "abc" }), JSON.stringify({})]) {
      fs.writeFileSync(lockPath, corrupt, "utf8");
      const ctx = makeLockCtx([]);
      vm.runInContext(lockPreamble, ctx);
      assert.equal(ctx.__acq(), false, `无法确认持有者的锁必须拒绝启动: ${corrupt}`);
      assert.equal(fs.readFileSync(lockPath, "utf8"), corrupt, "绝不得自动删除或改写无法确认持有者的锁");
    }

    // 2) 无锁时正常抢锁；退出钩子在 retainLockOnExit 时保留锁，否则释放自己的锁
    fs.rmSync(lockPath, { force: true });
    const exitHandlers = [];
    const ctx2 = makeLockCtx(exitHandlers);
    vm.runInContext(lockPreamble, ctx2);
    assert.equal(ctx2.__acq(), true, "无锁时应成功抢锁");
    const held = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    assert.equal(held.pid, process.pid);
    assert.equal(exitHandlers.length, 1, "必须注册 exit 清理钩子");
    ctx2.__setRetain(true);
    exitHandlers[0]();
    assert.equal(fs.existsSync(lockPath), true, "子进程未退出时退出钩子不得删锁");
    ctx2.__setRetain(false);
    exitHandlers[0]();
    assert.equal(fs.existsSync(lockPath), false, "正常退出时必须释放自己的锁");

    // 3) stopActiveChild：close 触发 → exited:true；强杀后仍未退出 → exited:false
    const makeChild = () => {
      const handlers = {};
      return {
        exitCode: null,
        signalCode: null,
        kills: [],
        once(ev, cb) {
          handlers[ev] = cb;
        },
        off(ev, cb) {
          if (handlers[ev] === cb) delete handlers[ev];
        },
        kill(sig) {
          this.kills.push(sig);
        },
        emitClose() {
          this.exitCode = 0;
          handlers.close?.(0, null);
        }
      };
    };
    const stopCtx = vm.createContext({ setTimeout, clearTimeout });
    vm.runInContext(
      `let activeChild = null;\n${stopSrc}\nglobalThis.__stop = stopActiveChild;\nglobalThis.__setChild = c => { activeChild = c; };`,
      stopCtx
    );
    const closing = makeChild();
    stopCtx.__setChild(closing);
    const closePromise = stopCtx.__stop(1000, 20);
    closing.emitClose();
    const closedRes = await closePromise;
    assert.equal(closedRes.exited, true, "close 触发必须返回 exited:true");

    const stuck = makeChild();
    stopCtx.__setChild(stuck);
    const stuckRes = await stopCtx.__stop(10, 10);
    assert.equal(stuckRes.exited, false, "强杀后仍未退出必须返回 exited:false");
    assert.deepEqual(stuck.kills, ["SIGTERM", "SIGKILL"], "必须先 SIGTERM 再 SIGKILL");

    // 4) handleHarvestSignal：子进程未确认退出时保留锁并告警
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "tok-h" }), "utf8");
    const events = [];
    const hCtx = vm.createContext({
      fs,
      setTimeout,
      clearTimeout,
      process: { pid: process.pid, exit: code => events.push(`exit:${code}`) },
      INPUT_JSON_PATH: path.join(dir, "INPUT.json"),
      LOCK_PATH: lockPath,
      console: { warn: msg => events.push(`warn:${String(msg).includes("保留实例锁")}`) },
      stopHeartbeat: () => events.push("stopHeartbeat")
    });
    vm.runInContext(
      `let activeChild = null; let shuttingDown = false; let signalShutdownPromise = null;
       let lockAcquired = true; let instanceLockToken = "tok-h"; let retainLockOnExit = false;
       const stopActiveChild = async () => ({ exited: false });
       ${handleSrc}
       ${releaseSrc}
       globalThis.__handleSig = handleHarvestSignal;`,
      hCtx
    );
    await hCtx.__handleSig("SIGTERM");
    assert.equal(fs.existsSync(lockPath), true, "子进程未确认退出时不得释放实例锁");
    assert.ok(events.includes("warn:true"), "必须打印保留锁告警");
    assert.ok(events.includes("exit:143"), "仍须按信号退出码退出");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[AUDIT-R5C] upload-to-cloudflare：单行超限清理旧 bundle / 无正文预览泄露 / 缺 R2 拒绝导出 / 空清单拒绝清空 R2", () => {
  // 1) 错误信息只保留表名与字节数，不得把行内容写进终端与 CI 日志
  assert.doesNotMatch(uploadSrc, /行预览/);
  assert.doesNotMatch(uploadSrc, /rowSql\.slice\(/);
  assert.match(
    uploadSrc,
    /`表 \$\{table\} 存在单行 INSERT 超过 D1 100 KB 上限的记录（\$\{singleRowBytes\} B > \$\{MAX_SINGLE_STATEMENT_HARD_BYTES\} B）`/
  );

  // 2) 失败清理 helper：真实删除清单 / 清空 SQL / 元信息 / 分片 SQL
  const cleanupSrc = extractFunction(uploadSrc, "cleanupExportArtifacts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-upload-cleanup-"));
  try {
    const chunkDir = path.join(dir, "d1-chunks");
    fs.mkdirSync(chunkDir, { recursive: true });
    const manifestPath = path.join(dir, "r2-manifest.jsonl");
    const wipePath = path.join(dir, "0000_wipe_remote_tables.sql");
    const metaPath = path.join(dir, "bundle-meta.json");
    const chunkPath = path.join(chunkDir, "chunk-0001.sql");
    for (const f of [manifestPath, wipePath, metaPath, chunkPath]) fs.writeFileSync(f, "x", "utf8");
    const ctx = vm.createContext({
      fs,
      path,
      MANIFEST_PATH: manifestPath,
      WIPE_SQL_PATH: wipePath,
      BUNDLE_META_PATH: metaPath,
      CHUNK_DIR: chunkDir
    });
    vm.runInContext(`${cleanupSrc}\nglobalThis.__cleanup = cleanupExportArtifacts;`, ctx);
    ctx.__cleanup();
    assert.equal(fs.existsSync(manifestPath), false, "必须删除旧 R2 清单");
    assert.equal(fs.existsSync(wipePath), false, "必须删除旧清空 SQL");
    assert.equal(fs.existsSync(metaPath), false, "必须删除旧 bundle 元信息");
    assert.equal(fs.existsSync(chunkPath), false, "必须删除半截分片 SQL");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3) --export-only 启动即清旧产物；任意失败路径清理；整套 bundle 写完才放行
  assert.match(uploadSrc, /fs\.rmSync\(MANIFEST_PATH, \{ force: true \}\);/);
  assert.match(uploadSrc, /fs\.rmSync\(WIPE_SQL_PATH, \{ force: true \}\);/);
  assert.match(uploadSrc, /fs\.rmSync\(BUNDLE_META_PATH, \{ force: true \}\);/);
  assert.match(uploadSrc, /process\.on\("exit", \(\) => \{\s*\n\s*if \(!exportSucceeded\) cleanupExportArtifacts\(\);/);
  assert.match(
    uploadSrc,
    /atomicWrite\(BUNDLE_META_PATH, JSON\.stringify\(meta, null, 2\)\);\s*\n\s*\/\/[^\n]*\n\s*exportSucceeded = true;/
  );
  assert.match(uploadSrc, /\[FATAL\] 导出 D1 失败[\s\S]{0,200}cleanupExportArtifacts\(\);/);

  // 4) 缺本地 R2：拒绝导出，禁止生成空 R2 清单
  assert.match(uploadSrc, /if \(!r2\) \{[\s\S]{0,420}不能生成空 R2 清单[\s\S]{0,240}process\.exit\(1\);/);

  // 5) 空清单禁止清空线上 R2
  assert.match(uploadSrc, /if \(manifest\.length === 0 && !opts\.skipR2Wipe\) \{[\s\S]{0,320}throw new Error\(/);

  // 6) dry-run 统计必须排除受保护对象（与 --export-only 清单口径一致）
  const summaryCtx = vm.createContext({
    R2_PRESERVED_EXACT_KEYS: extractConstArray(uploadSrc, "R2_PRESERVED_EXACT_KEYS"),
    R2_PRESERVED_PREFIXES: extractConstArray(uploadSrc, "R2_PRESERVED_PREFIXES")
  });
  vm.runInContext(
    [
      extractFunction(uploadSrc, "safeAll"),
      extractFunction(uploadSrc, "isPreservedRemoteR2Key"),
      extractFunction(uploadSrc, "readR2Summary"),
      "globalThis.__summary = readR2Summary;"
    ].join("\n"),
    summaryCtx
  );
  const summary = summaryCtx.__summary({
    prepare: () => ({
      all: () => [
        { key: "html/answer:1/a", size: 10 },
        { key: "meta/sync_config.json", size: 20 },
        { key: "meta/ai-budget/2026-01", size: 30 },
        { key: "img/1.png", size: 40 }
      ]
    })
  });
  assert.equal(summary.totalCount, 2, "受保护对象不得计入待上传数量");
  assert.equal(summary.totalBytes, 50, "受保护对象不得计入待上传容量");
  assert.equal(summary.skippedPreservedCount, 2);
  assert.equal(summary.prefixes.meta, undefined, "受保护前缀不得出现在统计里");
});

test("[AUDIT-R5C] run-comment-repair：401/3xx 判定 Cookie 失效，探测受限不得声称有效，INPUT.json 权限收紧", () => {
  const repairCommentsSrc = readScript("scripts/run-comment-repair.mjs");

  // 1) 直接执行源码里的失效判定表达式
  const invalidLine = repairCommentsSrc
    .split("\n")
    .find(l => l.includes("chk.status === 401") && l.includes("chk.status >= 300"));
  assert.ok(invalidLine, "必须把 401 与 3xx 都判为 Cookie 失效");
  const invalidExpr = invalidLine.slice(invalidLine.indexOf("if (") + 4, invalidLine.lastIndexOf(") {"));
  const isInvalid = chk => vm.runInNewContext(`(${invalidExpr})`, { chk });
  assert.equal(isInvalid({ status: 401 }), true);
  assert.equal(isInvalid({ status: 302 }), true, "登录重定向必须判定失效");
  assert.equal(isInvalid({ status: 303 }), true);
  assert.equal(isInvalid({ status: 200 }), false);
  assert.equal(isInvalid({ status: 403 }), false, "403 属探测受限，不得判定失效");
  assert.equal(isInvalid({ status: 429 }), false);
  assert.equal(isInvalid({ status: 0, networkError: true }), false);

  // 2) “Cookie 仍有效” 全文件只能出现一次，且必须位于 chk.valid 分支
  const blockStart = repairCommentsSrc.indexOf("if (isAuthFailText(result.tail))");
  assert.ok(blockStart >= 0, "必须保留认证告警复核分支");
  const block = repairCommentsSrc.slice(blockStart, blockStart + 1500);
  assert.match(block, /Cookie 已失效/);
  assert.match(block, /HTTP \$\{chk\.status\}/);
  assert.match(block, /if \(chk\.valid\) \{[\s\S]{0,220}Cookie 仍有效/);
  assert.match(block, /chk\.networkError[\s\S]{0,220}暂不判定 Cookie 有效/);
  assert.match(block, /不判定 Cookie 有效/);
  assert.equal((repairCommentsSrc.match(/Cookie 仍有效/g) || []).length, 1);
  const validIdx = repairCommentsSrc.indexOf("Cookie 仍有效");
  assert.match(repairCommentsSrc.slice(Math.max(0, validIdx - 240), validIdx), /if \(chk\.valid\) \{/);

  // 3) INPUT.json：先删旧文件再写，写后显式 chmod 0600
  assert.match(
    repairCommentsSrc,
    /fs\.rmSync\(INPUT_JSON_PATH, \{ force: true \}\);[\s\S]{0,240}mode: 0o600[\s\S]{0,180}fs\.chmodSync\(INPUT_JSON_PATH, 0o600\);/
  );
});

test("[AUDIT-R5C] repair-upvotes-and-gaps / smoke-test.sh / repair-local-images / zhihu-fetch 复审修复", () => {
  // 1) readWranglerVar：引号值与行尾 # 注释分开解析
  const gapRepairSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-gap-toml-"));
  try {
    const tomlPath = path.join(dir, "wrangler.toml");
    fs.writeFileSync(
      tomlPath,
      [
        'ZHIHU_USERNAME = "token" # comment',
        "ZHIHU_COOKIE_STRING = 'ck' # another",
        "ZHIHU_API_SECRET = bare # trailing",
        'ZHIHU_OTHER = "has#hash" # c'
      ].join("\n"),
      "utf8"
    );
    const tomlCtx = vm.createContext({ fs });
    vm.runInContext(
      `${extractFunction(gapRepairSrc, "readWranglerVar")}\nglobalThis.__read = readWranglerVar;`,
      tomlCtx
    );
    assert.equal(tomlCtx.__read(tomlPath, "ZHIHU_USERNAME"), "token", "行尾注释不得算进用户名");
    assert.equal(tomlCtx.__read(tomlPath, "ZHIHU_COOKIE_STRING"), "ck");
    assert.equal(tomlCtx.__read(tomlPath, "ZHIHU_API_SECRET"), "bare");
    assert.equal(tomlCtx.__read(tomlPath, "ZHIHU_OTHER"), "has#hash", "引号内的 # 必须保留");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2) saveProgress：保留原子 rename 语句 + 最多 5 次重试 + win32 降级拷贝（覆写前先留 .bak）
  const saveSrc = extractFunction(gapRepairSrc, "saveProgress");
  assert.match(saveSrc, /fs\.renameSync\(tmpPath, PROGRESS_PATH\)/, "必须保留原子 rename 语句");
  assert.match(saveSrc, /const maxAttempts = 5;/);
  assert.match(saveSrc, /sleepSync\(50\)/);
  assert.match(
    saveSrc,
    /process\.platform === "win32"[\s\S]{0,1400}fs\.copyFileSync\(tmpPath, PROGRESS_PATH\)/,
    "win32 降级拷贝必须保留（覆写前允许先留 .bak 备份）"
  );
  assert.match(
    saveSrc,
    /JSON\.parse\(fs\.readFileSync\(PROGRESS_PATH, "utf8"\)\)[\s\S]{0,200}fs\.copyFileSync\(PROGRESS_PATH, `\$\{PROGRESS_PATH\}\.bak`\)/,
    "只有主文件为合法 JSON 时才允许覆盖 .bak（否则会把唯一可恢复的检查点换成坏数据）"
  );
  assert.match(gapRepairSrc, /function sleepSync\(ms\)/);

  // 3) smoke-test.sh：每轮唯一哨兵 + 精确匹配清理 + 备份表必删
  const smokeSrc = readScript("scripts/smoke-test.sh");
  assert.match(smokeSrc, /SMOKE_COOKIE="z_c0=smoke-token-\$\{STAMP\}-\$\$; _xsrf=smoke"/);
  assert.match(smokeSrc, /SMOKE_OWNER_1="smoke-owner-\$\{STAMP\}-\$\$-1"/);
  assert.match(smokeSrc, /SMOKE_OWNER_2="smoke-owner-\$\{STAMP\}-\$\$-2"/);
  assert.match(smokeSrc, /DELETE FROM app_settings WHERE key = 'zhihu_cookie' AND value = '\$SMOKE_COOKIE';/);
  assert.match(
    smokeSrc,
    /DELETE FROM app_settings WHERE key = 'sync_lock' AND json_valid\(value\) = 1 AND json_extract\(value, '\\\$\.ownerId'\) = '\$SMOKE_OWNER_1';/,
    "SQL 兜底必须按 JSON 里的 ownerId 精确匹配（sync_lock 的 value 是 JSON）"
  );
  assert.doesNotMatch(smokeSrc, /LIKE '%smoke-token%'/, "不得再按子串匹配清理 cookie");
  assert.doesNotMatch(smokeSrc, /LIKE '%smoke-owner-%'/, "不得再按子串匹配清理同步锁");
  assert.match(smokeSrc, /BACKUP_STARTED=1/);
  assert.match(smokeSrc, /\[ "\$LOCK_OWNED" = "1" \]/);
  assert.match(smokeSrc, /\[ "\$COOKIE_BACKED_UP" = "1" \] && \[ "\$COOKIE_WRITTEN" = "1" \]/);
  assert.match(smokeSrc, /WHERE key = 'zhihu_cookie';/, "必须无条件备份已有 cookie");
  assert.match(smokeSrc, /DROP TABLE IF EXISTS _smoke_app_settings_backup;/);

  // 4) repair-local-images：信号不再同步 process.exit，循环检查 stopRequested，走完 finally 再按信号码退出
  assert.doesNotMatch(repairImagesSrc, /process\.exit\(sig === "SIGTERM" \? 143/);
  assert.match(repairImagesSrc, /void stopActiveChild\(\);/);
  assert.match(repairImagesSrc, /process\.exitCode = signalExitCode;/);
  assert.match(repairImagesSrc, /if \(stopRequested\) \{/);
  assert.match(repairImagesSrc, /break outer;/);

  // 5) zhihu-fetch safeText：z_c0 脱敏必须停在 ;/&/空白，保留 code=106 等诊断标记
  const fetchSrc = readScript("apps/apify-crawler/src/zhihu-fetch.ts");
  const reMatch = /(\/\\bz_c0=[^/]+\/gi)/.exec(fetchSrc);
  assert.ok(reMatch, "必须存在 z_c0 脱敏正则");
  const redactRe = vm.runInNewContext(reMatch[1]);
  assert.equal(
    "z_c0=abc&code=106".replace(redactRe, "z_c0=[REDACTED]"),
    "z_c0=[REDACTED]&code=106",
    "不得吞掉后续诊断参数"
  );
  assert.equal("z_c0=abc; _xsrf=x".replace(redactRe, "z_c0=[REDACTED]"), "z_c0=[REDACTED]; _xsrf=x");
});

// ---------------------------------------------------------------------------
// [R5D] CodeRabbit 复审：超时/中止保锁、楼中楼失败传播、信号退出码、cookie 恢复责任
// ---------------------------------------------------------------------------
test("[AUDIT-R5D] main.ts：超时/中止的 /ingest 写入不得提前释放云锁；楼中楼 {} 必须传播到 cFailed", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");

  // 1) 静态：不确定写入时间戳 + 保护窗口 + 两处放锁前检查
  assert.match(crawlerSrc, /let lastUncertainIngestWriteAt = 0;/);
  assert.match(crawlerSrc, /const UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS = 60_000;/);
  assert.equal(
    (crawlerSrc.match(/if \(lastUncertainIngestWriteAt > 0 && Date\.now\(\) - lastUncertainIngestWriteAt < UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS\)/g) || []).length,
    2,
    "releaseSyncLockBeforeExit 与 stopWorkAndReleaseSyncLock 两处都必须检查保护窗口"
  );
  // 请求发出后的任何失败都必须记为不确定写入：fetch catch 与 res.json() catch 无条件标记，
  // 非 2xx 只在 5xx 或已中止时标记（明确的 4xx 已被服务端拒绝）
  assert.match(
    crawlerSrc,
    /const markUncertainIngestWrite = \(\) => \{\s*lastUncertainIngestWriteAt = Date\.now\(\);\s*if \(abortRequested\) syncLockSkippedOnAbort = true;\s*\};/,
    "必须封装 markUncertainIngestWrite helper"
  );
  assert.equal(
    (crawlerSrc.match(/if \(isIngestWrite\) markUncertainIngestWrite\(\);/g) || []).length,
    2,
    "fetch catch 与 res.json() catch 都必须无条件记录不确定写入"
  );
  assert.match(
    crawlerSrc,
    /if \(isIngestWrite && \(reqSignal\.aborted \|\| res\.status >= 500\)\) \{\s*markUncertainIngestWrite\(\);\s*\}/,
    "非 2xx 只在 5xx 或已中止时记为不确定写入"
  );
  assert.match(
    crawlerSrc,
    /if \(isIngestWrite && res\.status === 409\) \{[\s\S]{0,200}syncLockSkippedOnAbort = true;/,
    "409 失锁仍维持原有保锁语义"
  );
  // 保持 L339 字面形态（现有回归测试依赖）
  assert.match(crawlerSrc, /AbortSignal\.any\(\[ingestAbortController\.signal,\s*AbortSignal\.timeout\(30_000\)\]\)/);

  // 2) 楼中楼返回 {} / 空页未 is_end：必须传播到 cFailed，避免 fellBackToScore 快路径洗白成 "ok"
  assert.match(
    crawlerSrc,
    /if \(!chIsEnd\) childFailed = true;\s*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(!chIsEnd\) cFailed = true;/,
    "空页未 is_end 必须置 cFailed"
  );
  assert.match(
    crawlerSrc,
    /childrenClosed = chClosed;\s*\n\s*\/\/[^\n]*\n\s*if \(childFailed\) cFailed = true;/,
    "楼中楼失败必须传播到整篇失败"
  );

  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  // 3) 行为：保护窗口内放锁必须被跳过并告警；窗口外/无不确定写入时正常释放
  const releaseFnCode = "async " + extractFunction(crawlerJs, "releaseSyncLockBeforeExit");
  const runRelease = async lastUncertainIngestWriteAt => {
    let fetchCalls = 0;
    const warns = [];
    const ctx = vm.createContext({
      AbortSignal,
      syncOwnerId: "owner-uncertain",
      apiUrl: "https://worker.example",
      apiSecret: "sec",
      syncLockReleasePromise: null,
      syncLockSkippedOnAbort: false,
      lastUncertainIngestWriteAt,
      UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS: 60_000,
      console: { warn: msg => warns.push(String(msg)) },
      fetch: async () => {
        fetchCalls++;
        return { ok: true, json: async () => ({ ok: true }) };
      }
    });
    vm.runInContext(
      `${releaseFnCode}\nglobalThis.__rel = releaseSyncLockBeforeExit;\nglobalThis.__skipped = () => syncLockSkippedOnAbort;`,
      ctx
    );
    await ctx.__rel();
    return { fetchCalls, warns, skipped: ctx.__skipped() };
  };

  const held = await runRelease(Date.now());
  assert.equal(held.fetchCalls, 0, "保护窗口内绝不得释放云端锁");
  assert.equal(held.skipped, true);
  assert.ok(held.warns.some(w => w.includes("跳过提前释放云端锁")), "必须打印明确告警");

  const expired = await runRelease(Date.now() - 120_000);
  assert.equal(expired.fetchCalls, 1, "已过保护窗口应正常释放");
  assert.equal(expired.skipped, false);

  const clean = await runRelease(0);
  assert.equal(clean.fetchCalls, 1, "无不确定写入时必须正常释放");

  // 4) 行为：请求发出后的任何失败（传输层断连/超时/中止、5xx、响应体读取失败）都必须记录不确定写入；
  //    明确的 4xx 与非 /ingest 路径不得误记
  const postBlock = [
    extractFunction(crawlerJs, "sanitizeErrorForLog"),
    "async " + extractFunction(crawlerJs, "post")
  ].join("\n");
  const runPost = async (fetchImpl, path = "/ingest/content") => {
    const ctx = vm.createContext({
      AbortController,
      AbortSignal,
      Promise,
      Set,
      Array,
      Math,
      Number,
      String,
      Error,
      setTimeout,
      clearTimeout,
      console: { log() {}, warn() {}, error() {} },
      apiUrl: "https://worker.example",
      apiSecret: "sec",
      UNLIMITED_LOCAL_WRITES: true,
      MAX_DAILY_ESTIMATED_WRITES: 100000,
      stats: { saved: 0, failed: 0, consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0, r2ThreadWrites: 0 },
      fetch: fetchImpl
    });
    vm.runInContext(
      `let syncLockReleasePromise = null;
       let abortRequested = false;
       const ingestAbortController = new AbortController();
       const inFlightIngestWrites = new Set();
       let syncLockSkippedOnAbort = false;
       let lastUncertainIngestWriteAt = 0;
       const UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS = 60_000;
       const markUncertainIngestWrite = () => {
         lastUncertainIngestWriteAt = Date.now();
         if (abortRequested) syncLockSkippedOnAbort = true;
       };
       const syncOwnerId = "owner-r5d";
       ${postBlock}
       globalThis.__post = post;
       globalThis.__uncertain = () => lastUncertainIngestWriteAt;`,
      ctx
    );
    let thrown = null;
    try {
      await ctx.__post(path, { pk: "answer:1" });
    } catch (e) {
      thrown = e;
    }
    return { thrown, uncertainAt: ctx.__uncertain() };
  };

  const timeoutRes = await runPost(async () => {
    throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  });
  assert.ok(timeoutRes.thrown, "超时必须抛出");
  assert.ok(timeoutRes.uncertainAt > 0, "超时失败必须记录不确定写入时间");

  const netErrRes = await runPost(async () => {
    throw new Error("ECONNRESET");
  });
  assert.ok(netErrRes.thrown);
  assert.ok(netErrRes.uncertainAt > 0, "传输层断连同样无法确认服务端是否已提交，必须记为不确定写入");

  const server5xx = await runPost(async () => ({
    ok: false,
    status: 502,
    body: { cancel: async () => {} },
    text: async () => "bad gateway"
  }));
  assert.ok(server5xx.thrown);
  assert.ok(server5xx.uncertainAt > 0, "5xx 必须记为不确定写入");

  const client4xx = await runPost(async () => ({
    ok: false,
    status: 400,
    body: { cancel: async () => {} },
    text: async () => "bad request"
  }));
  assert.ok(client4xx.thrown);
  assert.equal(client4xx.uncertainAt, 0, "明确的 4xx 已被服务端拒绝，不得误记");

  const jsonFail = await runPost(async () => ({
    ok: true,
    status: 200,
    body: { cancel: async () => {} },
    json: async () => {
      throw new Error("Unexpected end of JSON input");
    }
  }));
  assert.ok(jsonFail.thrown);
  assert.ok(jsonFail.uncertainAt > 0, "已拿到 2xx 后读/解响应体失败必须记为不确定写入");

  const nonIngest = await runPost(async () => {
    throw new Error("ECONNRESET");
  }, "/api/auth/zhihu-status");
  assert.ok(nonIngest.thrown);
  assert.equal(nonIngest.uncertainAt, 0, "非 /ingest 路径不得误记为不确定写入");
});

test("[AUDIT-R5E] main.ts：非中止终态保留云锁时统一以 131 退出，父进程据此跳过释放", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");

  // 1) helper：清理信号监听后以 131 退出，且透传终态消息
  assert.match(
    crawlerSrc,
    /async function exitRetainingSyncLock\(statusMessage\?: string\): Promise<void> \{\s*process\.off\("SIGINT", handleCrawlerSignal\);\s*process\.off\("SIGTERM", handleCrawlerSignal\);\s*await Actor\.exit\(\{ exitCode: 131, \.\.\.\(statusMessage \? \{ statusMessage \} : \{\}\) \}\);\s*process\.exit\(131\);\s*\}/
  );

  // 2) 异常/断路器/零入库/正常终态：释放后必须按最终标记决定是否 131
  assert.equal(
    (crawlerSrc.match(/if \(syncLockSkippedOnAbort\) \{\s*await exitRetainingSyncLock\(/g) || []).length,
    6,
    "crawler_error / 断路器 / auth / ingest / zhihu / 正常终态六条路径都必须检查最终保锁标记"
  );
  for (const marker of [
    "await exitRetainingSyncLock(`crawler_error: ${errMsg}`);",
    "await exitRetainingSyncLock(circuitMsg);",
    "await exitRetainingSyncLock(authFailMsg);",
    "await exitRetainingSyncLock(ingestFailMsg);",
    "await exitRetainingSyncLock(zhihuFailMsg);",
    "await exitRetainingSyncLock(finalStatusMessage);"
  ]) {
    assert.ok(crawlerSrc.includes(marker), `缺少终态保锁退出：${marker}`);
  }

  // 3) 断路器分支：必须先释放，再按最终保锁标记决定是否走 exitRetainingSyncLock；
  //    非保锁路径也必须清理信号监听后以原退出码 2 结束
  //    终态分支在文件末尾，用 lastIndexOf 定位（前面的 scraper 里也有同名判断）
  const circuitIdx = crawlerSrc.lastIndexOf("if (stats.circuitBroken) {");
  const circuitBlock = crawlerSrc.slice(circuitIdx, circuitIdx + 1600);
  const releaseIdx = circuitBlock.indexOf("await releaseSyncLockBeforeExit(");
  const retainIdx = circuitBlock.indexOf("await exitRetainingSyncLock(circuitMsg);");
  const offIdx = circuitBlock.indexOf('process.off("SIGINT", handleCrawlerSignal);');
  const exit2Idx = circuitBlock.indexOf("await Actor.exit({ exitCode: 2 });");
  assert.ok(releaseIdx > 0 && retainIdx > releaseIdx, "断路器分支必须先释放云锁再判断保锁");
  assert.ok(offIdx > retainIdx && exit2Idx > offIdx, "非保锁路径必须先清理信号监听再以退出码 2 结束");
  assert.match(circuitBlock, /process\.exit\(2\);/);
  assert.match(circuitBlock, /const willRetainLock =[\s\S]{0,200}lastUncertainIngestWriteAt > 0/);

  // 4) 父进程：local-sync.mjs 只识别 131 / SIGKILL 保留云锁
  const localSyncSrc = readScript("scripts/local-sync.mjs");
  assert.match(localSyncSrc, /const CRAWLER_LOCK_RETAINED_EXIT_CODE = 131;/);
  assert.match(
    localSyncSrc,
    /if \(c === CRAWLER_LOCK_RETAINED_EXIT_CODE \|\| sig === "SIGKILL"\) \{\s*retainCloudLockOnExit = true;\s*\}/
  );

  // 5) 行为：exitRetainingSyncLock 真实执行
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const fnCode = "async " + extractFunction(crawlerJs, "exitRetainingSyncLock");

  const runExit = async statusMessage => {
    const offs = [];
    let actorOpts = null;
    let exitCode = null;
    const ctx = vm.createContext({
      process: {
        off: (sig, fn) => offs.push(sig),
        exit: code => {
          exitCode = code;
        }
      },
      handleCrawlerSignal: () => {},
      Actor: {
        exit: async opts => {
          actorOpts = opts;
        }
      }
    });
    vm.runInContext(`${fnCode}\nglobalThis.__exit = exitRetainingSyncLock;`, ctx);
    await ctx.__exit(statusMessage);
    return { offs, actorOpts, exitCode };
  };

  const withMsg = await runExit("partial_risk_controlled: ...");
  assert.deepEqual(withMsg.offs, ["SIGINT", "SIGTERM"], "退出前必须清理信号监听");
  assert.equal(withMsg.actorOpts.exitCode, 131);
  assert.equal(withMsg.actorOpts.statusMessage, "partial_risk_controlled: ...");
  assert.equal(withMsg.exitCode, 131);

  const noMsg = await runExit(undefined);
  assert.equal(noMsg.actorOpts.exitCode, 131);
  assert.equal("statusMessage" in noMsg.actorOpts, false, "无终态消息时不得传 statusMessage");
  assert.equal(noMsg.exitCode, 131);
});

test("[AUDIT-R5D] repair-local-images：信号终止的子进程不得计为写入成功；重试前检查停止；提前返回保留信号退出码", async () => {
  const src = repairImagesSrc;

  // 1) 行为：close 的 code 为 null 时按信号映射为非零退出码，并保留 signal
  const fnSrc = extractFunction(src, "runChild");

  const runChildWith = async (code, signal) => {
    const ctx = vm.createContext({
      process: { env: {}, stdout: { write() {} }, stderr: { write() {} } },
      spawn: () => {
        const child = {
          stdout: { on() {} },
          stderr: { on() {} },
          stdin: { write() {}, end() {} },
          handlers: {},
          on(ev, cb) {
            this.handlers[ev] = cb;
          },
          emitClose() {
            this.handlers.close?.(code, signal);
          }
        };
        setTimeout(() => child.emitClose(), 0);
        return child;
      }
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__run = runChild;`, ctx);
    return ctx.__run("node", ["x"], { silent: true });
  };

  const okRes = await runChildWith(0, null);
  assert.equal(okRes.code, 0);
  assert.equal(okRes.signal, null);
  const termRes = await runChildWith(null, "SIGTERM");
  assert.equal(termRes.code, 143, "SIGTERM 终止必须映射为 143");
  assert.equal(termRes.signal, "SIGTERM");
  const killRes = await runChildWith(null, "SIGKILL");
  assert.equal(killRes.code, 137, "SIGKILL 终止必须映射为 137");
  const otherRes = await runChildWith(null, "SIGHUP");
  assert.equal(otherRes.code, 130, "其他信号终止必须映射为 130");
  const unknownRes = await runChildWith(null, null);
  assert.equal(unknownRes.code, 1, "既无退出码也无信号时必须按失败处理");

  // 2) 静态：只有正常退出码 0 且非信号终止才算提交成功；每次重试前检查停止状态
  assert.match(src, /if \(result\.code === 0 && !result\.signal\) break;/);
  assert.match(
    src,
    /for \(let attempt = 0; ; attempt\+\+\) \{\s*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(stopRequested\) \{\s*\n\s*log\("\[signal\] 已请求停止，中止重试入队"\);\s*\n\s*break outer;/,
    "每次重试启动 runChild 前必须检查 stopRequested"
  );

  // 3) 静态：入队后提前返回 + 信号退出码必须落在 finally 末尾（--image-scan-only / --dry-run 也保留）
  assert.match(src, /await insertImageTasks\(tasks, tempDir\);[\s\S]{0,200}if \(stopRequested\) return;/);
  assert.match(
    src,
    /\} finally \{[\s\S]{0,400}cleanupTempDir\(\);\s*\n\s*\/\/[^\n]*\n\s*if \(signalExitCode\) \{\s*\n\s*process\.exitCode = signalExitCode;/,
    "信号退出码必须在 finally 资源清理之后设置"
  );
  const exitCallLines = src.split("\n").filter(l => /process\.exit\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
  assert.equal(exitCallLines.length, 0, "不得用 process.exit() 跳过清理（注释里的说明不算）");
});

test("[AUDIT-R5D] smoke-test.sh：覆盖写请求前登记 COOKIE_WRITTEN=1，恢复责任不依赖成功响应", () => {
  const smokeSrc = readScript("scripts/smoke-test.sh");
  const allowIdx = smokeSrc.indexOf('if [ "$ALLOW_COOKIE_WRITE" = "1" ]; then');
  const flagIdx = smokeSrc.indexOf("COOKIE_WRITTEN=1");
  const writeIdx = smokeSrc.indexOf('R=$(curl -s -X POST "$BASE_URL/api/auth/zhihu-cookie" "${json[@]}" "${auth[@]}"');
  assert.ok(allowIdx > 0 && flagIdx > allowIdx, "COOKIE_WRITTEN=1 必须在覆盖写分支内");
  assert.ok(flagIdx < writeIdx, "必须在发送覆盖写请求之前登记恢复责任");
  assert.doesNotMatch(
    smokeSrc,
    /case "\$R" in \*'"ok":true'\*\) COOKIE_WRITTEN=1/,
    "不得仅依赖响应里的 ok:true"
  );
  assert.match(smokeSrc, /\[ "\$COOKIE_BACKED_UP" = "1" \] && \[ "\$COOKIE_WRITTEN" = "1" \]/);
});

test("[AUDIT-R5E] smoke-test.sh：恢复失败保留备份表且整体非零退出；上次未恢复备份不得清空", async () => {
  const smokeSrc = readScript("scripts/smoke-test.sh");

  // 1) 静态：恢复失败标记、DROP 前置条件、非零退出
  assert.match(smokeSrc, /^RESTORE_FAILED=0$/m);
  assert.match(
    smokeSrc,
    /if \[ "\$RESTORE_FAILED" = "0" \] && has_wrangler; then\s*\n\s*d1_exec "DROP TABLE IF EXISTS _smoke_app_settings_backup;" \|\| true/,
    "只有无需恢复或恢复成功时才允许删除备份表"
  );
  assert.match(smokeSrc, /if \[ "\$RESTORE_FAILED" = "1" \]; then\s*\n\s*exit 1\s*\n\s*fi/);
  assert.match(
    smokeSrc,
    /RESTORE_FAILED=1\s*\n\s*FAIL=\$\(\(FAIL \+ 1\)\)/,
    "恢复失败必须计入 FAIL"
  );
  assert.match(smokeSrc, /已保留 _smoke_app_settings_backup/);

  // 2) 静态：检测到上次未恢复备份时不得清空备份表，且必须跳过覆盖式写入
  assert.match(smokeSrc, /PENDING_BACKUP=0/);
  assert.match(
    smokeSrc,
    /SELECT CASE WHEN EXISTS \(SELECT 1 FROM _smoke_app_settings_backup WHERE key = 'zhihu_cookie'\) THEN 'SMOKE_PENDING_BACKUP' ELSE 'SMOKE_BACKUP_EMPTY' END AS state;/
  );
  const pendingIdx = smokeSrc.indexOf('if [ "$PENDING_BACKUP" = "1" ]; then');
  const elifIdx = smokeSrc.indexOf('elif has_wrangler && [ "$BACKUP_PROBE_OK" != "1" ]; then', pendingIdx);
  assert.ok(pendingIdx > 0 && elifIdx > pendingIdx, "必须有「未恢复备份」分支");
  const pendingBranch = smokeSrc.slice(pendingIdx, elifIdx);
  assert.match(pendingBranch, /ALLOW_COOKIE_WRITE=0/, "未恢复备份时必须跳过覆盖式 cookie 写入");
  assert.ok(
    !/DELETE FROM _smoke_app_settings_backup/.test(pendingBranch),
    "检测到未恢复备份时绝不得清空备份表"
  );
  assert.match(pendingBranch, /INSERT OR REPLACE INTO app_settings/);

  // 3) 行为：真实执行 cleanup()，验证恢复失败时零 DROP 且整体非零退出
  const cpMod = await import("node:child_process");
  const osMod = await import("node:os");
  if (cpMod.spawnSync("bash", ["-c", "exit 0"], { encoding: "utf8" }).status !== 0) return;

  const start = smokeSrc.indexOf("cleanup() {");
  const end = smokeSrc.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "源码中缺少 cleanup()");
  const cleanupSrc = smokeSrc.slice(start, end + 3);

  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "smoke-cleanup-"));
  try {
    const logPath = path.join(tmpDir, "d1.log").replace(/\\/g, "/");
    const scriptPath = path.join(tmpDir, "run.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        `LOG="${logPath}"`,
        "has_wrangler() { return 0; }",
        'd1_exec() { printf "%s\\n" "$1" >> "$LOG"; case "$1" in *"INSERT OR REPLACE"*) return "${FAIL_RESTORE:-0}";; esac; return 0; }',
        "CLEANED_UP=0; BACKUP_STARTED=1; COOKIE_BACKED_UP=1; COOKIE_WRITTEN=1; RESTORE_FAILED=0; FAIL=0; LOCK_OWNED=0",
        'PK="answer:smoke"; COLL_ID="smoke"; SMOKE_COOKIE="z_c0=smoke"; SMOKE_OWNER_1="owner"; BASE_URL="http://127.0.0.1:8788"',
        "json=(); auth=()",
        cleanupSrc,
        "( cleanup )",
        'echo "EXIT=$?"'
      ].join("\n"),
      "utf8"
    );

    const runCleanup = failRestore => {
      fs.writeFileSync(logPath, "", "utf8");
      const r = cpMod.spawnSync("bash", [scriptPath], {
        encoding: "utf8",
        env: { ...process.env, FAIL_RESTORE: failRestore ? "1" : "0" }
      });
      return { stdout: r.stdout || "", log: fs.readFileSync(logPath, "utf8") };
    };

    const failed = runCleanup(true);
    assert.match(failed.log, /INSERT OR REPLACE INTO app_settings/, "必须先尝试恢复");
    assert.doesNotMatch(failed.log, /DROP TABLE/, "恢复失败时严禁删除备份表");
    assert.match(failed.stdout, /已保留 _smoke_app_settings_backup/);
    assert.match(failed.stdout, /手工恢复：INSERT OR REPLACE INTO app_settings/);
    assert.match(failed.stdout, /EXIT=1/, "恢复失败必须让整轮冒烟以非零码退出");

    const restored = runCleanup(false);
    assert.match(restored.log, /INSERT OR REPLACE INTO app_settings/);
    assert.match(restored.log, /DROP TABLE IF EXISTS _smoke_app_settings_backup;/, "恢复成功后必须删除备份表");
    assert.match(restored.stdout, /EXIT=0/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R5F] smoke-test.sh：备份表探测严格 fail-closed，探测失败绝不进入 DELETE FROM _smoke_app_settings_backup", async () => {
  const smokeSrc = readScript("scripts/smoke-test.sh");

  // 1) 静态：两步 sqlite_master 哨兵探测，探测命令不得用 || true 吞错
  assert.match(smokeSrc, /BACKUP_PROBE_OK=0/);
  assert.match(
    smokeSrc,
    /SELECT CASE WHEN EXISTS \(SELECT 1 FROM sqlite_master WHERE type='table' AND name='_smoke_app_settings_backup'\) THEN 'SMOKE_TABLE_EXISTS' ELSE 'SMOKE_TABLE_ABSENT' END AS state;/
  );
  assert.doesNotMatch(smokeSrc, /d1_query "[^"]*"\s*\|\|\s*true/, "探测命令不得用 || true 吞掉失败");
  assert.match(smokeSrc, /elif has_wrangler && \[ "\$BACKUP_PROBE_OK" != "1" \]; then/);
  assert.match(smokeSrc, /elif has_wrangler && \[ "\$BACKUP_PROBE_OK" = "1" \] && \[ "\$PENDING_BACKUP" = "0" \]; then/);

  // 2) 行为：真实执行第 9 节探测分支（d1_query / d1_exec 用替身）
  const cpMod = await import("node:child_process");
  const osMod = await import("node:os");
  if (cpMod.spawnSync("bash", ["-c", "exit 0"], { encoding: "utf8" }).status !== 0) return;

  const start = smokeSrc.indexOf("ALLOW_COOKIE_WRITE=1\nBACKUP_PROBE_OK=0");
  const end = smokeSrc.indexOf("# 已有真实 DB cookie 又备份不了时", start);
  assert.ok(start > 0 && end > start, "源码中缺少第 9 节探测分支");
  const block = smokeSrc.slice(start, end);

  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "smoke-probe-"));
  try {
    const logPath = path.join(tmpDir, "d1.log").replace(/\\/g, "/");
    const scriptPath = path.join(tmpDir, "probe.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        `LOG="${logPath}"`,
        "has_wrangler() { return 0; }",
        'd1_exec() { printf "%s\\n" "$1" >> "$LOG"; return 0; }',
        `d1_query() {
  case "$1" in
    *sqlite_master*)
      if [ "$PROBE_MODE" = "fail_first" ]; then echo "boom" >&2; return 1; fi
      if [ "$PROBE_MODE" = "unknown_first" ]; then echo "totally unexpected"; return 0; fi
      if [ "$PROBE_MODE" = "table_absent" ]; then echo "SMOKE_TABLE_ABSENT"; else echo "SMOKE_TABLE_EXISTS"; fi
      return 0
      ;;
    *)
      if [ "$PROBE_MODE" = "fail_second" ]; then echo "boom" >&2; return 1; fi
      if [ "$PROBE_MODE" = "unknown_second" ]; then echo "totally unexpected"; return 0; fi
      if [ "$PROBE_MODE" = "table_exists_pending" ]; then echo "SMOKE_PENDING_BACKUP"; else echo "SMOKE_BACKUP_EMPTY"; fi
      return 0
      ;;
  esac
}`,
        "BACKUP_STARTED=0; COOKIE_BACKED_UP=0; HAS_DB_COOKIE=0",
        block,
        'echo "STATE ALLOW=$ALLOW_COOKIE_WRITE PENDING=$PENDING_BACKUP PROBE=$BACKUP_PROBE_OK STARTED=$BACKUP_STARTED BACKED=$COOKIE_BACKED_UP"'
      ].join("\n"),
      "utf8"
    );

    const run = mode => {
      fs.writeFileSync(logPath, "", "utf8");
      const r = cpMod.spawnSync("bash", [scriptPath], {
        encoding: "utf8",
        env: { ...process.env, PROBE_MODE: mode }
      });
      return { stdout: r.stdout || "", log: fs.readFileSync(logPath, "utf8") };
    };

    // 探测失败 / 输出无法识别：一律 fail-closed，绝不 CREATE/DELETE 备份表
    for (const mode of ["fail_first", "fail_second", "unknown_first", "unknown_second"]) {
      const r = run(mode);
      assert.equal(r.log.trim(), "", `${mode}: 探测失败时绝不得执行任何 d1_exec（CREATE/DELETE）`);
      assert.match(r.stdout, /ALLOW=0/, `${mode}: 必须跳过覆盖式 cookie 写入`);
      assert.match(r.stdout, /STARTED=0/, `${mode}: 不得标记备份已开始`);
      assert.match(r.stdout, /无法验证 _smoke_app_settings_backup 状态/);
    }

    // 存在未恢复备份：同样不得触碰备份表
    const pending = run("table_exists_pending");
    assert.equal(pending.log.trim(), "", "存在未恢复备份时绝不得 CREATE/DELETE 备份表");
    assert.match(pending.stdout, /PENDING=1/);
    assert.match(pending.stdout, /ALLOW=0/);
    assert.match(pending.stdout, /检测到上次未恢复的 zhihu_cookie 备份/);

    // 表不存在 / 备份表为空：才允许进入原备份流程
    for (const mode of ["table_absent", "table_exists_empty"]) {
      const r = run(mode);
      assert.match(r.log, /CREATE TABLE IF NOT EXISTS _smoke_app_settings_backup/, `${mode}: 允许进入备份流程`);
      assert.match(r.log, /DELETE FROM _smoke_app_settings_backup/);
      assert.match(r.stdout, /PROBE=1/);
      assert.match(r.stdout, /STARTED=1/);
      assert.match(r.stdout, /ALLOW=1/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R5G] main.ts：脱敏不吞 & 后续内容；runScraperBody 与 hot 对齐并传播楼中楼失败；断路器保锁走 exitRetainingSyncLock", async () => {
  const crawlerSrc = readScript("apps/apify-crawler/src/main.ts").replace(/\r\n/g, "\n");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const crawlerRequire = createRequire(path.join(ROOT, "apps", "apify-crawler", "package.json"));
  const tsMod = await import(pathToFileURL(crawlerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const crawlerJs = ts.transpileModule(crawlerSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  // 1) 静态：脱敏正则必须把 & 视为分隔符；断路器保锁必须走 exitRetainingSyncLock
  assert.match(
    crawlerSrc,
    /\.replace\(\/\\bz_c0=\[\^;&\\s"'\]\+\/gi, "z_c0=\[REDACTED\]"\)/,
    "z_c0 脱敏必须在 & 处停止，不能吞掉后续 cookie 字段"
  );
  const circuitIdx = crawlerSrc.lastIndexOf("if (stats.circuitBroken) {");
  const circuitBlock = crawlerSrc.slice(circuitIdx, circuitIdx + 1600);
  assert.match(circuitBlock, /if \(syncLockSkippedOnAbort\) \{\s*await exitRetainingSyncLock\(circuitMsg\);\s*\}/);
  assert.match(circuitBlock, /process\.off\("SIGINT", handleCrawlerSignal\);\s*\n\s*process\.off\("SIGTERM", handleCrawlerSignal\);\s*\n\s*await Actor\.exit\(\{ exitCode: 2 \}\);\s*\n\s*process\.exit\(2\);/);

  // 2) 行为：sanitizeErrorForLog 不吞 & 后续内容
  const sanitizeCtx = vm.createContext({ apiSecret: "", cookieString: "" });
  vm.runInContext(
    `${extractFunction(crawlerJs, "sanitizeErrorForLog")}\nglobalThis.__sanitize = sanitizeErrorForLog;`,
    sanitizeCtx
  );
  const sanitized = sanitizeCtx.__sanitize("GET failed z_c0=abc123&d_c0=keepme; other=1");
  assert.match(sanitized, /z_c0=\[REDACTED\]&d_c0=keepme/, "& 之后的字段必须保留");
  assert.ok(!sanitized.includes("abc123"), "z_c0 的值必须被脱敏");
  const sanitizedSemi = sanitizeCtx.__sanitize("raw=z_c0=cookie_val_abc; d_c0=other");
  assert.ok(!sanitizedSemi.includes("cookie_val_abc"));

  // 3) 行为：runScraperBody —— hot 模式不翻楼中楼且不误标 childrenComplete=true；楼中楼 {} 传播到 cFailed
  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "runScraperBody")
  ].join("\n");

  const makeStats = () => ({
    saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
    riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
    consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0
  });

  let zhihuHandler;
  let postRootCalls = [];
  let incompleteSet = new Set();
  let childCalls = [];
  const sandbox = {
    URL,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    MAX_COMMENT_PAGES: 200,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: makeStats(),
    get commentSyncIncomplete() { return incompleteSet; },
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    resolveAnswerQuestionMeta: (q, id) => ({ sourceUrl: `https://www.zhihu.com/question/1/answer/${id}`, question: q }),
    cleanHtml: s => String(s || ""),
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ created: false, changed: false, prevCommentCount: 0 }),
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async (ctx, url, opts) => zhihuHandler(ctx, url, opts),
    postCommentsByRoot: async (contentPk, roots, opts = {}) => {
      postRootCalls.push({ contentPk, roots, opts });
      return { batches: 1, roots: roots.length, children: 0, aborted: false };
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${fnCode}\nglobalThis.__run = runScraperBody;`, ctx);

  const makeRoot = (id, childCount, inlineChildren) => ({
    id,
    content: `root ${id}`,
    author: { name: "U", avatar_url: "" },
    vote_count: 1,
    child_comment_count: childCount,
    child_comments: inlineChildren
  });

  const resetRun = mode => {
    postRootCalls = [];
    incompleteSet = new Set();
    childCalls = [];
    sandbox.stats = makeStats();
    sandbox.cfg = { commentsMyAnswers: mode, commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" };
  };

  // 3a) hot 模式：内联子评论不足 child_comment_count 时也不得翻楼中楼，且绝不能误标 complete
  resetRun("hot");
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-hot", type: "answer", comment_count: 1, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    if (url.includes("/child_comments")) {
      childCalls.push(url);
      return { json: { data: [], paging: { is_end: true } } };
    }
    return {
      json: {
        data: [makeRoot("root-hot", 5, [{ id: "ch-inline", content: "inline", author: { name: "C" }, vote_count: 0 }])],
        paging: { is_end: true }
      }
    };
  };
  await ctx.__run({});
  assert.equal(childCalls.length, 0, "hot 模式绝不得翻楼中楼分页");
  assert.equal(postRootCalls.length, 1);
  assert.equal(postRootCalls[0].opts.partial, true, "hot 模式必须 partial:true");
  assert.equal(
    postRootCalls[0].roots[0].isChildrenComplete,
    false,
    "hot 模式不得因滞后 child_comment_count 误标 childrenComplete=true"
  );

  // 3b) full 模式：楼中楼返回 {} / 空页且未 is_end 必须传播到 cFailed（下一轮强制重抓）
  resetRun("full");
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) {
      return {
        json: {
          data: [{ id: "ans-full", type: "answer", comment_count: 1, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
          paging: { is_end: true }
        }
      };
    }
    if (url.includes("/child_comments")) {
      childCalls.push(url);
      return { json: { data: [], paging: { is_end: false } } };
    }
    return { json: { data: [makeRoot("root-full", 5, [])], paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(childCalls.length, 1, "full 模式必须翻楼中楼补齐");
  assert.equal(postRootCalls.length, 1);
  assert.equal(postRootCalls[0].roots[0].isChildrenComplete, false, "楼中楼失败不得标 complete");
  assert.equal(postRootCalls[0].opts.partial, true, "楼中楼失败必须 partial:true");
  assert.equal(
    incompleteSet.has("answer:ans-full"),
    true,
    "楼中楼 {} 未 is_end 必须传播到 cFailed，让下一轮强制重抓"
  );
});

test("[AUDIT-R5H] scripts：SVG 白名单防回退、死亡 PID 锁 fail-closed、导出信号清理、状态探测与锁前登记、脱敏与 tmpPath 清理", async () => {
  const cpMod = await import("node:child_process");
  const osMod = await import("node:os");

  // ---------- 1) download-images-direct：扩展名回退必须过白名单 ----------
  const dlSrc = readScript("scripts/download-images-direct.mjs");
  const ctMatch = /const CONTENT_TYPE_BY_EXT = (\{[\s\S]*?\});/.exec(dlSrc);
  const safeMatch = /const SAFE_INLINE_IMAGE_TYPES = new Set\(\[([\s\S]*?)\]\);/.exec(dlSrc);
  assert.ok(ctMatch && safeMatch, "必须能提取 CONTENT_TYPE_BY_EXT / SAFE_INLINE_IMAGE_TYPES");
  const dlCtx = vm.createContext({});
  vm.runInContext(
    `const CONTENT_TYPE_BY_EXT = ${ctMatch[1]};
     const SAFE_INLINE_IMAGE_TYPES = new Set([${safeMatch[1]}]);
     ${extractFunction(dlSrc, "normalizeStoredImageContentType")}
     globalThis.__norm = normalizeStoredImageContentType;`,
    dlCtx
  );
  assert.equal(dlCtx.__norm("text/html", "svg"), "application/octet-stream", "回退不得绕过白名单命中 image/svg+xml");
  assert.equal(dlCtx.__norm("image/svg+xml", "svg"), "application/octet-stream", "SVG 绝不得被当作可内联类型");
  assert.equal(dlCtx.__norm("", "svg"), "application/octet-stream");
  assert.equal(dlCtx.__norm("", "png"), "image/png", "白名单内的扩展名回退仍要生效");
  assert.equal(dlCtx.__norm("image/jpg", "svg"), "image/jpeg", "image/jpg 归一化仍要生效");
  assert.equal(dlCtx.__norm("IMAGE/PNG; charset=utf-8", "svg"), "image/png");
  assert.equal(dlCtx.__norm("", "unknown"), "application/octet-stream");

  // ---------- 2) full-local-harvest：死亡 PID 的锁 fail-closed，绝不自动删锁 ----------
  const harvest = readScript("scripts/full-local-harvest.mjs");
  assert.doesNotMatch(
    harvest,
    /发现陈旧锁[\s\S]{0,200}fs\.rmSync\(LOCK_PATH/,
    "不得保留「陈旧锁自动删除 + 重试」的 TOCTOU 逻辑"
  );
  const rawDetailIdx = harvest.indexOf('let rawDetail = String(result.stderr || "")');
  assert.ok(rawDetailIdx > 0, "必须能找到 writeLocalD1State 的 stderr 脱敏链");
  const rawDetailBlock = harvest.slice(rawDetailIdx, rawDetailIdx + 700);
  assert.ok(
    rawDetailBlock.includes('.replace(/cookie:[^\\r\\n]*/gi, "cookie: [REDACTED]")'),
    "writeLocalD1State 必须补齐 cookie 脱敏"
  );
  assert.ok(
    rawDetailBlock.includes('.replace(/authorization:[^\\r\\n]*/gi, "authorization: [REDACTED]")'),
    "writeLocalD1State 必须补齐 authorization 脱敏"
  );
  assert.ok(
    rawDetailBlock.includes('.replace(/\\bz_c0=[^;&\\s"\']+/gi, "z_c0=[REDACTED]")'),
    "z_c0 脱敏必须在 & 处停止"
  );

  const lockDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "zcode-harvest-stale-"));
  const lockPath = path.join(lockDir, "full-harvest.lock");
  const lockErrors = [];
  const lockCtx = vm.createContext({
    fs,
    path,
    LOGS_DIR: lockDir,
    LOCK_PATH: lockPath,
    process: {
      pid: process.pid,
      kill: () => {
        const err = new Error("kill ESRCH");
        err.code = "ESRCH";
        throw err;
      },
      once: () => {}
    },
    console: { error: m => lockErrors.push(String(m)), warn: () => {}, log: () => {} }
  });
  vm.runInContext(
    `let lockAcquired = false; let instanceLockToken = null; let retainLockOnExit = false;
     ${extractFunction(harvest, "releaseInstanceLock")}
     ${extractFunction(harvest, "acquireInstanceLock")}
     globalThis.__acq = acquireInstanceLock;`,
    lockCtx
  );
  try {
    const staleContent = JSON.stringify({ pid: 424242, startedAt: "2026-01-01T00:00:00.000Z", token: "stale" });
    fs.writeFileSync(lockPath, staleContent, "utf8");
    assert.equal(lockCtx.__acq(), false, "死亡 PID 的锁必须拒绝启动（fail-closed）");
    assert.equal(fs.readFileSync(lockPath, "utf8"), staleContent, "绝不得自动删除或改写陈旧锁");
    assert.ok(
      lockErrors.some(m => m.includes("424242") && m.includes("2026-01-01T00:00:00.000Z") && m.includes(lockPath)),
      "必须打印旧 PID、启动时间与完整 LOCK_PATH"
    );
    assert.ok(lockErrors.some(m => m.includes("手动删除")), "必须提示确认后手动删除");
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }

  // ---------- 3) upload-to-cloudflare：--export-only 信号清理 ----------
  const upload = readScript("scripts/upload-to-cloudflare.mjs");
  assert.match(
    upload,
    /const onExportSignal = signal => \{[\s\S]{0,300}d1\.close\(\);[\s\S]{0,220}if \(r2\) r2\.close\(\);[\s\S]{0,220}cleanupExportArtifacts\(\);[\s\S]{0,160}process\.exit\(signal === "SIGINT" \? 130 : 143\);/,
    "中断时必须关库 + 清理半截产物 + 以 130/143 退出"
  );
  assert.match(upload, /process\.once\("SIGINT", onExportSigint\);\s*\n\s*process\.once\("SIGTERM", onExportSigterm\);/);
  assert.match(
    upload,
    /exportSucceeded = true;\s*\n\s*\/\/[^\n]*\n\s*process\.off\("SIGINT", onExportSigint\);\s*\n\s*process\.off\("SIGTERM", onExportSigterm\);/,
    "导出成功后必须注销信号监听"
  );
  const sigStart = upload.indexOf("const onExportSignal = signal => {");
  const sigEnd = upload.indexOf("\n  };", sigStart);
  assert.ok(sigStart > 0 && sigEnd > sigStart, "必须能提取 onExportSignal");
  const sigEvents = [];
  const sigCtx = vm.createContext({
    d1: { close: () => sigEvents.push("d1.close") },
    r2: { close: () => sigEvents.push("r2.close") },
    cleanupExportArtifacts: () => sigEvents.push("cleanup"),
    process: { exit: code => sigEvents.push(`exit:${code}`) }
  });
  vm.runInContext(`${upload.slice(sigStart, sigEnd + 5)}\nglobalThis.__onSignal = onExportSignal;`, sigCtx);
  sigCtx.__onSignal("SIGINT");
  sigCtx.__onSignal("SIGTERM");
  assert.deepEqual(sigEvents, [
    "d1.close",
    "r2.close",
    "cleanup",
    "exit:130",
    "d1.close",
    "r2.close",
    "cleanup",
    "exit:143"
  ]);

  // ---------- 4) smoke-test.sh：状态探测严格 fail-closed + acquire 前登记 LOCK_OWNED ----------
  const smoke = readScript("scripts/smoke-test.sh");
  assert.match(
    smoke,
    /STATUS_RESPONSE=\$\(curl -fsS "\$BASE_URL\/api\/auth\/zhihu-status" "\$\{auth\[@\]\}" 2>\/dev\/null\)/,
    "状态探测必须用 curl -fsS 校验 HTTP 2xx 并带鉴权头"
  );
  assert.match(smoke, /JSON\.parse\(process\.argv\[1\]\)/, "必须用 node -e 严格解析整段 JSON");
  assert.match(smoke, /if \(!v \|\| typeof v !== "object" \|\| Array\.isArray\(v\)\) process\.exit\(1\);/);
  assert.match(
    smoke,
    /if \[ "\$STATUS_KIND" = "non-db" \]; then\s*\n\s*HAS_DB_COOKIE=0\s*\n\s*fi/,
    "只有严格解析确认非 db 来源才置 0"
  );
  assert.doesNotMatch(smoke, /case "\$STATUS_BEFORE" in/, "不得再用子串匹配判定状态（截断响应会被误判）");
  const smokeLines = smoke.split("\n");
  const owner1Acquires = [];
  for (let i = 0; i < smokeLines.length - 1; i++) {
    if (/\/ingest\/sync-lock\/acquire/.test(smokeLines[i]) && /\$SMOKE_OWNER_1/.test(smokeLines[i + 1])) {
      owner1Acquires.push(i);
    }
  }
  assert.equal(owner1Acquires.length, 2, "第 12 节应有两处 owner-1 acquire");
  for (const idx of owner1Acquires) {
    assert.match(
      smokeLines.slice(Math.max(0, idx - 3), idx).join("\n"),
      /LOCK_OWNED=1/,
      `acquire 请求之前必须登记 LOCK_OWNED=1（第 ${idx + 1} 行）`
    );
  }

  if (cpMod.spawnSync("bash", ["-c", "exit 0"], { encoding: "utf8" }).status === 0) {
    const probeStart = smoke.indexOf('STATUS_BEFORE=""');
    const probeEnd = smoke.indexOf("ALLOW_COOKIE_WRITE=1", probeStart);
    assert.ok(probeStart > 0 && probeEnd > probeStart, "必须能提取状态探测分支");
    const probeDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "smoke-probe-status-"));
    try {
      const probeScript = path.join(probeDir, "probe.sh");
      fs.writeFileSync(
        probeScript,
        [
          "#!/usr/bin/env bash",
          'BASE_URL="http://127.0.0.1:8788"',
          'auth=(-H "authorization: Bearer test")',
          'curl() { if [ -n "$CURL_FAIL" ]; then return 22; fi; printf "%s" "$CURL_OUT"; return 0; }',
          smoke.slice(probeStart, probeEnd),
          'echo "HAS=$HAS_DB_COOKIE KIND=$STATUS_KIND"'
        ].join("\n"),
        "utf8"
      );
      const runProbe = (env = {}) =>
        (cpMod.spawnSync("bash", [probeScript], { encoding: "utf8", env: { ...process.env, ...env } }).stdout || "");
      assert.match(runProbe({ CURL_FAIL: "1" }), /HAS=1/, "探测失败必须 fail-closed（按有真实 cookie 处理）");
      assert.match(runProbe({ CURL_OUT: "" }), /HAS=1/, "空响应必须 fail-closed");
      assert.match(runProbe({ CURL_OUT: "totally unexpected" }), /HAS=1/, "无法识别的响应必须 fail-closed");
      // 截断响应：连接在发出非 db 标记后断开，绝不能被当成合法证据
      assert.match(runProbe({ CURL_OUT: '{"hasCookie":false' }), /HAS=1/, "截断的 hasCookie:false 必须 fail-closed");
      assert.match(runProbe({ CURL_OUT: '{"source":"env"' }), /HAS=1/, "截断的 source:env 必须 fail-closed");
      assert.match(runProbe({ CURL_OUT: "[]" }), /HAS=1/, "数组响应必须 fail-closed");
      assert.match(runProbe({ CURL_OUT: '"str"' }), /HAS=1/, "非对象响应必须 fail-closed");
      assert.match(runProbe({ CURL_OUT: '{"foo":1}' }), /HAS=1/, "无法识别的对象必须 fail-closed");
      assert.match(runProbe({ CURL_OUT: '{"source":"db"}' }), /HAS=1/);
      assert.match(runProbe({ CURL_OUT: '{"source":"env"}' }), /HAS=0/);
      assert.match(runProbe({ CURL_OUT: '{"hasCookie":false}' }), /HAS=0/);
      assert.match(runProbe({ CURL_OUT: '{"source":"none"}' }), /HAS=0/);
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  }

  // ---------- 5) local-sync：& 脱敏 + INPUT.json 写前删旧、写后 chmod ----------
  assert.match(
    localSyncSrc,
    /\.replace\(\/\\bz_c0=\[\^;&\\s"'\]\+\/gi, "z_c0=\[REDACTED\]"\)/,
    "z_c0 脱敏必须在 & 处停止"
  );
  assert.match(
    localSyncSrc,
    /try \{ fs\.rmSync\(INPUT_JSON_PATH, \{ force: true \}\); \} catch \{ \/\* ignore \*\/ \}\s*\n\s*fs\.writeFileSync\(\s*\n\s*INPUT_JSON_PATH,/,
    "写入前必须先删除旧文件（mode 只在新建时生效）"
  );
  assert.match(
    localSyncSrc,
    /\{ encoding: "utf8", mode: 0o600 \}\s*\n\s*\);\s*\n\s*\/\/[^\n]*\n\s*try \{ fs\.chmodSync\(INPUT_JSON_PATH, 0o600\); \} catch \{ \/\* ignore \*\/ \}/,
    "写入后必须显式 chmod 0o600"
  );

  // ---------- 6) saveProgress：pid 临时名 + 5 次重试 + win32 降级（留 .bak）+ 全出口清理 tmpPath ----------
  const makeSaveHarness = (src, label) => {
    const dir = fs.mkdtempSync(path.join(osMod.tmpdir(), `zcode-save-${label}-`));
    const progressPath = path.join(dir, "progress.json");
    const bakPath = `${progressPath}.bak`;
    const tmpName = `progress.json.tmp.${process.pid}`;
    const code = [
      extractFunction(src, "sleepSync"),
      extractFunction(src, "saveProgress"),
      "globalThis.__save = saveProgress;"
    ].join("\n");
    const run = ({ renameImpl, copyImpl, platform }) => {
      const ctx = vm.createContext({
        fs: {
          mkdirSync: fs.mkdirSync.bind(fs),
          writeFileSync: fs.writeFileSync.bind(fs),
          existsSync: fs.existsSync.bind(fs),
          renameSync: renameImpl,
          copyFileSync: copyImpl ?? fs.copyFileSync.bind(fs),
          readFileSync: fs.readFileSync.bind(fs),
          rmSync: fs.rmSync.bind(fs)
        },
        path,
        PROGRESS_PATH: progressPath,
        process: { pid: process.pid, platform }
      });
      vm.runInContext(code, ctx);
      let thrown = null;
      try {
        ctx.__save({ ok: true });
      } catch (e) {
        thrown = e;
      }
      return {
        thrown,
        files: fs.readdirSync(dir),
        progressExists: fs.existsSync(progressPath),
        bakExists: fs.existsSync(bakPath)
      };
    };
    return { dir, progressPath, tmpName, run };
  };

  const alwaysThrow = code => () => {
    const err = new Error(`simulated ${code}`);
    err.code = code;
    throw err;
  };

  // 6a) run-comment-repair
  const rcSrc = readScript("scripts/run-comment-repair.mjs");
  assert.match(rcSrc, /const tmpPath = `\$\{PROGRESS_PATH\}\.tmp\.\$\{process\.pid\}`;/, "临时名必须带 pid");
  assert.match(
    rcSrc,
    /if \(typeof SharedArrayBuffer !== "undefined" && typeof Atomics\?\.wait === "function"\) \{\s*\n\s*Atomics\.wait\(new Int32Array\(new SharedArrayBuffer\(4\)\), 0, 0, ms\);\s*\n\s*return;/,
    "sleepSync 必须优先用 Atomics.wait 非忙等阻塞"
  );
  assert.match(rcSrc, /if \(!\(ms > 0\)\) return;/, "ms <= 0 必须直接返回");
  const noTmpLeft = files => files.some(f => f.includes(".tmp.")) === false;
  const rcHarness = makeSaveHarness(rcSrc, "rc");
  try {
    const ok = rcHarness.run({ renameImpl: fs.renameSync.bind(fs), platform: "linux" });
    assert.equal(ok.thrown, null);
    assert.equal(ok.progressExists, true, "正常路径必须原子写入");
    assert.ok(noTmpLeft(ok.files), "正常路径不得残留临时文件");
    assert.equal(ok.bakExists, false, "原子 rename 路径不需要留 .bak");

    const win32Fallback = rcHarness.run({
      renameImpl: alwaysThrow("EPERM"),
      platform: "win32"
    });
    assert.equal(win32Fallback.thrown, null, "win32 EPERM 必须降级拷贝覆盖");
    assert.equal(win32Fallback.progressExists, true, "降级后断点不能丢");
    assert.equal(win32Fallback.bakExists, true, "copyFileSync 覆写前必须留存上一份完整检查点 .bak");
    assert.ok(noTmpLeft(win32Fallback.files), "降级路径必须清理临时文件");

    const linuxFail = rcHarness.run({
      renameImpl: alwaysThrow("EACCES"),
      platform: "linux"
    });
    assert.ok(linuxFail.thrown, "非 win32 必须抛错");
    assert.ok(noTmpLeft(linuxFail.files), "最终失败出口必须清理临时文件");

    const copyAlsoFails = rcHarness.run({
      renameImpl: alwaysThrow("EBUSY"),
      copyImpl: alwaysThrow("EPERM"),
      platform: "win32"
    });
    assert.ok(copyAlsoFails.thrown, "copyFileSync 也失败时必须抛错");
    assert.ok(noTmpLeft(copyAlsoFails.files), "copy 失败时同样必须清理临时文件");
  } finally {
    fs.rmSync(rcHarness.dir, { recursive: true, force: true });
  }

  // 6b) repair-upvotes-and-gaps：最终失败出口同样清理 tmpPath
  const gapSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");
  assert.match(gapSrc, /fs\.renameSync\(tmpPath, PROGRESS_PATH\)/, "必须保留原子 rename 语句");
  assert.match(
    gapSrc,
    /if \(typeof SharedArrayBuffer !== "undefined" && typeof Atomics\?\.wait === "function"\) \{\s*\n\s*Atomics\.wait\(new Int32Array\(new SharedArrayBuffer\(4\)\), 0, 0, ms\);/,
    "sleepSync 必须优先用 Atomics.wait 非忙等阻塞"
  );
  const gapHarness = makeSaveHarness(gapSrc, "gap");
  try {
    const copyFails = gapHarness.run({
      renameImpl: alwaysThrow("EPERM"),
      copyImpl: alwaysThrow("EPERM"),
      platform: "win32"
    });
    assert.ok(copyFails.thrown, "copyFileSync 抛错必须继续抛出");
    assert.ok(noTmpLeft(copyFails.files), "copyFileSync 抛错时必须清理 tmpPath");

    const finalThrow = gapHarness.run({
      renameImpl: alwaysThrow("EACCES"),
      platform: "linux"
    });
    assert.ok(finalThrow.thrown, "throw lastErr 之前必须先清理");
    assert.ok(noTmpLeft(finalThrow.files), "throw lastErr 前必须清理 tmpPath");
  } finally {
    fs.rmSync(gapHarness.dir, { recursive: true, force: true });
  }

  // 6c) loadProgress：主文件损坏时必须从 .bak 恢复断点（强杀/断电不丢已完成进度）
  const loadDir = fs.mkdtempSync(path.join(osMod.tmpdir(), "zcode-load-"));
  try {
    const progressPath = path.join(loadDir, "progress.json");
    const bakPath = `${progressPath}.bak`;
    const warns = [];
    const runLoad = (src, extraDecls = []) => {
      const ctx = vm.createContext({
        fs,
        path,
        PROGRESS_PATH: progressPath,
        opts: { resetProgress: false },
        console: { warn: m => warns.push(String(m)) }
      });
      vm.runInContext(
        [...extraDecls, extractFunction(src, "loadProgress"), "globalThis.__load = loadProgress;"].join("\n"),
        ctx
      );
      return ctx.__load();
    };

    // run-comment-repair：主文件被截断 → 恢复 .bak
    fs.writeFileSync(progressPath, '{"completedPks":["answer:1"', "utf8");
    fs.writeFileSync(
      bakPath,
      JSON.stringify({
        updatedAt: "2026-01-01T00:00:00.000Z",
        completedPks: ["answer:1", "answer:2"],
        skippedClosedPks: [],
        skippedPks: [],
        stats: { batchesRun: 3, cooldowns: 1 }
      }),
      "utf8"
    );
    const rcLoaded = runLoad(rcSrc, [
      extractFunction(rcSrc, "normalizeProgress"),
      extractFunction(rcSrc, "emptyProgress")
    ]);
    // 跨 vm realm 的数组原型不同，必须先复制到宿主 realm 再 deepEqual
    assert.deepEqual(Array.from(rcLoaded.completedPks), ["answer:1", "answer:2"], "必须从 .bak 恢复已完成断点");
    assert.equal(rcLoaded.stats.batchesRun, 3);
    assert.ok(warns.some(m => m.includes(".bak")), "必须打印恢复日志");

    // repair-upvotes-and-gaps：同样回退 .bak
    fs.writeFileSync(progressPath, "not json at all", "utf8");
    fs.writeFileSync(bakPath, JSON.stringify({ checkedTruncatedPks: ["answer:9"], repairedHtmlPks: [] }), "utf8");
    const gapLoaded = runLoad(gapSrc);
    assert.deepEqual(Array.from(gapLoaded.checkedTruncatedPks), ["answer:9"], "gap 脚本同样必须从 .bak 恢复");

    // 两份都损坏：仍返回空进度（不抛错）
    fs.writeFileSync(bakPath, "also broken", "utf8");
    const gapEmpty = runLoad(gapSrc);
    assert.deepEqual(Array.from(gapEmpty.checkedTruncatedPks), []);
  } finally {
    fs.rmSync(loadDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// [AUDIT-R6] 第八轮：降级页不得被采信 / 1~9 根不得猜测收敛 / post 未捕获拒绝 / cleanHtml
// ---------------------------------------------------------------------------
test("[AUDIT-R6-1] crawler fetchStoredCommentState / shouldSyncCommentsDeep：degraded 页不得被 has_incomplete_roots:false 清零，也不得用于收敛判断", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const fnBlock = [
    extractFunction(crawlerJs, "shouldSyncComments"),
    extractFunction(crawlerJs, "isStoredRootCommentRow"),
    "async " + extractFunction(crawlerJs, "fetchStoredCommentState"),
    "async " + extractFunction(crawlerJs, "shouldSyncCommentsDeep")
  ].join("\n");

  let returnedJson = { data: [] };
  const ctx = vm.createContext({
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    commentSyncIncomplete: new Set(),
    fetch: async () => ({ ok: true, json: async () => returnedJson })
  });
  vm.runInContext(`${fnBlock}\nglobalThis.__state = fetchStoredCommentState;\nglobalThis.__deep = shouldSyncCommentsDeep;`, ctx);

  // 1) 降级页 + 显式 false：不得清零本页已发现的待重试根，且必须立即补抓
  returnedJson = {
    data: [{ child_count: 1, is_complete: 0, needs_thread_retry: 1 }],
    has_incomplete_roots: false,
    degraded: true
  };
  const degradedRetry = await ctx.__state("answer:r6-degraded-retry");
  assert.equal(degradedRetry.incompleteRoots, 1, "降级页不得采信 has_incomplete_roots:false 清零本页未完成计数");
  assert.equal(degradedRetry.degraded, true, "必须透出 degraded");
  assert.equal(degradedRetry.allRootsThreadSynced, false, "降级页绝不能宣称全部线程已同步");
  assert.equal(await ctx.__deep("answer:r6-degraded-retry", 2, 2, "full"), true, "降级页仍有待重试根时必须立即补抓");

  // 2) 降级页 + 本页无未完成根：直接 false，不得拿残缺页做收敛判断
  returnedJson = {
    data: [{ child_count: 0, is_complete: 1, thread_synced_at: "2024-01-01T00:00:00.000Z" }],
    degraded: true
  };
  const degradedClean = await ctx.__state("answer:r6-degraded-clean");
  assert.equal(degradedClean.incompleteRoots, 0);
  assert.equal(degradedClean.degraded, true);
  assert.equal(await ctx.__deep("answer:r6-degraded-clean", 5, 5, "full"), false);

  // 3) 降级页 + 显式 true：跨库权威信号仍保证 >=1 并补抓
  returnedJson = {
    data: [{ child_count: 0, is_complete: 1 }],
    has_incomplete_roots: true,
    degraded: true
  };
  const degradedTrue = await ctx.__state("answer:r6-degraded-true");
  assert.equal(degradedTrue.incompleteRoots, 1);
  assert.equal(await ctx.__deep("answer:r6-degraded-true", 5, 5, "full"), true);

  // 4) 非降级页行为不变：显式 false 仍权威清零
  returnedJson = {
    data: [{ child_count: 1, is_complete: 0, needs_thread_retry: 1 }],
    has_incomplete_roots: false
  };
  const healthy = await ctx.__state("answer:r6-healthy");
  assert.equal(healthy.incompleteRoots, 0, "非降级页仍须采信服务端显式 false");
  assert.equal(healthy.degraded, false);

  // 5) 源码契约
  assert.match(
    crawlerSrc,
    /const isDegraded = Boolean\(\s*json && typeof json === "object" && \(json as \{ degraded\?: unknown \}\)\.degraded === true\s*\);/
  );
  assert.match(crawlerSrc, /else if \(!isDegraded\) finalIncompleteRoots = 0;/);
  assert.match(crawlerSrc, /!isDegraded && liveRoots > 0 && syncedRoots === liveRoots && finalIncompleteRoots === 0/);
  assert.match(crawlerSrc, /if \(state\.degraded\) return false;/);
});

test("[AUDIT-R6-2] crawler shouldSyncCommentsDeep：存量 1~9 根已完成线程不得被 roots<10 猜测短路永久跳过", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const fnBlock = [
    extractFunction(crawlerJs, "shouldSyncComments"),
    extractFunction(crawlerJs, "isStoredRootCommentRow"),
    "async " + extractFunction(crawlerJs, "fetchStoredCommentState"),
    "async " + extractFunction(crawlerJs, "shouldSyncCommentsDeep")
  ].join("\n");

  let returnedJson = { data: [] };
  const ctx = vm.createContext({
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    commentSyncIncomplete: new Set(),
    fetch: async () => ({ ok: true, json: async () => returnedJson })
  });
  vm.runInContext(`${fnBlock}\nglobalThis.__state = fetchStoredCommentState;\nglobalThis.__deep = shouldSyncCommentsDeep;`, ctx);

  // 1) 3 根全部线程已同步，但入库总数远低于站点预期：必须重抓（否则永久静默漏采）
  returnedJson = {
    data: Array.from({ length: 3 }, () => ({
      child_count: 2,
      is_complete: 1,
      thread_synced_at: "2024-01-01T00:00:00.000Z",
      needs_thread_retry: 0
    }))
  };
  const smallState = await ctx.__state("answer:r6-small");
  assert.equal(smallState.roots, 3);
  assert.equal(smallState.storedComments, 9);
  assert.equal(smallState.incompleteRoots, 0);
  assert.equal(smallState.allRootsThreadSynced, true, "前置条件：3 根全部线程已同步");
  assert.equal(
    await ctx.__deep("answer:r6-small", 30, 30, "full"),
    true,
    "存量 1~9 根已完成线程时不得被 roots<10 猜测短路永久跳过（涨评后抓评失败 / partial 刷库都会漏采剩余评论）"
  );

  // 2) 对照：已读满 50 根且入库总数达标时仍不重抓（不得引入新的全量重抓）
  returnedJson = {
    data: Array.from({ length: 50 }, () => ({
      child_count: 0,
      is_complete: 1,
      thread_synced_at: "2024-01-01T00:00:00.000Z"
    }))
  };
  assert.equal(await ctx.__deep("answer:r6-full", 50, 50, "full"), false);

  // 3) 源码：猜测式短路必须彻底移除
  assert.doesNotMatch(crawlerSrc, /state\.roots < 10 && state\.allRootsThreadSynced/);
  assert.doesNotMatch(crawlerSrc, /roots > 0 && state\.roots < 10/);
});

test("[AUDIT-R6-3] crawler post()：响应体读取前信号已中止时不产生 unhandledRejection，记录不确定写入并保留 131 保锁退出", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const fnCode = [
    extractFunction(crawlerJs, "sanitizeErrorForLog"),
    "async " + extractFunction(crawlerJs, "post")
  ].join("\n");

  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  let jsonCalls = 0;
  let textCalls = 0;
  let cancelCalls = 0;
  let arm = () => {};
  const response = {
    ok: true,
    status: 200,
    body: {
      cancel: () => {
        cancelCalls++;
        return Promise.resolve();
      }
    },
    json: () => {
      jsonCalls++;
      return Promise.reject(new Error("body stream aborted"));
    },
    text: () => {
      textCalls++;
      return Promise.reject(new Error("body stream aborted"));
    }
  };

  const ctx = vm.createContext({
    AbortController,
    AbortSignal,
    Promise,
    Set,
    Array,
    Math,
    Number,
    String,
    Error,
    JSON,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    apiUrl: "https://worker.example",
    apiSecret: "sec",
    syncOwnerId: "owner-r6",
    UNLIMITED_LOCAL_WRITES: true,
    MAX_DAILY_ESTIMATED_WRITES: 100000,
    stats: { saved: 0, failed: 0, consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0 },
    fetch: async () => {
      // fetch 已返回，但在读取响应体之前中止信号已到达
      arm();
      return response;
    }
  });
  vm.runInContext(
    `let abortRequested = false;
     const ingestAbortController = new AbortController();
     const inFlightIngestWrites = new Set();
     let syncLockSkippedOnAbort = false;
     let lastUncertainIngestWriteAt = 0;
     const markUncertainIngestWrite = () => {
       lastUncertainIngestWriteAt = Date.now();
       if (abortRequested) syncLockSkippedOnAbort = true;
     };
     ${fnCode}
     globalThis.__arm = () => { abortRequested = true; ingestAbortController.abort(); };
     globalThis.__post = post;
     globalThis.__getUncertain = () => lastUncertainIngestWriteAt;
     globalThis.__getSkipped = () => syncLockSkippedOnAbort;`,
    ctx
  );
  arm = ctx.__arm;

  try {
    await assert.rejects(() => ctx.__post("/ingest/content", { pk: "answer:1" }), /aborted|Request aborted/);
    assert.equal(jsonCalls, 0, "信号已中止时不得启动 res.json()（延迟工厂），否则已锁定的 res.body 无法取消");
    assert.equal(textCalls, 0, "非 2xx 分支同样不得提前启动 res.text()");
    assert.equal(cancelCalls, 1, "此时 res.body 尚未被锁定，cancel 必须真正生效");
    assert.ok(ctx.__getUncertain() > 0, "已发出的写入必须记录不确定写入时间");
    assert.equal(ctx.__getSkipped(), true, "中止期间的不确定写入必须保留云锁（退出码 131 协议）");
    // 让出事件循环，确认没有任何未捕获拒绝（否则进程以 1 退出并绕过保锁协议）
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], "不得产生 UnhandledPromiseRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // 源码：两处调用点必须都是延迟工厂，且任何路径都不得留下未捕获拒绝
  assert.match(
    crawlerSrc,
    /const readWithSignal = async <T>\(read: \(\) => Promise<T>, cancelBody\?: \(\) => Promise<void>\): Promise<T> => \{/
  );
  assert.match(crawlerSrc, /void promise\.catch\(\(\) => \{\}\);/);
  assert.match(crawlerSrc, /readWithSignal\(\(\) => res\.text\(\), cancelResBody\)/);
  assert.match(crawlerSrc, /readWithSignal\(\(\) => res\.json\(\), cancelResBody\)/);
  assert.doesNotMatch(crawlerSrc, /readWithSignal\(res\.(text|json)\(\)/);
  assert.match(crawlerSrc, /process\.exit\(syncLockSkippedOnAbort \? 131 : 130\);/);
});

test("[AUDIT-R6-4] crawler cleanHtml：异种引号 / $& 替换序列 / 自闭合 /> / data-pid 配对引号", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const ctx = vm.createContext({});
  vm.runInContext(`${extractFunction(crawlerJs, "cleanHtml")}\nglobalThis.__cleanHtml = cleanHtml;`, ctx);

  // 1) 双引号属性值内含单引号：URL 不得被截断
  const mixed = ctx.__cleanHtml(`<img data-original="https://pic.zhimg.com/a'b.jpg" src="">`);
  assert.match(mixed, /src="https:\/\/pic\.zhimg\.com\/a'b\.jpg"/, "异种引号不得截断 URL");

  // 2) 单引号属性值内含双引号：必须转义成 &quot;，绝不能提前闭合 src 属性造成属性逃逸
  const mixed2 = ctx.__cleanHtml(`<img data-actualsrc='https://pic.zhimg.com/a"b.jpg'>`);
  assert.match(mixed2, /src="https:\/\/pic\.zhimg\.com\/a&quot;b\.jpg"/, "属性值内的 \" 必须转义为 &quot;");
  assert.doesNotMatch(mixed2, /src="[^"]*"[^>]*\sonerror=/i, "不得出现属性逃逸");

  // 3) src 含 $& / $$：不得被当成替换序列展开；裸 & 必须转义成 &amp;
  const dollar = ctx.__cleanHtml(
    `<img data-original="https://pic.zhimg.com/x$&y$$z.jpg" src="https://old.example/x.jpg">`
  );
  assert.match(dollar, /src="https:\/\/pic\.zhimg\.com\/x\$&amp;y\$\$z\.jpg"/, "$& / $$ 不得展开成匹配串，裸 & 必须转义");
  assert.doesNotMatch(dollar, /src="https:\/\/old\.example/);

  // 4) 无 src 的自闭合标签：补写的属性必须落在 "/>" 之前
  const selfClosing = ctx.__cleanHtml(`<img data-actualsrc="https://pic.zhimg.com/c.jpg" />`);
  assert.match(selfClosing, /src="https:\/\/pic\.zhimg\.com\/c\.jpg"/);
  assert.ok(selfClosing.trimEnd().endsWith("/>"), "自闭合尾部 /> 必须保留在标签最末");
  assert.doesNotMatch(selfClosing, /\/ src=/, "不得产出破损的 / src=...");

  // 5) 属性值以 "/" 结尾且引号未闭合时不得误判自闭合
  const notSelfClosing = ctx.__cleanHtml(
    `<img data-actualsrc="https://pic.zhimg.com/d.jpg" data-x="a/">`
  );
  assert.match(notSelfClosing, /data-x="a\/" src="https:\/\/pic\.zhimg\.com\/d\.jpg">/);

  // 6) data-pid 同样必须配对引号
  const pid = ctx.__cleanHtml(`<img data-pid="a'b" src="https://pic.zhimg.com/e.jpg">`);
  assert.doesNotMatch(pid, /data-pid/);

  // 7) 既有行为回归：单引号 + 大小写不敏感
  assert.equal(
    ctx.__cleanHtml(`<IMG DATA-ORIGINAL='https://pic1.zhimg.com/a.jpg' src='' data-pid='123'>`),
    `<img DATA-ORIGINAL='https://pic1.zhimg.com/a.jpg' src="https://pic1.zhimg.com/a.jpg">`
  );

  // 8) 源码契约
  assert.ok(
    crawlerSrc.includes("const DATA_SRC_RE = /data-(?:original|actualsrc)=(?:\"([^\"]+)\"|'([^']+)')/i;"),
    "真实地址匹配必须使用配对引号"
  );
  assert.ok(
    crawlerSrc.includes('attrs.replace(SRC_ATTR_RE, () => ` src="${src}"`)'),
    "替换值必须用函数返回，避免 $ 替换序列展开"
  );
  assert.ok(
    crawlerSrc.includes(String.raw`cleaned = cleaned.replace(/\sdata-pid=(?:"[^"]*"|'[^']*')/gi, "");`),
    "data-pid 清除同样必须配对引号"
  );
});

test("[AUDIT-R6-5] crawler 关注答主：超额 AI 候选入队前按本地风险阈值过滤，溢出日志如实描述兜底行为", async () => {
  const { crawlerSrc } = await compileCrawlerForTest();

  assert.equal(
    (crawlerSrc.match(/AiCandidates\.length >= MAX_AI_CANDIDATES_PER_USER &&\s*evalRes\.riskScore < followingRiskThreshold\(\)/g) || []).length,
    2,
    "回答与文章两条链路都必须在入队前按本地风险阈值过滤超额候选"
  );
  assert.doesNotMatch(crawlerSrc, /本轮按规则跳过/, "溢出日志不得再声称「按规则跳过」");
  assert.equal(
    (crawlerSrc.match(/超额部分转本地风险规则兜底/g) || []).length,
    2,
    "两处溢出日志都必须如实描述「超额候选转本地风险规则兜底」"
  );
  // evaluateFollowingCandidatesWithAI 的兜底口径保持不变
  assert.match(crawlerSrc, /const overflowKept = fallbackByRisk\(overflow\);/);
  assert.match(crawlerSrc, /const kept = list\.filter\(c => c\.riskScore >= threshold\);/);
});

test("[AUDIT-R6-6] crawler runScraperBody：partial（游标链断裂 / 楼中楼页数上限）必须登记 commentSyncIncomplete", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const fnCode = [
    extractFunction(crawlerJs, "resolveZhihuApiUrl"),
    extractFunction(crawlerJs, "explicitCommentCount"),
    extractFunction(crawlerJs, "pickCommentImageUrl"),
    extractFunction(crawlerJs, "normalizeCommentImage"),
    extractFunction(crawlerJs, "toChildComment"),
    extractFunction(crawlerJs, "toRootCommentGroup"),
    "async " + extractFunction(crawlerJs, "runScraperBody")
  ].join("\n");

  let zhihuHandler;
  let postRootCalls = [];
  let incompleteSet = new Set();
  const makeStats = () => ({
    saved: 0, failed: 0, authRejected: 0, riskEmpty: 0, zhihuRejected: 0,
    riskFailStreak: 0, riskExhausted: false, riskPaused: false, riskPauseMs: 0,
    consecutiveFailures: 0, circuitBroken: false, estimatedWrites: 0
  });
  const sandbox = {
    URL,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    MAX_COMMENT_PAGES: 200,
    ZHIHU_USERNAME: "tester",
    isFast: false,
    cfg: { commentsMyAnswers: "full", commentsCollections: "full", commentsUpvotes: "full", commentsFollowing: "full" },
    stats: makeStats(),
    get commentSyncIncomplete() { return incompleteSet; },
    jitterSleep: async () => {},
    createStealthContext: async () => ({ addCookies: async () => {} }),
    getCookiesArray: () => [],
    fetchAnswerTrueStats: async () => null,
    resolveAnswerQuestionMeta: (q, id) => ({ sourceUrl: `https://www.zhihu.com/question/1/answer/${id}`, question: q }),
    cleanHtml: s => String(s || ""),
    toIsoOrNull: () => "2026-01-01T00:00:00.000Z",
    sendContent: async () => ({ created: false, changed: false, prevCommentCount: 0 }),
    shouldSyncCommentsDeep: async () => true,
    sanitizeErrorForLog: e => String(e?.message || e),
    zhihuJson: async (ctx, url, opts) => zhihuHandler(ctx, url, opts),
    postCommentsByRoot: async (contentPk, roots, opts = {}) => {
      postRootCalls.push({ contentPk, count: roots.length, opts });
      return { batches: 1, roots: roots.length, children: 0, aborted: false };
    }
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${fnCode}\nglobalThis.__run = runScraperBody;`, ctx);

  const makeRoot = (id, childCount, inlineChildren) => ({
    id,
    content: `root ${id}`,
    author: { name: "U", avatar_url: "" },
    vote_count: 1,
    child_comment_count: childCount,
    child_comments: inlineChildren
  });
  const answersPage = answerId => ({
    json: {
      data: [{ id: answerId, type: "answer", comment_count: 40, content: "<p>body</p>", question: { id: 1, title: "Q" } }],
      paging: { is_end: true }
    }
  });

  // 1) 根评论游标链断裂（is_end=false 且无 paging.next）：仅置 cIncomplete 也必须登记补抓
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  sandbox.MAX_COMMENT_PAGES = 200;
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) return answersPage("ans-cursor-break");
    return { json: { data: [makeRoot("cur-1", 0, []), makeRoot("cur-2", 0, [])], paging: { is_end: false } } };
  };
  await ctx.__run({});
  assert.equal(postRootCalls.every(c => c.opts?.partial === true), true, "游标链断裂必须 partial:true");
  assert.equal(
    incompleteSet.has("answer:ans-cursor-break"),
    true,
    "游标链断裂的 partial 批次必须登记 commentSyncIncomplete（否则残缺根列表被当成已同步）"
  );

  // 2) score 回退 + 楼中楼撞页数上限：不得被 score 快路径洗白成「已收敛」
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  sandbox.MAX_COMMENT_PAGES = 1;
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) return answersPage("ans-child-limit");
    if (url.includes("order_by=ts")) return { json: { data: [], paging: { is_end: false } } };
    if (url.includes("/child_comments")) {
      return {
        json: {
          data: [{ id: "ch-1", content: "c", author: { name: "C" }, vote_count: 0 }],
          paging: { is_end: false }
        }
      };
    }
    return { json: { data: [makeRoot("cl-1", 5, [])], paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(
    incompleteSet.has("answer:ans-child-limit"),
    true,
    "楼中楼撞页数上限时 score 回退快路径不得删除补抓标记"
  );

  // 3) 对照：score 回退完整翻到 is_end 且无楼中楼页数截断 → 不登记（避免补采死循环）
  postRootCalls = [];
  incompleteSet = new Set();
  sandbox.stats = makeStats();
  sandbox.MAX_COMMENT_PAGES = 200;
  zhihuHandler = async (_c, url) => {
    if (url.includes("/members/tester/answers")) return answersPage("ans-score-ok");
    if (url.includes("order_by=ts")) return { json: { data: [], paging: { is_end: false } } };
    return { json: { data: [makeRoot("ok-1", 0, [])], paging: { is_end: true } } };
  };
  await ctx.__run({});
  assert.equal(
    incompleteSet.has("answer:ans-score-ok"),
    false,
    "完整 score 回退无失败无截断时不得登记 commentSyncIncomplete"
  );

  // 4) 源码：childPageLimited 必须存在且参与收尾判定
  assert.match(crawlerSrc, /let childPageLimited = false;/);
  assert.match(crawlerSrc, /childPageLimited = true;/);
  assert.match(
    crawlerSrc,
    /\} else if \(cfg\.commentsMyAnswers === "full" && cIncomplete\) \{\s*\n\s*if \(fellBackToScore && cIsEnd && !childPageLimited\) \{/
  );
});

// ---------------------------------------------------------------------------
// [AUDIT-R7] 第九轮：属性转义 / 二次信号 / 本地锁保留 / export-only fail-closed
// ---------------------------------------------------------------------------
test("[AUDIT-R7-1] local-sync：二次信号不重复清理；子进程未确认退出或代理父进程被强杀时保留本地锁", async () => {
  const localSync = readScript("scripts/local-sync.mjs");
  const sigStart = localSync.indexOf("  let activeChild = null;");
  const sigEnd = localSync.indexOf('  process.on("SIGINT", handleSignal);', sigStart);
  assert.ok(sigStart >= 0 && sigEnd > sigStart, "应能定位 local-sync handleSignal 代码段");
  const sigSnippet = localSync.slice(sigStart, sigEnd);

  const runScenario = async ({ proxyParent, closeOnSend, closeOnKill }) => {
    const listeners = new Map();
    const child = {
      connected: true,
      exitCode: null,
      signalCode: null,
      once(ev, fn) { listeners.set(ev, fn); },
      off(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
      send() {
        if (!closeOnSend) return;
        setTimeout(() => {
          child.exitCode = 0;
          listeners.get("close")?.(0, null);
        }, 1);
      },
      kill(sig) {
        if (!closeOnKill || sig !== "SIGKILL") return;
        setTimeout(() => {
          child.signalCode = "SIGKILL";
          listeners.get("close")?.(null, "SIGKILL");
        }, 1);
      }
    };
    let releaseLocalLockCalls = 0;
    let rmCalls = 0;
    let exitCode = null;
    const ctx = vm.createContext({
      setTimeout,
      clearTimeout,
      CRAWLER_STOP_TIMEOUT_MS: 20,
      PROXY_SHUTDOWN_TIMEOUT_MS: 20,
      FORCE_KILL_CLOSE_WAIT_MS: 10,
      CRAWLER_LOCK_RETAINED_EXIT_CODE: 131,
      LOCAL_LOCK_RETAINED_EXIT_CODE: 132,
      retainCloudLockOnExit: false,
      retainLocalLockOnExit: false,
      INPUT_JSON_PATH: "fake-input.json",
      ownsLocalLock: true,
      console: { log() {}, warn() {}, error() {} },
      fs: { rmSync() { rmCalls++; } },
      releaseLocalLock: () => { releaseLocalLockCalls++; },
      disconnectIpcSafely: () => {},
      emergencyReleaseCloudLock: proxyParent ? null : async () => {},
      process: { platform: "linux", exit: code => { exitCode = code; } }
    });
    vm.runInContext(
      `${sigSnippet}
       activeChild = globalThis.__child;
       activeChildKind = "crawler";
       globalThis.__trigger = handleSignal;
       globalThis.__getRetainLocal = () => retainLocalLockOnExit;`,
      Object.assign(ctx, { __child: child })
    );
    await ctx.__trigger("SIGTERM");
    return { releaseLocalLockCalls, rmCalls, exitCode, retained: ctx.__getRetainLocal() };
  };

  // A) 直接子进程：强杀后仍未确认退出（无 close）→ 必须保留本地锁
  const unconfirmed = await runScenario({ proxyParent: false, closeOnSend: false, closeOnKill: false });
  assert.equal(unconfirmed.retained, true, "子进程未确认退出时必须保留本地单实例锁");
  assert.equal(unconfirmed.releaseLocalLockCalls, 0, "未确认退出时绝不得删除本地锁");
  assert.equal(unconfirmed.exitCode, 132, "未确认退出必须以 LOCAL_LOCK_RETAINED_EXIT_CODE 退出");

  // B) 代理父进程被强杀（即使收到 close）：孙进程可能仍在写库 → 同样保留本地锁
  const proxyKilled = await runScenario({ proxyParent: true, closeOnSend: false, closeOnKill: true });
  assert.equal(proxyKilled.retained, true, "代理父进程被强杀时必须保留本地锁");
  assert.equal(proxyKilled.releaseLocalLockCalls, 0);
  assert.equal(proxyKilled.exitCode, 132, "代理父进程被强杀必须以 132 退出");

  // C) 直接子进程优雅退出（IPC 软停 + close）：正常释放本地锁
  const graceful = await runScenario({ proxyParent: false, closeOnSend: true, closeOnKill: false });
  assert.equal(graceful.retained, false, "确认退出后必须正常释放本地锁");
  assert.equal(graceful.releaseLocalLockCalls, 1);

  // D) 二次信号：handleSignal 幂等，清理只做一次（process.on 不得让 Node 默认强杀本进程）
  const listeners = new Map();
  const child = {
    connected: true,
    exitCode: null,
    signalCode: null,
    once(ev, fn) { listeners.set(ev, fn); },
    off(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
    send() {
      setTimeout(() => {
        child.exitCode = 0;
        listeners.get("close")?.(0, null);
      }, 1);
    },
    kill() {}
  };
  let rmCalls = 0;
  let exitCalls = 0;
  const ctx = vm.createContext({
    setTimeout,
    clearTimeout,
    CRAWLER_STOP_TIMEOUT_MS: 20,
    PROXY_SHUTDOWN_TIMEOUT_MS: 20,
    FORCE_KILL_CLOSE_WAIT_MS: 10,
    CRAWLER_LOCK_RETAINED_EXIT_CODE: 131,
    LOCAL_LOCK_RETAINED_EXIT_CODE: 132,
    retainCloudLockOnExit: false,
    retainLocalLockOnExit: false,
    INPUT_JSON_PATH: "fake-input.json",
    ownsLocalLock: true,
    console: { log() {}, warn() {}, error() {} },
    fs: { rmSync() { rmCalls++; } },
    releaseLocalLock: () => {},
    disconnectIpcSafely: () => {},
    emergencyReleaseCloudLock: async () => {},
    process: { platform: "linux", exit: () => { exitCalls++; } }
  });
  vm.runInContext(
    `${sigSnippet}
     activeChild = globalThis.__child;
     activeChildKind = "crawler";
     globalThis.__trigger = handleSignal;`,
    Object.assign(ctx, { __child: child })
  );
  await ctx.__trigger("SIGINT");
  await ctx.__trigger("SIGINT");
  assert.equal(rmCalls, 1, "二次信号不得重复清理 INPUT.json");
  assert.equal(exitCalls, 1, "二次信号不得重复退出");

  // E) 源码契约
  assert.match(localSync, /process\.on\("SIGINT", handleSignal\);/);
  assert.match(localSync, /process\.on\("SIGTERM", handleSignal\);/);
  assert.doesNotMatch(localSync, /process\.once\("SIGINT", handleSignal\);/);
  assert.match(
    localSync,
    /if \(!childOutcome\?\.exited \|\| \(isProxyParent && childOutcome\?\.killedByForce\)\) \{\s*\n\s*retainLocalLockOnExit = true;/
  );
  assert.match(localSync, /if \(lockState\.owned && !retainLocalLockOnExit\) releaseLocalLock\(\);/);
  assert.match(harvestSrc, /process\.on\(sig, \(\) => \{/);
});

test("[AUDIT-R7-2] crawler cleanHtml：src 属性安全转义且不双重转义 &amp;，与 Worker toFetchableUrl 联调还原正确", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const ctx = vm.createContext({});
  vm.runInContext(`${extractFunction(crawlerJs, "cleanHtml")}\nglobalThis.__cleanHtml = cleanHtml;`, ctx);

  // Worker 侧真实 toFetchableUrl（只把 &amp; 还原成 &）
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const workerRequire = createRequire(path.join(ROOT, "apps", "worker", "package.json"));
  const tsMod = await import(pathToFileURL(workerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const imagesJs = ts.transpileModule(readScript("apps/worker/src/services/images.ts"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const wCtx = vm.createContext({ URL });
  vm.runInContext(
    `${extractFunction(imagesJs, "isZhihuImageUrl")}\n${extractFunction(imagesJs, "toFetchableUrl")}\nglobalThis.__fetchable = toFetchableUrl;`,
    wCtx
  );
  const readSrc = html => /src="([^"]*)"/.exec(ctx.__cleanHtml(html))?.[1] ?? "";

  // 1) 属性值内的 " 必须转义成 &quot;，不得提前闭合属性造成属性逃逸
  const quoteEscaped = ctx.__cleanHtml(`<img data-actualsrc='https://pic.zhimg.com/a"b.jpg' onerror="alert(1)">`);
  assert.match(quoteEscaped, /src="https:\/\/pic\.zhimg\.com\/a&quot;b\.jpg"/);
  assert.equal((quoteEscaped.match(/src="/g) || []).length, 1, "只允许一个 src 属性");

  // 2) 裸 & → &amp;；已有 &amp; / 数字实体不得双重转义
  const signed = "https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz";
  const escapedBare = readSrc(`<img data-original="${signed}">`);
  assert.equal(escapedBare, "https://pic.zhimg.com/v2-abc.jpg?source=1&amp;sig=xyz", "裸 & 必须转义");
  const alreadyAmp = readSrc(`<img data-original="https://pic.zhimg.com/v2-abc.jpg?source=1&amp;sig=xyz">`);
  assert.equal(alreadyAmp, "https://pic.zhimg.com/v2-abc.jpg?source=1&amp;sig=xyz", "已有 &amp; 不得双重转义");
  assert.doesNotMatch(alreadyAmp, /&amp;amp;/);
  const numeric = readSrc(`<img data-original="https://pic.zhimg.com/v2-abc.jpg?a=1&#38;b=2&#x26;c=3">`);
  assert.equal(
    numeric,
    "https://pic.zhimg.com/v2-abc.jpg?a=1&amp;b=2&amp;c=3",
    "数字/十六进制字符引用必须先解码再统一标准转义（下游 toFetchableUrl 只认 &amp;）"
  );

  // 3) < 必须转义，属性值内不得残留裸尖括号
  //    （裸 > 不会进入匹配：外层 /<img([^>]*)>/ 遇 > 即止，因此该分支无法也无需处理裸 >）
  const angle = readSrc(`<img data-original="https://pic.zhimg.com/a<b.jpg">`);
  assert.equal(angle, "https://pic.zhimg.com/a&lt;b.jpg");

  // 4) 与 Worker toFetchableUrl 联调：转义后的 src 必须还原出原始签名 URL
  assert.equal(wCtx.__fetchable(escapedBare), new URL(signed).toString());
  assert.equal(wCtx.__fetchable(alreadyAmp), new URL(signed).toString());

  // 5) 三条写入分支（替换既有 src / 自闭合 / 无 src 追加）都必须使用转义后的值
  const selfClosing = ctx.__cleanHtml(`<img data-original="https://pic.zhimg.com/x.jpg?a=1&b=2" />`);
  assert.match(selfClosing, /src="https:\/\/pic\.zhimg\.com\/x\.jpg\?a=1&amp;b=2" \/>/);
  const replaced = ctx.__cleanHtml(`<img data-original="https://pic.zhimg.com/x.jpg?a=1&b=2" src="https://old/x.jpg">`);
  assert.match(replaced, /src="https:\/\/pic\.zhimg\.com\/x\.jpg\?a=1&amp;b=2"/);
  assert.doesNotMatch(replaced, /old\/x\.jpg/);

  // 6) 源码契约
  assert.ok(
    crawlerSrc.includes(String.raw`.replace(/&(?:amp|#38|#x0*26);/gi, "&")`),
    "必须先解码 &amp; / &#38; / &#x26;"
  );
  assert.ok(crawlerSrc.includes('.replace(/&/g, "&amp;")'), "解码后必须无条件标准转义 &");
  assert.ok(
    crawlerSrc.includes("const src = escapeAttrValue(decodeAttrEntities(rawSrc));"),
    "三条分支必须共用「先解码后转义」的值"
  );
});

test("[AUDIT-R7-3] full-local-harvest：INPUT.json 以 0600 写出；shuttingDown 阻断后续批次与阶段", async () => {
  const harvest = readScript("scripts/full-local-harvest.mjs");

  // 1) writeInputJson：先删旧文件再以 mode 0o600 写入 + chmod 兜底
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-harvest-input-"));
  const inputPath = path.join(dir, "INPUT.json");
  try {
    const ctx = vm.createContext({ fs, path, KV_DEFAULT_DIR: dir, INPUT_JSON_PATH: inputPath });
    vm.runInContext(`${extractFunction(harvest, "writeInputJson")}\nglobalThis.__write = writeInputJson;`, ctx);
    fs.writeFileSync(inputPath, "stale", "utf8");
    ctx.__write({ apiSecret: "s", cookieString: "c" });
    const parsed = JSON.parse(fs.readFileSync(inputPath, "utf8"));
    assert.equal(parsed.apiSecret, "s");
    assert.equal(parsed.cookieString, "c");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(inputPath).mode & 0o777, 0o600, "INPUT.json 权限必须是 0600");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.match(
    harvest,
    /fs\.rmSync\(INPUT_JSON_PATH, \{ force: true \}\);\s*\n\s*fs\.writeFileSync\(INPUT_JSON_PATH, JSON\.stringify\(payload, null, 2\), \{ encoding: "utf8", mode: 0o600 \}\);\s*\n[^\n]*\n\s*try \{ fs\.chmodSync\(INPUT_JSON_PATH, 0o600\); \} catch/,
    "两处 INPUT.json 写入必须共用 0600 辅助函数"
  );
  assert.equal((harvest.match(/writeInputJson\(payload\);/g) || []).length, 2, "两处写入都必须改用辅助函数");

  // 2) shuttingDown：批次循环首行早退，不得再开启下一批
  const runRepair = [
    extractFunction(harvest, "parseRepairSummary"),
    `async ${extractFunction(harvest, "runRepairCommentsMode")}`
  ].join("\n");
  const batchCalls = [];
  const ctx2 = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    opts: { repairMax: 0, repairBatchSize: 1, cooldownSeconds: 60 },
    log: () => {},
    queryRepairCommentTargets: async () => [{ pk: "answer:1" }, { pk: "answer:2" }],
    detectRiskTerminal: () => false,
    detectRiskMarkers: () => [],
    runRepairBatch: async batch => {
      batchCalls.push(batch.length);
      return { code: 0, tail: "" };
    }
  });
  vm.runInContext(
    `let shuttingDown = false;
     ${runRepair}
     globalThis.__run = runRepairCommentsMode;
     globalThis.__setShuttingDown = v => { shuttingDown = v; };`,
    ctx2
  );
  ctx2.__setShuttingDown(true);
  const blocked = await ctx2.__run({});
  assert.equal(batchCalls.length, 0, "shuttingDown 时不得开启任何补采批次");
  assert.equal(blocked, false, "被信号中断的补采不得报告为已完成");

  ctx2.__setShuttingDown(false);
  const done = await ctx2.__run({});
  assert.equal(batchCalls.length, 2, "未中断时必须跑完全部批次");
  assert.equal(done, true);

  // 3) main() 阶段循环同样必须早退
  const stageLoop = harvest.slice(harvest.indexOf("  for (const stage of stages) {"));
  assert.match(
    stageLoop.slice(0, 400),
    /for \(const stage of stages\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(shuttingDown\) \{/,
    "阶段循环首行必须有 shuttingDown 早退守卫"
  );
});

test("[AUDIT-R7-4] upload-to-cloudflare --export-only：missingBlobs 默认 fail-closed 退出 1 并清理产物，--allow-missing-blobs 才放行", async () => {
  const upload = readScript("scripts/upload-to-cloudflare.mjs");

  // 1) CLI：默认 false + 显式开关
  assert.match(upload, /allowMissingBlobs: false,/);
  assert.match(upload, /else if \(arg === "--allow-missing-blobs"\) opts\.allowMissingBlobs = true;/);
  assert.match(upload, /--allow-missing-blobs/);

  // 2) 行为：按大括号配平提取 fail-closed 守卫块，在 vm 里用桩件执行
  const header = /if \(missingBlobs\.length > 0 && !opts\.allowMissingBlobs\) \{/.exec(upload);
  assert.ok(header, "源码中缺少 missingBlobs fail-closed 守卫");
  const braceStart = upload.indexOf("{", header.index + header[0].length - 1);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < upload.length; i++) {
    if (upload[i] === "{") depth++;
    else if (upload[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > 0, "fail-closed 守卫未闭合");
  const guardSrc = upload.slice(header.index, end + 1);

  const runGuard = allowMissingBlobs => {
    const errors = [];
    let cleanupCalls = 0;
    let d1Closed = 0;
    let r2Closed = 0;
    let exitCode = null;
    const ctx = vm.createContext({
      missingBlobs: Array.from({ length: 10 }, (_, i) => ({ key: `html/answer:${i}/h`, blobId: `b${i}` })),
      opts: { allowMissingBlobs },
      fmtInt: n => String(n),
      console: { error: msg => errors.push(String(msg)), log() {}, warn() {} },
      cleanupExportArtifacts: () => { cleanupCalls++; },
      d1: { close: () => { d1Closed++; } },
      r2: { close: () => { r2Closed++; } },
      process: { exit: code => { exitCode = code; } }
    });
    vm.runInContext(guardSrc, ctx);
    return { errors, cleanupCalls, d1Closed, r2Closed, exitCode };
  };

  const blocked = runGuard(false);
  assert.equal(blocked.exitCode, 1, "缺失 blob 时默认必须以退出码 1 中止");
  assert.equal(blocked.cleanupCalls, 1, "必须清理本轮半残 bundle 产物");
  assert.equal(blocked.d1Closed, 1, "必须关闭 D1 连接");
  assert.equal(blocked.r2Closed, 1, "必须关闭 R2 连接");
  assert.ok(blocked.errors.some(m => m.includes("10")), "必须打印缺失条目数量");
  assert.ok(blocked.errors.some(m => m.includes("html/answer:0/h")), "必须打印前若干条缺失 key");
  assert.ok(blocked.errors.some(m => m.includes("--allow-missing-blobs")), "必须提示可显式放行");

  const allowed = runGuard(true);
  assert.equal(allowed.exitCode, null, "--allow-missing-blobs 时不得中止");
  assert.equal(allowed.cleanupCalls, 0, "显式放行时不得清理产物");
});

// ---------------------------------------------------------------------------
// [AUDIT-R8] 第十轮：132 透传 / blob 尺寸校验 / 实体解码 / 凭据不落盘 / 信号 / .bak 与截断 blob
// ---------------------------------------------------------------------------
test("[AUDIT-R8-1] local-sync：代理自重启内层以 132 退出时，外层必须同时保留本地锁与云锁", async () => {
  const localSync = readScript("scripts/local-sync.mjs");
  const sigStart = localSync.indexOf("  let activeChild = null;");
  const sigEnd = localSync.indexOf('  process.on("SIGINT", handleSignal);', sigStart);
  assert.ok(sigStart >= 0 && sigEnd > sigStart, "应能定位 local-sync handleSignal 代码段");
  const sigSnippet = localSync.slice(sigStart, sigEnd);

  // 内层代理子进程：孙进程未确认退出 → 以 132 退出
  const listeners = new Map();
  const child = {
    connected: true,
    exitCode: null,
    signalCode: null,
    once(ev, fn) { listeners.set(ev, fn); },
    off(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
    send() {
      setTimeout(() => {
        child.exitCode = 132;
        listeners.get("close")?.(132, null);
      }, 1);
    },
    kill() {}
  };
  let releaseLocalLockCalls = 0;
  let cloudReleaseCalls = 0;
  let exitCode = null;
  const ctx = vm.createContext({
    setTimeout,
    clearTimeout,
    CRAWLER_STOP_TIMEOUT_MS: 50,
    PROXY_SHUTDOWN_TIMEOUT_MS: 50,
    FORCE_KILL_CLOSE_WAIT_MS: 20,
    CRAWLER_LOCK_RETAINED_EXIT_CODE: 131,
    LOCAL_LOCK_RETAINED_EXIT_CODE: 132,
    retainCloudLockOnExit: false,
    retainLocalLockOnExit: false,
    INPUT_JSON_PATH: "fake-input.json",
    ownsLocalLock: true,
    console: { log() {}, warn() {}, error() {} },
    fs: { rmSync() {} },
    releaseLocalLock: () => { releaseLocalLockCalls++; },
    disconnectIpcSafely: () => {},
    emergencyReleaseCloudLock: async () => { cloudReleaseCalls++; },
    process: { platform: "linux", exit: code => { exitCode = code; } }
  });
  vm.runInContext(
    `${sigSnippet}
     activeChild = globalThis.__child;
     activeChildKind = "proxy";
     globalThis.__trigger = handleSignal;
     globalThis.__getLocal = () => retainLocalLockOnExit;
     globalThis.__getCloud = () => retainCloudLockOnExit;`,
    Object.assign(ctx, { __child: child })
  );
  await ctx.__trigger("SIGTERM");

  assert.equal(ctx.__getLocal(), true, "内层 132 必须让外层保留本地单实例锁");
  assert.equal(ctx.__getCloud(), true, "内层 132 必须让外层同时保留云端锁");
  assert.equal(releaseLocalLockCalls, 0, "绝不得删除本地锁（孙进程可能仍在写库）");
  assert.equal(cloudReleaseCalls, 0, "绝不得释放云端锁");
  assert.equal(exitCode, 132, "必须以 LOCAL_LOCK_RETAINED_EXIT_CODE 退出");

  // 源码：信号结算与代理 close 监听都必须识别 132；退出码三选一
  assert.match(localSync, /const LOCAL_LOCK_RETAINED_EXIT_CODE = 132;/);
  assert.match(
    localSync,
    /if \(childOutcome\?\.exitCode === LOCAL_LOCK_RETAINED_EXIT_CODE\) \{\s*\n\s*retainLocalLockOnExit = true;\s*\n\s*retainCloudLockOnExit = true;/
  );
  assert.match(
    localSync,
    /if \(exitCode === LOCAL_LOCK_RETAINED_EXIT_CODE\) \{\s*\n\s*retainLocalLockOnExit = true;\s*\n\s*retainCloudLockOnExit = true;/
  );
  assert.match(
    localSync,
    /process\.exit\(\s*\n\s*retainLocalLockOnExit\s*\n\s*\?\s*LOCAL_LOCK_RETAINED_EXIT_CODE\s*\n\s*:\s*shouldRetainCloudLock\(\)\s*\n\s*\?\s*CRAWLER_LOCK_RETAINED_EXIT_CODE\s*\n\s*:\s*130\s*\n\s*\);/
  );
});

test("[AUDIT-R8-2] upload-to-cloudflare --export-only：磁盘 blob 尺寸与 _mf_objects.size 不匹配按损坏处理（默认 fail-closed）", async () => {
  const upload = readScript("scripts/upload-to-cloudflare.mjs");
  const loopStart = upload.indexOf("  for (const row of manifestRows) {");
  assert.ok(loopStart > 0, "源码中缺少 R2 清单循环");
  const braceStart = upload.indexOf("{", loopStart);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < upload.length; i++) {
    if (upload[i] === "{") depth++;
    else if (upload[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > 0, "R2 清单循环未闭合");
  const loopSrc = upload.slice(loopStart, end + 1);

  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r8-blob-"));
  try {
    // 截断/损坏：声明 100 字节，磁盘只有 10 字节
    fs.writeFileSync(path.join(blobDir, "blob-trunc"), "0123456789", "utf8");
    // 正常：声明与磁盘一致（以实际落盘尺寸为准，避免换行/编码差异）
    fs.writeFileSync(path.join(blobDir, "blob-ok"), "<p>ok</p>", "utf8");
    const okSize = fs.statSync(path.join(blobDir, "blob-ok")).size;
    // 非普通文件
    fs.mkdirSync(path.join(blobDir, "blob-dir"), { recursive: true });

    const manifestRows = [
      { key: "html/answer:1/h", blob_id: "blob-trunc", size: 100, http_metadata: '{"contentType":"text/html"}' },
      { key: "html/answer:2/h", blob_id: "blob-ok", size: okSize, http_metadata: '{"contentType":"text/html"}' },
      { key: "html/answer:3/h", blob_id: "blob-dir", size: 0, http_metadata: "{}" },
      { key: "html/answer:4/h", blob_id: "", size: 12, http_metadata: "{}" }
    ];
    const ctx = vm.createContext({
      fs,
      path,
      R2_BLOB_DIR: blobDir,
      manifestRows,
      isPreservedRemoteR2Key: () => false,
      missingBlobs: [],
      manifestLines: [],
      prefixSummary: {}
    });
    vm.runInContext(
      `let manifestBytes = 0;
       let skippedPreservedR2 = 0;
       ${loopSrc}
       globalThis.__missing = missingBlobs;
       globalThis.__lines = manifestLines;
       globalThis.__bytes = manifestBytes;`,
      ctx
    );

    const missing = Array.from(ctx.__missing);
    assert.equal(missing.length, 3, "截断 / 非文件 / 空 blob_id 三类都必须排除");
    const trunc = missing.find(m => m.key === "html/answer:1/h");
    assert.equal(trunc.reason, "size_mismatch", "尺寸不匹配必须标记 size_mismatch");
    assert.equal(trunc.expectedSize, 100);
    assert.equal(trunc.diskSize, 10);
    const notFile = missing.find(m => m.key === "html/answer:3/h");
    assert.equal(notFile.reason, "not_a_file");
    assert.equal(Array.from(ctx.__lines).length, 1, "只有尺寸一致的对象才能进清单");
    assert.match(String(ctx.__lines[0]), /html\/answer:2\/h/);

    // 默认模式：missingBlobs 非空 → fail-closed（守卫块行为已由 AUDIT-R7-4 覆盖，这里断言文案与开关）
    assert.match(upload, /缺失或大小不匹配（疑似截断\/损坏）/);
    assert.match(upload, /allowMissingBlobs: false,/);
  } finally {
    fs.rmSync(blobDir, { recursive: true, force: true });
  }
});

test("[AUDIT-R8-3] cleanHtml + toFetchableUrl：数字引用 / &amp; / 裸 & / 单引号内双引号联调正确", async () => {
  const { crawlerSrc, crawlerJs } = await compileCrawlerForTest();
  const ctx = vm.createContext({});
  vm.runInContext(`${extractFunction(crawlerJs, "cleanHtml")}\nglobalThis.__cleanHtml = cleanHtml;`, ctx);

  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const workerRequire = createRequire(path.join(ROOT, "apps", "worker", "package.json"));
  const tsMod = await import(pathToFileURL(workerRequire.resolve("typescript")).href);
  const ts = tsMod.default ?? tsMod;
  const imagesJs = ts.transpileModule(readScript("apps/worker/src/services/images.ts"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const wCtx = vm.createContext({ URL });
  vm.runInContext(
    `${extractFunction(imagesJs, "isZhihuImageUrl")}\n${extractFunction(imagesJs, "toFetchableUrl")}\nglobalThis.__fetchable = toFetchableUrl;`,
    wCtx
  );
  const readSrc = html => /src="([^"]*)"/.exec(ctx.__cleanHtml(html))?.[1] ?? "";

  // 1) 四种 & 形态必须统一归一化成 &amp;（下游只认 &amp;）
  const expected = "https://pic.zhimg.com/v2-abc.jpg?source=1&amp;sig=xyz";
  for (const raw of [
    "https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz",
    "https://pic.zhimg.com/v2-abc.jpg?source=1&amp;sig=xyz",
    "https://pic.zhimg.com/v2-abc.jpg?source=1&#38;sig=xyz",
    "https://pic.zhimg.com/v2-abc.jpg?source=1&#x26;sig=xyz",
    "https://pic.zhimg.com/v2-abc.jpg?source=1&#x0026;sig=xyz"
  ]) {
    const out = readSrc(`<img data-original="${raw}">`);
    assert.equal(out, expected, `必须归一化：${raw}`);
    assert.doesNotMatch(out, /&amp;amp;/, "绝不得双重转义");
    assert.equal(
      wCtx.__fetchable(out),
      new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString(),
      "Worker toFetchableUrl 必须还原出原始签名 URL"
    );
  }

  // 2) 单引号属性值内的双引号：必须转义成 &quot;，不得属性逃逸
  const quoted = ctx.__cleanHtml(
    `<img data-actualsrc='https://pic.zhimg.com/a"b.jpg?x=1&#38;y=2' onerror="alert(1)">`
  );
  assert.match(quoted, /src="https:\/\/pic\.zhimg\.com\/a&quot;b\.jpg\?x=1&amp;y=2"/);
  assert.equal((quoted.match(/src="/g) || []).length, 1, "只允许一个 src 属性");
  // 属性值内的裸引号必须被转义：src 属性值内不得出现未转义的 "（否则会提前闭合并注入新属性）
  const srcValue = /src="([^"]*)"/.exec(quoted)?.[1] ?? "";
  assert.doesNotMatch(srcValue, /"/, "src 属性值内不得残留裸双引号");
  assert.match(srcValue, /&quot;/, "属性值内的双引号必须转义为 &quot;");

  // 3) toFetchableUrl 兼容历史已入库的数字引用
  assert.equal(
    wCtx.__fetchable("https://pic.zhimg.com/v2-abc.jpg?source=1&#38;sig=xyz"),
    new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString()
  );
  assert.equal(
    wCtx.__fetchable("https://pic.zhimg.com/v2-abc.jpg?source=1&#x26;sig=xyz"),
    new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString()
  );

  // 4) 源码契约
  for (const frag of [
    String.raw`.replace(/&(?:amp|#38|#x0*26);/gi, "&")`,
    String.raw`.replace(/&(?:quot|#34|#x0*22);/gi, '"')`,
    String.raw`.replace(/&(?:apos|#39|#x0*27);/gi, "'")`,
    String.raw`.replace(/&(?:lt|#60|#x0*3c);/gi, "<")`,
    String.raw`.replace(/&(?:gt|#62|#x0*3e);/gi, ">")`,
    '.replace(/&/g, "&amp;")'
  ]) {
    assert.ok(crawlerSrc.includes(frag), `cleanHtml 缺少解码/转义片段：${frag}`);
  }
  assert.ok(
    readScript("apps/worker/src/services/images.ts").includes(
      'src.trim().replace(/&(?:amp|#38|#x0*26);/gi, "&")'
    ),
    "images.ts toFetchableUrl 必须兼容数字/十六进制字符引用"
  );
});

test("[AUDIT-R8-4] 凭据不再落盘 INPUT.json：改走子进程 env，爬虫仍兼容 input 传值", async () => {
  const harvest = readScript("scripts/full-local-harvest.mjs");
  const localSync = readScript("scripts/local-sync.mjs");
  const { crawlerJs } = await compileCrawlerForTest();

  // 1) harvest：buildCrawlerInput 的 payload 不得含明文凭据
  const ctx = vm.createContext({
    LOCAL_WORKER_URL: "http://127.0.0.1:8787",
    GOLDEN_POLICY: { commentsMyAnswers: "full" }
  });
  vm.runInContext(
    `${extractFunction(harvest, "buildCrawlerInput")}\nglobalThis.__build = buildCrawlerInput;`,
    ctx
  );
  const payload = ctx.__build(
    { runType: "answers" },
    { secret: "SECRET", cookieString: "z_c0=COOKIE", zhihuUsername: "u" }
  );
  assert.equal("apiSecret" in payload, false, "INPUT.json 不得含明文 apiSecret");
  assert.equal("cookieString" in payload, false, "INPUT.json 不得含明文 cookieString");
  assert.equal(payload.zhihuUsername, "u");

  const repairStart = harvest.indexOf("async function runRepairBatch(");
  const repairPayloadSrc = harvest.slice(
    repairStart,
    harvest.indexOf("writeInputJson(payload);", repairStart)
  );
  assert.doesNotMatch(repairPayloadSrc, /apiSecret:\s*ctx\.secret/, "补采 payload 不得含明文 apiSecret");
  assert.doesNotMatch(repairPayloadSrc, /cookieString:\s*ctx\.cookieString/, "补采 payload 不得含明文 cookieString");
  assert.equal(
    (harvest.match(/ZHIHU_COOKIE: ctx\.cookieString,/g) || []).length,
    2,
    "两处子进程 env 都必须传 ZHIHU_COOKIE"
  );
  assert.equal(
    (harvest.match(/API_SECRET: ctx\.secret,/g) || []).length,
    2,
    "两处子进程 env 都必须传 API_SECRET"
  );

  // 2) local-sync：inputPayload 不得含凭据，crawlerEnv 必须传 env
  const payloadStart = localSync.indexOf("    const inputPayload = {");
  const payloadBlock = localSync.slice(payloadStart, localSync.indexOf("    };", payloadStart) + 6);
  assert.doesNotMatch(payloadBlock, /^\s*apiSecret,$/m, "local-sync INPUT.json 不得含明文 apiSecret");
  assert.doesNotMatch(payloadBlock, /^\s*cookieString,$/m, "local-sync INPUT.json 不得含明文 cookieString");
  assert.match(localSync, /API_SECRET: apiSecret,/);
  assert.match(localSync, /ZHIHU_COOKIE: cookieString,/);

  // 3) 爬虫：input 优先，其次环境变量（与 syncOwnerId 同一模式）
  const initLines = crawlerJs
    .split("\n")
    .filter(l => /const (apiSecret|cookieString) = String\(input\./.test(l))
    .join("\n");
  assert.ok(initLines.includes("process.env.API_SECRET"), "apiSecret 必须支持环境变量兜底");
  assert.ok(initLines.includes("process.env.ZHIHU_COOKIE"), "cookieString 必须支持环境变量兜底");

  const envOnlyCtx = vm.createContext({
    input: {},
    process: { env: { API_SECRET: "env-secret", ZHIHU_COOKIE: "z_c0=env" } }
  });
  vm.runInContext(`${initLines}\nglobalThis.__s = apiSecret; globalThis.__c = cookieString;`, envOnlyCtx);
  assert.equal(envOnlyCtx.__s, "env-secret", "无 input 时必须读环境变量");
  assert.equal(envOnlyCtx.__c, "z_c0=env");

  const cloudCtx = vm.createContext({
    input: { apiSecret: "input-secret", cookieString: "z_c0=input" },
    process: { env: { API_SECRET: "env-secret", ZHIHU_COOKIE: "z_c0=env" } }
  });
  vm.runInContext(`${initLines}\nglobalThis.__s = apiSecret; globalThis.__c = cookieString;`, cloudCtx);
  assert.equal(cloudCtx.__s, "input-secret", "Apify 云端 input 传值必须优先（向后兼容）");
  assert.equal(cloudCtx.__c, "z_c0=input");
});

test("[AUDIT-R8-5] download-images-direct / repair-local-images：连续两次 SIGINT 仍只收尾一次（process.on 不得被默认强杀）", async () => {
  const dlSrc = readScript("scripts/download-images-direct.mjs");
  const repairImagesSrc = readScript("scripts/repair-local-images.mjs");

  const extractBlock = (src, header) => {
    const start = src.indexOf(header);
    assert.ok(start > 0, `源码中缺少 ${header}`);
    const braceStart = src.indexOf("{", start + header.length - 1);
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    assert.ok(end > 0, `${header} 未闭合`);
    return src.slice(start, end + 1);
  };

  // 1) download-images-direct：二次信号不得重复收尾
  const logs = [];
  const dlCtx = vm.createContext({
    log: msg => logs.push(String(msg)),
    shutdownController: { signal: { aborted: false }, abort() {} }
  });
  vm.runInContext(
    `let stopRequested = false;
     let stopSignal = "";
     ${extractBlock(dlSrc, "const onStopSignal = (sig) => {")}
     globalThis.__onStop = onStopSignal;
     globalThis.__getSignal = () => stopSignal;`,
    dlCtx
  );
  dlCtx.__onStop("SIGINT");
  dlCtx.__onStop("SIGINT");
  assert.equal(logs.length, 1, "二次 SIGINT 不得重复打印/收尾（幂等守卫）");
  assert.equal(dlCtx.__getSignal(), "SIGINT", "必须保留首个信号");

  // 2) repair-local-images：二次信号不得重复 stopActiveChild
  let stopCalls = 0;
  const repairLogs = [];
  const rCtx = vm.createContext({
    log: msg => repairLogs.push(String(msg)),
    stopActiveChild: async () => { stopCalls++; },
    shutdownController: new AbortController()
  });
  vm.runInContext(
    `let stopRequested = false;
     let signalExitCode = 0;
     ${extractBlock(repairImagesSrc, "const onSignal = (sig) => {")}
     globalThis.__onSignal = onSignal;
     globalThis.__getExit = () => signalExitCode;`,
    rCtx
  );
  rCtx.__onSignal("SIGTERM");
  rCtx.__onSignal("SIGTERM");
  assert.equal(stopCalls, 1, "二次信号不得重复停止在途子进程");
  assert.equal(rCtx.__getExit(), 143, "必须保留首个信号的退出码");

  // 3) 源码：监听必须是 process.on，且 finally 仍有对应 process.off
  for (const [name, src, fn] of [
    ["download-images-direct", dlSrc, "onStopSignal"],
    ["repair-local-images", repairImagesSrc, "onSignal"]
  ]) {
    assert.match(src, new RegExp(`process\\.on\\("SIGINT", ${fn}\\)`), `${name} 必须用 process.on`);
    assert.match(src, new RegExp(`process\\.on\\("SIGTERM", ${fn}\\)`), `${name} 必须用 process.on`);
    assert.doesNotMatch(src, new RegExp(`process\\.once\\("SIGINT", ${fn}\\)`), `${name} 不得再用 once`);
    assert.match(src, new RegExp(`process\\.off\\("SIGINT", ${fn}\\)`), `${name} finally 必须解绑`);
  }
});

test("[AUDIT-R8-6] repair-upvotes-and-gaps：主进度文件损坏时不覆写完好 .bak；scanCandidates 检出截断的非空 blob", async () => {
  const gapSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");

  // 1) saveProgress：win32 降级拷贝前必须校验主文件 JSON
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r8-progress-"));
  const progressPath = path.join(dir, "progress.json");
  const bakPath = `${progressPath}.bak`;
  try {
    const makeCtx = () =>
      vm.createContext({
        fs: {
          ...fs,
          renameSync: () => {
            const err = new Error("EPERM: operation not permitted");
            err.code = "EPERM";
            throw err;
          }
        },
        path,
        PROGRESS_PATH: progressPath,
        sleepSync: () => {},
        process: { platform: "win32", pid: 4242 },
        JSON,
        Date
      });

    // 1a) 主文件损坏：.bak 必须原样保留
    fs.writeFileSync(progressPath, "{ 这不是合法 JSON", "utf8");
    fs.writeFileSync(bakPath, JSON.stringify({ batchesRun: 7, good: true }), "utf8");
    const ctxA = makeCtx();
    vm.runInContext(`${extractFunction(gapSrc, "saveProgress")}\nglobalThis.__save = saveProgress;`, ctxA);
    ctxA.__save({ batchesRun: 8 });
    assert.equal(
      fs.readFileSync(bakPath, "utf8"),
      JSON.stringify({ batchesRun: 7, good: true }),
      "主进度文件损坏时绝不得覆盖完好的 .bak（否则 loadProgress 的 .bak 回退彻底失效）"
    );
    assert.equal(JSON.parse(fs.readFileSync(progressPath, "utf8")).batchesRun, 8, "主文件仍应被新检查点覆盖");

    // 1b) 主文件合法：.bak 允许被上一份完整检查点覆盖
    fs.writeFileSync(bakPath, JSON.stringify({ batchesRun: 1 }), "utf8");
    const ctxB = makeCtx();
    vm.runInContext(`${extractFunction(gapSrc, "saveProgress")}\nglobalThis.__save = saveProgress;`, ctxB);
    ctxB.__save({ batchesRun: 9 });
    assert.equal(
      JSON.parse(fs.readFileSync(bakPath, "utf8")).batchesRun,
      8,
      "主文件为合法 JSON 时必须留存上一份完整检查点到 .bak"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2) scanCandidates：磁盘 blob 尺寸与 _mf_objects.size 不一致（截断）必须判为无效
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r8-scan-"));
  const d1 = new Database(":memory:");
  const r2 = new Database(":memory:");
  try {
    d1.exec(`
      CREATE TABLE contents (pk TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, excerpt TEXT, content_hash TEXT, content_md TEXT, is_deleted INTEGER);
      CREATE TABLE upvotes (content_pk TEXT, upvote_time TEXT);
    `);
    r2.exec(`CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, size INTEGER);`);

    // 截断：磁盘 8 字节、声明 508 字节
    fs.writeFileSync(path.join(blobDir, "blob-trunc"), "<p>short</p>", "utf8");
    const truncSize = fs.statSync(path.join(blobDir, "blob-trunc")).size;
    d1.prepare("INSERT INTO contents VALUES (?, 'answer', '200', '', ?, 'body', 0)").run("answer:200", "hash-trunc");
    r2.prepare("INSERT INTO _mf_objects VALUES (?, ?, ?)").run("html/answer:200/hash-trunc", "blob-trunc", truncSize + 500);

    // 正常：声明与磁盘一致
    fs.writeFileSync(path.join(blobDir, "blob-ok"), "<p>ok</p>", "utf8");
    d1.prepare("INSERT INTO contents VALUES (?, 'answer', '201', '', ?, 'body', 0)").run("answer:201", "hash-ok");
    r2.prepare("INSERT INTO _mf_objects VALUES (?, ?, ?)").run(
      "html/answer:201/hash-ok",
      "blob-ok",
      fs.statSync(path.join(blobDir, "blob-ok")).size
    );

    const ctx = vm.createContext({
      fs,
      path,
      EMPTY_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      opts: { includeWithPunct: false },
      log: () => {},
      htmlToPlain: s => String(s || ""),
      isPlainTruncatedCandidate: () => false,
      countImgTags: () => 0
    });
    vm.runInContext(`${extractFunction(gapSrc, "scanCandidates")}\nglobalThis.__scan = scanCandidates;`, ctx);
    const scan = ctx.__scan(d1, r2, blobDir);
    assert.deepEqual(
      Array.from(scan.missingHtml, x => x.pk),
      ["answer:200"],
      "被截断的非空正文 blob 必须被检出（触发 forceRewriteBody 补采），尺寸一致的不得误报"
    );
  } finally {
    d1.close();
    r2.close();
    fs.rmSync(blobDir, { recursive: true, force: true });
  }

  // 3) 源码契约：仅 NULL 视为未知，其余 size 一律严格比对
  assert.match(gapSrc, /SELECT blob_id, size FROM _mf_objects WHERE key = \?/);
  assert.ok(gapSrc.includes("if (row.size != null) {"), "仅 row.size == null 才允许跳过尺寸比对");
  assert.ok(
    gapSrc.includes(
      "if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || st.size !== expectedSize) return false;"
    ),
    "0 / 负数 / 非安全整数（畸形值）必须严格比对并判无效"
  );
  assert.match(gapSrc, /JSON\.parse\(fs\.readFileSync\(PROGRESS_PATH, "utf8"\)\)/);
});

// ---------------------------------------------------------------------------
// [AUDIT-R9] 第十一轮：停机 AbortController / 严格 size 校验 / run-comment-repair 锁与凭据 / 草稿清理
// ---------------------------------------------------------------------------
test("[AUDIT-R9-1] repair-local-images：/ingest/image-batch 挂起时收到 SIGINT 立即中止 fetch 并优雅收尾", async () => {
  const repairImagesSrc = readScript("scripts/repair-local-images.mjs");

  // 1) fetchJson：停机信号必须立即打断在途 fetch（而不是干等 180s 超时）
  const ctx = vm.createContext({
    AbortSignal,
    AbortController,
    setTimeout,
    clearTimeout,
    shutdownController: new AbortController(),
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      })
  });
  vm.runInContext(
    `${extractFunction(repairImagesSrc, "composeRequestSignal")}\nasync ${extractFunction(repairImagesSrc, "fetchJson")}\nglobalThis.__fetchJson = fetchJson;`,
    ctx
  );
  const startedAt = Date.now();
  const pending = ctx.__fetchJson("http://127.0.0.1:18787/ingest/image-batch", { method: "POST" }, 180_000);
  ctx.shutdownController.abort();
  await assert.rejects(() => pending, /aborted/i, "停机信号必须立即中止在途 fetch");
  assert.ok(Date.now() - startedAt < 2_000, "不得等到 180s 超时");

  // 2) 源码契约：AbortController + 组合信号（超时 + 停机）+ onSignal 立即 abort + 消费循环优雅 break
  assert.match(repairImagesSrc, /const shutdownController = new AbortController\(\);/);
  assert.match(repairImagesSrc, /const signal = composeRequestSignal\(timeoutMs\);/);
  assert.match(
    repairImagesSrc,
    /return AbortSignal\.any\(\[timeoutSignal, shutdownController\.signal\]\);/
  );
  assert.match(
    repairImagesSrc,
    /log\(`\[signal\] 收到 \$\{sig\}，正在停止在途子进程并等待清理完成\.\.\.`\);\s*\n\s*\/\/[^\n]*\n\s*shutdownController\.abort\(\);/
  );
  assert.match(
    repairImagesSrc,
    /if \(stopRequested\) \{\s*\n\s*log\("\[signal\] 收到停止信号，已中止在途消费请求"\);\s*\n\s*return null;/
  );
  assert.match(repairImagesSrc, /if \(!res\) break;/);
});

test("[AUDIT-R9-2] download-images-direct：图床挂起时收到 SIGINT 立即中止，且中止项绝不记为 failed", async () => {
  const dlSrc = readScript("scripts/download-images-direct.mjs");

  // 1) fetchSingleCandidate / downloadGroupImage：中止后立即返回 aborted，且不得重试
  let fetchCalls = 0;
  const ctx = vm.createContext({
    AbortSignal,
    AbortController,
    URL,
    Buffer,
    Number,
    String,
    Math,
    JSON,
    MAX_IMAGE_BYTES: 1024,
    shutdownController: new AbortController(),
    sleep: async () => {},
    isZhihuImageUrl: () => true,
    applySizeVariant: url => url,
    fetch: (_url, init) => {
      fetchCalls += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
  });
  vm.runInContext(
    [
      extractFunction(dlSrc, "composeRequestSignal"),
      "async " + extractFunction(dlSrc, "readResponseWithLimit"),
      "async " + extractFunction(dlSrc, "fetchSingleCandidate"),
      "async " + extractFunction(dlSrc, "downloadGroupImage"),
      "globalThis.__group = downloadGroupImage;"
    ].join("\n"),
    ctx
  );
  const startedAt = Date.now();
  const pending = ctx.__group({ objectKey: "images/a.jpg", urls: ["https://pic1.zhimg.com/a.jpg"] }, "original", 60_000);
  ctx.shutdownController.abort();
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true, "中止必须透出 aborted 标记");
  assert.equal(fetchCalls, 1, "中止后不得再重试第二个候选");
  assert.ok(Date.now() - startedAt < 2_000, "不得等到 --timeout-ms");

  // 2) 源码契约：worker 在写入 failed 之前必须早退；onStopSignal 立即 abort
  assert.match(
    dlSrc,
    /if \(res\.aborted \|\| \(stopRequested && !res\.ok\)\) return;/
  );
  assert.match(
    dlSrc,
    /log\(`\[signal\] 收到 \$\{sig\}，等待在途图片处理并刷盘后安全退出\.\.\.`\);\s*\n\s*\/\/[^\n]*\n\s*shutdownController\.abort\(\);/
  );
  assert.match(dlSrc, /const shutdownController = new AbortController\(\);/);
});

test("[AUDIT-R9-3] _mf_objects.size 严格校验：0 / 负数 / 非数字字符串一律判无效，仅 NULL 视为未知", async () => {
  const gapSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");
  const upload = readScript("scripts/upload-to-cloudflare.mjs");

  // 1) repair-upvotes-and-gaps：scanCandidates
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r9-scan-"));
  const d1 = new Database(":memory:");
  const r2 = new Database(":memory:");
  try {
    d1.exec(`
      CREATE TABLE contents (pk TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, excerpt TEXT, content_hash TEXT, content_md TEXT, is_deleted INTEGER);
      CREATE TABLE upvotes (content_pk TEXT, upvote_time TEXT);
    `);
    r2.exec(`CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, size INTEGER);`);
    fs.writeFileSync(path.join(blobDir, "blob"), "<p>ok</p>", "utf8");
    const realSize = fs.statSync(path.join(blobDir, "blob")).size;

    const rows = [
      ["answer:zero", 0],
      ["answer:negative", -1],
      ["answer:null", null],
      ["answer:exact", realSize]
    ];
    for (const [pk, size] of rows) {
      d1.prepare("INSERT INTO contents VALUES (?, 'answer', '1', '', ?, 'body', 0)").run(pk, "hash");
      r2.prepare("INSERT INTO _mf_objects VALUES (?, ?, ?)").run(`html/${pk}/hash`, "blob", size);
    }

    const ctx = vm.createContext({
      fs,
      path,
      EMPTY_SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      opts: { includeWithPunct: false },
      log: () => {},
      htmlToPlain: s => String(s || ""),
      isPlainTruncatedCandidate: () => false,
      countImgTags: () => 0
    });
    vm.runInContext(`${extractFunction(gapSrc, "scanCandidates")}\nglobalThis.__scan = scanCandidates;`, ctx);
    const scan = ctx.__scan(d1, r2, blobDir);
    assert.deepEqual(
      Array.from(scan.missingHtml, x => x.pk).sort(),
      ["answer:negative", "answer:zero"],
      "size 为 0 / 负数必须判无效；NULL（未知）与精确一致必须有效"
    );
  } finally {
    d1.close();
    r2.close();
    fs.rmSync(blobDir, { recursive: true, force: true });
  }

  // 2) upload-to-cloudflare：清单生成同样口径
  const loopStart = upload.indexOf("  for (const row of manifestRows) {");
  const braceStart = upload.indexOf("{", loopStart);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < upload.length; i++) {
    if (upload[i] === "{") depth++;
    else if (upload[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const loopSrc = upload.slice(loopStart, end + 1);
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r9-upload-"));
  try {
    fs.writeFileSync(path.join(dir2, "blob"), "<p>ok</p>", "utf8");
    const realSize = fs.statSync(path.join(dir2, "blob")).size;
    const manifestRows = [
      { key: "html/a/h", blob_id: "blob", size: 0, http_metadata: "{}" },
      { key: "html/b/h", blob_id: "blob", size: -5, http_metadata: "{}" },
      { key: "html/c/h", blob_id: "blob", size: "abc", http_metadata: "{}" },
      { key: "html/d/h", blob_id: "blob", size: null, http_metadata: "{}" },
      { key: "html/e/h", blob_id: "blob", size: realSize, http_metadata: "{}" }
    ];
    const uctx = vm.createContext({
      fs,
      path,
      R2_BLOB_DIR: dir2,
      manifestRows,
      isPreservedRemoteR2Key: () => false,
      missingBlobs: [],
      manifestLines: [],
      prefixSummary: {}
    });
    vm.runInContext(
      `let manifestBytes = 0;
       let skippedPreservedR2 = 0;
       ${loopSrc}
       globalThis.__missing = missingBlobs;
       globalThis.__lines = manifestLines;`,
      uctx
    );
    const missingKeys = Array.from(uctx.__missing, m => m.key).sort();
    assert.deepEqual(
      missingKeys,
      ["html/a/h", "html/b/h", "html/c/h"],
      "size 为 0 / 负数 / 非数字字符串必须拦截；仅 NULL 与精确一致可进清单"
    );
    assert.deepEqual(
      Array.from(uctx.__lines, l => JSON.parse(l).key).sort(),
      ["html/d/h", "html/e/h"]
    );
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("[AUDIT-R9-4] run-comment-repair：二次信号不重复收尾；未确认爬虫退出时保留锁；凭据不落盘；损坏主进度不覆写 .bak", async () => {
  const src = readScript("scripts/run-comment-repair.mjs");

  // 1) 源码：process.on + finally process.off；payload 不含凭据；env 传 ZHIHU_COOKIE
  assert.match(src, /process\.on\("SIGINT", handleSignal\);/);
  assert.match(src, /process\.on\("SIGTERM", handleSignal\);/);
  assert.doesNotMatch(src, /process\.once\("SIGINT", handleSignal\);/);
  assert.match(src, /process\.off\("SIGINT", handleSignal\);/);
  const batchStart = src.indexOf("function runCrawlerBatch(");
  const payloadBlock = src.slice(batchStart, src.indexOf("  // 旧 INPUT.json", batchStart));
  assert.doesNotMatch(payloadBlock, /apiSecret:\s*secret/, "INPUT.json 不得含明文 apiSecret");
  assert.doesNotMatch(payloadBlock, /cookieString:\s*cookie/, "INPUT.json 不得含明文 cookieString");
  assert.match(src, /ZHIHU_COOKIE: cookie,/);
  assert.match(src, /API_SECRET: secret,/);

  // 2) 行为：handleSignal 在爬虫未确认退出时保留锁，且按信号区分退出码
  const stopFnSrc = extractFunction(src, "stopCrawlerChild");
  const handleStart = src.indexOf("  const handleSignal = (signal) => {");
  const handleEnd = src.indexOf('  process.on("SIGINT", handleSignal);', handleStart);
  assert.ok(handleStart >= 0 && handleEnd > handleStart);
  const handleSrc = src.slice(handleStart, handleEnd);

  const makeCtx = (child, events) =>
    vm.createContext({
      clearTimeout,
      setTimeout,
      CRAWLER_STOP_TIMEOUT_MS: 20,
      CRAWLER_FORCE_KILL_WAIT_MS: 10,
      INPUT_JSON_PATH: "fake-input.json",
      LOCK_PATH: "fake-repair.lock",
      activeCrawlerChild: child,
      signalCleanupPromise: null,
      cleaningUp: false,
      progressDirty: false,
      progress: {},
      log: msg => events.push(`log:${String(msg).includes("保留锁文件")}`),
      saveProgress: () => events.push("saveProgress"),
      fs: { rmSync: () => events.push("rmInput") },
      cleanupWorker: () => events.push("cleanupWorker"),
      releaseLock: () => events.push("releaseLock"),
      process: { exit: code => events.push(`exit:${code}`) }
    });

  // 2a) 爬虫永不 close（强杀后仍无退出状态）→ 必须保留锁
  const eventsA = [];
  const stuckChild = {
    exitCode: null,
    signalCode: null,
    once() {},
    off() {},
    kill() {}
  };
  const ctxA = makeCtx(stuckChild, eventsA);
  vm.runInContext(`${stopFnSrc}\n${handleSrc}\nglobalThis.__handleSignal = handleSignal;`, ctxA);
  ctxA.__handleSignal("SIGINT");
  await ctxA.signalCleanupPromise;
  assert.equal(eventsA.includes("releaseLock"), false, "未确认退出时绝不得释放锁");
  assert.ok(eventsA.some(e => e === "log:true"), "必须打印保留锁告警");
  assert.ok(eventsA.includes("exit:130"), "SIGINT 必须以 130 退出");

  // 2b) 二次信号：幂等，不重复收尾
  const eventsB = [];
  let emitClose;
  const goodChild = {
    exitCode: null,
    signalCode: null,
    once(ev, cb) { if (ev === "close") emitClose = cb; },
    off() {},
    kill() {
      setTimeout(() => {
        goodChild.exitCode = 130;
        emitClose?.(130, null);
      }, 5);
    }
  };
  const ctxB = makeCtx(goodChild, eventsB);
  vm.runInContext(`${stopFnSrc}\n${handleSrc}\nglobalThis.__handleSignal = handleSignal;`, ctxB);
  ctxB.__handleSignal("SIGTERM");
  await ctxB.signalCleanupPromise;
  const firstCount = eventsB.length;
  ctxB.__handleSignal("SIGTERM");
  assert.equal(eventsB.length, firstCount, "二次信号不得重复收尾");
  assert.ok(eventsB.includes("releaseLock"), "确认退出后必须释放锁");
  assert.ok(eventsB.includes("exit:143"), "SIGTERM 必须以 143 退出");

  // 3) 损坏主进度文件不得覆写完好 .bak
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r9-progress-"));
  const progressPath = path.join(dir, "progress.json");
  const bakPath = `${progressPath}.bak`;
  try {
    fs.writeFileSync(progressPath, "{ 损坏", "utf8");
    fs.writeFileSync(bakPath, JSON.stringify({ batchesRun: 3 }), "utf8");
    const ctx = vm.createContext({
      fs: {
        ...fs,
        renameSync: () => {
          const err = new Error("EPERM");
          err.code = "EPERM";
          throw err;
        }
      },
      path,
      PROGRESS_PATH: progressPath,
      sleepSync: () => {},
      process: { platform: "win32", pid: 4242 },
      JSON,
      Date
    });
    vm.runInContext(
      `${extractFunction(src, "sleepSync")}\n${extractFunction(src, "saveProgress")}\nglobalThis.__save = saveProgress;`,
      ctx
    );
    ctx.__save({ batchesRun: 4 });
    assert.equal(
      JSON.parse(fs.readFileSync(bakPath, "utf8")).batchesRun,
      3,
      "主进度损坏时绝不得覆盖完好 .bak"
    );
    assert.equal(JSON.parse(fs.readFileSync(progressPath, "utf8")).batchesRun, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[AUDIT-R9-5] publish-release.sh：同 tag 多个残留草稿必须全部删除后再发布", async () => {
  const sh = fs.readFileSync(path.join(ROOT, ".github", "scripts", "publish-release.sh"), "utf8").replace(/\r\n/g, "\n");

  // 1) 源码契约：lookup_state 返回全部草稿 ID，主循环逐个删除
  assert.match(
    sh,
    /"draft:" \+ \(\(\$matches \| map\(select\(\.draft == true\) \| \.id \| tostring\) \| join\(" "\)\)\)/
  );
  assert.match(sh, /draft_ids=\$\{state#draft:\}/);
  assert.match(sh, /for draft_id in \$draft_ids; do/);

  // 2) 行为：真实执行 draft:* 分支，fake gh 记录 DELETE 次数
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-r9-release-"));
  try {
    const logFile = path.join(dir, "gh-calls.log");
    const fakeGh = path.join(dir, "gh");
    fs.writeFileSync(
      fakeGh,
      `#!/usr/bin/env sh\nprintf '%s\\n' "$*" >> "${logFile.replace(/\\/g, "/")}"\nexit 0\n`,
      { mode: 0o755 }
    );
    const branchStart = sh.indexOf("    draft:*)");
    const bodyStart = sh.indexOf("\n", branchStart) + 1;
    const branchEnd = sh.indexOf("      ;;", bodyStart);
    assert.ok(branchStart > 0 && branchEnd > bodyStart, "应能定位 draft:* 分支");
    // 只取分支体：case 标签本身在 case 语句之外是语法错误
    const branchSrc = sh.slice(bodyStart, branchEnd);
    const script = `state="draft:111 222"\ntag="v1.2.3"\n${branchSrc}\n`;
    const scriptFile = path.join(dir, "run.sh");
    fs.writeFileSync(scriptFile, script, "utf8");

    const { spawnSync } = await import("node:child_process");
    const res = spawnSync("sh", [scriptFile], {
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH || ""}` },
      encoding: "utf8"
    });
    assert.equal(res.status, 0, `draft 分支必须成功执行：${res.stderr || ""}`);
    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
    assert.deepEqual(
      calls,
      [
        "api -X DELETE repos/{owner}/{repo}/releases/111",
        "api -X DELETE repos/{owner}/{repo}/releases/222"
      ],
      "两个残留草稿必须都被删除"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// [AUDIT-R10] 第十二轮：无 AbortSignal.any 的运行时必须同时保留每请求超时与停机中止
// ---------------------------------------------------------------------------
test("[AUDIT-R10-1] 停机信号组合：缺失 AbortSignal.any 时不得丢掉 --timeout-ms", async () => {
  const dlSrc = readScript("scripts/download-images-direct.mjs");
  const repairImagesSrc = readScript("scripts/repair-local-images.mjs");

  for (const [name, src] of [
    ["download-images-direct", dlSrc],
    ["repair-local-images", repairImagesSrc]
  ]) {
    const fnSrc = extractFunction(src, "composeRequestSignal");
    assert.ok(fnSrc.includes("AbortSignal.timeout(timeoutMs)"), `${name} 必须保留每请求超时`);
    assert.ok(fnSrc.includes("shutdownController.signal"), `${name} 必须合并停机信号`);
    assert.ok(
      fnSrc.includes("const controller = new AbortController();"),
      `${name} 缺失 AbortSignal.any 时必须手动 race`
    );

    // 1) 模拟旧运行时（无 AbortSignal.any）：超时必须仍然生效
    const legacyCtx = vm.createContext({
      AbortSignal: { timeout: ms => AbortSignal.timeout(ms) },
      AbortController,
      shutdownController: new AbortController()
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__compose = composeRequestSignal;`, legacyCtx);
    const timeoutOnly = legacyCtx.__compose(40);
    await new Promise(r => setTimeout(r, 250));
    assert.equal(timeoutOnly.aborted, true, `${name}：无 AbortSignal.any 时 --timeout-ms 必须仍然中止`);

    // 2) 停机信号同样必须立即中止
    const shutdownCtx = vm.createContext({
      AbortSignal: { timeout: ms => AbortSignal.timeout(ms) },
      AbortController,
      shutdownController: new AbortController()
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__compose = composeRequestSignal;`, shutdownCtx);
    const longLived = shutdownCtx.__compose(60_000);
    assert.equal(longLived.aborted, false);
    shutdownCtx.shutdownController.abort();
    assert.equal(longLived.aborted, true, `${name}：停机信号必须立即中止在途请求`);

    // 3) 现代运行时（AbortSignal.any 可用）两条路径都必须工作
    const modernCtx = vm.createContext({
      AbortSignal,
      AbortController,
      shutdownController: new AbortController()
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__compose = composeRequestSignal;`, modernCtx);
    const modern = modernCtx.__compose(60_000);
    modernCtx.shutdownController.abort();
    assert.equal(modern.aborted, true, `${name}：AbortSignal.any 路径同样必须响应停机`);

    // 4) 调用点必须走统一组合函数（不得再只回退到停机信号）
    assert.match(src, /const signal = composeRequestSignal\(timeoutMs\);/, `${name} 必须统一使用组合信号`);
    assert.doesNotMatch(
      src,
      /:\s*shutdownController\.signal;/,
      `${name} 绝不得把停机信号当作唯一 signal（会丢掉超时）`
    );
  }
});

