import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsRequire = createRequire(path.join(repoRoot, "apps", "web", "package.json"));
const tsModule = await import(pathToFileURL(tsRequire.resolve("typescript")).href);
const ts = tsModule.default ?? tsModule;

const tempDir = mkdtempSync(path.join(os.tmpdir(), "zhihu-web-crawler-test-"));
process.on("exit", () => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

async function importTs(relPath) {
  const abs = path.join(repoRoot, relPath);
  const out = ts.transpileModule(readFileSync(abs, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const safeRel = relPath.replace(/[^a-zA-Z0-9._-]/g, "__");
  const dest = path.join(tempDir, `${safeRel}.mjs`);
  writeFileSync(dest, out, "utf8");
  return import(pathToFileURL(dest).href);
}

let crawlerCoreOutDir = null;
function ensureCrawlerCoreTranspiled() {
  if (crawlerCoreOutDir) return crawlerCoreOutDir;
  const srcRoot = path.join(repoRoot, "apps", "apify-crawler", "src", "core");
  const outRoot = path.join(tempDir, "crawler-core");
  mkdirSync(outRoot, { recursive: true });
  writeFileSync(path.join(outRoot, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  const walk = (srcDir, outDir) => {
    mkdirSync(outDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = path.join(srcDir, entry.name);
      if (entry.isDirectory()) {
        walk(srcPath, path.join(outDir, entry.name));
      } else if (entry.name.endsWith(".ts")) {
        const out = ts.transpileModule(readFileSync(srcPath, "utf8"), {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
        }).outputText;
        writeFileSync(path.join(outDir, entry.name.replace(/\.ts$/, ".js")), out, "utf8");
      }
    }
  };
  walk(srcRoot, outRoot);
  crawlerCoreOutDir = outRoot;
  return outRoot;
}

function importCrawlerCore(relJsPath) {
  const root = ensureCrawlerCoreTranspiled();
  return import(pathToFileURL(path.join(root, relJsPath)).href);
}

test("wrangler.toml preserves D1 DB & R2 BUCKET bindings and ordered migrations", () => {
  const toml = readFileSync(path.join(repoRoot, "apps", "worker", "wrangler.toml"), "utf8");
  assert.match(toml, /binding\s*=\s*"DB"/);
  assert.match(toml, /binding\s*=\s*"BUCKET"/);

  const migrations = readdirSync(path.join(repoRoot, "apps", "worker", "migrations"))
    .filter(f => f.endsWith(".sql"))
    .sort();
  assert.ok(migrations.length >= 10, "All SQL migrations must be present");
  assert.equal(migrations[0], "0000_schema.sql");
});

test("Crawler and local-sync contracts remain intact and core/ is browser-extension ready", () => {
  const crawlerCoreDir = path.join(repoRoot, "apps", "apify-crawler", "src", "core");
  const crawlerRuntimeDir = path.join(repoRoot, "apps", "apify-crawler", "src", "runtime");
  const collectTsFiles = dir => {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsFiles(full));
      else if (entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  };
  const coreFiles = collectTsFiles(crawlerCoreDir);
  assert.ok(coreFiles.length >= 8, "Crawler core/ must contain modular platform-agnostic files");

  // 浏览器插件就绪边界：src/core/** 与 packages/shared/src/content-hash.ts 严禁导入 node:* / playwright / apify
  const forbiddenMod = String.raw`(?:node:[^"'\s]+|playwright(?:\/[^"'\s]+)?|apify(?:\/[^"'\s]+)?|crawlee(?:\/[^"'\s]+)?|(?:fs|path|os|crypto)(?:\/[^"'\s]+)?)`;
  const forbiddenImportRe = new RegExp(
    `(?:from\\s+["']${forbiddenMod}["']|require\\(\\s*["']${forbiddenMod}["']\\s*\\)|import\\s*\\(\\s*["']${forbiddenMod}["']\\s*\\))`
  );
  for (const badSample of [
    `import fs from "node:fs";`,
    `import { readFile } from "node:fs/promises";`,
    `const p = require("node:path");`,
    `const c = await import("node:crypto");`,
    `import { chromium } from "playwright";`
  ]) {
    assert.equal(forbiddenImportRe.test(badSample), true, `forbiddenImportRe must detect ${badSample}`);
  }
  for (const file of [...coreFiles, path.join(repoRoot, "packages", "shared", "src", "content-hash.ts")]) {
    const src = readFileSync(file, "utf8");
    assert.equal(forbiddenImportRe.test(src), false, `Browser-extension-ready file must not import Node/Playwright/Apify: ${file}`);
  }

  const allCrawlerSrc = [
    readFileSync(path.join(repoRoot, "apps", "apify-crawler", "src", "main.ts"), "utf8"),
    ...coreFiles.map(f => readFileSync(f, "utf8")),
    ...collectTsFiles(crawlerRuntimeDir).map(f => readFileSync(f, "utf8"))
  ].join("\n");

  for (const endpoint of [
    "/ingest/check-existing",
    "/ingest/content",
    "/ingest/comments-by-root",
    "/ingest/collection-snapshot",
    "/ingest/comment-refresh-queue/ack",
    "/ingest/sync-state",
    "/ingest/sync-lock/release",
    "/ingest/followed-users",
    "/ingest/followed-user-progress",
    "/api/recommend/evaluate-following"
  ]) {
    assert.ok(allCrawlerSrc.includes(endpoint), `crawler src must reference ${endpoint}`);
  }

  // 收藏夹爬虫永不自动移除条目：collections.ts 必须恒传 incremental: true
  const collectionsSrc = readFileSync(path.join(crawlerCoreDir, "scrapers", "collections.ts"), "utf8");
  assert.match(collectionsSrc, /incremental:\s*true/);
  assert.equal(/incremental:\s*false/.test(collectionsSrc), false, "collections scraper must never auto-remove items");

  const localSync = readFileSync(path.join(repoRoot, "scripts", "local-sync.mjs"), "utf8");
  for (const endpoint of ["/ingest/sync-lock/acquire", "/ingest/sync-lock/release", "/ingest/sync-state"]) {
    assert.ok(localSync.includes(endpoint), `local-sync.mjs must reference ${endpoint}`);
  }
  assert.ok(localSync.includes("refresh-queue"), "local-sync.mjs must support --type=refresh-queue");
  assert.ok(localSync.includes("commentRefreshQueue"), "local-sync.mjs must forward commentRefreshQueue");
});

test("Shared content-hash and crawler core content-hash produce identical hashes across edge cases", async () => {
  const sharedHash = await importTs("packages/shared/src/content-hash.ts");
  const crawlerHash = await importTs("apps/apify-crawler/src/core/content-hash.ts");
  assert.notEqual(
    sharedHash.computeIngestContentHash,
    crawlerHash.computeIngestContentHash,
    "importTs must load distinct modules for shared vs crawler content-hash"
  );

  const cases = [
    {
      md: "",
      html: `<p data-pid="abc">你好世界</p><img src="https://pic1.zhimg.com/v2-abc123_720w.jpg?source=1940ef5c&amp;foo=1" />`,
      excerpt: "你好世界"
    },
    {
      md: "",
      html: `<p data-pid="xyz">你好世界</p><img src='https://picx.zhimg.com/v2-abc123_1440w.jpg?sig=999&#38;bar=2' />`,
      excerpt: "你好世界"
    },
    {
      md: "",
      html: `<p>无扩展名外链与站内路径</p><img src="https://pic2.zhimg.com/no-ext-path" /><img src="/api/images/${"b".repeat(64)}.png" />`,
      excerpt: ""
    },
    {
      md: "",
      html: "",
      excerpt: "仅摘要兜底测试"
    }
  ];

  // 前两条仅 CDN 子域 / 尺寸后缀 / 签名 query / data-pid 不同，必须算出完全相同的哈希
  const h0Shared = await sharedHash.computeIngestContentHash(cases[0].md, cases[0].html, cases[0].excerpt);
  const h1Shared = await sharedHash.computeIngestContentHash(cases[1].md, cases[1].html, cases[1].excerpt);
  assert.equal(h0Shared, h1Shared, "CDN subdomain, _720w/_1440w, query signature, and data-pid must normalize to same hash");

  for (const c of cases) {
    const a = await sharedHash.computeIngestContentHash(c.md, c.html, c.excerpt);
    const b = await crawlerHash.computeIngestContentHash(c.md, c.html, c.excerpt);
    assert.equal(a, b, "packages/shared and crawler core/content-hash must match byte-for-byte");
  }

  // 超过 50 张图的上限边界：前 50 张改写、第 51 张保持外链，两端仍必须逐字节一致
  const manyImgs = Array.from({ length: 55 }, (_, i) => `<img src="https://picx.zhimg.com/v2-img-${i}.jpg?q=${i}" />`).join("");
  assert.equal(
    await sharedHash.computeIngestContentHash("", manyImgs, ""),
    await crawlerHash.computeIngestContentHash("", manyImgs, "")
  );
});

test("Web settings-sections pure merge preserves dirty sections", async () => {
  const mod = await importTs("apps/web/src/lib/settings-sections.ts");
  assert.deepEqual(mod.getDirtySectionsFromPatch({ imageQuality: "high" }), ["image"]);
  assert.deepEqual(mod.getDirtySectionsFromPatch({ fallbackAiBaseUrl: "https://api.example.com/v1" }), ["ai"]);

  const local = { ...mod.DEFAULT_CFG, imageQuality: "compressed", commentsUpvotes: "full" };
  const incoming = { ...mod.DEFAULT_CFG, imageQuality: "original", commentsUpvotes: "hot", updatedAt: "2026-12-27T00:00:00Z" };
  const merged = mod.mergeCleanSections(local, incoming, ["comments"]);
  assert.equal(merged.imageQuality, "compressed", "Dirty image section must not be overwritten");
  assert.equal(merged.commentsUpvotes, "hot", "Clean comments section must update");
  assert.equal(merged.updatedAt, "2026-12-27T00:00:00Z");

  // upvotesIncrementalDays dirty tracking + undefined/legacy normalization
  assert.deepEqual(mod.getDirtySectionsFromPatch({ upvotesIncrementalDays: 30 }), ["comments"]);
  const merged30 = mod.mergeCleanSections(mod.DEFAULT_CFG, { ...mod.DEFAULT_CFG, upvotesIncrementalDays: 30 }, ["comments"]);
  assert.equal(merged30.upvotesIncrementalDays, 30);
  const mergedUndef = mod.mergeCleanSections(merged30, { ...mod.DEFAULT_CFG, upvotesIncrementalDays: undefined }, ["comments"]);
  assert.equal(mergedUndef.upvotesIncrementalDays, 0);
});

test("Web root-comment-pager handles degraded pages and cursor advancement", async () => {
  const pager = await importTs("apps/web/src/lib/root-comment-pager.ts");
  const init = pager.createRootCommentPagerState([{ id: "r1" }, { id: "r2" }], true, "cur-1", false);
  assert.equal(init.committedCount, 2);
  assert.equal(init.cursor, "cur-1");

  const req = pager.buildNextRootCommentsRequest(init, 20);
  assert.equal(req.cursor, "cur-1");
  assert.match(pager.buildRootCommentsQueryPath("answer:1", req), /cursor=cur-1/);

  // Degraded page must not advance committedCount or cursor
  const degraded = pager.applyRootCommentsPage(init, { data: [{ id: "r3" }], hasMore: true, degraded: true }, 20);
  assert.equal(degraded.committedCount, 2);
  assert.equal(degraded.cursor, "cur-1");
  assert.equal(degraded.items.length, 3);

  // Recovered page replaces provisional tail cleanly
  const recovered = pager.applyRootCommentsPage(
    degraded,
    { data: [{ id: "r4" }], hasMore: false, nextCursor: "cur-2", degraded: false },
    20
  );
  assert.deepEqual(recovered.items.map(i => i.id), ["r1", "r2", "r4"]);
  assert.equal(recovered.committedCount, 3);
  assert.equal(recovered.cursor, "cur-2");
});

test("Pages _worker.js enforces /ingest Bearer gate and HTML-only CSP", async () => {
  const workerMod = await import(pathToFileURL(path.join(repoRoot, "apps", "web", "public", "_worker.js")).href);
  const gateway = workerMod.default;
  let apiCalled = false;
  const env = {
    API: {
      async fetch() {
        apiCalled = true;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    },
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/assets/app.js") {
          return new Response("console.log(1)", { status: 200, headers: { "content-type": "application/javascript" } });
        }
        return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }
    }
  };

  const blockedIngest = await gateway.fetch(new Request("https://zhihu-backup.pages.dev/ingest/content"), env);
  assert.equal(blockedIngest.status, 404);
  assert.equal(apiCalled, false);

  const lowerBearerIngest = await gateway.fetch(
    new Request("https://zhihu-backup.pages.dev/ingest/content", {
      headers: { authorization: "bearer token" }
    }),
    env
  );
  assert.equal(lowerBearerIngest.status, 404);
  assert.equal(apiCalled, false);

  const okIngest = await gateway.fetch(
    new Request("https://zhihu-backup.pages.dev/ingest/content", {
      headers: { authorization: "Bearer token" }
    }),
    env
  );
  assert.equal(okIngest.status, 200);
  assert.equal(apiCalled, true);

  const htmlRes = await gateway.fetch(new Request("https://zhihu-backup.pages.dev/"), env);
  assert.ok(htmlRes.headers.get("content-security-policy")?.includes("default-src 'self'"));

  const assetRes = await gateway.fetch(new Request("https://zhihu-backup.pages.dev/assets/app.js"), env);
  assert.equal(assetRes.headers.get("content-security-policy"), null);
  assert.match(assetRes.headers.get("cache-control") || "", /immutable/);
});

test("Shared htmlToPlainText and web format helpers prevent entity double-unescaping and tag leaks", async () => {
  const sharedText = await importTs("packages/shared/src/text.ts");
  assert.equal(sharedText.htmlToPlainText("<p>&amp;lt;script&amp;gt;</p>"), "&lt;script&gt;");
  assert.equal(sharedText.htmlToPlainText("<p>摘要内容</p><a data-hash=\"abc"), "摘要内容");
  assert.equal(sharedText.htmlToPlainText("当 GDP 增速 < 5% 时，市场更谨慎"), "当 GDP 增速 < 5% 时，市场更谨慎");
  assert.equal(sharedText.htmlToPlainText("前缀<script>alert(1)"), "前缀");
  assert.equal(sharedText.htmlToPlainText("A<script>x</script >B"), "A B");
  assert.equal(sharedText.htmlToPlainText("İ<SCRIPT>evil()</SCRIPT>正常文本"), "İ 正常文本");

  const webFormat = await importTs("apps/web/src/lib/format.ts");
  assert.equal(webFormat.stripHtmlToText("测试&nbsp;文本<a href=\"https://x"), "测试 文本");
  assert.equal(webFormat.stripHtmlToText("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
  assert.equal(webFormat.stripHtmlToText("条件 a < 3 && b > 1 保留完整"), "条件 a < 3 && b > 1 保留完整");
  assert.equal(webFormat.stripHtmlToText("<!-- 隐藏注释 --><b>加粗</b>正文"), "加粗 正文");
  assert.equal(webFormat.stripLeadingEmoji("🔴 高危预警 · 🏷️ 标签"), "高危预警 · 标签");
});

test("Crawler runtime behavior: WorkerClient 409 lock fencing vs 404 fallback, pinned comment watermark, and upvotes truncation safety", async () => {
  const workerClientMod = await importCrawlerCore("worker-client.js");
  const engineMod = await importCrawlerCore("engine.js");
  const commentsMod = await importCrawlerCore("comments.js");
  const upvotesMod = await importCrawlerCore(path.join("scrapers", "upvotes.js"));

  const origFetch = globalThis.fetch;
  try {
    // 1. WorkerClient.checkExisting: 409 sync_lock_lost must trip circuitBroken + onSyncLockLost (NOT swallow!)
    {
      let lockLostCalled = false;
      const stats = engineMod.createInitialStats();
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: "sync lock lost" }), { status: 409 });
      const client = new workerClientMod.WorkerClient({
        apiUrl: "https://worker.example.com",
        apiSecret: "sec",
        syncOwnerId: "owner-1",
        stats,
        hooks: { onSyncLockLost: () => { lockLostCalled = true; } }
      });
      await assert.rejects(() => client.checkExisting(["answer:1"]), /sync_lock_lost/);
      assert.equal(stats.circuitBroken, true);
      assert.equal(lockLostCalled, true);
    }

    // 2. WorkerClient.post: 409 { conflict: true } (FollowedUsersConflictError) must NOT mark sync_lock_lost
    {
      let lockLostCalled = false;
      const stats = engineMod.createInitialStats();
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: "conflict", conflict: true }), { status: 409 });
      const client = new workerClientMod.WorkerClient({
        apiUrl: "https://worker.example.com",
        apiSecret: "sec",
        syncOwnerId: "owner-1",
        stats,
        hooks: { onSyncLockLost: () => { lockLostCalled = true; } }
      });
      await assert.rejects(() => client.sendFollowedUsers([], false));
      assert.equal(lockLostCalled, false);
      assert.equal(stats.circuitBroken, false);
    }

    // 3. WorkerClient.checkExisting: HTTP 404 degrades gracefully to empty map for older Workers
    {
      const stats = engineMod.createInitialStats();
      globalThis.fetch = async () => new Response("Not Found", { status: 404 });
      const client = new workerClientMod.WorkerClient({
        apiUrl: "https://worker.example.com",
        apiSecret: "sec",
        stats
      });
      const res = await client.checkExisting(["answer:1"], { includeUpvotes: true });
      assert.deepEqual(res, { existing: {}, upvotes: {} });
    }

    // 4. comments.ts: 3 pinned known roots at head of order_by=ts must NOT early-stop before new chronological roots!
    {
      const stats = engineMod.createInitialStats();
      const postedRoots = [];
      const mockWorker = {
        postCommentsByRoot: async (_pk, roots) => {
          postedRoots.push(...roots.map(r => r.id));
          return { batches: 1, roots: roots.length, children: 0, aborted: false };
        }
      };
      const mockTransport = {
        getJson: async () => ({
          status: 200,
          json: {
            paging: { is_end: true },
            data: [
              { id: "100", top: true, content: "置顶1", child_comment_count: 0, vote_count: 10 },
              { id: "101", top: true, content: "置顶2", child_comment_count: 0, vote_count: 10 },
              { id: "102", top: true, content: "置顶3", child_comment_count: 0, vote_count: 10 },
              { id: "200", top: false, content: "真正的新评论", child_comment_count: 0, vote_count: 1 },
              { id: "103", top: false, content: "老评论1", child_comment_count: 0, vote_count: 0 }
            ]
          }
        })
      };
      const outcome = await commentsMod.syncCommentsForContent(
        {
          transport: mockTransport,
          worker: mockWorker,
          stats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        "answer",
        "9001",
        "full",
        5,
        {
          watermarkState: {
            storedRoots: 4,
            hasIncompleteRoot: false,
            degraded: false,
            knownRootIds: new Set(["100", "101", "102", "103"]),
            knownRootChildCounts: new Map([["100", 0], ["101", 0], ["102", 0], ["103", 0]]),
            newestRootId: "103"
          }
        }
      );
      assert.equal(outcome, "ok");
      assert.deepEqual(postedRoots, ["200"], "Pinned roots must not block capturing new chronological root 200");
    }

    // 5. upvotes.ts: truncated content whose detail fetch fails must NEVER overwrite existing full content
    {
      const stats = engineMod.createInitialStats();
      const sentPayloads = [];
      const mockWorker = {
        checkExisting: async () => ({
          existing: {
            "answer:500": {
              contentHash: "full-body-hash",
              title: "旧标题",
              commentCount: 1,
              archivedCommentCount: 1,
              voteupCount: 10,
              updatedTime: null,
              isCollapsed: false,
              collapseReason: null,
              commentStatus: null,
              commentStatusText: null,
              isLabeled: false,
              hasBody: true,
              hasMainComments: true
            }
          },
          upvotes: {}
        }),
        sendContent: async payload => { sentPayloads.push(payload); return { ok: true }; },
        sendUpvote: async () => ({ created: true }),
        updateUpvotesCursor: async () => {}
      };
      const mockTransport = {
        getJson: async url => {
          if (url.includes("/activities")) {
            return {
              status: 200,
              json: {
                paging: { is_end: true },
                data: [
                  {
                    action_text: "赞同了回答",
                    created_time: Math.floor(Date.now() / 1000),
                    target: {
                      type: "answer",
                      id: 500,
                      question: { id: 50, title: "新标题触发上传" },
                      content: "<p>被截断的200字摘要...</p>",
                      excerpt: "被截断的200字摘要...",
                      content_need_truncated: true,
                      voteup_count: 10,
                      comment_count: 1
                    }
                  }
                ]
              }
            };
          }
          throw new Error("detail 404");
        }
      };
      await upvotesMod.runUpvotesScraper({
        transport: mockTransport,
        worker: mockWorker,
        stats,
        cfg: engineMod.normalizeSyncConfig({ upvotesIncrementalDays: 0, commentsUpvotes: "none" }),
        zhihuUsername: "tester",
        isFast: true,
        runSeenContentPks: new Set(),
        commentCtx: {
          transport: mockTransport,
          worker: mockWorker,
          stats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        sanitizeError: e => String(e)
      });
      assert.equal(sentPayloads.length, 1);
      assert.equal(sentPayloads[0].contentHtml, "", "Unresolved truncated payload must send empty contentHtml so Worker preserves existing full R2 HTML");
    }

    // 6. refresh-queue vs repair-comments: log protocol, order_by=score fallback non-ack, and refreshedThisRun growth check
    {
      const rqMod = await importCrawlerCore("scrapers/refresh-queue.js");
      const logs = [];
      const origLog = console.log;
      console.log = (...args) => logs.push(args.map(String).join(" "));
      try {
        // 6a) repair-comments outputs repair regex line with [status=...]
        const repairStats = engineMod.createInitialStats();
        const repairSum = await rqMod.runCommentRepairScraper(
          {
            worker: {
              postCommentsByRoot: async () => ({ batches: 1, roots: 1, children: 0, aborted: false }),
              ackRefreshQueue: async () => { throw new Error("repair must not ack"); }
            },
            stats: repairStats,
            commentCtx: {
              transport: {
                getJson: async () => ({
                  status: 200,
                  json: { paging: { is_end: true }, data: [{ id: "1", content: "ok", child_comment_count: 0, vote_count: 1 }] }
                })
              },
              worker: { postCommentsByRoot: async () => ({ batches: 1, roots: 1, children: 0, aborted: false }) },
              stats: repairStats,
              sanitizeError: e => String(e),
              commentSyncIncomplete: new Set(),
              commentSyncConverged: new Set()
            },
            sanitizeError: e => String(e)
          },
          ["answer:101"]
        );
        assert.equal(repairSum.ok, 1);
        assert.ok(
          logs.some(l => /🩹\s*评论补采进度\s*1\/1（answer:101）\[status=ok\]/.test(l)),
          `Expected repair log line, got: ${logs.join(" | ")}`
        );

        // 6b) refresh-queue must NOT ack when order_by=ts falls back to order_by=score (partial: true)
        const acked = [];
        const rqStats = engineMod.createInitialStats();
        const rqCommentCtx = {
          transport: {
            getJson: async url => {
              if (url.includes("order_by=ts")) {
                return { status: 200, json: { paging: { is_end: false }, data: [] } };
              }
              return {
                status: 200,
                json: { paging: { is_end: true }, data: [{ id: "2", content: "score fallback", child_comment_count: 0, vote_count: 5 }] }
              };
            }
          },
          worker: { postCommentsByRoot: async () => ({ batches: 1, roots: 1, children: 0, aborted: false }) },
          stats: rqStats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set(),
          refreshedThisRun: new Set()
        };
        const rqSum = await rqMod.runRefreshQueueScraper(
          {
            worker: { ackRefreshQueue: async pks => acked.push(...pks) },
            stats: rqStats,
            commentCtx: rqCommentCtx,
            sanitizeError: e => String(e)
          },
          ["answer:202"]
        );
        assert.equal(rqSum.failed, 1);
        assert.deepEqual(acked, [], "refresh-queue must NOT ack when reconciliation fell back to order_by=score");
        assert.equal(rqCommentCtx.refreshedThisRun.has("answer:202"), false);
      } finally {
        console.log = origLog;
      }
    }

    // 7. planCommentSync (hasIncompleteRoot, refreshedThisRun count growth, sparse mainRootCount) & watermark delta accounting
    {
      const stats = engineMod.createInitialStats();
      let fetchStateCalls = 0;
      const baseExisting = {
        contentHash: "h1",
        title: "标题",
        commentCount: 10,
        archivedCommentCount: 10,
        voteupCount: 1,
        updatedTime: null,
        isCollapsed: false,
        collapseReason: null,
        commentStatus: null,
        commentStatusText: null,
        isLabeled: false,
        hasBody: true,
        hasMainComments: true
      };
      const ctx = {
        transport: { getJson: async () => ({ status: 200, json: {} }) },
        worker: {
          fetchStoredCommentState: async () => {
            fetchStateCalls++;
            return {
              storedRoots: 2,
              hasIncompleteRoot: true,
              degraded: false,
              hasMore: false,
              knownRootIds: new Set(["10", "11"]),
              knownRootChildCounts: new Map([["10", 0], ["11", 0]]),
              newestRootId: "11"
            };
          }
        },
        stats,
        sanitizeError: e => String(e),
        commentSyncIncomplete: new Set(),
        commentSyncConverged: new Set(),
        refreshedThisRun: new Set(["answer:301"])
      };

      // refreshedThisRun skips when count <= existing, but proceeds when count > existing
      const skipRefreshed = await commentsMod.planCommentSync(ctx, "answer:301", 10, baseExisting, "full", { isFast: true });
      assert.equal(skipRefreshed.action, "skip");
      const growRefreshed = await commentsMod.planCommentSync(ctx, "answer:301", 12, baseExisting, "full", { isFast: true });
      assert.equal(growRefreshed.action, "full", "hasIncompleteRoot=true on comment growth must fall back to full");

      // sparse mainRootCount detection on non-fast full sync
      const sparseCtx = {
        ...ctx,
        refreshedThisRun: new Set(),
        worker: {
          fetchStoredCommentState: async () => ({
            storedRoots: 2,
            hasIncompleteRoot: false,
            degraded: false,
            hasMore: false,
            knownRootIds: new Set(["1", "2"]),
            knownRootChildCounts: new Map([["1", 1], ["2", 1]]),
            newestRootId: "2"
          })
        }
      };
      const sparsePlan = await commentsMod.planCommentSync(
        sparseCtx,
        "answer:302",
        20,
        { ...baseExisting, commentCount: 20, archivedCommentCount: 20, mainRootCount: 2 },
        "full",
        { isFast: false, commentOffloadActive: false }
      );
      assert.equal(sparsePlan.action, "full");

      // sparse mainRootCount detection must also run in --fast mode when coverage is insufficient
      const fastSparsePlan = await commentsMod.planCommentSync(
        sparseCtx,
        "answer:302b",
        20,
        { ...baseExisting, commentCount: 20, archivedCommentCount: 20, mainRootCount: 2 },
        "full",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastSparsePlan.action, "full", "--fast mode must backfill sparse missing roots");

      // --fast sparse check skips when stored roots + child comments already cover incomingCount
      const coveredSparseCtx = {
        ...sparseCtx,
        worker: {
          fetchStoredCommentState: async () => ({
            storedRoots: 2,
            hasIncompleteRoot: false,
            degraded: false,
            hasMore: false,
            knownRootIds: new Set(["1", "2"]),
            knownRootChildCounts: new Map([["1", 9], ["2", 9]]),
            newestRootId: "2"
          })
        }
      };
      const fastCoveredPlan = await commentsMod.planCommentSync(
        coveredSparseCtx,
        "answer:302c",
        20,
        { ...baseExisting, commentCount: 20, archivedCommentCount: 20, mainRootCount: 2 },
        "full",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastCoveredPlan.action, "skip", "--fast sparse check must skip when covered >= incomingCount");

      // comment-drop deletion reconcile remains non-fast only
      const fastDropPlan = await commentsMod.planCommentSync(
        sparseCtx,
        "answer:302d",
        18,
        { ...baseExisting, commentCount: 20, archivedCommentCount: 20, mainRootCount: 18 },
        "full",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastDropPlan.action, "skip", "comment-drop reconcile must stay disabled in --fast mode");

      // --fast mode with unchanged commentCount confirms live merged state before retrying incomplete child threads
      const fastIncompleteCtx = { ...sparseCtx, worker: ctx.worker };
      const fastBeforeCalls = fetchStateCalls;
      const fastIncompleteMainPlan = await commentsMod.planCommentSync(
        fastIncompleteCtx,
        "answer:304",
        10,
        { ...baseExisting, commentCount: 10, hasIncompleteMainComments: true },
        "full",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastIncompleteMainPlan.action, "full");
      assert.equal(fetchStateCalls, fastBeforeCalls + 1, "hasIncompleteMainComments should confirm via stored state");

      // Stale main-D1 incomplete flag resolved by soft-delete or active offload must skip in --fast mode
      const fastStaleResolvedPlan = await commentsMod.planCommentSync(
        sparseCtx,
        "answer:304b",
        10,
        { ...baseExisting, commentCount: 10, hasIncompleteMainComments: true },
        "full",
        { isFast: true, commentOffloadActive: true }
      );
      assert.equal(fastStaleResolvedPlan.action, "skip");

      // Probe failure or degraded state must conservatively keep retry
      const fastProbeFailedPlan = await commentsMod.planCommentSync(
        {
          ...sparseCtx,
          worker: { fetchStoredCommentState: async () => null }
        },
        "answer:304c",
        10,
        { ...baseExisting, commentCount: 10, hasIncompleteMainComments: true },
        "full",
        { isFast: true, commentOffloadActive: true }
      );
      assert.equal(fastProbeFailedPlan.action, "full");

      // Non-fast sparse check after hasIncompleteMainComments confirmation must not reuse limit=5 probe
      const probedLimits = [];
      const nonFastSparseCtx = {
        ...sparseCtx,
        worker: {
          fetchStoredCommentState: async (_pk, opts) => {
            probedLimits.push(opts?.limit ?? 0);
            return {
              storedRoots: opts?.limit === 5 ? 5 : 50,
              hasIncompleteRoot: false,
              degraded: false,
              hasMore: true,
              knownRootIds: new Set(["1", "2"]),
              knownRootChildCounts: new Map([["1", 1], ["2", 1]]),
              newestRootId: "2"
            };
          }
        }
      };
      const nonFastSparsePlan = await commentsMod.planCommentSync(
        nonFastSparseCtx,
        "answer:304d",
        100,
        { ...baseExisting, commentCount: 100, archivedCommentCount: 100, mainRootCount: 10, hasIncompleteMainComments: true },
        "full",
        { isFast: false, commentOffloadActive: false }
      );
      assert.equal(nonFastSparsePlan.action, "skip");
      assert.deepEqual(probedLimits, [5, 50]);

      const fastClosedIncompletePlan = await commentsMod.planCommentSync(
        fastIncompleteCtx,
        "answer:305",
        10,
        { ...baseExisting, commentCount: 10, commentStatus: "closed", hasIncompleteMainComments: true },
        "full",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastClosedIncompletePlan.action, "skip");

      const fastHotIncompletePlan = await commentsMod.planCommentSync(
        fastIncompleteCtx,
        "answer:306",
        10,
        { ...baseExisting, commentCount: 10, hasIncompleteMainComments: true },
        "hot",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastHotIncompletePlan.action, "skip");

      const fastProbedIncompletePlan = await commentsMod.planCommentSync(
        fastIncompleteCtx,
        "answer:307",
        10,
        { ...baseExisting, commentCount: 10, hasMainComments: false, hasIncompleteMainComments: false },
        "full",
        { isFast: true, commentOffloadActive: false }
      );
      assert.equal(fastProbedIncompletePlan.action, "full");
      assert.equal(fetchStateCalls, fastBeforeCalls + 2);

      // watermark expectedDelta=1 must continue past 3 settled known roots to catch new child reply on 4th root
      const postedIds = [];
      const wmOutcome = await commentsMod.syncCommentsForContent(
        {
          transport: {
            getJson: async () => ({
              status: 200,
              json: {
                paging: { is_end: true },
                data: [
                  { id: "40", content: "r40", child_comment_count: 0, vote_count: 1 },
                  { id: "39", content: "r39", child_comment_count: 0, vote_count: 1 },
                  { id: "38", content: "r38", child_comment_count: 0, vote_count: 1 },
                  {
                    id: "37",
                    content: "old root with new reply",
                    child_comment_count: 1,
                    vote_count: 1,
                    child_comments: [{ id: "3701", content: "new child", vote_count: 0 }]
                  }
                ]
              }
            })
          },
          worker: {
            postCommentsByRoot: async (_pk, roots) => {
              postedIds.push(...roots.map(r => r.id));
              return { batches: 1, roots: roots.length, children: 1, aborted: false };
            }
          },
          stats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        "answer",
        "303",
        "full",
        11,
        {
          expectedDelta: 1,
          watermarkState: {
            storedRoots: 4,
            hasIncompleteRoot: false,
            degraded: false,
            knownRootIds: new Set(["40", "39", "38", "37"]),
            knownRootChildCounts: new Map([["40", 0], ["39", 0], ["38", 0], ["37", 0]]),
            newestRootId: "40"
          }
        }
      );
      assert.equal(wmOutcome, "ok");
      assert.deepEqual(postedIds, ["37"], "Watermark must explain expectedDelta before early-stopping on 3 known roots");
      assert.ok(fetchStateCalls >= 1);
    }

    // 8. zhihu-api inspectContentDiff (visitCount + hasRetryableFailedImages) & upvotes fallback early-stop & following runChangedContentPks
    {
      const zhihuApiMod = await importCrawlerCore("zhihu-api.js");
      const contentHashMod = await importCrawlerCore("content-hash.js");
      const baseSummary = {
        contentHash: await contentHashMod.computeIngestContentHash("", "<p>same</p>", "same"),
        title: "标题",
        commentCount: 5,
        archivedCommentCount: 5,
        voteupCount: 10,
        visitCount: 100,
        updatedTime: null,
        isCollapsed: false,
        collapseReason: null,
        commentStatus: null,
        commentStatusText: null,
        isLabeled: false,
        hasBody: true,
        hasMainComments: true
      };
      const visitDiff = await zhihuApiMod.inspectContentDiff(
        baseSummary,
        { title: "标题", contentHtml: "<p>same</p>", excerpt: "same", voteupCount: 10, visitCount: 250, explicitCommentCount: 5 },
        { checkVoteupDelta: true, checkVisitDelta: true }
      );
      assert.equal(visitDiff.needsUpload, true);
      assert.equal(visitDiff.bodyOrStatusChanged, false);

      const imgRetryDiff = await zhihuApiMod.inspectContentDiff(
        { ...baseSummary, hasRetryableFailedImages: true },
        { title: "标题", contentHtml: "<p>same</p>", excerpt: "same", explicitCommentCount: 5 }
      );
      assert.equal(imgRetryDiff.needsUpload, true);
      assert.equal(imgRetryDiff.bodyOrStatusChanged, false);

      // favoriteCount & author profile fields (name / urlToken / headline / normalized avatar)
      const richSummary = {
        ...baseSummary,
        favoriteCount: 100,
        authorName: "原答主",
        authorUrlToken: "orig-token",
        authorHeadline: "原简介",
        authorAvatar: "https://pic1.zhimg.com/v2-avatar-same_l.jpg?sig=aaa"
      };
      const sameProfileDiff = await zhihuApiMod.inspectContentDiff(richSummary, {
        title: "标题",
        contentHtml: "<p>same</p>",
        excerpt: "same",
        explicitCommentCount: 5,
        favoriteCount: 105, // below significant delta threshold (max(10, floor(100*0.1)) = 10)
        authorName: "匿名", // anonymous must not overwrite real name
        authorUrlToken: "orig-token",
        authorHeadline: "原简介",
        authorAvatar: "https://picx.zhimg.com/v2-avatar-same_l.jpg?sig=bbb" // CDN mirror/query jitter only
      });
      assert.equal(sameProfileDiff.needsUpload, false, "Minor favorite jitter, anonymous fallback, and CDN avatar jitter must not trigger upload");

      const favDeltaDiff = await zhihuApiMod.inspectContentDiff(richSummary, {
        title: "标题",
        contentHtml: "<p>same</p>",
        excerpt: "same",
        explicitCommentCount: 5,
        favoriteCount: 1000
      });
      assert.equal(favDeltaDiff.needsUpload, true);
      assert.equal(favDeltaDiff.bodyOrStatusChanged, false);

      const authorNameDiff = await zhihuApiMod.inspectContentDiff(richSummary, {
        title: "标题",
        contentHtml: "<p>same</p>",
        excerpt: "same",
        explicitCommentCount: 5,
        authorName: "改名答主"
      });
      assert.equal(authorNameDiff.needsUpload, true);
      assert.equal(authorNameDiff.bodyOrStatusChanged, false);

      const authorTokenDiff = await zhihuApiMod.inspectContentDiff(richSummary, {
        title: "标题",
        contentHtml: "<p>same</p>",
        excerpt: "same",
        explicitCommentCount: 5,
        authorUrlToken: "new-token"
      });
      assert.equal(authorTokenDiff.needsUpload, true);

      const authorHeadlineDiff = await zhihuApiMod.inspectContentDiff(richSummary, {
        title: "标题",
        contentHtml: "<p>same</p>",
        excerpt: "same",
        explicitCommentCount: 5,
        authorHeadline: "新简介"
      });
      assert.equal(authorHeadlineDiff.needsUpload, true);

      const authorAvatarDiff = await zhihuApiMod.inspectContentDiff(richSummary, {
        title: "标题",
        contentHtml: "<p>same</p>",
        excerpt: "same",
        explicitCommentCount: 5,
        authorAvatar: "https://pic2.zhimg.com/v2-avatar-new_l.jpg?sig=ccc"
      });
      assert.equal(authorAvatarDiff.needsUpload, true);

      // End-to-end answers scraper check: favoriteCount jump & author rename trigger sendContent even when body/counters unchanged
      const answersMod = await importCrawlerCore("scrapers/answers.js");
      const ansSameHash = await contentHashMod.computeIngestContentHash("", "<p>unchanged body</p>", "unchanged");
      const uploadedAnswers = [];
      await answersMod.runMyAnswersScraper({
        transport: {
          getJson: async url => {
            if (url.includes("/members/tester/answers")) {
              return {
                status: 200,
                json: {
                  paging: { is_end: true },
                  data: [
                    {
                      id: 9501,
                      question: { id: 100, title: "同题1" },
                      content: "<p>unchanged body</p>",
                      excerpt: "unchanged",
                      voteup_count: 10,
                      favorite_count: 1000,
                      comment_count: 0,
                      author: { name: "作者A", url_token: "tester", avatar_url: "https://pic1.zhimg.com/v2-a.jpg?s=1", headline: "旧签名" }
                    },
                    {
                      id: 9502,
                      question: { id: 101, title: "同题2" },
                      content: "<p>unchanged body</p>",
                      excerpt: "unchanged",
                      voteup_count: 10,
                      favorite_count: 100,
                      comment_count: 0,
                      author: { name: "作者B改名", url_token: "tester", avatar_url: "https://picx.zhimg.com/v2-a.jpg?s=2", headline: "旧签名" }
                    },
                    {
                      id: 9503,
                      question: { id: 102, title: "同题3" },
                      content: "<p>unchanged body</p>",
                      excerpt: "unchanged",
                      voteup_count: 10,
                      favorite_count: 105,
                      comment_count: 0,
                      author: { name: "作者C", url_token: "tester", avatar_url: "https://pica.zhimg.com/v2-a.jpg?s=9", headline: "旧签名" }
                    }
                  ]
                }
              };
            }
            return { status: 200, json: { voteup_count: 10, visit_count: 100, comment_count: 0 } };
          }
        },
        worker: {
          checkExisting: async () => ({
            existing: {
              "answer:9501": { ...richSummary, contentHash: ansSameHash, title: "同题1", commentCount: 0, archivedCommentCount: 0, authorName: "作者A", authorUrlToken: "tester", authorHeadline: "旧签名", authorAvatar: "https://pic1.zhimg.com/v2-a.jpg?s=1" },
              "answer:9502": { ...richSummary, contentHash: ansSameHash, title: "同题2", commentCount: 0, archivedCommentCount: 0, authorName: "作者B", authorUrlToken: "tester", authorHeadline: "旧签名", authorAvatar: "https://pic1.zhimg.com/v2-a.jpg?s=1" },
              "answer:9503": { ...richSummary, contentHash: ansSameHash, title: "同题3", commentCount: 0, archivedCommentCount: 0, authorName: "作者C", authorUrlToken: "tester", authorHeadline: "旧签名", authorAvatar: "https://pic1.zhimg.com/v2-a.jpg?s=1" }
            },
            commentOffloadActive: false
          }),
          sendContent: async payload => {
            uploadedAnswers.push(`${payload.sourceType}:${payload.sourceId}`);
            return { ok: true };
          }
        },
        commentCtx: {
          transport: { getJson: async () => ({ status: 200, json: {} }) },
          worker: {},
          stats: engineMod.createInitialStats(),
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        stats: engineMod.createInitialStats(),
        cfg: engineMod.normalizeSyncConfig({ commentsMyAnswers: "none" }),
        zhihuUsername: "tester",
        isFast: true,
        runSeenContentPks: new Set(),
        runChangedContentPks: new Set(),
        sanitizeError: e => String(e)
      });
      assert.deepEqual(uploadedAnswers, ["answer:9501", "answer:9502"], "Only significant favoriteCount change and author rename should upload");

      // upvotes fallback 404 mode: 3 consecutive sendUpvote().created=false stops without sending page 2
      const upStats = engineMod.createInitialStats();
      let pageCalls = 0;
      let sendUpvoteCalls = 0;
      await upvotesMod.runUpvotesScraper({
        transport: {
          getJson: async () => {
            pageCalls++;
            return {
              status: 200,
              json: {
                paging: { is_end: false, next: "https://www.zhihu.com/api/v4/members/tester/activities?offset=20" },
                data: [1, 2, 3, 4].map(n => ({
                  action_text: "赞同了回答",
                  created_time: Math.floor(Date.now() / 1000) - n * 60,
                  target: { type: "answer", id: 900 + n, question: { id: 1, title: `Q${n}` }, content: `<p>完整正文内容超过五十个字以便跳过截断检测${"内容".repeat(40)}</p>`, voteup_count: 1, comment_count: 0 }
                }))
              }
            };
          }
        },
        worker: {
          checkExisting: async () => ({ existing: {}, upvotes: {} }),
          sendContent: async () => ({ ok: true }),
          sendUpvote: async () => { sendUpvoteCalls++; return { created: false }; },
          updateUpvotesCursor: async () => {}
        },
        stats: upStats,
        cfg: engineMod.normalizeSyncConfig({ upvotesIncrementalDays: 0, commentsUpvotes: "none" }),
        zhihuUsername: "tester",
        isFast: true,
        runSeenContentPks: new Set(),
        runChangedContentPks: new Set(),
        commentCtx: {
          transport: { getJson: async () => ({ status: 200, json: {} }) },
          worker: {},
          stats: upStats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        sanitizeError: e => String(e)
      });
      assert.equal(pageCalls, 1);
      assert.equal(sendUpvoteCalls, 3);

      // following.ts: 3 runChangedContentPks hits in runSeenContentPks must NOT trigger unchanged=3 early stop before A4
      const followingMod = await importCrawlerCore("scrapers/following.js");
      const fStats = engineMod.createInitialStats();
      const uploadedFollowing = [];
      let receivedOffloadFlag = false;
      await followingMod.runFollowingScraper(
        {
          transport: {
            getJson: async url => {
              if (url.includes("/answers?")) {
                return {
                  status: 200,
                  json: {
                    paging: { is_end: true },
                  data: [
                    { id: "1", question: { id: 1, title: "A1" }, content: "<p>审查</p>", voteup_count: 500, comment_count: 0, is_collapsed: true },
                    { id: "2", question: { id: 2, title: "A2" }, content: "<p>审查</p>", voteup_count: 500, comment_count: 0, is_collapsed: true },
                    { id: "3", question: { id: 3, title: "A3" }, content: "<p>审查</p>", voteup_count: 500, comment_count: 0, is_collapsed: true },
                    { id: "4", question: { id: 4, title: "A4" }, content: "<p>审查</p>", voteup_count: 500, comment_count: 1, is_collapsed: true },
                    { id: "5", question: { id: 5, title: "A5" }, content: "<p>same</p>", voteup_count: 10, comment_count: 1, is_collapsed: false }
                  ]
                }
              };
            }
            if (url.includes("/root_comment")) {
              return { status: 200, json: { paging: { is_end: true }, data: [] } };
            }
            return { status: 200, json: { paging: { is_end: true }, data: [] } };
          }
        },
        worker: {
          checkExisting: async () => ({
            existing: {
              "answer:1": { ...baseSummary },
              "answer:2": { ...baseSummary },
              "answer:3": { ...baseSummary },
              "answer:5": { ...baseSummary, commentCount: 1, hasMainComments: false }
            },
            commentOffloadActive: true
          }),
            sendContent: async payload => { uploadedFollowing.push(`${payload.sourceType}:${payload.sourceId}`); return { ok: true }; },
            fetchStoredCommentState: async () => { receivedOffloadFlag = true; return null; },
            reportFollowedUserProgress: async () => {}
          },
          stats: fStats,
          cfg: engineMod.normalizeSyncConfig({ commentsFollowing: "full" }),
          zhihuUsername: "tester",
          isFast: true,
          unlimitedLocalWrites: false,
          fullModeSet: new Set(),
          followedProgMap: { author1: { resumeOffset: 0, historyDone: true, syncMode: "default", lastCheckedAnswerId: "" } },
          runSeenContentPks: new Set(["answer:1", "answer:2", "answer:3"]),
          runChangedContentPks: new Set(["answer:1", "answer:2", "answer:3"]),
          commentCtx: {
            transport: { getJson: async () => ({ status: 200, json: { paging: { is_end: true }, data: [] } }) },
            worker: { postCommentsByRoot: async () => ({ batches: 1, roots: 0, children: 0, aborted: false }) },
            stats: fStats,
            sanitizeError: e => String(e),
            commentSyncIncomplete: new Set(),
            commentSyncConverged: new Set(),
            runSyncedCommentLevel: new Map([
              ["answer:1", "full"],
              ["answer:2", "full"],
              ["answer:3", "full"]
            ])
          },
          cachedFollowedUsersRef: {
            users: [{ urlToken: "author1", userId: "u1", name: "Author 1", avatarUrl: "", headline: "", answerCount: 4, articlesCount: 0, followerCount: 10 }]
          },
          aiEvalState: { calls: 0 },
          sanitizeError: e => String(e)
        },
        false
      );
      assert.deepEqual(uploadedFollowing, ["answer:4"], "runChangedContentPks hits must reset unchanged and NOT stop before answer:4");
      assert.equal(receivedOffloadFlag, false, "Placeholder check passed without unintended extra call");
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR #26 round-2 fixes: r2PutFailures blocks ack, following non-fast stats refresh, upvotes empty-body backfill, CollectionDetailPage cache & pendingSort", async () => {
  const workerClientMod = await importCrawlerCore("worker-client.js");
  const commentsMod = await importCrawlerCore("comments.js");
  const refreshMod = await importCrawlerCore("scrapers/refresh-queue.js");
  const followingMod = await importCrawlerCore("scrapers/following.js");
  const upvotesMod = await importCrawlerCore("scrapers/upvotes.js");
  const engineMod = await importCrawlerCore("engine.js");
  const contentHashMod = await importCrawlerCore("content-hash.js");

  const origFetch = globalThis.fetch;
  try {
    // 1. WorkerClient.postCommentsByRoot aggregates r2PutFailures -> syncCommentsForContent fails -> refresh-queue does NOT ack
    const wcStats = engineMod.createInitialStats();
    globalThis.fetch = async url => {
      if (String(url).endsWith("/ingest/comments-by-root")) {
        return new Response(
          JSON.stringify({ added: 1, updated: 0, deleted: 0, r2Puts: 0, r2PutFailures: 1, threadUpserts: 1 }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    const wc = new workerClientMod.WorkerClient({
      apiUrl: "https://worker.example",
      apiSecret: "sec",
      syncOwnerId: "owner-1",
      maxDailyEstimatedWrites: 100_000,
      unlimitedLocalWrites: true,
      stats: wcStats,
      hooks: {
        getAbortSignal: () => new AbortController().signal,
        isAbortRequested: () => false,
        onSyncLockLost: () => {},
        onUncertainWrite: () => {},
        trackInFlightWrite: () => () => {},
        untrackInFlightWrite: () => {},
        sanitizeError: e => String(e)
      }
    });
    const postRes = await wc.postCommentsByRoot("answer:801", [
      { id: "r1", author: "A", content: "hi", likes: 0, childCount: 1, children: [], isChildrenComplete: true }
    ]);
    assert.equal(postRes.r2PutFailures, 1);

    let ackCalled = false;
    const rqStats = engineMod.createInitialStats();
    const rqSummary = await refreshMod.runRefreshQueueScraper(
      {
        worker: {
          ...wc,
          postCommentsByRoot: async () => postRes,
          ackRefreshQueue: async () => {
            ackCalled = true;
            return { ok: true };
          }
        },
        stats: rqStats,
        commentCtx: {
          transport: {
            getJson: async () => ({
              status: 200,
              json: {
                paging: { is_end: true },
                data: [{ id: "r1", author: { member: { name: "A" } }, content: "hi", like_count: 0, child_comment_count: 1, child_comments: [] }]
              }
            })
          },
          worker: {
            postCommentsByRoot: async () => postRes
          },
          stats: rqStats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        sanitizeError: e => String(e)
      },
      ["answer:801"]
    );
    assert.equal(rqSummary.failed, 1);
    assert.equal(rqSummary.ok, 0);
    assert.equal(ackCalled, false, "refresh-queue must NOT ackRefreshQueue when r2PutFailures > 0");

    // 2. following.ts: non-fast mode calls fetchAnswerTrueStats once to detect stats delta and uploads once; fast skips extra detail call
    const baseBodyHtml = "<p>关注答主正文</p>";
    const baseHash = await contentHashMod.computeIngestContentHash("", baseBodyHtml, "摘要");
    const runFollowingCheck = async isFastMode => {
      let statsDetailCalls = 0;
      const uploadedPayloads = [];
      const fStats = engineMod.createInitialStats();
      await followingMod.runFollowingScraper(
        {
          transport: {
            getJson: async url => {
              if (url.includes("/answers?")) {
                return {
                  status: 200,
                  json: {
                    paging: { is_end: true },
                    data: [{ id: "802", question: { id: 80, title: "Q80" }, content: baseBodyHtml, excerpt: "摘要", comment_count: 2, is_collapsed: true }]
                  }
                };
              }
              if (url.includes("/v4/answers/802")) {
                statsDetailCalls++;
                return { status: 200, json: { voteup_count: 1200, visit_count: 5000, comment_count: 2 } };
              }
              return { status: 200, json: { paging: { is_end: true }, data: [] } };
            }
          },
          worker: {
            checkExisting: async () => ({
              existing: {
                "answer:802": {
                  contentHash: baseHash,
                  title: "Q80",
                  commentCount: 2,
                  archivedCommentCount: 2,
                  voteupCount: 100,
                  visitCount: 500,
                  updatedTime: null,
                  isCollapsed: true,
                  collapseReason: null,
                  commentStatus: null,
                  commentStatusText: null,
                  isLabeled: false,
                  hasBody: true,
                  hasMainComments: true
                }
              },
              commentOffloadActive: false
            }),
            sendContent: async payload => { uploadedPayloads.push(payload); return { ok: true }; },
            fetchStoredCommentState: async () => null,
            reportFollowedUserProgress: async () => {}
          },
          stats: fStats,
          cfg: engineMod.normalizeSyncConfig({ commentsFollowing: "none" }),
          zhihuUsername: "tester",
          isFast: isFastMode,
          unlimitedLocalWrites: false,
          fullModeSet: new Set(),
          followedProgMap: { auth1: { resumeOffset: 0, historyDone: true, syncMode: "default", lastCheckedAnswerId: "" } },
          runSeenContentPks: new Set(),
          runChangedContentPks: new Set(),
          commentCtx: {
            transport: { getJson: async () => ({ status: 200, json: { paging: { is_end: true }, data: [] } }) },
            worker: { postCommentsByRoot: async () => ({ batches: 1, roots: 0, children: 0, aborted: false }) },
            stats: fStats,
            sanitizeError: e => String(e),
            commentSyncIncomplete: new Set(),
            commentSyncConverged: new Set()
          },
          cachedFollowedUsersRef: {
            users: [{ urlToken: "auth1", userId: "u1", name: "Author 1", avatarUrl: "", headline: "", answerCount: 1, articlesCount: 0, followerCount: 10 }]
          },
          aiEvalState: { calls: 0 },
          sanitizeError: e => String(e)
        },
        false
      );
      return { statsDetailCalls, uploadedPayloads };
    };
    const fastFollow = await runFollowingCheck(true);
    assert.equal(fastFollow.statsDetailCalls, 0, "--fast must skip extra answer detail stats fetch for unchanged existing answer");
    assert.equal(fastFollow.uploadedPayloads.length, 0);
    const fullFollow = await runFollowingCheck(false);
    assert.equal(fullFollow.statsDetailCalls, 1, "Non-fast mode must fetch true answer stats exactly once");
    assert.equal(fullFollow.uploadedPayloads.length, 1);
    assert.equal(fullFollow.uploadedPayloads[0].voteupCount, 1200);
    assert.equal(fullFollow.uploadedPayloads[0].visitCount, 5000);

    // 3. upvotes.ts: missing-body backfill in isFast=true + early-stop preserved when truncation detail fetch yields empty safeContentHtml
    const backfillUploaded = [];
    const upStatsA = engineMod.createInitialStats();
    await upvotesMod.runUpvotesScraper({
      transport: {
        getJson: async () => ({
          status: 200,
          json: {
            paging: { is_end: true },
            data: [
              {
                action_text: "赞同了回答",
                created_time: Math.floor(Date.now() / 1000) - 60,
                target: {
                  type: "answer",
                  id: 803,
                  question: { id: 83, title: "Q803" },
                  content: `<p>完整补传正文超过五十字符以确保不会被当成截断正文${"正文".repeat(30)}</p>`,
                  voteup_count: 10,
                  comment_count: 0
                }
              }
            ]
          }
        })
      },
      worker: {
        checkExisting: async () => ({
          existing: {
            "answer:803": {
              contentHash: "old-hash",
              title: "Q803",
              commentCount: 0,
              archivedCommentCount: 0,
              voteupCount: 10,
              updatedTime: null,
              isCollapsed: false,
              collapseReason: null,
              commentStatus: null,
              commentStatusText: null,
              isLabeled: false,
              hasBody: false,
              hasMainComments: true
            }
          },
          upvotes: { "answer:803": "2026-12-01T00:00:00.000Z" }
        }),
        sendContent: async payload => { backfillUploaded.push(payload.sourceId); return { ok: true }; },
        sendUpvote: async () => ({ created: false }),
        updateUpvotesCursor: async () => {}
      },
      stats: upStatsA,
      cfg: engineMod.normalizeSyncConfig({ upvotesIncrementalDays: 0, commentsUpvotes: "none" }),
      zhihuUsername: "tester",
      isFast: true,
      runSeenContentPks: new Set(),
      runChangedContentPks: new Set(),
      commentCtx: {
        transport: { getJson: async () => ({ status: 200, json: {} }) },
        worker: {},
        stats: upStatsA,
        sanitizeError: e => String(e),
        commentSyncIncomplete: new Set(),
        commentSyncConverged: new Set()
      },
      sanitizeError: e => String(e)
    });
    assert.deepEqual(backfillUploaded, ["803"], "hasBody=false item with valid body must backfill in isFast=true even if alreadyUpvoted");

    // Truncated detail failure fallback to safeContentHtml="" must still count toward consecutiveExisting stop
    let upPageCalls = 0;
    let detailCalls = 0;
    let sendContentCalls = 0;
    const upStatsB = engineMod.createInitialStats();
    await upvotesMod.runUpvotesScraper({
      transport: {
        getJson: async url => {
          if (url.includes("/activities?")) {
            upPageCalls++;
            return {
              status: 200,
              json: {
                paging: { is_end: false, next: "https://www.zhihu.com/api/v4/members/tester/activities?offset=20" },
                data: [1, 2, 3, 4].map(n => ({
                  action_text: "赞同了回答",
                  created_time: Math.floor(Date.now() / 1000) - n * 60,
                  target: {
                    type: "answer",
                    id: 810 + n,
                    question: { id: 84, title: `QT${n}` },
                    content: "<p>被截断的片段...</p>",
                    content_need_truncated: true,
                    voteup_count: 5,
                    comment_count: 0
                  }
                }))
              }
            };
          }
          detailCalls++;
          throw new Error("HTTP 404");
        }
      },
      worker: {
        checkExisting: async pks => ({
          existing: Object.fromEntries(
            pks.map(pk => [
              pk,
              {
                contentHash: "h",
                title: "QT",
                commentCount: 0,
                archivedCommentCount: 0,
                voteupCount: 5,
                updatedTime: null,
                isCollapsed: false,
                collapseReason: null,
                commentStatus: null,
                commentStatusText: null,
                isLabeled: false,
                hasBody: false,
                hasMainComments: true
              }
            ])
          ),
          upvotes: Object.fromEntries(pks.map(pk => [pk, "2026-12-01T00:00:00.000Z"]))
        }),
        sendContent: async () => {
          sendContentCalls++;
          return { ok: true };
        },
        sendUpvote: async () => ({ created: false }),
        updateUpvotesCursor: async () => {}
      },
      stats: upStatsB,
      cfg: engineMod.normalizeSyncConfig({ upvotesIncrementalDays: 0, commentsUpvotes: "none" }),
      zhihuUsername: "tester",
      isFast: true,
      runSeenContentPks: new Set(),
      runChangedContentPks: new Set(),
      commentCtx: {
        transport: { getJson: async () => ({ status: 200, json: {} }) },
        worker: {},
        stats: upStatsB,
        sanitizeError: e => String(e),
        commentSyncIncomplete: new Set(),
        commentSyncConverged: new Set()
      },
      sanitizeError: e => String(e)
    });
    assert.equal(sendContentCalls, 0, "Must not upload empty safeContentHtml when detail fallback fails");
    assert.equal(detailCalls, 3, "Must attempt detail backfill for the 3 hits before consecutiveExisting early stop");
    assert.equal(upPageCalls, 1, "3 consecutive failed truncation backfills must still stop before page 2");
    assert.equal(upStatsB.skippedUnchanged, 3, "All 3 failed truncation backfills must count toward skippedUnchanged");

    // 4. CollectionDetailPage: unmounted remove does not overwrite store & paginated remove clears pendingSort
    const uiDir = path.join(tempDir, "collection-ui-harness");
    mkdirSync(path.join(uiDir, "components"), { recursive: true });
    mkdirSync(path.join(uiDir, "lib"), { recursive: true });
    mkdirSync(path.join(uiDir, "pages"), { recursive: true });
    writeFileSync(path.join(uiDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

    const reactStubCode = `
let hookStates = [];
let hookIdx = 0;
let effectCleanups = [];
let activeComponent = null;
let lastTree = null;
export function __mount(comp, props) {
  hookStates = [];
  hookIdx = 0;
  effectCleanups = [];
  activeComponent = () => comp(props);
  return __rerender();
}
export function __rerender() {
  hookIdx = 0;
  lastTree = activeComponent();
  return lastTree;
}
export function __unmount() {
  for (const fn of effectCleanups) {
    if (typeof fn === "function") fn();
  }
  effectCleanups = [];
}
export function useState(init) {
  const idx = hookIdx++;
  if (!(idx in hookStates)) hookStates[idx] = typeof init === "function" ? init() : init;
  const setState = val => {
    hookStates[idx] = typeof val === "function" ? val(hookStates[idx]) : val;
  };
  return [hookStates[idx], setState];
}
export function useRef(init) {
  const idx = hookIdx++;
  if (!(idx in hookStates)) hookStates[idx] = { current: init };
  return hookStates[idx];
}
export function useMemo(fn) { return fn(); }
export function useCallback(fn) { return fn; }
export function useEffect(fn) {
  const idx = hookIdx++;
  if (!(idx in hookStates)) {
    hookStates[idx] = true;
    const cleanup = fn();
    if (typeof cleanup === "function") effectCleanups.push(cleanup);
  }
}
`;
    writeFileSync(path.join(uiDir, "react-stub.mjs"), reactStubCode, "utf8");
    writeFileSync(
      path.join(uiDir, "jsx-runtime-stub.mjs"),
      `export const Fragment = Symbol("Fragment");
export function jsx(type, props) { return { type, props }; }
export const jsxs = jsx;`,
      "utf8"
    );
    writeFileSync(
      path.join(uiDir, "router-stub.mjs"),
      `export let currentParams = { id: "col-ui-1" };
export function useParams() { return currentParams; }
export function Link(props) { return { type: "a", props }; }`,
      "utf8"
    );
    writeFileSync(
      path.join(uiDir, "lib", "api.js"),
      `let handler = async () => ({});
export let mutatedCalls = 0;
export function __setApiHandler(fn) { handler = fn; }
export function __resetMutatedCalls() { mutatedCalls = 0; }
export function markApiDataMutated() { mutatedCalls++; }
export function api(path, init) { return handler(path, init); }`,
      "utf8"
    );
    writeFileSync(path.join(uiDir, "lib", "navigation.js"), `export function useSafeBack() { return () => {}; }`, "utf8");
    writeFileSync(path.join(uiDir, "components", "ReadAuthNotice.js"), `export default function ReadAuthNotice() { return null; }`, "utf8");
    writeFileSync(path.join(uiDir, "components", "Skeleton.js"), `export function DetailSkeleton() { return null; }`, "utf8");
    writeFileSync(
      path.join(uiDir, "components", "VirtualList.js"),
      `export default function VirtualList({ items, renderItem }) { return { type: "div", props: { children: items.map(renderItem) } }; }`,
      "utf8"
    );

    const transpileWebTs = (srcRel, outRel, extraRewrite = s => s) => {
      let out = ts.transpileModule(readFileSync(path.join(repoRoot, srcRel), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX }
      }).outputText;
      out = extraRewrite(out);
      writeFileSync(path.join(uiDir, outRel), out, "utf8");
    };
    transpileWebTs("apps/web/src/lib/format.ts", path.join("lib", "format.js"));
    transpileWebTs("apps/web/src/lib/store.ts", path.join("lib", "store.js"));
    transpileWebTs("apps/web/src/pages/CollectionDetailPage.tsx", path.join("pages", "CollectionDetailPage.mjs"), code =>
      code
        .replace(/from\s+"react"/g, `from "../react-stub.mjs"`)
        .replace(/from\s+"react\/jsx-runtime"/g, `from "../jsx-runtime-stub.mjs"`)
        .replace(/from\s+"react-router-dom"/g, `from "../router-stub.mjs"`)
    );

    const prevWindow = globalThis.window;
    globalThis.window = {
      scrollY: 0,
      innerHeight: 800,
      scrollTo: () => {},
      confirm: () => true,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    try {
      const reactStub = await import(pathToFileURL(path.join(uiDir, "react-stub.mjs")).href);
      const apiStub = await import(pathToFileURL(path.join(uiDir, "lib", "api.js")).href);
      const storeStub = await import(pathToFileURL(path.join(uiDir, "lib", "store.js")).href);
      const pageMod = await import(pathToFileURL(path.join(uiDir, "pages", "CollectionDetailPage.mjs")).href);
      const CollectionDetailPage = pageMod.default;
      const findNodes = (node, pred, out = []) => {
        if (!node || typeof node !== "object") return out;
        if (Array.isArray(node)) {
          for (const child of node) findNodes(child, pred, out);
          return out;
        }
        if (typeof node.type === "function") {
          findNodes(node.type(node.props || {}), pred, out);
          return out;
        }
        if (pred(node)) out.push(node);
        if (node.props?.children) findNodes(node.props.children, pred, out);
        return out;
      };
      const textOf = node => {
        if (node == null || typeof node === "boolean") return "";
        if (typeof node === "string" || typeof node === "number") return String(node);
        if (Array.isArray(node)) return node.map(textOf).join("");
        return textOf(node.props?.children);
      };
      const renderRealDetail = () => {
        const wrapper = reactStub.__rerender();
        if (typeof wrapper?.type === "function") return wrapper.type(wrapper.props);
        return wrapper;
      };

      // Case 1: unmounted remove does NOT overwrite collectionsStore[id] with stale detailRef
      const staleDetail = {
        collection: { id: "col-ui-1", title: "测试收藏" },
        items: [{ id: 1, content_pk: "answer:111", title: "A", source_type: "answer", source_id: "111", is_removed: 0 }],
        snapshots: [],
        activeCount: 1,
        removedCount: 0,
        hasMore: false,
        page: 1
      };
      storeStub.collectionsStore["col-ui-1"] = {
        data: staleDetail,
        scrollPosition: 0,
        visibleCount: 50,
        sortBy: "time",
        fetchedAt: Date.now()
      };
      let resolveRemoveA;
      apiStub.__setApiHandler(reqPath => {
        if (reqPath.includes("/items/remove")) {
          return new Promise(res => { resolveRemoveA = res; });
        }
        return Promise.resolve(staleDetail);
      });
      const rootVNode = reactStub.__mount(() => {
        const outer = CollectionDetailPage();
        return outer.type(outer.props);
      });
      const removeBtnA = findNodes(rootVNode, n => n.type === "button" && textOf(n).includes("移出收藏"))[0];
      assert.ok(removeBtnA, "Remove button must render");
      const removePromiseA = removeBtnA.props.onClick();
      // Simulate unmount while remove request is in flight, and newer store data placed for same id
      reactStub.__unmount();
      storeStub.collectionsStore["col-ui-1"] = {
        data: { ...staleDetail, collection: { id: "col-ui-1", title: "NEWER_MOUNT" } },
        scrollPosition: 0,
        visibleCount: 50,
        sortBy: "time",
        fetchedAt: Date.now()
      };
      storeStub.dashboardStore.fetchedAt = Date.now();
      storeStub.questionsStore.fetchedAt = Date.now();
      storeStub.questionsStore.detailCache["q-1"] = { data: { answers: [] }, scrollPosition: 10 };
      storeStub.allCollectionsStore.collectionsFetchedAt = Date.now();
      apiStub.__resetMutatedCalls();
      resolveRemoveA({ ok: true, removed: true });
      await removePromiseA;
      assert.equal(
        storeStub.collectionsStore["col-ui-1"],
        undefined,
        "Unmounted remove completion must invalidate cache rather than writing back stale detailRef"
      );
      assert.equal(storeStub.dashboardStore.fetchedAt, 0, "Remove must invalidate dashboardStore");
      assert.equal(storeStub.questionsStore.fetchedAt, 0, "Remove must invalidate questionsStore");
      assert.equal(storeStub.questionsStore.detailCache["q-1"], undefined, "Remove must clear questionsStore.detailCache");
      assert.equal(storeStub.allCollectionsStore.collectionsFetchedAt, 0, "Remove must invalidate allCollectionsStore.collectionsFetchedAt");
      assert.equal(apiStub.mutatedCalls, 1, "Remove must arm post-mutation HTTP cache bypass");

      // Case 2: paginated collection remove cancels in-flight sort and clears pendingSort immediately
      const pagedDetail = {
        collection: { id: "col-ui-1", title: "分页收藏" },
        items: [{ id: 2, content_pk: "answer:222", title: "B", source_type: "answer", source_id: "222", is_removed: 0 }],
        snapshots: [],
        activeCount: 1,
        removedCount: 0,
        hasMore: true,
        page: 1,
        total: 1200
      };
      storeStub.collectionsStore["col-ui-1"] = {
        data: pagedDetail,
        scrollPosition: 0,
        visibleCount: 50,
        sortBy: "time",
        fetchedAt: Date.now()
      };
      let rejectSort;
      let resolveRemoveB;
      apiStub.__setApiHandler(reqPath => {
        if (reqPath.includes("sort=vote")) {
          return new Promise((_res, rej) => { rejectSort = rej; });
        }
        if (reqPath.includes("/items/remove")) {
          return new Promise(res => { resolveRemoveB = res; });
        }
        return Promise.resolve(pagedDetail);
      });
      const tree1 = reactStub.__mount(() => {
        const outer = CollectionDetailPage();
        return outer.type(outer.props);
      });
      const voteBtn = findNodes(tree1, n => n.type === "button" && textOf(n) === "赞数最多")[0];
      voteBtn.props.onClick();
      const treePending = renderRealDetail();
      const votePendingBtn = findNodes(treePending, n => n.type === "button" && textOf(n).includes("切换中"))[0];
      assert.ok(votePendingBtn && votePendingBtn.props.disabled === true, "Pending sort must disable sort button");
      const removeBtnB = findNodes(treePending, n => n.type === "button" && textOf(n).includes("移出收藏"))[0];
      const removePromiseB = removeBtnB.props.onClick();
      resolveRemoveB({ ok: true, removed: true });
      await removePromiseB;
      const treeAfterRemove = renderRealDetail();
      const voteBtnCleared = findNodes(treeAfterRemove, n => n.type === "button" && textOf(n) === "赞数最多")[0];
      assert.ok(voteBtnCleared && voteBtnCleared.props.disabled === false, "Remove cancelling sort must clear pendingSort immediately");
      // Late rejection from cancelled sort request must not trigger sortError or hang pendingSort
      rejectSort(new Error("late network error"));
      await new Promise(resolve => setTimeout(resolve, 0));
      const treeAfterLateReject = renderRealDetail();
      assert.equal(
        findNodes(treeAfterLateReject, n => n.type === "button" && textOf(n) === "重试切换排序").length,
        0,
        "Cancelled sort rejection must not render stale sortError"
      );
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR #26 deep-audit fixes: archivedCommentCount non-loop, cross-stage preExisting & hot->full, checkExisting catch, checkpoint bypass, watermark score fallback, web api cache bypass", async () => {
  const workerClientMod = await importCrawlerCore("worker-client.js");
  const commentsMod = await importCrawlerCore("comments.js");
  const answersMod = await importCrawlerCore("scrapers/answers.js");
  const collectionsMod = await importCrawlerCore("scrapers/collections.js");
  const upvotesMod = await importCrawlerCore("scrapers/upvotes.js");
  const engineMod = await importCrawlerCore("engine.js");

  const origFetch = globalThis.fetch;
  try {
    // 1. planCommentSync must NOT infinite-loop on monotonic archivedCommentCount after comments drop
    {
      const stats = engineMod.createInitialStats();
      const ctx = {
        transport: { getJson: async () => ({ status: 200, json: {} }) },
        worker: {
          fetchStoredCommentState: async () => ({
            storedRoots: 0,
            hasIncompleteRoot: false,
            degraded: false,
            hasMore: false,
            knownRootIds: new Set(),
            knownRootChildCounts: new Map(),
            newestRootId: null
          })
        },
        stats,
        sanitizeError: e => String(e),
        commentSyncIncomplete: new Set(),
        commentSyncConverged: new Set(),
        refreshedThisRun: new Set()
      };
      const base = {
        contentHash: "h",
        title: "t",
        commentCount: 99,
        archivedCommentCount: 100,
        voteupCount: 1,
        updatedTime: null,
        isCollapsed: false,
        collapseReason: null,
        commentStatus: null,
        commentStatusText: null,
        isLabeled: false,
        hasBody: true,
        hasMainComments: true,
        mainRootCount: 60
      };
      // Already reconciled 100 -> 99: must skip on subsequent non-fast runs
      const pReconciled = await commentsMod.planCommentSync(ctx, "answer:901", 99, base, "full", { isFast: false });
      assert.equal(pReconciled.action, "skip", "Monotonic archivedCommentCount > commentCount must not loop full sync");

      // Fresh drop 99 -> 98: still triggers full reconcile
      const pFreshDrop = await commentsMod.planCommentSync(ctx, "answer:901", 98, base, "full", { isFast: false });
      assert.equal(pFreshDrop.action, "full", "Fresh drop incomingCount < commentCount must trigger full reconcile");

      // Zeroed & already reconciled (mainRootCount === 0): must skip instead of looping empty reconcile
      const pZeroDone = await commentsMod.planCommentSync(
        ctx,
        "answer:902",
        0,
        { ...base, commentCount: 0, archivedCommentCount: 50, mainRootCount: 0, hasMainComments: false },
        "full",
        { isFast: false }
      );
      assert.equal(pZeroDone.action, "skip", "Already-reconciled zero-comment item must not loop");

      // Zeroed during prior --fast (commentCount=0 but live mainRootCount=5 still in D1): must reconcile once
      const pZeroPending = await commentsMod.planCommentSync(
        ctx,
        "answer:903",
        0,
        { ...base, commentCount: 0, archivedCommentCount: 50, mainRootCount: 5, hasMainComments: true },
        "full",
        { isFast: false }
      );
      assert.equal(pZeroPending.action, "full", "Unreconciled live main roots with incomingCount=0 must reconcile");
    }

    // 2. Cross-stage runPreExistingMap preserves pre-Stage-1 commentCount & upgrades hot -> full
    {
      const stats = engineMod.createInitialStats();
      const runSeenContentPks = new Set();
      const runPreExistingMap = new Map();
      const runChangedContentPks = new Set();
      const runSyncedCommentLevel = new Map();
      const commentUrls = [];
      let d1Count = 10;
      const transport = {
        getJson: async url => {
          if (url.includes("/members/me/answers")) {
            return {
              status: 200,
              json: {
                data: [
                  {
                    id: "910",
                    content: "<p>body</p>",
                    excerpt: "body",
                    comment_count: 15,
                    voteup_count: 1,
                    question: { id: "900", title: "Q" }
                  }
                ],
                paging: { is_end: true }
              }
            };
          }
          if (url.includes("/api/v4/answers/910")) {
            return { status: 200, json: { voteup_count: 1, visit_count: 1, comment_count: 15 } };
          }
          if (url.includes("/members/me/favlists")) {
            return { status: 200, json: { data: [{ id: "col1", title: "C1" }], paging: { is_end: true } } };
          }
          if (url.includes("/collections/col1/items")) {
            return {
              status: 200,
              json: {
                data: [
                  {
                    content: {
                      type: "answer",
                      id: "910",
                      content: "<p>body</p>",
                      excerpt: "body",
                      comment_count: 15,
                      voteup_count: 1,
                      question: { id: "900", title: "Q" }
                    }
                  }
                ],
                paging: { is_end: true }
              }
            };
          }
          if (url.includes("/comment_v5/answers/910/root_comment")) {
            commentUrls.push(url);
            return {
              status: 200,
              json: {
                data: [{ id: "c1", content: "hi", author: { member: { name: "u" } }, like_count: 1, child_comment_count: 0 }],
                paging: { is_end: true }
              }
            };
          }
          return { status: 200, json: { data: [], paging: { is_end: true } } };
        }
      };
      const worker = {
        checkExisting: async () => ({
          existing: {
            "answer:910": {
              contentHash: "old",
              title: "Q",
              commentCount: d1Count,
              archivedCommentCount: d1Count,
              voteupCount: 1,
              updatedTime: null,
              isCollapsed: false,
              collapseReason: null,
              commentStatus: null,
              commentStatusText: null,
              isLabeled: false,
              hasBody: true,
              hasMainComments: true,
              mainRootCount: 10
            }
          },
          commentOffloadActive: false
        }),
        sendContent: async body => {
          d1Count = body.commentCount;
          return { ok: true };
        },
        sendCollectionSnapshot: async () => ({ ok: true }),
        postCommentsByRoot: async () => ({ batches: 1, roots: 1, children: 0, aborted: false }),
        fetchStoredCommentState: async () => ({
          storedRoots: 1,
          hasIncompleteRoot: false,
          degraded: false,
          hasMore: false,
          knownRootIds: new Set(["c0"]),
          knownRootChildCounts: new Map([["c0", 0]]),
          newestRootId: "c0"
        })
      };
      const commentCtx = {
        transport,
        worker,
        stats,
        sanitizeError: e => String(e),
        commentSyncIncomplete: new Set(),
        commentSyncConverged: new Set(),
        refreshedThisRun: new Set(),
        runSyncedCommentLevel
      };
      // Stage 1: commentsMyAnswers = "none" updates D1 comment_count 10 -> 15 and skips comments
      await answersMod.runMyAnswersScraper({
        transport,
        worker,
        stats,
        cfg: engineMod.normalizeSyncConfig({ commentsMyAnswers: "none", commentsCollections: "full" }),
        zhihuUsername: "me",
        isFast: true,
        runSeenContentPks,
        runPreExistingMap,
        runChangedContentPks,
        commentCtx,
        sanitizeError: e => String(e)
      });
      assert.equal(d1Count, 15);
      assert.equal(commentUrls.length, 0);
      // Stage 2: commentsCollections = "full" sees D1 commentCount=15 via checkExisting, but runPreExistingMap preserves 10 -> syncs!
      await collectionsMod.runCollectionsScraper({
        transport,
        worker,
        stats,
        cfg: engineMod.normalizeSyncConfig({ commentsMyAnswers: "none", commentsCollections: "full" }),
        zhihuUsername: "me",
        isFast: true,
        runSeenContentPks,
        runPreExistingMap,
        runChangedContentPks,
        commentCtx,
        sanitizeError: e => String(e)
      });
      assert.equal(commentUrls.length, 1, "Stage 2 must detect pre-Stage-1 comment growth and sync comments");

      // Also verify hot -> full upgrade across stages in --fast mode
      commentUrls.length = 0;
      runSeenContentPks.clear();
      runPreExistingMap.clear();
      runSyncedCommentLevel.clear();
      commentCtx.commentSyncConverged.clear();
      commentCtx.commentSyncIncomplete.clear();
      d1Count = 10;
      await answersMod.runMyAnswersScraper({
        transport,
        worker,
        stats,
        cfg: engineMod.normalizeSyncConfig({ commentsMyAnswers: "hot", commentsCollections: "full" }),
        zhihuUsername: "me",
        isFast: true,
        runSeenContentPks,
        runPreExistingMap,
        runChangedContentPks,
        commentCtx,
        sanitizeError: e => String(e)
      });
      assert.equal(runSyncedCommentLevel.get("answer:910"), "hot");
      assert.equal(commentUrls.length, 1);
      await collectionsMod.runCollectionsScraper({
        transport,
        worker,
        stats,
        cfg: engineMod.normalizeSyncConfig({ commentsMyAnswers: "hot", commentsCollections: "full" }),
        zhihuUsername: "me",
        isFast: true,
        runSeenContentPks,
        runPreExistingMap,
        runChangedContentPks,
        commentCtx,
        sanitizeError: e => String(e)
      });
      assert.equal(commentUrls.length, 2, "Stage 2 must upgrade hot -> full in --fast mode");
      assert.equal(runSyncedCommentLevel.get("answer:910"), "full");
    }

    // 3. Uncaught checkExisting errors are caught and buffered checkpoints/snapshots still flush
    {
      const stats = engineMod.createInitialStats();
      const savedCursors = [];
      let pageNum = 0;
      await upvotesMod.runUpvotesScraper({
        transport: {
          getJson: async () => {
            pageNum++;
            return {
              status: 200,
              json: {
                data: [
                  {
                    action_text: "赞同了回答",
                    created_time: 1700000000,
                    target: { type: "answer", id: String(920 + pageNum), content: "<p>ok</p>", comment_count: 0, question: { id: "9", title: "T" } }
                  }
                ],
                paging: { is_end: false, next: `https://www.zhihu.com/api/v3/moments/me/activities?offset=${pageNum * 20}` }
              }
            };
          }
        },
        worker: {
          checkExisting: async () => {
            if (pageNum === 2) throw new Error("502 Bad Gateway");
            return { existing: {}, upvotes: {} };
          },
          sendContent: async () => ({ ok: true }),
          sendUpvote: async () => ({ created: true }),
          updateUpvotesCursor: async url => { savedCursors.push(url); }
        },
        stats,
        cfg: engineMod.normalizeSyncConfig({ commentsUpvotes: "none" }),
        zhihuUsername: "me",
        isFast: false,
        runSeenContentPks: new Set(),
        commentCtx: {
          transport: { getJson: async () => ({ status: 200, json: {} }) },
          worker: {},
          stats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        sanitizeError: e => String(e)
      });
      assert.equal(stats.failed, 1, "checkExisting failure must increment stats.failed without crashing");
      assert.deepEqual(
        savedCursors,
        ["https://www.zhihu.com/api/v3/moments/me/activities?offset=20"],
        "Page-1 pendingCursorUrl must still flush when page-2 checkExisting fails"
      );

      // Collections snapshot from page 1 must also flush when page 2 checkExisting fails
      const colStats = engineMod.createInitialStats();
      const snapshotsSent = [];
      let colPage = 0;
      await collectionsMod.runCollectionsScraper({
        transport: {
          getJson: async url => {
            if (url.includes("/favlists")) {
              return { status: 200, json: { data: [{ id: "c99", title: "Col99" }], paging: { is_end: true } } };
            }
            colPage++;
            return {
              status: 200,
              json: {
                data: [{ content: { type: "answer", id: String(930 + colPage), content: "<p>c</p>", comment_count: 0, question: { id: "9", title: "T" } } }],
                paging: { is_end: false }
              }
            };
          }
        },
        worker: {
          checkExisting: async () => {
            if (colPage === 2) throw new Error("503 Unavailable");
            return { existing: {} };
          },
          sendContent: async () => ({ ok: true }),
          sendCollectionSnapshot: async body => { snapshotsSent.push(body); }
        },
        stats: colStats,
        cfg: engineMod.normalizeSyncConfig({ commentsCollections: "none" }),
        zhihuUsername: "me",
        isFast: true,
        runSeenContentPks: new Set(),
        commentCtx: {
          transport: { getJson: async () => ({ status: 200, json: {} }) },
          worker: {},
          stats: colStats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        sanitizeError: e => String(e)
      });
      assert.equal(colStats.failed, 1);
      assert.equal(snapshotsSent.length, 1, "Page-1 snapshotItems must flush when page-2 checkExisting fails");
      assert.equal(snapshotsSent[0].items.length, 1);
    }

    // 4. WorkerClient checkpoint posts bypass daily budget circuitBroken (while abort/lock-lost still block)
    {
      const postedPaths = [];
      globalThis.fetch = async url => {
        postedPaths.push(new URL(String(url)).pathname);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const stats = engineMod.createInitialStats();
      stats.circuitBroken = true;
      const wc = new workerClientMod.WorkerClient({
        apiUrl: "https://worker.example",
        apiSecret: "sec",
        syncOwnerId: "o1",
        stats
      });
      await wc.updateUpvotesCursor("https://www.zhihu.com/next");
      await wc.reportFollowedUserProgress("author-1", 40, false);
      assert.deepEqual(
        postedPaths,
        ["/ingest/sync-state", "/ingest/followed-user-progress"],
        "Checkpoints must bypass budget circuitBroken so final 1-4 pages are not lost"
      );
    }

    // 5. Watermark mode order_by=ts -> order_by=score fallback returns "ok" when score completes cleanly
    {
      const stats = engineMod.createInitialStats();
      const commentSyncIncomplete = new Set();
      const runSyncedCommentLevel = new Map();
      const transport = {
        getJson: async url => {
          if (url.includes("order_by=ts")) {
            return { status: 200, json: { data: [], paging: { is_end: false } } };
          }
          return {
            status: 200,
            json: {
              data: [
                { id: "r2", content: "new", author: { member: { name: "u" } }, like_count: 1, child_comment_count: 0 }
              ],
              paging: { is_end: true }
            }
          };
        }
      };
      const res = await commentsMod.syncCommentsForContent(
        {
          transport,
          worker: {
            postCommentsByRoot: async () => ({ batches: 1, roots: 1, children: 0, aborted: false })
          },
          stats,
          sanitizeError: e => String(e),
          commentSyncIncomplete,
          commentSyncConverged: new Set(),
          runSyncedCommentLevel
        },
        "answer",
        "940",
        "full",
        2,
        {
          watermarkState: {
            storedRoots: 1,
            hasIncompleteRoot: false,
            degraded: false,
            knownRootIds: new Set(["r1"]),
            knownRootChildCounts: new Map([["r1", 0]]),
            newestRootId: "r1"
          },
          expectedDelta: 1
        }
      );
      assert.equal(res, "ok", "Clean order_by=score fallback in watermark mode must return ok");
      assert.equal(commentSyncIncomplete.has("answer:940"), false);
      assert.equal(runSyncedCommentLevel.get("answer:940"), "full");
    }

    // 6. Real web api.ts markApiDataMutated forces cache: "no-cache" and ?fresh=1 on SWR endpoints
    {
      const apiHarnessDir = path.join(tempDir, "web-api-cache-harness");
      mkdirSync(apiHarnessDir, { recursive: true });
      const pagerOut = ts.transpileModule(
        readFileSync(path.join(repoRoot, "apps/web/src/lib/root-comment-pager.ts"), "utf8"),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
      ).outputText;
      writeFileSync(path.join(apiHarnessDir, "root-comment-pager.js"), pagerOut, "utf8");
      const apiOut = ts.transpileModule(
        readFileSync(path.join(repoRoot, "apps/web/src/lib/api.ts"), "utf8"),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
      ).outputText.replace(/import\.meta\.env/g, "({ DEV: false, PROD: true, VITE_API_BASE: '' })");
      writeFileSync(path.join(apiHarnessDir, "api.mjs"), apiOut, "utf8");

      const prevWindow = globalThis.window;
      const calls = [];
      globalThis.window = {
        location: { origin: "https://backup.example" },
        localStorage: { getItem: () => "" }
      };
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), cache: init?.cache, method: init?.method || "GET" });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      };
      try {
        const webApiMod = await import(pathToFileURL(path.join(apiHarnessDir, "api.mjs")).href);
        webApiMod.resetApiDataMutatedForTest();
        await webApiMod.api("/api/contents");
        assert.equal(calls[0].cache, undefined, "Before mutation, GET uses default browser cache");

        webApiMod.markApiDataMutated(60_000);
        await webApiMod.api("/api/contents");
        await webApiMod.api("/api/stats");
        await webApiMod.api("/api/questions?page=1");
        await webApiMod.api("/api/contents/answer%3A1/delete", { method: "POST" });

        assert.equal(calls[1].cache, "no-cache", "Post-mutation GET /api/contents must bypass browser HTTP cache");
        assert.equal(calls[2].url, "https://backup.example/api/stats?fresh=1");
        assert.equal(calls[2].cache, "no-cache");
        assert.equal(calls[3].url, "https://backup.example/api/questions?page=1&fresh=1");
        assert.equal(calls[3].cache, "no-cache");
        assert.equal(calls[4].url, "https://backup.example/api/contents/answer%3A1/delete");
        assert.equal(calls[4].cache, undefined, "POST mutation must not force cache=no-cache or fresh=1");
        webApiMod.resetApiDataMutatedForTest();
      } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
      }
    }

    // 7. Round-4 minor fixes: #1 zero-count archive probe, #3 reopened commentStatus across stages, #5 collectionMutationGeneration
    {
      // #1: incomingCount=0 with commentOffloadActive=false & archivedCommentCount>0 still probes archive
      const zeroArchiveBase = {
        contentHash: "h-z",
        title: "归零归档探测",
        commentCount: 0,
        archivedCommentCount: 5,
        voteupCount: 1,
        updatedTime: null,
        isCollapsed: false,
        collapseReason: null,
        commentStatus: null,
        commentStatusText: null,
        isLabeled: false,
        hasBody: true,
        hasMainComments: false,
        mainRootCount: 0
      };
      const zeroWithLiveArchive = await commentsMod.planCommentSync(
        {
          transport: { getJson: async () => ({ status: 200, json: {} }) },
          worker: {
            fetchStoredCommentState: async () => ({
              storedRoots: 5,
              hasIncompleteRoot: false,
              degraded: false,
              knownRootIds: new Set(["1", "2", "3", "4", "5"]),
              knownRootChildCounts: new Map(),
              newestRootId: "5"
            })
          },
          stats: engineMod.createInitialStats(),
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        "answer:960",
        0,
        zeroArchiveBase,
        "full",
        { isFast: false, commentOffloadActive: false }
      );
      assert.equal(zeroWithLiveArchive.action, "full", "Zero incomingCount must probe archive even when commentOffloadActive=false");

      const zeroWithEmptyArchive = await commentsMod.planCommentSync(
        {
          transport: { getJson: async () => ({ status: 200, json: {} }) },
          worker: {
            fetchStoredCommentState: async () => ({
              storedRoots: 0,
              hasIncompleteRoot: false,
              degraded: false,
              knownRootIds: new Set(),
              knownRootChildCounts: new Map(),
              newestRootId: null
            })
          },
          stats: engineMod.createInitialStats(),
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set()
        },
        "answer:961",
        0,
        zeroArchiveBase,
        "full",
        { isFast: false, commentOffloadActive: false }
      );
      assert.equal(zeroWithEmptyArchive.action, "skip", "Zero incomingCount with 0 live roots in archive must skip");

      // #3: cross-stage commentStatus reopened from closed -> open must not be masked by stale preExisting
      const runSeen = new Set(["answer:962"]);
      const runPreExistingMap = new Map([
        [
          "answer:962",
          {
            contentHash: "h-reopen",
            title: "重开评论",
            commentCount: 10,
            archivedCommentCount: 10,
            voteupCount: 1,
            updatedTime: null,
            isCollapsed: false,
            collapseReason: null,
            commentStatus: "closed",
            commentStatusText: "已关闭",
            isLabeled: false,
            hasBody: true,
            hasMainComments: false
          }
        ]
      ]);
      let fetchedCommentRoots = 0;
      const colStats = engineMod.createInitialStats();
      await collectionsMod.runCollectionsScraper({
        transport: {
          getJson: async url => {
            if (url.includes("/favlists")) {
              return { status: 200, json: { paging: { is_end: true }, data: [{ id: "C962", title: "C962", item_count: 1 }] } };
            }
            if (url.includes("/collections/C962/items")) {
              return {
                status: 200,
                json: {
                  paging: { is_end: true },
                  data: [
                    {
                      content: {
                        type: "answer",
                        id: 962,
                        question: { id: 1, title: "重开评论" },
                        content: "<p>body</p>",
                        comment_count: 10,
                        can_comment: { status: true }
                      }
                    }
                  ]
                }
              };
            }
            if (url.includes("comment_v5")) {
              fetchedCommentRoots++;
              return { status: 200, json: { paging: { is_end: true }, data: [] } };
            }
            return { status: 200, json: {} };
          }
        },
        worker: {
          checkExisting: async () => ({
            existing: {
              "answer:962": {
                contentHash: "h-reopen",
                title: "重开评论",
                commentCount: 10,
                archivedCommentCount: 10,
                voteupCount: 1,
                updatedTime: null,
                isCollapsed: false,
                collapseReason: null,
                commentStatus: "open",
                commentStatusText: null,
                isLabeled: false,
                hasBody: true,
                hasMainComments: false
              }
            },
            commentOffloadActive: false
          }),
          sendContent: async () => ({ ok: true }),
          sendCollectionSnapshot: async () => ({ ok: true }),
          fetchStoredCommentState: async () => ({
            storedRoots: 0,
            hasIncompleteRoot: false,
            degraded: false,
            knownRootIds: new Set(),
            knownRootChildCounts: new Map(),
            newestRootId: null
          }),
          postCommentsByRoot: async () => ({ batches: 0, roots: 0, children: 0, aborted: false })
        },
        commentCtx: {
          transport: {
            getJson: async url => {
              if (url.includes("comment_v5")) fetchedCommentRoots++;
              return { status: 200, json: { paging: { is_end: true }, data: [] } };
            }
          },
          worker: {
            fetchStoredCommentState: async () => ({
              storedRoots: 0,
              hasIncompleteRoot: false,
              degraded: false,
              knownRootIds: new Set(),
              knownRootChildCounts: new Map(),
              newestRootId: null
            }),
            postCommentsByRoot: async () => ({ batches: 0, roots: 0, children: 0, aborted: false })
          },
          stats: colStats,
          sanitizeError: e => String(e),
          commentSyncIncomplete: new Set(),
          commentSyncConverged: new Set(),
          runSyncedCommentLevel: new Map()
        },
        stats: colStats,
        cfg: engineMod.normalizeSyncConfig({ commentsCollections: "full" }),
        zhihuUsername: "tester",
        isFast: true,
        runSeenContentPks: runSeen,
        runPreExistingMap,
        runChangedContentPks: new Set(),
        sanitizeError: e => String(e)
      });
      assert.ok(fetchedCommentRoots >= 1, "Reopened commentStatus from latest checkExisting must override stale closed status in runPreExistingMap");

      // #5: store.ts collectionMutationGeneration increments on invalidateCollectionMutationStores without bumping storeGeneration
      const storeOut = ts.transpileModule(
        readFileSync(path.join(repoRoot, "apps/web/src/lib/store.ts"), "utf8"),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
      ).outputText;
      const storeFile = path.join(tempDir, "web-store-mutgen.mjs");
      writeFileSync(storeFile, storeOut, "utf8");
      const storeMod = await import(pathToFileURL(storeFile).href);
      const gen0 = storeMod.getStoreGeneration();
      const mut0 = storeMod.getCollectionMutationGeneration();
      storeMod.invalidateCollectionMutationStores();
      assert.equal(storeMod.getStoreGeneration(), gen0, "invalidateCollectionMutationStores must not bump global storeGeneration");
      assert.equal(storeMod.getCollectionMutationGeneration(), mut0 + 1, "invalidateCollectionMutationStores must bump collectionMutationGeneration");
      storeMod.clearAllStores();
      assert.equal(storeMod.getStoreGeneration(), gen0 + 1);
      assert.equal(storeMod.getCollectionMutationGeneration(), mut0 + 2);

      // Pagination mutation retry regression (#1 CollectionsPage + #2 QuestionsPage):
      // when page > 1 is in flight and collectionMutationGeneration bumps, both pages must retry from page 1
      // so offset shift from removing an earlier item does not drop boundary item 51.
      const uiDir2 = path.join(tempDir, "web-pages-pagination-retry");
      mkdirSync(path.join(uiDir2, "lib"), { recursive: true });
      mkdirSync(path.join(uiDir2, "components"), { recursive: true });
      mkdirSync(path.join(uiDir2, "pages"), { recursive: true });
      writeFileSync(
        path.join(uiDir2, "react-stub.mjs"),
        `let hookStates = [];
let hookIdx = 0;
let activeComponent = null;
let effectCleanups = [];
export function __mount(comp) {
  hookStates = [];
  effectCleanups = [];
  activeComponent = comp;
  return __render();
}
export function __render() {
  hookIdx = 0;
  return activeComponent();
}
export function __unmount() {
  for (const fn of effectCleanups) if (typeof fn === "function") fn();
  effectCleanups = [];
}
export function useState(init) {
  const idx = hookIdx++;
  if (!(idx in hookStates)) hookStates[idx] = typeof init === "function" ? init() : init;
  return [hookStates[idx], val => { hookStates[idx] = typeof val === "function" ? val(hookStates[idx]) : val; }];
}
export function useRef(init) {
  const idx = hookIdx++;
  if (!(idx in hookStates)) hookStates[idx] = { current: init };
  return hookStates[idx];
}
export function useMemo(fn) { return fn(); }
export function useCallback(fn) { return fn; }
export function useEffect(fn) {
  const idx = hookIdx++;
  if (!(idx in hookStates)) {
    hookStates[idx] = true;
    const cleanup = fn();
    if (typeof cleanup === "function") effectCleanups.push(cleanup);
  }
}
`,
        "utf8"
      );
      writeFileSync(
        path.join(uiDir2, "jsx-runtime-stub.mjs"),
        `export const Fragment = Symbol("Fragment");
export function jsx(type, props) { return { type, props }; }
export const jsxs = jsx;`,
        "utf8"
      );
      writeFileSync(
        path.join(uiDir2, "router-stub.mjs"),
        `export function useParams() { return {}; }
export function Link(props) { return { type: "a", props }; }`,
        "utf8"
      );
      writeFileSync(
        path.join(uiDir2, "lib", "api.js"),
        `let handler = async () => ({});
export function __setApiHandler(fn) { handler = fn; }
export function api(p, init) { return handler(p, init); }`,
        "utf8"
      );
      writeFileSync(path.join(uiDir2, "lib", "navigation.js"), `export function useSafeBack() { return () => {}; }`, "utf8");
      writeFileSync(path.join(uiDir2, "components", "ReadAuthNotice.js"), `export default function ReadAuthNotice() { return null; }`, "utf8");
      writeFileSync(
        path.join(uiDir2, "components", "Skeleton.js"),
        `export function DetailSkeleton() { return null; }
export function FeedCardSkeleton() { return null; }`,
        "utf8"
      );
      writeFileSync(
        path.join(uiDir2, "components", "VirtualList.js"),
        `export let lastEndSentinelRef = null;
export default function VirtualList({ items, renderItem, endSentinelRef }) {
  lastEndSentinelRef = endSentinelRef || null;
  return { type: "div", props: { children: items.map(renderItem) } };
}`,
        "utf8"
      );
      const transpilePage = (srcRel, outRel, rewrite = s => s) => {
        const out = rewrite(
          ts.transpileModule(readFileSync(path.join(repoRoot, srcRel), "utf8"), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX }
          }).outputText
        );
        writeFileSync(path.join(uiDir2, outRel), out, "utf8");
      };
      const rewritePageImports = code =>
        code
          .replace(/from\s+"react"/g, `from "../react-stub.mjs"`)
          .replace(/from\s+"react\/jsx-runtime"/g, `from "../jsx-runtime-stub.mjs"`)
          .replace(/from\s+"react-router-dom"/g, `from "../router-stub.mjs"`);
      transpilePage("apps/web/src/lib/format.ts", path.join("lib", "format.js"));
      transpilePage("apps/web/src/lib/store.ts", path.join("lib", "store.js"));
      transpilePage("apps/web/src/pages/CollectionsPage.tsx", path.join("pages", "CollectionsPage.mjs"), rewritePageImports);
      transpilePage("apps/web/src/pages/QuestionsPage.tsx", path.join("pages", "QuestionsPage.mjs"), rewritePageImports);

      const prevWin2 = globalThis.window;
      const prevIO = globalThis.IntersectionObserver;
      let ioCallback = null;
      globalThis.window = {
        scrollY: 0,
        innerHeight: 800,
        scrollTo: () => {},
        addEventListener: () => {},
        removeEventListener: () => {}
      };
      globalThis.IntersectionObserver = class {
        constructor(cb) { ioCallback = cb; }
        observe() {}
        disconnect() {}
      };
      try {
        const react2 = await import(pathToFileURL(path.join(uiDir2, "react-stub.mjs")).href);
        const api2 = await import(pathToFileURL(path.join(uiDir2, "lib", "api.js")).href);
        const store2 = await import(pathToFileURL(path.join(uiDir2, "lib", "store.js")).href);
        const vl2 = await import(pathToFileURL(path.join(uiDir2, "components", "VirtualList.js")).href);
        const CollectionsPage = (await import(pathToFileURL(path.join(uiDir2, "pages", "CollectionsPage.mjs")).href)).default;
        const QuestionsPage = (await import(pathToFileURL(path.join(uiDir2, "pages", "QuestionsPage.mjs")).href)).default;

        const findNodes2 = (node, pred, out = []) => {
          if (!node || typeof node !== "object") return out;
          if (Array.isArray(node)) { for (const c of node) findNodes2(c, pred, out); return out; }
          if (typeof node.type === "function") { findNodes2(node.type(node.props || {}), pred, out); return out; }
          if (pred(node)) out.push(node);
          if (node.props?.children) findNodes2(node.props.children, pred, out);
          return out;
        };
        const textOf2 = node => {
          if (node == null || typeof node === "boolean") return "";
          if (typeof node === "string" || typeof node === "number") return String(node);
          if (Array.isArray(node)) return node.map(textOf2).join("");
          if (typeof node.type === "function") return textOf2(node.type(node.props || {}));
          return textOf2(node.props?.children);
        };

        // Case A: CollectionsPage page 2 mutated in flight must retry page 1 and keep boundary item 51
        const mkItem = i => ({ id: i, content_pk: `answer:${i}`, title: `Item ${i}`, voteup_count: i, comment_count: 0, favorite_count: 0 });
        store2.allCollectionsStore.activeTab = "items";
        store2.allCollectionsStore.collections = [{ id: "col-1", title: "C1" }];
        store2.allCollectionsStore.collectionsLoaded = true;
        store2.allCollectionsStore.collectionsFetchedAt = Date.now();
        store2.allCollectionsStore.items = Array.from({ length: 50 }, (_, idx) => mkItem(idx + 1));
        store2.allCollectionsStore.itemsPage = 1;
        store2.allCollectionsStore.itemsLoaded = true;
        store2.allCollectionsStore.hasMoreItems = true;
        store2.allCollectionsStore.itemsFetchedAt = Date.now();
        const colReqs = [];
        let resolveColPage2;
        api2.__setApiHandler(reqPath => {
          colReqs.push(reqPath);
          if (reqPath.includes("page=2")) {
            return new Promise(res => { resolveColPage2 = res; });
          }
          // After item 1 removed, page 1 contains items 2..51
          return Promise.resolve({ data: Array.from({ length: 50 }, (_, idx) => mkItem(idx + 2)) });
        });
        const colTree = react2.__mount(() => CollectionsPage());
        findNodes2(colTree, () => false); // traverse VirtualList to capture endSentinelRef
        assert.equal(typeof vl2.lastEndSentinelRef, "function", "CollectionsPage must attach endSentinelRef");
        vl2.lastEndSentinelRef({});
        ioCallback([{ isIntersecting: true }]);
        assert.deepEqual(colReqs, ["/api/collections/items?page=2&sort=time"]);
        // Item 1 removed while page 2 is in flight
        store2.invalidateCollectionMutationStores();
        resolveColPage2({ data: Array.from({ length: 50 }, (_, idx) => mkItem(idx + 51)) });
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepEqual(
          colReqs,
          ["/api/collections/items?page=2&sort=time", "/api/collections/items?page=1&sort=time"],
          "CollectionsPage must retry from page 1 after mutation instead of stale page 2"
        );
        const colIds = store2.allCollectionsStore.items.map(x => x.id);
        assert.equal(colIds.length, 50);
        assert.ok(!colIds.includes(1), "Removed item 1 must be cleared by page-1 replacement");
        assert.ok(colIds.includes(51), "Boundary item 51 must not be skipped after offset shift");
        assert.equal(store2.allCollectionsStore.itemsPage, 1);
        assert.equal(store2.allCollectionsStore.hasMoreItems, true);
        react2.__unmount();

        // Case B: QuestionsPage page 2 mutated in flight must retry page 1 with committedQ and keep boundary q51
        const mkQ = i => ({ question_id: `q${i}`, question_title: `Q ${i}`, answer_count: 1, upvoted_count: 0, faved_count: 1, latest_time: null });
        store2.questionsStore.list = Array.from({ length: 50 }, (_, idx) => mkQ(idx + 1));
        store2.questionsStore.page = 1;
        store2.questionsStore.q = "topic";
        store2.questionsStore.total = 100;
        store2.questionsStore.hasMore = true;
        store2.questionsStore.fetchedAt = Date.now();
        const qReqs = [];
        let resolveQPage2;
        api2.__setApiHandler(reqPath => {
          qReqs.push(reqPath);
          if (reqPath.includes("page=2")) {
            return new Promise(res => { resolveQPage2 = res; });
          }
          // After q1 removed, page 1 contains q2..q51, total=99
          return Promise.resolve({ data: Array.from({ length: 50 }, (_, idx) => mkQ(idx + 2)), total: 99 });
        });
        const qTree = react2.__mount(() => QuestionsPage());
        const loadMoreBtn = findNodes2(qTree, n => n.type === "button" && textOf2(n).includes("加载更多"))[0];
        assert.ok(loadMoreBtn, "QuestionsPage must render load-more button");
        loadMoreBtn.props.onClick();
        assert.deepEqual(qReqs, ["/api/questions?page=2&q=topic"]);
        store2.invalidateCollectionMutationStores();
        resolveQPage2({ data: Array.from({ length: 50 }, (_, idx) => mkQ(idx + 51)), total: 100 });
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepEqual(
          qReqs,
          ["/api/questions?page=2&q=topic", "/api/questions?page=1&q=topic&fresh=1"],
          "QuestionsPage must retry from page 1 preserving search query after mutation"
        );
        const qIds = store2.questionsStore.list.map(x => x.question_id);
        assert.equal(qIds.length, 50);
        assert.ok(!qIds.includes("q1"), "Removed q1 must be cleared by page-1 replacement");
        assert.ok(qIds.includes("q51"), "Boundary q51 must not be skipped after offset shift");
        assert.equal(store2.questionsStore.page, 1);
        assert.equal(store2.questionsStore.hasMore, true);
        react2.__unmount();

        // Case C: Repeated mutations exhausting retriesLeft surface an explicit error banner and allow page-1 recovery
        const exhaustColReqs = [];
        const pendingColResolvers = [];
        store2.allCollectionsStore.activeTab = "items";
        store2.allCollectionsStore.collections = [{ id: "col-1", title: "C1" }];
        store2.allCollectionsStore.collectionsLoaded = true;
        store2.allCollectionsStore.collectionsFetchedAt = Date.now();
        store2.allCollectionsStore.items = Array.from({ length: 50 }, (_, idx) => mkItem(idx + 1));
        store2.allCollectionsStore.itemsPage = 1;
        store2.allCollectionsStore.itemsLoaded = true;
        store2.allCollectionsStore.hasMoreItems = true;
        store2.allCollectionsStore.itemsFetchedAt = Date.now();
        api2.__setApiHandler(reqPath => {
          exhaustColReqs.push(reqPath);
          return new Promise(res => { pendingColResolvers.push(res); });
        });
        const colTreeEx = react2.__mount(() => CollectionsPage());
        findNodes2(colTreeEx, () => false);
        vl2.lastEndSentinelRef({});
        ioCallback([{ isIntersecting: true }]);
        for (let step = 0; step < 3; step++) {
          store2.invalidateCollectionMutationStores();
          const resolveFn = pendingColResolvers.shift();
          assert.equal(typeof resolveFn, "function", `Expected in-flight CollectionsPage request at step ${step}`);
          resolveFn({ data: [mkItem(999)] });
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        assert.deepEqual(exhaustColReqs, [
          "/api/collections/items?page=2&sort=time",
          "/api/collections/items?page=1&sort=time",
          "/api/collections/items?page=1&sort=time"
        ]);
        const colErrTree = react2.__render();
        assert.ok(textOf2(colErrTree).includes("请点击重试从第 1 页重新加载"), "Exhausted CollectionsPage retries must surface error banner");
        const colRetryBtn = findNodes2(colErrTree, n => n.type === "button" && textOf2(n).includes("点击重试"))[0];
        assert.ok(colRetryBtn, "CollectionsPage error banner must render retry button");
        colRetryBtn.props.onClick();
        assert.equal(exhaustColReqs[exhaustColReqs.length - 1], "/api/collections/items?page=1&sort=time", "Retry button after exhaustion must request page 1");
        pendingColResolvers.shift()({ data: [mkItem(2)] });
        await new Promise(resolve => setTimeout(resolve, 0));
        react2.__unmount();

        const exhaustQReqs = [];
        const pendingQResolvers = [];
        store2.questionsStore.list = Array.from({ length: 50 }, (_, idx) => mkQ(idx + 1));
        store2.questionsStore.page = 1;
        store2.questionsStore.q = "topic";
        store2.questionsStore.total = 100;
        store2.questionsStore.hasMore = true;
        store2.questionsStore.fetchedAt = Date.now();
        api2.__setApiHandler(reqPath => {
          exhaustQReqs.push(reqPath);
          return new Promise(res => { pendingQResolvers.push(res); });
        });
        const qTreeEx = react2.__mount(() => {
          const outer = QuestionsPage();
          return outer.type(outer.props);
        });
        const qLoadMore = findNodes2(qTreeEx, n => n.type === "button" && textOf2(n).includes("加载更多"))[0];
        qLoadMore.props.onClick();
        for (let step = 0; step < 3; step++) {
          store2.invalidateCollectionMutationStores();
          const resolveFn = pendingQResolvers.shift();
          assert.equal(typeof resolveFn, "function", `Expected in-flight QuestionsPage request at step ${step}`);
          resolveFn({ data: [mkQ(999)], total: 100 });
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        assert.deepEqual(exhaustQReqs, [
          "/api/questions?page=2&q=topic",
          "/api/questions?page=1&q=topic&fresh=1",
          "/api/questions?page=1&q=topic&fresh=1"
        ]);
        const qErrTree = react2.__render();
        assert.ok(textOf2(qErrTree).includes("请刷新或重新提交搜索"), "Exhausted QuestionsPage retries must surface error banner");
        react2.__unmount();

        // Post-merge hardening frontend checks:
        // [UI-P1] root-comment-pager sort=latest query & next-page request preservation
        const pagerOut = ts.transpileModule(
          readFileSync(path.join(repoRoot, "apps/web/src/lib/root-comment-pager.ts"), "utf8"),
          { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
        ).outputText;
        const pagerFile = path.join(tempDir, "root-comment-pager-sort.mjs");
        writeFileSync(pagerFile, pagerOut, "utf8");
        const pagerMod = await import(pathToFileURL(pagerFile).href);
        assert.equal(
          pagerMod.buildRootCommentsQueryPath("answer:10", { limit: 20, offset: 0, sort: "latest" }),
          "/api/contents/answer%3A10/root-comments?limit=20&offset=0&sort=latest"
        );
        assert.equal(
          pagerMod.buildRootCommentsQueryPath("answer:10", { limit: 20, offset: 0, sort: "default" }),
          "/api/contents/answer%3A10/root-comments?limit=20&offset=0"
        );
        const latestReq = pagerMod.buildNextRootCommentsRequest(
          { items: [], committedCount: 20, offset: 20, cursor: "cur-1", hasMore: true },
          20,
          "latest"
        );
        assert.deepEqual(latestReq, { limit: 20, offset: 20, cursor: "cur-1", sort: "latest" });
        // [CodeRabbit #1] sort=latest respects 1,000-row window cap: clamps final page limit and stops at offset >= 1000
        assert.equal(pagerMod.isRootCommentsWindowReached({ items: [], committedCount: 990, offset: 990, cursor: undefined, hasMore: true }, "latest"), false);
        assert.deepEqual(
          pagerMod.buildNextRootCommentsRequest(
            { items: [], committedCount: 990, offset: 990, cursor: undefined, hasMore: true },
            20,
            "latest"
          ),
          { limit: 10, offset: 990, sort: "latest" }
        );
        assert.equal(pagerMod.isRootCommentsWindowReached({ items: [], committedCount: 1000, offset: 1000, cursor: undefined, hasMore: true }, "latest"), true);
        assert.equal(pagerMod.isRootCommentsWindowReached({ items: [], committedCount: 1000, offset: 1000, cursor: undefined, hasMore: true }, "default"), false);
        // [CodeRabbit #1 round-2] Degraded final page at offset=980+20 stops normal pagination via windowEnd without advancing committed offset
        const beforeDegradedEnd = { items: Array.from({ length: 980 }, (_, i) => ({ id: `r${i}` })), committedCount: 980, offset: 980, cursor: undefined, hasMore: true };
        const degradedEndPage = pagerMod.applyRootCommentsPage(
          beforeDegradedEnd,
          { data: Array.from({ length: 20 }, (_, i) => ({ id: `r${980 + i}` })), hasMore: true, degraded: true },
          20,
          980
        );
        assert.equal(degradedEndPage.offset, 980, "Degraded page must NOT advance committed offset");
        assert.equal(degradedEndPage.windowEnd, 1000, "Degraded final page must track observed windowEnd");
        assert.equal(degradedEndPage.degraded, true, "Degraded state must be preserved for explicit retry UI");
        assert.equal(pagerMod.isRootCommentsWindowReached(degradedEndPage, "latest"), true, "Window check must stop pagination even when offset stays at 980");
        assert.equal(pagerMod.isRootCommentsWindowReached(degradedEndPage, "default"), false);

        // [P2-4] stripHtmlToText must not leave an unpaired UTF-16 high surrogate at truncation boundary
        const fmtMod = await import(pathToFileURL(path.join(uiDir2, "lib", "format.js")).href);
        const truncatedEmoji = fmtMod.stripHtmlToText("测试🔥内容", 3);
        assert.equal(truncatedEmoji, "测试…", "Surrogate pair split at maxLen must back off cleanly");
        for (let i = 0; i < truncatedEmoji.length; i++) {
          const code = truncatedEmoji.charCodeAt(i);
          assert.ok(code < 0xd800 || code > 0xdfff, "Truncated excerpt must not contain lone UTF-16 surrogate");
        }

        // [P2-1 + CodeRabbit #2] sanitizeHtml with REAL DOMPurify + JSDOM strips entity-encoded Bidi controls AND re-sanitizes to block java&#x202E;script: XSS bypass
        const sanDir = path.join(tempDir, "sanitize-bidi-check");
        mkdirSync(sanDir, { recursive: true });
        writeFileSync(
          path.join(sanDir, "dompurify-real.mjs"),
          `import { createRequire } from "node:module";
import path from "node:path";
const req = createRequire(${JSON.stringify(path.join(repoRoot, "package.json"))});
const createDOMPurify = req(req.resolve("dompurify", { paths: [${JSON.stringify(path.join(repoRoot, "apps/web"))}] }));
// pnpm 严格依赖布局下 jsdom 是 crawlee -> @crawlee/jsdom 的传递依赖，不能直接从 apps/apify-crawler 解析（CI 会报 MODULE_NOT_FOUND）
const crawleePkg = req.resolve("crawlee/package.json", { paths: [${JSON.stringify(path.join(repoRoot, "apps/apify-crawler"))}] });
const crawleeJsdomPkg = req.resolve("@crawlee/jsdom/package.json", { paths: [path.dirname(crawleePkg)] });
const { JSDOM } = req(req.resolve("jsdom", { paths: [path.dirname(crawleeJsdomPkg)] }));
const purify = createDOMPurify(new JSDOM("").window);
export default purify;`,
          "utf8"
        );
        const sanOut = ts.transpileModule(
          readFileSync(path.join(repoRoot, "apps/web/src/lib/sanitize.ts"), "utf8"),
          { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
        ).outputText.replace(/from\s+"dompurify"/g, `from "./dompurify-real.mjs"`);
        writeFileSync(path.join(sanDir, "sanitize.mjs"), sanOut, "utf8");
        const sanMod = await import(pathToFileURL(path.join(sanDir, "sanitize.mjs")).href);
        const cleanedBidi = sanMod.sanitizeHtml(`<p>report&#x202E;gnp.exe&#x061C;</p><a title="&#8238;x">&rlm;link</a>`);
        assert.equal(/[\u061C\u202A-\u202E\u2066-\u2069\u200E\u200F]/.test(cleanedBidi), false, "Entity-encoded Bidi controls (including U+061C) must be stripped after sanitize");
        const cleanedJsHref = sanMod.sanitizeHtml(`<a href="java&#x202E;script:alert(1)">click</a>`);
        assert.equal(/javascript:/i.test(cleanedJsHref), false, "Re-sanitizing after Bidi strip must remove synthesized javascript: href");
        assert.equal(/\bhref\s*=/i.test(cleanedJsHref), false, "Dangerous javascript: href attribute must be completely removed");

        // [P1-7 + CodeRabbit #3] followingStore initializes feedHasMore / riskFeedHasMore to false (no load-more before page 1 succeeds) and resets to false on clearAllStores
        assert.equal(store2.followingStore.feedHasMore, false);
        assert.equal(store2.followingStore.riskFeedHasMore, false);
        store2.followingStore.feedHasMore = true;
        store2.followingStore.riskFeedHasMore = true;
        store2.clearAllStores();
        assert.equal(store2.followingStore.feedHasMore, false);
        assert.equal(store2.followingStore.riskFeedHasMore, false);

        // [P2-5] Pages _worker.js cancels discarded 404 Response body before SPA fallback
        const workerGwMod = await import(pathToFileURL(path.join(repoRoot, "apps/web/public/_worker.js")).href);
        let cancelled404 = false;
        const mock404Res = {
          status: 404,
          headers: new Headers(),
          body: { cancel: async () => { cancelled404 = true; } }
        };
        const mockIndexRes = new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
        const gwRes = await workerGwMod.default.fetch(
          new Request("https://backup.example/contents/answer%3A1", { headers: { accept: "text/html" } }),
          {
            ASSETS: {
              fetch: async reqOrUrl => {
                const u = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url || String(reqOrUrl);
                return u.endsWith("/index.html") ? mockIndexRes : mock404Res;
              }
            }
          }
        );
        assert.equal(gwRes.status, 200);
        assert.equal(cancelled404, true, "Discarded 404 asset response body must be cancelled before SPA fallback");

        // [Tail P1-2] assessContentRisk respects isMountedRef on 401, error, and valid result
        const aiDir = path.join(tempDir, "ai-assess-unmount-check");
        mkdirSync(aiDir, { recursive: true });
        writeFileSync(
          path.join(aiDir, "api.js"),
          `let nextFn = async () => ({});
export function __setNext(fn) { nextFn = fn; }
export function api(p, opts) { return nextFn(p, opts); }`,
          "utf8"
        );
        writeFileSync(
          path.join(aiDir, "password-prompt.js"),
          `export let promptCalls = 0;
export async function requestWriteToken() { promptCalls++; return "secret"; }`,
          "utf8"
        );
        writeFileSync(
          path.join(aiDir, "store.js"),
          `export const recommendStore = { aiCache: {} };
export function getStoreGeneration() { return 1; }`,
          "utf8"
        );
        const aiOut = ts.transpileModule(
          readFileSync(path.join(repoRoot, "apps/web/src/lib/ai-assess.ts"), "utf8"),
          { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
        ).outputText;
        writeFileSync(path.join(aiDir, "ai-assess.mjs"), aiOut, "utf8");
        const aiApiStub = await import(pathToFileURL(path.join(aiDir, "api.js")).href);
        const aiPromptStub = await import(pathToFileURL(path.join(aiDir, "password-prompt.js")).href);
        const aiStoreStub = await import(pathToFileURL(path.join(aiDir, "store.js")).href);
        const aiAssessMod = await import(pathToFileURL(path.join(aiDir, "ai-assess.mjs")).href);
        const prevAlert = globalThis.alert;
        let alertCount = 0;
        globalThis.alert = () => { alertCount++; };
        try {
          const mountedA = { current: true };
          let rej401;
          aiApiStub.__setNext(() => new Promise((_res, rej) => { rej401 = rej; }));
          const p401 = aiAssessMod.assessContentRisk({
            pk: "answer:ai-401",
            aiResults: {},
            aiLoadingSetRef: { current: new Set() },
            setAiLoadingPks: () => {},
            setAiResults: () => {},
            isMountedRef: mountedA
          });
          mountedA.current = false;
          rej401(new Error("401 Unauthorized"));
          await p401;
          assert.equal(aiPromptStub.promptCalls, 0, "Unmounted 401 must not trigger password modal");
          assert.equal(alertCount, 0, "Unmounted 401 must not trigger alert");

          const mountedB = { current: true };
          let rejTimeout;
          aiApiStub.__setNext(() => new Promise((_res, rej) => { rejTimeout = rej; }));
          const pErr = aiAssessMod.assessContentRisk({
            pk: "answer:ai-err",
            aiResults: {},
            aiLoadingSetRef: { current: new Set() },
            setAiLoadingPks: () => {},
            setAiResults: () => {},
            isMountedRef: mountedB
          });
          mountedB.current = false;
          rejTimeout(new Error("504 timeout"));
          await pErr;
          assert.equal(alertCount, 0, "Unmounted timeout error must not trigger alert");

          const mountedC = { current: true };
          let resOk;
          let setAiCalls = 0;
          aiApiStub.__setNext(() => new Promise(res => { resOk = res; }));
          const pOk = aiAssessMod.assessContentRisk({
            pk: "answer:ai-ok",
            aiResults: {},
            aiLoadingSetRef: { current: new Set() },
            setAiLoadingPks: () => {},
            setAiResults: () => { setAiCalls++; },
            isMountedRef: mountedC
          });
          mountedC.current = false;
          resOk({ ai: { risk: "high", reason: "cached" } });
          await pOk;
          assert.deepEqual(aiStoreStub.recommendStore.aiCache["answer:ai-ok"], { risk: "high", reason: "cached" });
          assert.equal(setAiCalls, 0, "Unmounted valid AI response caches result without calling setAiResults");
        } finally {
          if (prevAlert === undefined) delete globalThis.alert;
          else globalThis.alert = prevAlert;
        }
      } finally {
        if (prevWin2 === undefined) delete globalThis.window;
        else globalThis.window = prevWin2;
        if (prevIO === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = prevIO;
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("VirtualList [P2-2]: clears pending scroll delta on filter replace, deactivation, and width resize while preserving infinite-scroll append", async () => {
  const vlTempDir = mkdtempSync(path.join(os.tmpdir(), "zhihu-vl-test-"));
  const reactPath = path.join(vlTempDir, "react.mjs");
  writeFileSync(
    reactPath,
    `let stateVals = [];
let stateIdx = 0;
let refs = [];
let refIdx = 0;
let memos = [];
let memoIdx = 0;
let effects = [];
let effectIdx = 0;
let callbacks = [];
let cbIdx = 0;
export function __reset() {
  stateVals = [];
  refs = [];
  memos = [];
  effects = [];
  callbacks = [];
}
export function __beginRender() {
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  cbIdx = 0;
}
export function __flushEffects() {
  const toRun = [];
  for (const e of effects) {
    if (e && e.dirty) {
      e.dirty = false;
      toRun.push(e);
    }
  }
  for (const e of toRun) {
    if (e.cleanup) { e.cleanup(); e.cleanup = undefined; }
    const ret = e.fn();
    if (typeof ret === "function") e.cleanup = ret;
  }
}
export function __unmount() {
  for (const e of effects) {
    if (e?.cleanup) { e.cleanup(); e.cleanup = undefined; }
  }
}
function depsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}
export function useState(init) {
  const i = stateIdx++;
  if (!(i in stateVals)) stateVals[i] = typeof init === "function" ? init() : init;
  const set = v => { stateVals[i] = typeof v === "function" ? v(stateVals[i]) : v; };
  return [stateVals[i], set];
}
export function useRef(init) {
  const i = refIdx++;
  if (!(i in refs)) refs[i] = { current: init };
  return refs[i];
}
export function useMemo(fn, deps) {
  const i = memoIdx++;
  if (!memos[i] || !depsEqual(memos[i].deps, deps)) {
    memos[i] = { val: fn(), deps };
  }
  return memos[i].val;
}
export function useCallback(fn, deps) {
  const i = cbIdx++;
  if (!callbacks[i] || !depsEqual(callbacks[i].deps, deps)) {
    callbacks[i] = { fn, deps };
  }
  return callbacks[i].fn;
}
export function useEffect(fn, deps) {
  const i = effectIdx++;
  const prev = effects[i];
  const dirty = !prev || !depsEqual(prev.deps, deps);
  effects[i] = { fn, deps, dirty, cleanup: prev?.cleanup };
}
export const useLayoutEffect = useEffect;`,
    "utf8"
  );
  const jsxPath = path.join(vlTempDir, "jsx-runtime.mjs");
  writeFileSync(
    jsxPath,
    `export const Fragment = Symbol("Fragment");
export function jsx(type, props) { return { type, props }; }
export const jsxs = jsx;`,
    "utf8"
  );
  const vlSrc = readFileSync(path.join(repoRoot, "apps/web/src/components/VirtualList.tsx"), "utf8");
  const vlOut = ts
    .transpileModule(vlSrc, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX
      }
    })
    .outputText
    .replace(/from\s+"react\/jsx-runtime"/g, `from "./jsx-runtime.mjs"`)
    .replace(/from\s+"react"/g, `from "./react.mjs"`);
  writeFileSync(path.join(vlTempDir, "VirtualList.mjs"), vlOut, "utf8");

  const react = await import(pathToFileURL(reactPath).href);
  const { default: VirtualList } = await import(pathToFileURL(path.join(vlTempDir, "VirtualList.mjs")).href);

  const prevWin = globalThis.window;
  const prevRO = globalThis.ResizeObserver;
  let rafSeq = 1;
  const rafQueue = new Map();
  const scrollByCalls = [];
  let roInstances = [];
  const winMock = {
    scrollY: 800,
    innerHeight: 800,
    scrollBy: (x, y) => { scrollByCalls.push([x, y]); },
    requestAnimationFrame: fn => { const id = rafSeq++; rafQueue.set(id, fn); return id; },
    cancelAnimationFrame: id => { rafQueue.delete(id); },
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  globalThis.window = winMock;
  globalThis.ResizeObserver = class MockRO {
    constructor(cb) { this.cb = cb; this.targets = []; roInstances.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.disconnected = true; }
  };

  const makeItems = (prefix, count) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}` }));
  const renderVL = items => {
    react.__beginRender();
    const tree = VirtualList({
      items,
      getKey: item => item.id,
      renderItem: item => ({ type: "div", props: { id: item.id } }),
      estimateHeight: 100,
      threshold: 40
    });
    const listWrap = tree.props?.children?.[0];
    if (tree.props?.ref && typeof tree.props.ref === "object") {
      tree.props.ref.current = {
        clientWidth: 800,
        // Document-top container at y=0 has viewport-relative top = -window.scrollY
        getBoundingClientRect: () => ({ top: -winMock.scrollY })
      };
    }
    if (listWrap?.props?.ref && typeof listWrap.props.ref === "function") {
      listWrap.props.ref({
        children: (listWrap.props.children || []).map(ch => ({
          dataset: { vkey: ch.props["data-vkey"] },
          offsetHeight: 100
        }))
      });
    }
    react.__flushEffects();
    return tree;
  };
  const flushRafs = () => {
    const fns = Array.from(rafQueue.values());
    rafQueue.clear();
    for (const fn of fns) fn();
  };

  try {
    // At scrollY=800, estimateHeight=100, item a-2 sits at [200, 300] (strictly above viewTop=800)
    const triggerAboveViewportDelta = () => {
      const itemRO = roInstances[roInstances.length - 1];
      itemRO.cb([{ target: { dataset: { vkey: "a-2" }, offsetHeight: 220 }, borderBoxSize: [{ blockSize: 220 }] }]);
    };

    // Case 1: Filter replace cancels pending rAF and clears stale scrollBy(0, 120) (even at non-zero scrollY)
    react.__reset();
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    winMock.scrollY = 800;
    renderVL(makeItems("a", 80));
    flushRafs();
    triggerAboveViewportDelta();
    assert.ok(rafQueue.size > 0, "Height delta should schedule rAF");
    const pendingMeasureIds1 = Array.from(rafQueue.keys());
    winMock.scrollY = 0;
    renderVL(makeItems("b", 60));
    for (const id of pendingMeasureIds1) {
      assert.equal(rafQueue.has(id), false, "Filter replace must cancel queued measurement rAF");
    }
    flushRafs();
    assert.deepEqual(scrollByCalls, [], "Filter replace to scrollY=0 must NOT replay stale scrollBy(0, 120)");

    // Case 1b: Internal reorder retaining same length + first/last keys is NOT an append;
    // even if passive effects are deferred (NOT flushed), synchronous listEpochRef blocks stale rAF at scrollY=800
    react.__reset();
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    winMock.scrollY = 800;
    const baseItems = makeItems("a", 80);
    renderVL(baseItems);
    flushRafs();
    triggerAboveViewportDelta();
    assert.ok(rafQueue.size > 0, "Height delta should schedule rAF before internal reorder");
    const reordered = baseItems.slice();
    reordered[1] = baseItems[2];
    reordered[2] = baseItems[1];
    // Render WITHOUT flushing passive effects (simulates React deferring passive effect)
    react.__beginRender();
    VirtualList({
      items: reordered,
      getKey: item => item.id,
      renderItem: item => ({ type: "div", props: { id: item.id } }),
      estimateHeight: 100,
      threshold: 40
    });
    flushRafs();
    assert.deepEqual(scrollByCalls, [], "Internal reorder with same boundary keys + deferred effect must NOT replay stale scrollBy");

    // Case 2: Shrink below threshold (!active) cancels pending rAF and clears scrollBy
    react.__reset();
    winMock.scrollY = 800;
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    renderVL(makeItems("a", 80));
    flushRafs();
    triggerAboveViewportDelta();
    assert.ok(rafQueue.size > 0, "Height delta should schedule rAF before deactivation");
    const pendingMeasureIds2 = Array.from(rafQueue.keys());
    renderVL(makeItems("c", 20));
    for (const id of pendingMeasureIds2) {
      assert.equal(rafQueue.has(id), false, "Deactivating VirtualList (!active) must cancel queued measurement rAF");
    }
    flushRafs();
    assert.deepEqual(scrollByCalls, [], "Deactivating VirtualList (!active) must NOT replay stale scrollBy");

    // Case 3: Width resize >= 4px clears pending delta before commit
    react.__reset();
    winMock.scrollY = 800;
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    renderVL(makeItems("a", 80));
    flushRafs();
    const widthRO = roInstances[roInstances.length - 2];
    triggerAboveViewportDelta();
    assert.ok(rafQueue.size > 0, "Height delta should schedule rAF before width resize");
    widthRO.cb([{ contentRect: { width: 600 } }]);
    flushRafs();
    assert.deepEqual(scrollByCalls, [], "Width resize clearing heights must also clear pendingScrollDeltaRef");

    // Case 4: Tail append (infinite scroll) PRESERVES pending scroll anchor compensation
    react.__reset();
    winMock.scrollY = 800;
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    renderVL(makeItems("a", 80));
    flushRafs();
    triggerAboveViewportDelta();
    assert.ok(rafQueue.size > 0, "Height delta should schedule rAF before tail append");
    renderVL(makeItems("a", 100));
    flushRafs();
    assert.deepEqual(scrollByCalls, [[0, 120]], "Infinite-scroll tail append must preserve above-viewport scroll anchor compensation");

    // Case 5 [CodeRabbit #5116646623]: After a reorder + effect flush, a subsequent re-render with the SAME items
    // (e.g. setRange) must NOT re-bump listEpochRef and drop a valid height measurement commit.
    react.__reset();
    winMock.scrollY = 800;
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    const orig5 = makeItems("a", 80);
    renderVL(orig5);
    flushRafs();
    const swap5 = orig5.slice();
    swap5[1] = orig5[2];
    swap5[2] = orig5[1];
    renderVL(swap5);
    flushRafs();
    const treeBefore5 = renderVL(swap5);
    triggerAboveViewportDelta();
    // Simulate a setRange re-render with same swap5 array before measurement rAF executes
    renderVL(swap5);
    flushRafs();
    const treeAfter5 = renderVL(swap5);
    assert.equal(
      treeBefore5.props.children[0].props.style.paddingTop,
      200,
      "Pre-commit paddingTop starts at 200"
    );
    assert.equal(
      treeAfter5.props.children[0].props.style.paddingTop,
      320,
      "Re-render after reorder must commit recorded height (200 + 120 = 320)"
    );
    assert.deepEqual(scrollByCalls, [[0, 120]], "Same-list re-render must not falsely bump epoch and discard valid scroll/height commit");

    // Case 6 [CodeRabbit #5116646624]: If ResizeObserver records a new height right after reorder
    // and passive effect cancels the old scroll-compensation rAF, the recorded height MUST still commit (offsets updated).
    react.__reset();
    winMock.scrollY = 800;
    roInstances = [];
    scrollByCalls.length = 0;
    rafQueue.clear();
    const orig6 = makeItems("a", 80);
    renderVL(orig6);
    flushRafs();
    const swap6 = orig6.slice();
    swap6[1] = orig6[2];
    swap6[2] = orig6[1];
    // Render swap6 WITHOUT flushing effect yet, then trigger height change (+120 on a-2), then flush effect!
    react.__beginRender();
    VirtualList({
      items: swap6,
      getKey: item => item.id,
      renderItem: item => ({ type: "div", props: { id: item.id } }),
      estimateHeight: 100,
      threshold: 40
    });
    const itemRO6 = roInstances[roInstances.length - 1];
    itemRO6.cb([{ target: { dataset: { vkey: "a-2" }, offsetHeight: 220 }, borderBoxSize: [{ blockSize: 220 }] }]);
    react.__flushEffects();
    assert.deepEqual(scrollByCalls, [], "Stale scroll compensation from cancelled frame must NOT execute");
    // Re-render to observe measureVer committed by the effect; totalHeight increases from 8000 to 8120!
    // Check by rendering swap6 and verifying offsets via paddingTop / totalHeight delta:
    // At index 1 (a-2 is now at index 1 in swap6), height=220 shifts start>=2 paddingTop by +120
    const treeAfter6 = renderVL(swap6);
    flushRafs();
    assert.equal(treeAfter6.props.children[0].props.style.paddingTop, 320, "Cancelled compensation frame must still commit recorded height (200 + 120 = 320)");
  } finally {
    react.__unmount();
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevRO === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevRO;
    rmSync(vlTempDir, { recursive: true, force: true });
  }
});

test("Batch-2 web & gateway hardening: password-prompt dedup, sanitizeHtml backslash/target, api token handling, _worker.js headers, CSP index.html", async () => {
  const ppDir = mkdtempSync(path.join(os.tmpdir(), "zhihu-pp-test-"));
  try {
    // 1) index.html zero inline <script> verified via real JSDOM HTML parser (CSP script-src 'self')
    const { createRequire } = await import("node:module");
    const req = createRequire(path.join(repoRoot, "package.json"));
    const crawleePkg = req.resolve("crawlee/package.json", { paths: [path.join(repoRoot, "apps/apify-crawler")] });
    const crawleeJsdomPkg = req.resolve("@crawlee/jsdom/package.json", { paths: [path.dirname(crawleePkg)] });
    const { JSDOM } = req(req.resolve("jsdom", { paths: [path.dirname(crawleeJsdomPkg)] }));
    const indexDom = new JSDOM(readFileSync(path.join(repoRoot, "apps/web/index.html"), "utf8"));
    const scriptEls = Array.from(indexDom.window.document.querySelectorAll("script"));
    assert.ok(scriptEls.length > 0, "index.html should load module entrypoint");
    for (const el of scriptEls) {
      assert.ok(Boolean(el.getAttribute("src")), "Every <script> in index.html must load via src= (zero inline scripts)");
      assert.equal((el.textContent || "").trim(), "", "Inline script body must be empty");
    }

    // 2) password-prompt.ts deduplicates concurrent requestWriteToken calls
    const ppOut = ts.transpileModule(
      readFileSync(path.join(repoRoot, "apps/web/src/lib/password-prompt.ts"), "utf8"),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
    ).outputText;
    writeFileSync(path.join(ppDir, "password-prompt.mjs"), ppOut, "utf8");
    const ppMod = await import(pathToFileURL(path.join(ppDir, "password-prompt.mjs")).href);
    let handlerCalls = 0;
    let releasePrompt;
    const unregister = ppMod.registerPasswordPromptHandler(() => {
      handlerCalls++;
      return new Promise(resolve => { releasePrompt = resolve; });
    });
    const p1 = ppMod.requestWriteToken("msg1");
    const p2 = ppMod.requestWriteToken("msg2");
    assert.equal(handlerCalls, 1, "Concurrent requestWriteToken calls must share one prompt");
    releasePrompt("secret-123");
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, "secret-123");
    assert.equal(r2, "secret-123");
    // Subsequent call after settlement opens fresh prompt
    const p3 = ppMod.requestWriteToken("msg3");
    assert.equal(handlerCalls, 2);
    releasePrompt(null);
    assert.equal(await p3, null);
    unregister();

    // 3) api.ts: ignores invalid non-ASCII stored token, attaches valid passphrase (including internal spaces), and rejects invalid explicit Authorization cleanly
    const pagerOut = ts.transpileModule(
      readFileSync(path.join(repoRoot, "apps/web/src/lib/root-comment-pager.ts"), "utf8"),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
    ).outputText;
    writeFileSync(path.join(ppDir, "root-comment-pager.js"), pagerOut, "utf8");
    const apiOut = ts.transpileModule(
      readFileSync(path.join(repoRoot, "apps/web/src/lib/api.ts"), "utf8"),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
    ).outputText.replace(/import\.meta\.env/g, '({ DEV: false, VITE_API_BASE: "" })');
    writeFileSync(path.join(ppDir, "api.mjs"), apiOut, "utf8");
    const apiMod = await import(pathToFileURL(path.join(ppDir, "api.mjs")).href);
    const prevWin = globalThis.window;
    const prevFetch = globalThis.fetch;
    const sentAuthHeaders = [];
    let storedTokenValue = "密码🔒bad\r\n";
    globalThis.window = {
      location: { origin: "https://archive.example" },
      localStorage: {
        getItem: k => (k === "cookie_write_token" ? storedTokenValue : null)
      }
    };
    globalThis.fetch = async (_url, init) => {
      sentAuthHeaders.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const resInvalid = await apiMod.api("/api/health");
      assert.equal(resInvalid.ok, true);
      storedTokenValue = "  my pass phrase 42  ";
      const resValid = await apiMod.api("/api/health");
      assert.equal(resValid.ok, true);
      assert.deepEqual(
        sentAuthHeaders,
        [null, "Bearer my pass phrase 42"],
        "api() must ignore invalid stored tokens and attach trimmed valid tokens (including internal spaces)"
      );
      assert.equal(apiMod.isSafeHeaderToken("my pass phrase 42"), true);
      assert.equal(apiMod.isSafeHeaderToken("cafépass123"), false);
      assert.equal(apiMod.isSafeHeaderToken("bad\npass"), false);
      await assert.rejects(
        () => apiMod.api("/api/auth/verify-token", { method: "POST", headers: { authorization: "Bearer 中文密码" } }),
        /非法字符/,
        "Explicit non-ASCII Authorization header must throw readable validation error"
      );
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      globalThis.fetch = prevFetch;
    }

    // 4) _worker.js attaches default nosniff / DENY / referrer-policy on /api/* and 503
    const workerMod = await import(pathToFileURL(path.join(repoRoot, "apps/web/public/_worker.js")).href);
    const res503 = await workerMod.default.fetch(new Request("https://site.example/api/stats"), {});
    assert.equal(res503.status, 503);
    assert.equal(res503.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res503.headers.get("x-frame-options"), "DENY");
    assert.equal(res503.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    const resApi = await workerMod.default.fetch(new Request("https://site.example/api/stats"), {
      API: {
        fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
      }
    });
    assert.equal(resApi.status, 200);
    assert.equal(resApi.headers.get("x-content-type-options"), "nosniff");
    assert.equal(resApi.headers.get("x-frame-options"), "DENY");
    assert.equal(resApi.headers.get("referrer-policy"), "strict-origin-when-cross-origin");

    // 5) sanitizeHtml blocks backslash protocol-relative URLs and hardens named targets
    writeFileSync(
      path.join(ppDir, "dompurify-real.mjs"),
      `import { createRequire } from "node:module";
import path from "node:path";
const req = createRequire(${JSON.stringify(path.join(repoRoot, "package.json"))});
const createDOMPurify = req(req.resolve("dompurify", { paths: [${JSON.stringify(path.join(repoRoot, "apps/web"))}] }));
const crawleePkg = req.resolve("crawlee/package.json", { paths: [${JSON.stringify(path.join(repoRoot, "apps/apify-crawler"))}] });
const crawleeJsdomPkg = req.resolve("@crawlee/jsdom/package.json", { paths: [path.dirname(crawleePkg)] });
const { JSDOM } = req(req.resolve("jsdom", { paths: [path.dirname(crawleeJsdomPkg)] }));
const purify = createDOMPurify(new JSDOM("").window);
export default purify;`,
      "utf8"
    );
    const sanitizeSrc = readFileSync(path.join(repoRoot, "apps/web/src/lib/sanitize.ts"), "utf8");
    const sanitizeOut = ts.transpileModule(sanitizeSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
    }).outputText.replace(/from\s+"dompurify"/g, `from "./dompurify-real.mjs"`);
    writeFileSync(path.join(ppDir, "sanitize.mjs"), sanitizeOut, "utf8");
    const sanitizeMod = await import(pathToFileURL(path.join(ppDir, "sanitize.mjs")).href);
    const outBackslash = sanitizeMod.sanitizeHtml(`<a href="/\\evil.com" target="win">click</a><a href="\\\\evil2.com">c2</a>`);
    assert.ok(!outBackslash.includes("evil.com"), `Backslash URL href must be stripped, got: ${outBackslash}`);
    assert.ok(!outBackslash.includes("evil2.com"), `Double-backslash URL href must be stripped, got: ${outBackslash}`);
    assert.ok(!outBackslash.includes('target="win"'), `Named target must be stripped on non-external link, got: ${outBackslash}`);
    const outExt = sanitizeMod.sanitizeHtml(`<a href="https://zhihu.com/question/1" target="named">ext</a>`);
    assert.ok(outExt.includes('target="_blank"') && outExt.includes('rel="noopener noreferrer nofollow"'));
  } finally {
    rmSync(ppDir, { recursive: true, force: true });
  }
});
