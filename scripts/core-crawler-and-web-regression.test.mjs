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
  const dest = path.join(tempDir, `${path.basename(abs)}.mjs`);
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
  const forbiddenImportRe = /(?:from\s+["'](?:node:|playwright|apify|crawlee|fs|path|os|crypto)["']|require\(\s*["'](?:node:|playwright|apify|crawlee)["']\s*\))/;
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
  } finally {
    globalThis.fetch = origFetch;
  }
});
