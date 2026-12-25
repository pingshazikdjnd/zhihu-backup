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


test("[AUDIT-R5C] zhihu-fetch safeText：z_c0 脱敏停在 ;/&/空白，保留 code=106 诊断标记", () => {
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
});

test("[AUDIT-R8-4-Crawler] 爬虫凭据读取：input 优先、环境变量兜底（向后兼容）", async () => {
  const { crawlerJs } = await compileCrawlerForTest();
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
