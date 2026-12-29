import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

test("Crawler and local-sync contracts remain intact", () => {
  const crawlerMain = readFileSync(path.join(repoRoot, "apps", "apify-crawler", "src", "main.ts"), "utf8");
  for (const endpoint of [
    "/ingest/content",
    "/ingest/comments-by-root",
    "/ingest/collection-snapshot",
    "/ingest/sync-state",
    "/ingest/sync-lock/release",
    "/ingest/followed-users",
    "/ingest/followed-user-progress",
    "/api/recommend/evaluate-following"
  ]) {
    assert.ok(crawlerMain.includes(endpoint), `crawler main.ts must reference ${endpoint}`);
  }

  const localSync = readFileSync(path.join(repoRoot, "scripts", "local-sync.mjs"), "utf8");
  for (const endpoint of ["/ingest/sync-lock/acquire", "/ingest/sync-lock/release", "/ingest/sync-state"]) {
    assert.ok(localSync.includes(endpoint), `local-sync.mjs must reference ${endpoint}`);
  }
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
