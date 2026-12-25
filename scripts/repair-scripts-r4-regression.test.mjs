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

const repairImagesSrc = readScript("scripts/repair-local-images.mjs");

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


test("[AUDIT-R5H-Repair] download SVG 白名单、smoke 状态探测与锁前登记、saveProgress/loadProgress 断点保护", async () => {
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


test("[R5D-GapRepair] repair-upvotes-and-gaps Task 1 必须带 forceRewriteBody: true", () => {
  const gapRepairSrc = readScript("scripts/repair-upvotes-and-gaps.mjs");
  assert.match(gapRepairSrc, /postWorker\("\/ingest\/content", \{ \.\.\.payload, forceRewriteBody: true \}, secret\)/);
});
