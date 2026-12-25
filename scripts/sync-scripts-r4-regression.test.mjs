/**
 * 模块化回归测试（从 PR #15 拆分，纯静态 / vm 隔离执行，绝不 import 目标脚本）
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

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode ?? 1);
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve(code ?? 1));
  });
}

const uploadSrc = readScript("scripts/upload-to-cloudflare.mjs");
const harvestSrc = readScript("scripts/full-local-harvest.mjs");
const localSyncSrc = readScript("scripts/local-sync.mjs");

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
    // VM 纯 mock 子进程不会维持事件循环句柄；屏蔽 timer.unref() 避免 Node 22 误判事件循环已空提前取消测试
    const vmSetTimeout = (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      return { __timer: t, unref() {} };
    };
    const vmClearTimeout = h => clearTimeout(h && h.__timer ? h.__timer : h);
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
    const stopCtx = vm.createContext({ setTimeout: vmSetTimeout, clearTimeout: vmClearTimeout });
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


test("[AUDIT-R5H-Sync] harvest 死亡 PID 锁 fail-closed、upload 导出信号清理、local-sync 脱敏与 0600 权限", async () => {
  const osMod = await import("node:os");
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
});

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
    const vmSetTimeout = (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      return { __timer: t, unref() {} };
    };
    const vmClearTimeout = h => clearTimeout(h && h.__timer ? h.__timer : h);
    const ctx = vm.createContext({
      setTimeout: vmSetTimeout,
      clearTimeout: vmClearTimeout,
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


test("[AUDIT-R8-4-Sync] local-sync / full-local-harvest：凭据不再落盘 INPUT.json，改走子进程 env", async () => {
  const harvest = readScript("scripts/full-local-harvest.mjs");
  const localSync = readScript("scripts/local-sync.mjs");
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
});

test("[AUDIT-R9-3-Upload] upload-to-cloudflare _mf_objects.size 严格校验：0 / 负数 / 非数字字符串一律拦截", async () => {
  const upload = readScript("scripts/upload-to-cloudflare.mjs");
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
