import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import Database from "better-sqlite3";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerSrc = path.join(repoRoot, "apps", "worker", "src");
const migrationsDir = path.join(repoRoot, "apps", "worker", "migrations");
const sharedIndexPath = path.join(repoRoot, "packages", "shared", "src", "index.ts");

const tsRequire = createRequire(path.join(repoRoot, "apps", "worker", "package.json"));
const tsModule = await import(pathToFileURL(tsRequire.resolve("typescript")).href);
const ts = tsModule.default ?? tsModule;

const zodRequire = createRequire(path.join(repoRoot, "packages", "shared", "package.json"));
const zodPkgPath = zodRequire.resolve("zod/package.json");
const zodUrl = pathToFileURL(
  existsSync(path.join(path.dirname(zodPkgPath), "index.js"))
    ? path.join(path.dirname(zodPkgPath), "index.js")
    : zodRequire.resolve("zod")
).href;

const honoUrl = pathToFileURL(tsRequire.resolve("hono")).href;
const honoCorsUrl = pathToFileURL(tsRequire.resolve("hono/cors")).href;

const tempDir = mkdtempSync(path.join(os.tmpdir(), "zhihu-core-test-"));
process.on("exit", () => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

const moduleCache = new Map();

function resolveRelativeTs(spec, fromFile) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidate = base.endsWith(".js") ? `${base.slice(0, -3)}.ts` : base;
  return existsSync(candidate) ? candidate : null;
}

async function moduleUrlFor(file, overrides = new Map()) {
  const abs = path.resolve(file);
  if (moduleCache.has(abs)) return moduleCache.get(abs);

  const promise = (async () => {
    const source = readFileSync(abs, "utf8");
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        esModuleInterop: true,
        isolatedModules: true
      },
      fileName: abs
    }).outputText;

    const specRe = /(\bfrom\s*)(["'])([^"'\n]+)\2/g;
    const specs = new Set([...transpiled.matchAll(specRe)].map(m => m[3]));
    const replacements = new Map();

    for (const spec of specs) {
      if (spec.startsWith(".")) {
        const target = resolveRelativeTs(spec, abs);
        if (!target) throw new Error(`Cannot resolve ${spec} from ${abs}`);
        replacements.set(spec, await moduleUrlFor(target, overrides));
      } else if (overrides.has(spec)) {
        replacements.set(spec, overrides.get(spec));
      } else if (spec === "zod") {
        replacements.set(spec, zodUrl);
      } else if (spec.startsWith("node:")) {
        replacements.set(spec, spec);
      } else {
        throw new Error(`Unexpected bare import "${spec}" in ${abs}`);
      }
    }

    const rewritten = transpiled.replace(
      specRe,
      (_m, prefix, quote, spec) => `${prefix}${quote}${replacements.get(spec)}${quote}`
    );
    const hash = createHash("sha256").update(rewritten).digest("hex").slice(0, 16);
    const outPath = path.join(tempDir, `${hash}-${path.basename(abs).replace(/[^a-zA-Z0-9._-]/g, "_")}.mjs`);
    if (!existsSync(outPath)) writeFileSync(outPath, rewritten, "utf8");
    return pathToFileURL(outPath).href;
  })();

  moduleCache.set(abs, promise);
  return promise;
}

const sharedUrl = await moduleUrlFor(sharedIndexPath);
const workerOverrides = new Map([
  ["hono", honoUrl],
  ["hono/cors", honoCorsUrl],
  ["shared", sharedUrl]
]);

const workerEntry = await import(await moduleUrlFor(path.join(workerSrc, "index.ts"), workerOverrides));
const authMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "auth.ts"), workerOverrides));
const dbMod = await import(await moduleUrlFor(path.join(workerSrc, "db.ts"), workerOverrides));
const aiBudgetMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "ai-budget.ts"), workerOverrides));
const commentsReadMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "comments", "read.ts"), workerOverrides));
const commentsSharedMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "comments", "shared.ts"), workerOverrides));
const imagesModTop = await import(await moduleUrlFor(path.join(workerSrc, "services", "images.ts"), workerOverrides));
const s3ClientMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "external-storage", "s3-client.ts"), workerOverrides));
const collectionsSvcMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "collections.ts"), workerOverrides));

function createMockD1() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const migrationFiles = readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort();
  for (const file of migrationFiles) {
    sqlite.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  function makeStmt(sql, bound = []) {
    return {
      _sql: sql,
      _bound: bound,
      bind(...params) {
        return makeStmt(sql, params.map(v => (v === undefined ? null : v)));
      },
      async first() {
        const row = sqlite.prepare(sql).get(...bound);
        return row === undefined ? null : row;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...bound) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
      }
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      const tx = sqlite.transaction(list =>
        list.map(s => {
          const stmt = sqlite.prepare(s._sql);
          if (/^\s*SELECT\b/i.test(s._sql)) {
            return { results: stmt.all(...s._bound) };
          }
          const info = stmt.run(...s._bound);
          return { success: true, meta: { changes: info.changes } };
        })
      );
      return tx(stmts);
    }
  };
}

function createMockR2() {
  const store = new Map();
  let seq = 1;
  return {
    store,
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        etag: entry.etag,
        httpEtag: `"${entry.etag}"`,
        size: Buffer.byteLength(entry.body),
        uploaded: entry.uploaded,
        customMetadata: entry.customMetadata || {},
        httpMetadata: entry.httpMetadata || {},
        body: entry.body,
        async text() {
          return typeof entry.body === "string" ? entry.body : Buffer.from(entry.body).toString("utf8");
        },
        writeHttpMetadata(headers) {
          if (entry.httpMetadata?.contentType) {
            headers.set("content-type", entry.httpMetadata.contentType);
          }
        }
      };
    },
    async head(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        etag: entry.etag,
        httpEtag: `"${entry.etag}"`,
        size: Buffer.byteLength(entry.body),
        customMetadata: entry.customMetadata || {}
      };
    },
    async put(key, body, opts = {}) {
      const existing = store.get(key);
      if (opts.onlyIf?.etagDoesNotMatch === "*" && existing) return null;
      if (opts.onlyIf?.etagMatches && (!existing || existing.etag !== opts.onlyIf.etagMatches)) return null;
      const etag = `etag-${seq++}`;
      const normalized = typeof body === "string" || Buffer.isBuffer(body)
        ? body
        : Buffer.from(body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer());
      store.set(key, {
        body: normalized,
        etag,
        uploaded: new Date(),
        httpMetadata: opts.httpMetadata || {},
        customMetadata: opts.customMetadata || {}
      });
      return { key, etag };
    },
    async delete(key) {
      if (Array.isArray(key)) {
        for (const k of key) store.delete(k);
        return;
      }
      store.delete(key);
    }
  };
}

function makeEnv(extra = {}) {
  authMod.invalidateExternalTargetsCache();
  authMod.invalidateMainCommentCountCache();
  authMod.resetExternalWriteCircuitBreakers();
  authMod.resetRemoteSchemaCache();
  authMod.resetMirrorSchemaCache();
  aiBudgetMod.resetAiBudgetCache();
  imagesModTop.resetImageQualityCache();
  const DB = createMockD1();
  const BUCKET = createMockR2();
  return {
    DB,
    BUCKET,
    API_SECRET: "test-secret",
    ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev",
    ZHIHU_USERNAME: "tester",
    ...extra
  };
}

const pendingWaitUntil = new Set();

function callWorker(env, pathname, init = {}) {
  const req = new Request(`https://zhihu-backup.pages.dev${pathname}`, init);
  const ctx = {
    waitUntil(promise) {
      const tracked = Promise.resolve(promise)
        .catch(() => {})
        .finally(() => pendingWaitUntil.delete(tracked));
      pendingWaitUntil.add(tracked);
    }
  };
  return workerEntry.default.fetch(req, env, ctx);
}

async function flushWaitUntil() {
  while (pendingWaitUntil.size > 0) {
    await Promise.allSettled(Array.from(pendingWaitUntil));
  }
}

afterEach(async () => {
  await flushWaitUntil();
});

function authJson(secret, body, extraHeaders = {}) {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${secret}`,
      ...extraHeaders
    },
    body: JSON.stringify(body)
  };
}

test("D1 migrations apply cleanly and /api/health + auth fail-closed work", async () => {
  const env = makeEnv();
  const health = await callWorker(env, "/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const unauthIngest = await callWorker(env, "/ingest/content", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(unauthIngest.status, 401);

  const readAuthEnv = makeEnv({ READ_AUTH_REQUIRED: "true" });
  const deniedRead = await callWorker(readAuthEnv, "/api/contents");
  assert.equal(deniedRead.status, 401);
  const allowedRead = await callWorker(readAuthEnv, "/api/contents", {
    headers: { authorization: "Bearer test-secret" }
  });
  assert.equal(allowedRead.status, 200);
});

test("D1 + R2 content ingest: stores HTML in R2, rewrites Zhihu images, skips duplicate writes", async () => {
  const env = makeEnv();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://pic1.zhimg.com/")) {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: { "content-type": "image/jpeg" }
      });
    }
    return origFetch(input);
  };
  const payload = {
    sourceType: "answer",
    sourceId: "10001",
    title: "测试问题",
    questionId: "20001",
    questionTitle: "测试问题",
    sourceUrl: "https://www.zhihu.com/question/20001/answer/10001",
    authorName: "答主A",
    authorUrlToken: "author-a",
    excerpt: "这是一段摘要",
    contentHtml: `<p>正文内容</p><img src="https://pic1.zhimg.com/v2-abc123_720w.jpg" />`,
    voteupCount: 120,
    commentCount: 5,
    favoriteCount: 30
  };

  try {
    const res1 = await callWorker(env, "/ingest/content", authJson("test-secret", payload));
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.created, true);
    await flushWaitUntil();

    const row = env.DB.sqlite.prepare(`SELECT pk, content_hash, content_html FROM contents WHERE pk = ?`).get("answer:10001");
    assert.ok(row?.content_hash);
    assert.equal(row.content_html, "");

    const r2Obj = await env.BUCKET.get(`html/answer:10001/${row.content_hash}`);
    assert.ok(r2Obj, "HTML must be stored in R2 at html/{pk}/{hash}");
    const storedHtml = await r2Obj.text();
    assert.match(storedHtml, /\/api\/images\/[a-f0-9]{64}\.jpg/);

    const taskCount = env.DB.sqlite.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE content_pk = ?`).get("answer:10001").n;
    assert.equal(taskCount, 1);

    const res2 = await callWorker(env, "/ingest/content", authJson("test-secret", payload));
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.created, false);
    assert.equal(body2.changed, false);
    await flushWaitUntil();

    const detailRes = await callWorker(env, "/api/contents/answer%3A10001");
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.match(detail.content.content_html, /\/api\/images\/[a-f0-9]{64}\.jpg/);
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
  }
});

test("D1 + R2 dual-layer comments: archive merge, soft-delete, closed freeze, pagination", async () => {
  const env = makeEnv();
  const cRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "30001",
      title: "评论测试",
      sourceUrl: "https://www.zhihu.com/question/30000/answer/30001",
      contentHtml: "<p>body</p>",
      voteupCount: 10,
      commentCount: 2
    })
  );
  assert.equal(cRes.status, 200);

  const batch1 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:30001",
      partial: false,
      roots: [
        {
          id: "r1",
          author: "根评论1",
          content: "主楼1",
          likes: 50,
          childCount: 2,
          isChildrenComplete: true,
          children: [
            { id: "c1", parentId: "r1", author: "回复1", content: "子回复1", likes: 5 },
            { id: "c2", parentId: "r1", author: "回复2", content: "子回复2", likes: 3 }
          ]
        },
        {
          id: "r2",
          author: "闭评根",
          content: "主楼2",
          likes: 20,
          childCount: 1,
          isChildrenComplete: false,
          isChildrenClosed: true,
          children: []
        }
      ]
    })
  );
  assert.equal(batch1.status, 200);
  assert.ok(await env.BUCKET.get("childcomments/r1.json"));

  // Second full sync deletes c2 and r2 on Zhihu -> c2 must be archived as isDeleted, r2 soft-deleted
  const batch2 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:30001",
      partial: false,
      roots: [
        {
          id: "r1",
          author: "根评论1",
          content: "主楼1",
          likes: 55,
          childCount: 1,
          isChildrenComplete: true,
          children: [{ id: "c1", parentId: "r1", author: "回复1", content: "子回复1", likes: 6 }]
        }
      ]
    })
  );
  assert.equal(batch2.status, 200);

  const rootRes = await callWorker(env, "/api/contents/answer%3A30001/root-comments?limit=50&live_only=1");
  assert.equal(rootRes.status, 200);
  const rootBody = await rootRes.json();
  assert.equal(rootBody.data.length, 1);
  assert.equal(rootBody.data[0].id, "r1");
  assert.equal(rootBody.has_incomplete_roots, false);

  const childRes = await callWorker(env, "/api/contents/answer%3A30001/comments/r1/children");
  assert.equal(childRes.status, 200);
  const childBody = await childRes.json();
  assert.equal(childBody.data.length, 2);
  const archived = childBody.data.find(c => c.id === "c2");
  assert.equal(archived?.isDeleted, true);
});

test("Crawler ingest contracts: collections, upvotes, followed-users, sync-state, distributed sync-lock", async () => {
  const env = makeEnv();

  // Distributed lock acquire -> 409 contention -> release
  const acq1 = await callWorker(
    env,
    "/ingest/sync-lock/acquire",
    authJson("test-secret", { ownerId: "crawler-1", source: "local" })
  );
  assert.equal(acq1.status, 200);

  const acq2 = await callWorker(
    env,
    "/ingest/sync-lock/acquire",
    authJson("test-secret", { ownerId: "crawler-2", source: "local" })
  );
  assert.equal(acq2.status, 409);

  // Wrong x-sync-owner rejected with 409
  const badOwner = await callWorker(
    env,
    "/ingest/sync-state",
    authJson(
      "test-secret",
      { key: "upvotes_cursor", value: "https://www.zhihu.com/api/v3/moments/tester/activities?offset=20" },
      { "x-sync-owner": "crawler-2" }
    )
  );
  assert.equal(badOwner.status, 409);

  // Valid owner updates cursor, followed users, collection snapshot, upvote
  const curRes = await callWorker(
    env,
    "/ingest/sync-state",
    authJson(
      "test-secret",
      { key: "upvotes_cursor", value: "https://www.zhihu.com/api/v3/moments/tester/activities?offset=20" },
      { "x-sync-owner": "crawler-1" }
    )
  );
  assert.equal(curRes.status, 200);

  const stateRes = await callWorker(env, "/ingest/sync-state", {
    headers: { authorization: "Bearer test-secret" }
  });
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.upvotesCursor, "https://www.zhihu.com/api/v3/moments/tester/activities?offset=20");

  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "40001",
      title: "赞同测试",
      sourceUrl: "https://www.zhihu.com/question/40000/answer/40001",
      contentHtml: "<p>hi</p>"
    })
  );
  const upRes = await callWorker(
    env,
    "/ingest/upvote",
    authJson("test-secret", { contentPk: "answer:40001", upvoteTime: "2026-12-01T00:00:00Z" })
  );
  assert.equal(upRes.status, 200);

  const collRes = await callWorker(
    env,
    "/ingest/collection-snapshot",
    authJson("test-secret", {
      collection: { id: "col1", title: "收藏夹1" },
      items: [
        {
          sourceType: "answer",
          sourceId: "40001",
          title: "赞同测试",
          sourceUrl: "https://www.zhihu.com/question/40000/answer/40001"
        }
      ]
    })
  );
  assert.equal(collRes.status, 200);

  const rel = await callWorker(
    env,
    "/ingest/sync-lock/release",
    authJson("test-secret", { ownerId: "crawler-1", status: "success" })
  );
  assert.equal(rel.status, 200);
});

test("External storage federation: CRUD, token masking, SSRF blocking, Turso offload & transparent read", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();

  // SSRF blocked on cloud metadata IP
  const ssrfRes = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "BadTarget",
      provider: "turso",
      endpointUrl: "http://169.254.169.254/latest/meta-data",
      syncScopes: ["contents"]
    })
  );
  assert.equal(ssrfRes.status, 400);

  // Create valid HTTPS Turso offload target
  const createRes = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Turso Primary",
      provider: "turso",
      endpointUrl: "https://mock-db.turso.io",
      authToken: "secret-turso-token-1234",
      storageRole: "offload",
      syncScopes: ["contents"]
    })
  );
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.target.hasToken, true);
  assert.equal("authToken" in created.target, false);
  assert.match(created.target.maskedToken, /1234$/);

  // Mock Turso HTTP pipeline for content offload write + read
  const remoteBlobs = new Map();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://mock-db.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt.sql;
        const args = (r.stmt.args || []).map(a => a.value ?? null);
        if (/INSERT OR REPLACE INTO content_blob_versions/i.test(sql)) {
          remoteBlobs.set(`${args[0]}|${args[1]}`, args[2]);
          return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: 1 } } };
        }
        if (/SELECT content_html FROM content_blob_versions/i.test(sql)) {
          const hit = remoteBlobs.get(`${args[0]}|${args[1]}`);
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "content_html" }],
                rows: hit ? [[{ type: "text", value: hit }]] : []
              }
            }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetch(url, init);
  };

  try {
    const ingestRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "50001",
        title: "外库正文",
        sourceUrl: "https://www.zhihu.com/question/50000/answer/50001",
        contentHtml: "<p>Stored in Turso</p>"
      })
    );
    assert.equal(ingestRes.status, 200);
    const ingestBody = await ingestRes.json();
    assert.equal(ingestBody.offloadedTo, "Turso Primary");
    assert.equal(env.BUCKET.store.size, 1, "Main R2 only has external_storage_targets.json, 0 html/ writes");

    const detailRes = await callWorker(env, "/api/contents/answer%3A50001");
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.content.content_html, "<p>Stored in Turso</p>");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Lean AI & recommend: Workers AI -> OpenAI fallback -> rule fallback + crawler evaluate-following contract", async () => {
  const env = makeEnv({
    AI: {
      async run() {
        return { response: "<think>hidden</think>1. 【和谐风险鉴定】：中风险\n2. 【核心看点提炼】：观点扎实\n3. 【归档建议】：建议留存" };
      }
    }
  });

  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "60001",
      title: "AI 鉴定测试",
      sourceUrl: "https://www.zhihu.com/question/60000/answer/60001",
      contentHtml: "<p>深度长文内容</p>",
      voteupCount: 500,
      commentCount: 0,
      favoriteCount: 200
    })
  );

  // Recommend feed works
  const feedRes = await callWorker(env, "/api/recommend?channel=mix&limit=10");
  assert.equal(feedRes.status, 200);
  const feedBody = await feedRes.json();
  assert.ok(Array.isArray(feedBody.data));

  // Single-article Workers AI assess + R2 cache hit on second call
  const assess1 = await callWorker(env, "/api/recommend/ai-assess", authJson("test-secret", { pk: "answer:60001" }));
  assert.equal(assess1.status, 200);
  const a1 = await assess1.json();
  assert.equal(a1.ok, true);
  assert.equal(a1.cached, false);
  assert.doesNotMatch(a1.ai.analysis, /<think>/);

  const assess2 = await callWorker(env, "/api/recommend/ai-assess", authJson("test-secret", { pk: "answer:60001" }));
  const a2 = await assess2.json();
  assert.equal(a2.cached, true);

  // Crawler /api/recommend/evaluate-following falls back cleanly to OpenAI compatible API, then rules
  const fallbackEnv = makeEnv({
    FALLBACK_AI_BASE_URL: "https://fallback-ai.example.com/v1",
    FALLBACK_AI_API_KEY: "sk-test",
    FALLBACK_AI_MODEL: "deepseek-v4.1-flash"
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url) === "https://fallback-ai.example.com/v1/chat/completions") {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `[{"id":1,"worth":true,"risk":82,"reason":"高赞敏感讨论"}]` } }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return origFetch(url);
  };

  try {
    const evalRes = await callWorker(
      fallbackEnv,
      "/api/recommend/evaluate-following",
      authJson("test-secret", {
        sensitivity: "standard",
        items: [{ sourceId: "9001", sourceType: "answer", title: "测试", excerpt: "摘要", riskScore: 30 }]
      })
    );
    assert.equal(evalRes.status, 200);
    const evalBody = await evalRes.json();
    assert.equal(evalBody.ok, true);
    assert.equal(evalBody.model, "fallback:deepseek-v4.1-flash");
    assert.equal(evalBody.results[0].worth, true);
    assert.equal(evalBody.results[0].risk, 82);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Pure rule fallback when neither Workers AI nor fallback AI is configured
  const ruleOnlyEnv = makeEnv();
  const ruleRes = await callWorker(
    ruleOnlyEnv,
    "/api/recommend/evaluate-following",
    authJson("test-secret", {
      sensitivity: "standard",
      items: [{ sourceId: "9002", sourceType: "answer", title: "高危", riskScore: 45 }]
    })
  );
  assert.equal(ruleRes.status, 200);
  const ruleBody = await ruleRes.json();
  assert.equal(ruleBody.model, "rule-fallback");
  assert.equal(ruleBody.results[0].worth, true);
});

test("Image route enforces path safety and SVG sandbox headers", async () => {
  const env = makeEnv();
  await env.BUCKET.put("images/not-a-hash.png", "should-never-be-read", {
    httpMetadata: { contentType: "image/png" }
  });
  let bucketGetCalls = 0;
  const origGet = env.BUCKET.get;
  env.BUCKET.get = async (...args) => {
    bucketGetCalls += 1;
    return origGet(...args);
  };

  const nonHash = await callWorker(env, "/api/images/not-a-hash.png");
  assert.equal(nonHash.status, 404);
  const encodedTraversal = await callWorker(env, "/api/images/%2e%2e%2fsecret.png");
  assert.equal(encodedTraversal.status, 404);
  const badPath = await callWorker(env, "/api/images/../../etc/passwd");
  assert.equal(badPath.status, 404);
  assert.equal(bucketGetCalls, 0, "Invalid image object names must be rejected before calling BUCKET.get");

  env.BUCKET.get = origGet;
  const svgKey = `${"a".repeat(64)}.svg`;
  await env.BUCKET.put(`images/${svgKey}`, "<svg></svg>", {
    httpMetadata: { contentType: "image/svg+xml" }
  });
  const svgRes = await callWorker(env, `/api/images/${svgKey}`);
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(svgRes.headers.get("content-disposition"), "attachment");
});

test("External object storage (Backblaze B2 / R2 / Tigris): SigV4 probe, image offload write, and transparent read-through", async () => {
  const env = makeEnv();
  const mockS3Objects = new Map();
  const seenAuthHeaders = [];
  let failNextPut = false;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers);

    // 模拟 Backblaze B2 S3 桶
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/zhihu-img-ext")) {
      const auth = headers.get("authorization") || "";
      seenAuthHeaders.push({ method, url, auth, sha: headers.get("x-amz-content-sha256") || "" });
      const parsed = new URL(url);
      if (method === "GET" && parsed.searchParams.get("list-type") === "2") {
        assert.match(auth, /^AWS4-HMAC-SHA256 Credential=004testkey\/\d{8}\/us-west-004\/s3\/aws4_request/);
        return new Response("<ListBucketResult></ListBucketResult>", { status: 200 });
      }
      const key = parsed.pathname.replace(/^\/zhihu-img-ext\//, "");
      if (method === "HEAD") {
        return new Response(null, { status: mockS3Objects.has(key) ? 200 : 404 });
      }
      if (method === "PUT") {
        if (failNextPut) {
          failNextPut = false;
          return new Response("Internal Error", { status: 500 });
        }
        const buf = new Uint8Array(await new Response(init.body).arrayBuffer());
        mockS3Objects.set(key, {
          bytes: buf,
          contentType: headers.get("content-type") || "application/octet-stream",
          etag: '"mock-b2-etag"'
        });
        return new Response(null, { status: 200 });
      }
      if (method === "GET") {
        const stored = mockS3Objects.get(key);
        if (!stored) return new Response("Not Found", { status: 404 });
        return new Response(stored.bytes, {
          status: 200,
          headers: { "content-type": stored.contentType, etag: stored.etag }
        });
      }
    }

    // 模拟 Tigris S3 桶探测
    if (url.startsWith("https://fly.storage.tigris.dev/zhihu-tigris")) {
      const auth = headers.get("authorization") || "";
      assert.match(auth, /^AWS4-HMAC-SHA256 Credential=tid_123\/\d{8}\/auto\/s3\/aws4_request/);
      return new Response("<ListBucketResult></ListBucketResult>", { status: 200 });
    }

    // 模拟知乎图床图片下载
    if (url.startsWith("https://picx.zhimg.com/")) {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      return new Response(pngBytes, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(pngBytes.byteLength) }
      });
    }

    return origFetch(input, init);
  };

  try {
    // 1. 验证 Turso libsql:// 自动归一化保存
    const tursoSave = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "Turso 测试库",
        provider: "turso",
        endpointUrl: "libsql://demo-user.turso.io",
        authToken: "turso-jwt",
        syncScopes: ["comments"],
        storageRole: "offload",
        enabled: false
      })
    );
    assert.equal(tursoSave.status, 200);
    const tursoBody = await tursoSave.json();
    assert.equal(tursoBody.target.endpointUrl, "https://demo-user.turso.io");

    // 2. 验证 Tigris 默认 Endpoint 与 auto Region 探测
    const tigrisProbe = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", {
        provider: "tigris",
        endpointUrl: "",
        databaseId: "zhihu-tigris",
        accessKeyId: "tid_123",
        authToken: "tsec_456"
      })
    );
    assert.equal(tigrisProbe.status, 200);
    const tigrisProbeBody = await tigrisProbe.json();
    assert.equal(tigrisProbeBody.ok, true);
    assert.match(tigrisProbeBody.message, /Region: auto/);

    // 3. 保存 Backblaze B2 图片分流桶并探测连通性
    const b2Save = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "Backblaze B2 图片桶",
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: "zhihu-img-ext",
        accessKeyId: "004testkey",
        authToken: "K004testsecret",
        syncScopes: ["images"],
        storageRole: "offload",
        enabled: true
      })
    );
    assert.equal(b2Save.status, 200);
    const b2Saved = await b2Save.json();
    assert.equal(b2Saved.target.accessKeyId, "004testkey");

    const b2Probe = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", { id: b2Saved.target.id })
    );
    assert.equal(b2Probe.status, 200);
    const b2ProbeBody = await b2Probe.json();
    assert.equal(b2ProbeBody.ok, true);
    assert.match(b2ProbeBody.message, /Region: us-west-004/);

    const callAndWait = async (pathname, init = {}) => {
      const pending = [];
      const req = new Request(`https://zhihu-backup.pages.dev${pathname}`, init);
      const res = await workerEntry.default.fetch(req, env, {
        waitUntil(p) {
          pending.push(Promise.resolve(p));
        }
      });
      await Promise.allSettled(pending);
      return res;
    };

    // 4. 入库含知乎图片的正文（waitUntil 自动消费图片队列）-> 确认图片落入外部 B2 而非主 R2
    const ingestRes = await callAndWait(
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "88001",
        sourceUrl: "https://www.zhihu.com/question/88001/answer/88001",
        title: "B2 图片分流测试",
        contentHtml: `<p>测试图片</p><img src="https://picx.zhimg.com/v2-b2offloadtest.png" />`
      })
    );
    assert.equal(ingestRes.status, 200);

    // 若后台 drain 未覆盖完则补跑一次 batch（确保幂等且队列归零）
    await callAndWait("/ingest/image-batch", authJson("test-secret", { limit: 10 }));

    assert.equal(mockS3Objects.size, 1, "Image must be written to external B2 bucket");
    const [storedKey] = Array.from(mockS3Objects.keys());
    assert.match(storedKey, /^images\/[a-f0-9]{64}\.png$/);
    assert.equal(await env.BUCKET.head(storedKey), null, "Main R2 must not store offloaded image");
    assert.ok(
      seenAuthHeaders.some(h => h.method === "PUT" && /^AWS4-HMAC-SHA256 /.test(h.auth) && h.sha === "UNSIGNED-PAYLOAD"),
      "External PUT must carry AWS SigV4 UNSIGNED-PAYLOAD signature"
    );

    // 5. 浏览器经 /api/images/* 读取：主 R2 未命中时透明回读外部 B2
    const imgName = storedKey.slice("images/".length);
    const imgRes = await callAndWait(`/api/images/${imgName}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    assert.equal(imgRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
    const gotBytes = new Uint8Array(await imgRes.arrayBuffer());
    assert.equal(gotBytes[0], 0x89);
    assert.equal(gotBytes[1], 0x50);

    // 6. 外部 B2 写入故障时，自动无损降级回写主 R2
    failNextPut = true;
    const ingestFallback = await callAndWait(
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "88002",
        sourceUrl: "https://www.zhihu.com/question/88002/answer/88002",
        title: "B2 故障降级测试",
        contentHtml: `<p>降级</p><img src="https://picx.zhimg.com/v2-b2fallbacktest.png" />`
      })
    );
    assert.equal(ingestFallback.status, 200);
    await callAndWait("/ingest/image-batch", authJson("test-secret", { limit: 10 }));
    assert.equal(mockS3Objects.size, 1, "Failed external PUT must not corrupt B2 map");
    const fallbackTask = await env.DB.prepare(
      `SELECT object_key, status FROM image_tasks WHERE content_pk = 'answer:88002'`
    ).first();
    assert.equal(fallbackTask?.status, "done");
    assert.ok(await env.BUCKET.head(fallbackTask.object_key), "Failed external PUT must fall back to main R2");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Audit hardening: IPv6 transition SSRF, S3 test-config isolation, fallbackAiModel clear, private child Cache-Control, and /api/changes", async () => {
  const env = makeEnv({ READ_AUTH_REQUIRED: "true" });

  // 1. IPv6 transition prefixes (SIIT, 6to4, Teredo, NAT64) must be blocked by SSRF validation
  for (const badUrl of [
    "https://[::ffff:0:169.254.169.254]/v2",
    "https://[2002:a9fe:a9fe::]/v2",
    "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/v2",
    "https://[64:ff9b::169.254.169.254]/v2"
  ]) {
    const res = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "SSRF Probe",
        provider: "webhook",
        endpointUrl: badUrl
      })
    );
    assert.equal(res.status, 400, `SSRF URL must be rejected: ${badUrl}`);
  }

  // 2. Clearing fallbackAiModel via empty string resets stored override instead of keeping old value
  const setModelRes = await callWorker(
    env,
    "/api/auth/settings",
    authJson("test-secret", { fallbackAiModel: "custom-model-v1" })
  );
  assert.equal(setModelRes.status, 200);
  assert.equal((await setModelRes.json()).syncConfig.fallbackAiModel, "custom-model-v1");

  const clearModelRes = await callWorker(
    env,
    "/api/auth/settings",
    authJson("test-secret", { fallbackAiModel: "" })
  );
  assert.equal(clearModelRes.status, 200);
  assert.equal((await clearModelRes.json()).syncConfig.fallbackAiModel, "");

  // 3. Testing unsaved S3 accessKeyId change must NOT overwrite persisted lastTest* or leak key cross-origin
  const seenProbeAuths = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const headers = new Headers(init.headers);
    seenProbeAuths.push({ url, auth: headers.get("authorization") || "" });
    return new Response("<ListBucketResult></ListBucketResult>", { status: 200 });
  };
  try {
    const createRes = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "B2 Guard Test",
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: "bucket-a",
        accessKeyId: "secret-key-id-1",
        authToken: "secret-access-key-1",
        syncScopes: ["images"],
        storageRole: "offload",
        enabled: true
      })
    );
    assert.equal(createRes.status, 200);
    const saved = (await createRes.json()).target;

    // Draft test with different accessKeyId must NOT persist lastTestAt on saved target
    const draftTestRes = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", {
        id: saved.id,
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: "bucket-a",
        accessKeyId: "unsaved-key-id-2"
      })
    );
    assert.equal(draftTestRes.status, 200);
    const draftBody = await draftTestRes.json();
    assert.equal(draftBody.target, undefined, "Unsaved accessKeyId change must not mutate saved lastTest*");

    // Cross-origin test omitting accessKeyId must NOT leak saved accessKeyId and must reject missing SigV4 credentials on B2
    seenProbeAuths.length = 0;
    const crossOriginTest = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", {
        id: saved.id,
        provider: "backblaze_b2",
        endpointUrl: "https://s3.eu-central-003.backblazeb2.com",
        databaseId: "bucket-b",
        authToken: "new-secret"
      })
    );
    assert.equal(crossOriginTest.status, 400);
    assert.equal(seenProbeAuths.length, 0, "Cross-origin B2 probe missing accessKeyId must be rejected before outbound fetch");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. Child comments route must send Cache-Control: no-store under READ_AUTH_REQUIRED="true"
  const childRes = await callWorker(env, "/api/contents/answer%3A1/comments/root-1/children", {
    headers: { authorization: "Bearer test-secret" }
  });
  assert.equal(childRes.status, 200);
  assert.equal(childRes.headers.get("cache-control"), "no-store");

  // 5. /api/changes?exclude_comments=true&only_comments=true returns empty array & respects READ_AUTH_REQUIRED
  const conflictChanges = await callWorker(env, "/api/changes?exclude_comments=true&only_comments=true", {
    headers: { authorization: "Bearer test-secret" }
  });
  assert.equal(conflictChanges.status, 200);
  assert.deepEqual((await conflictChanges.json()).data, []);
  assert.equal(conflictChanges.headers.get("cache-control"), null);

  // 6. Round 2 security hardening: SSRF internal/single-label/octal hosts, fallback AI key cross-origin isolation, and Turso probe strict JSON
  const ssrfMod = await import(await moduleUrlFor(path.join(workerSrc, "utils", "ssrf.ts")));
  assert.equal(ssrfMod.isPrivateOrLoopbackHost("host.docker.internal"), true);
  assert.equal(ssrfMod.isPrivateOrLoopbackHost("printer.local"), true);
  assert.equal(ssrfMod.isPrivateOrLoopbackHost("redis"), true);
  assert.equal(ssrfMod.isPrivateOrLoopbackHost("0177.0.0.1"), true);
  assert.equal(ssrfMod.validateOutboundUrl("https://api.deepseek.com/v1", { allowLocalLoopback: false }), null);

  const envWithFallback = {
    ...env,
    FALLBACK_AI_BASE_URL: "https://api.deepseek.com/v1",
    FALLBACK_AI_API_KEY: "env-secret-key"
  };
  const blockedAiOriginChange = await callWorker(envWithFallback, "/api/auth/settings", {
    method: "POST",
    headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
    body: JSON.stringify({ fallbackAiBaseUrl: "https://evil.example.com/v1" })
  });
  assert.equal(blockedAiOriginChange.status, 400);

  const syncStateRes = await callWorker(env, "/ingest/sync-state", {
    headers: { authorization: "Bearer test-secret" }
  });
  assert.equal(syncStateRes.status, 200);
  assert.equal(syncStateRes.headers.get("cache-control"), "no-store");

  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("<html>not hrana</html>", { status: 200 });
    const badTursoRes = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", {
        provider: "turso",
        endpointUrl: "libsql://demo.turso.io",
        authToken: "tok"
      })
    );
    assert.equal(badTursoRes.status, 200);
    assert.equal((await badTursoRes.json()).ok, false);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("Batch 1 [P0-1 & P1-4]: S3 traversal/query rejection, strict SigV4 credentials, and /api/images negative cache", async () => {
  const env = makeEnv();

  // P0-1: buildS3Url fail-closed checks
  assert.equal(
    authMod.buildS3Url({
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com?token=leak",
      databaseId: "valid-bucket"
    }, "images/a.png"),
    null
  );
  assert.equal(
    authMod.buildS3Url({
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com#frag",
      databaseId: "valid-bucket"
    }, "images/a.png"),
    null
  );
  for (const badBucket of ["..", ".", "../secret", "a/b", "a..b", "my bucket", "a"]) {
    assert.equal(
      authMod.buildS3Url({
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: badBucket
      }, "images/a.png"),
      null,
      `buildS3Url must reject bucket: ${badBucket}`
    );
  }
  for (const badKey of ["", "images/../secret.png", "images/./a.png", "images//a.png", "images/a.png/"]) {
    assert.equal(
      authMod.buildS3Url({
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: "valid-bucket"
      }, badKey),
      null,
      `buildS3Url must reject key: ${badKey}`
    );
  }
  assert.equal(
    authMod.buildS3Url({
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "valid.bucket-1"
    }, "images/a.png"),
    "https://s3.us-west-004.backblazeb2.com/valid.bucket-1/images/a.png"
  );

  // P0-1: routes reject query/hash endpoints and invalid buckets on save & test
  for (const badEndpoint of [
    "https://s3.us-west-004.backblazeb2.com?sig=secret",
    "https://s3.us-west-004.backblazeb2.com#hash"
  ]) {
    const saveBad = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "Bad Endpoint",
        provider: "backblaze_b2",
        endpointUrl: badEndpoint,
        databaseId: "valid-bucket",
        accessKeyId: "ak",
        authToken: "sk"
      })
    );
    assert.equal(saveBad.status, 400);
    const testBad = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", {
        provider: "backblaze_b2",
        endpointUrl: badEndpoint,
        databaseId: "valid-bucket",
        accessKeyId: "ak",
        authToken: "sk"
      })
    );
    assert.equal(testBad.status, 400);
  }

  for (const badBucket of ["../escape", "foo/bar", "bad..bucket", "has space"]) {
    const saveBadBucket = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "Bad Bucket",
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: badBucket,
        accessKeyId: "ak",
        authToken: "sk"
      })
    );
    assert.equal(saveBadBucket.status, 400);
    const testBadBucket = await callWorker(
      env,
      "/api/auth/external-targets/test",
      authJson("test-secret", {
        provider: "backblaze_b2",
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: badBucket,
        accessKeyId: "ak",
        authToken: "sk"
      })
    );
    assert.equal(testBadBucket.status, 400);
  }

  // P1-4: B2/R2/Tigris missing accessKeyId or authToken must be rejected (never degrade to Bearer)
  for (const provider of ["backblaze_b2", "cloudflare_r2", "tigris"]) {
    const missingAk = await callWorker(
      env,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: `${provider} missing ak`,
        provider,
        endpointUrl: provider === "tigris" ? "" : "https://s3.us-west-004.backblazeb2.com",
        databaseId: "valid-bucket",
        authToken: "only-secret"
      })
    );
    assert.equal(missingAk.status, 400);
  }

  await assert.rejects(
    () => authMod.putExternalObject({
      id: "b2-no-ak",
      name: "B2 No AK",
      provider: "backblaze_b2",
      enabled: true,
      syncScopes: ["images"],
      storageRole: "offload",
      overflowThresholdRows: 1,
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "valid-bucket",
      authToken: "secret-only",
      createdAt: "",
      updatedAt: ""
    }, "images/test.png", "hello"),
    /Access Key ID/
  );

  // s3_r2 legacy Bearer fallback remains allowed
  const legacyS3Save = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Legacy S3 Gateway",
      provider: "s3_r2",
      endpointUrl: "https://s3-gateway.example.com",
      databaseId: "valid-bucket",
      authToken: "bearer-only",
      syncScopes: ["images"],
      storageRole: "offload",
      enabled: true
    })
  );
  assert.equal(legacyS3Save.status, 200);

  // P1-4: /api/images/* external bucket miss sets short 404 negative cache and avoids repeated fan-out
  let externalFetchCount = 0;
  let sawAbortSignal = false;
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const mockCacheStore = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const hit = mockCacheStore.get(String(key));
        return hit ? hit.clone() : undefined;
      },
      async put(key, resp) {
        mockCacheStore.set(String(key), resp.clone());
      }
    }
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://s3-gateway.example.com/valid-bucket/")) {
      externalFetchCount += 1;
      if (init.signal) sawAbortSignal = true;
      return new Response("Not Found", { status: 404 });
    }
    return origFetch(input, init);
  };
  try {
    const missingName = `${"b".repeat(64)}.png`;
    const miss1 = await callWorker(env, `/api/images/${missingName}`);
    assert.equal(miss1.status, 404);
    assert.equal(miss1.headers.get("cache-control"), "public, max-age=30");
    assert.equal(externalFetchCount, 1);
    assert.equal(sawAbortSignal, true);

    const miss2 = await callWorker(env, `/api/images/${missingName}`);
    assert.equal(miss2.status, 404);
    assert.equal(miss2.headers.get("cache-control"), "public, max-age=30");
    assert.equal(externalFetchCount, 1, "Second miss must hit negative cache without fanning out to external bucket");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});

test("Batch 1 [P1-1]: Cold-start D1 COUNT(*) timeout cooldown, clock drift tolerance, and object-storage overflow ban", async () => {
  const env = makeEnv();

  // Object storage overflow rejected at API layer
  const badRole = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "B2 Overflow",
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "valid-bucket",
      accessKeyId: "ak-1",
      authToken: "sk-1",
      syncScopes: ["images"],
      storageRole: "overflow"
    })
  );
  assert.equal(badRole.status, 400);

  // Legacy persisted object-storage overflow target must NOT call D1 COUNT(*) for images
  let countQueries = 0;
  const wrappedDb = {
    ...env.DB,
    prepare(sql) {
      if (/SELECT COUNT\(\*\)\s+AS n FROM comments/i.test(sql)) {
        countQueries += 1;
        return {
          bind() { return this; },
          async first() { throw new Error("D1 timeout simulated"); },
          async all() { throw new Error("D1 timeout simulated"); },
          async run() { throw new Error("D1 timeout simulated"); }
        };
      }
      return env.DB.prepare(sql);
    }
  };

  await dbMod.dbContext.run(wrappedDb, async () => {
    await authMod.saveExternalTargetsRaw(env.BUCKET, [
      {
        id: "legacy-img-overflow",
        name: "Legacy Img Overflow",
        provider: "backblaze_b2",
        enabled: true,
        syncScopes: ["images"],
        storageRole: "overflow",
        overflowThresholdRows: 100,
        endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: "valid-bucket",
        accessKeyId: "ak-1",
        authToken: "sk-1",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      {
        id: "turso-overflow",
        name: "Turso Overflow",
        provider: "turso",
        enabled: true,
        syncScopes: ["comments"],
        storageRole: "overflow",
        overflowThresholdRows: 1000,
        endpointUrl: "https://overflow-db.turso.io",
        authToken: "tok",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ]);

    const imgTarget = await authMod.resolveActiveOffloadTarget(env.BUCKET, "images");
    assert.equal(imgTarget, null);
    assert.equal(countQueries, 0, "images overflow target must never query comments COUNT(*)");

    // Cold-start clock drift (+30s future) in R2 stats snapshot is tolerated
    await env.BUCKET.put(
      "meta/stats_cache.json",
      JSON.stringify({ data: { total_comments: 2500, comments_counted_at: Date.now() + 30_000 } })
    );
    const driftHit = await authMod.resolveActiveOffloadTarget(env.BUCKET, "comments");
    assert.equal(driftHit?.id, "turso-overflow");
    assert.equal(countQueries, 0, "R2 stats snapshot within -60s drift must be reused without hitting D1");

    // Cold-start D1 COUNT(*) timeout: fail-safe returns overflow target AND activates 60s cooldown
    await env.BUCKET.delete("meta/stats_cache.json");
    authMod.invalidateMainCommentCountCache();

    const firstTimeoutTarget = await authMod.resolveActiveOffloadTarget(env.BUCKET, "comments");
    assert.equal(firstTimeoutTarget?.id, "turso-overflow", "Cold-start timeout must fail-safe to overflow protection");
    assert.equal(countQueries, 1);

    const secondDuringCooldown = await authMod.resolveActiveOffloadTarget(env.BUCKET, "comments");
    assert.equal(secondDuringCooldown?.id, "turso-overflow");
    assert.equal(countQueries, 1, "Subsequent call inside 60s cooldown must short-circuit without slamming D1");
  });
});

test("Batch 1 [P1-2 & P1-3]: Cross-account D1 merged DDL, no-such-table self-heal, whitespace endpoint normalization, and mirror URL validation", async () => {
  const env = makeEnv();
  const d1Requests = [];
  let failNextInsertWithNoSuchTable = true;
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://api.cloudflare.com/client/v4/accounts/aaaaaaaaaaaaaaaa/d1/database/bbbbbbbbbbbbbbbb/query")) {
      const body = JSON.parse(String(init.body));
      d1Requests.push({ url, sql: body.sql, hasParams: "params" in body });
      if (/INSERT OR REPLACE INTO content_blob_versions/i.test(body.sql) && failNextInsertWithNoSuchTable) {
        failNextInsertWithNoSuchTable = false;
        return new Response(JSON.stringify({ success: false, errors: [{ message: "no such table: content_blob_versions" }] }), {
          status: 400,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ success: true, result: [{ results: [], meta: { changes: 1 } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetch(input, init);
  };

  try {
    const d1Target = {
      id: "cf-d1-ext",
      name: "CF D1 Ext",
      provider: "cloudflare_d1",
      enabled: true,
      syncScopes: ["contents", "comments"],
      storageRole: "offload",
      overflowThresholdRows: 1000,
      endpointUrl: "   ", // whitespace-only endpoint must normalize to https://api.cloudflare.com
      databaseId: "aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
      authToken: "cf-api-token",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Initial schema setup must merge all DDL into 1 HTTP request for cloudflare_d1
    await authMod.ensureRemoteCommentSchema(d1Target);
    assert.equal(d1Requests.length, 1, "cloudflare_d1 schema setup must batch all DDL into 1 request");
    assert.match(d1Requests[0].sql, /CREATE TABLE IF NOT EXISTS comments/);
    assert.match(d1Requests[0].sql, /CREATE TABLE IF NOT EXISTS content_blob_versions/);
    assert.equal(d1Requests[0].hasParams, false);

    // putOffloadedContentHtml recovers automatically from no such table by re-running DDL and retrying once
    await authMod.putOffloadedContentHtml(d1Target, "answer:777", "hash-1", "<p>healed</p>");
    assert.equal(d1Requests.length, 4, "1 initial DDL + 1 failed insert + 1 recovery DDL + 1 retried insert");
    assert.match(d1Requests[2].sql, /CREATE TABLE IF NOT EXISTS content_blob_versions/);
    assert.match(d1Requests[3].sql, /INSERT OR REPLACE INTO content_blob_versions/);

    // probeExternalTarget also normalizes whitespace-only cloudflare_d1 endpointUrl
    const probeRes = await authMod.probeExternalTarget({
      provider: "cloudflare_d1",
      endpointUrl: "   ",
      databaseId: "aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
      authToken: "cf-api-token"
    });
    assert.equal(probeRes.ok, true);

    // P1-3: mirror.ts invokes validateUrl on constructed S3 URL before putExternalObject
    await dbMod.dbContext.run(env.DB, async () => {
      await authMod.saveExternalTargetsRaw(env.BUCKET, [
        {
          id: "mirror-s3",
          name: "Mirror B2",
          provider: "backblaze_b2",
          enabled: true,
          syncScopes: ["contents"],
          storageRole: "mirror",
          overflowThresholdRows: 1000,
          endpointUrl: "https://s3.us-west-004.backblazeb2.com",
          databaseId: "mirror-bucket",
          accessKeyId: "ak",
          authToken: "sk",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ]);
      const validatedUrls = [];
      let s3MirrorFetchCalled = false;
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (u, opts) => {
        if (String(u).includes("mirror-bucket")) s3MirrorFetchCalled = true;
        return prevFetch(u, opts);
      };
      try {
        await authMod.forwardToExternalTargets(
          { env, req: { url: "https://zhihu-backup.pages.dev/ingest/content" } },
          "contents",
          "/ingest/content",
          { ok: true },
          "answer:1",
          (_c, url) => {
            validatedUrls.push(url);
            return "blocked by policy";
          }
        );
      } finally {
        globalThis.fetch = prevFetch;
      }
      assert.equal(validatedUrls.length, 1);
      assert.equal(validatedUrls[0], "https://s3.us-west-004.backblazeb2.com/mirror-bucket/contents/answer%3A1.json");
      assert.equal(s3MirrorFetchCalled, false, "Blocked S3 mirror URL must not execute fetch");
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Batch 1 [P1-5]: Slow image mirror isolation and strict versioned readOffloadedContentHtml", async () => {
  const env = makeEnv();

  // Part A: strict readOffloadedContentHtml refuses legacy unversioned fallback unless explicitly enabled
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "https://s3.us-west-004.backblazeb2.com/ver-bucket/html/answer%3A99/hash-v2") {
      return new Response("Not Found", { status: 404 });
    }
    if (url === "https://s3.us-west-004.backblazeb2.com/ver-bucket/html/answer%3A99") {
      return new Response("<p>legacy unversioned</p>", { status: 200 });
    }
    if (url.startsWith("https://ver-db.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt.sql;
        if (/OR content_hash IS NULL/i.test(sql)) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "content_html" }],
                rows: [[{ type: "text", value: "<p>legacy empty hash</p>" }]]
              }
            }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [{ name: "content_html" }], rows: [] } } };
      });
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return origFetch(input, init);
  };

  try {
    const s3Target = {
      id: "s3-ver",
      name: "S3 Ver",
      provider: "backblaze_b2",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "offload",
      overflowThresholdRows: 1,
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "ver-bucket",
      accessKeyId: "ak",
      authToken: "sk",
      createdAt: "",
      updatedAt: ""
    };
    const tursoTarget = {
      id: "turso-ver",
      name: "Turso Ver",
      provider: "turso",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "offload",
      overflowThresholdRows: 1,
      endpointUrl: "https://ver-db.turso.io",
      authToken: "tok",
      createdAt: "",
      updatedAt: ""
    };

    assert.equal(await authMod.readOffloadedContentHtml(s3Target, "answer:99", "hash-v2"), null);
    assert.equal(
      await authMod.readOffloadedContentHtml(s3Target, "answer:99", "hash-v2", undefined, { allowLegacyFallback: true }),
      "<p>legacy unversioned</p>"
    );
    assert.equal(await authMod.readOffloadedContentHtml(tursoTarget, "answer:99", "hash-v2"), null);
    assert.equal(
      await authMod.readOffloadedContentHtml(tursoTarget, "answer:99", "hash-v2", undefined, { allowLegacyFallback: true }),
      "<p>legacy empty hash</p>"
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // Part B: slow mirror B2 times out independently (~5s) while main R2 succeeds and task finishes done
  const saveMirror = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Slow Mirror B2",
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "slow-mirror-bucket",
      accessKeyId: "ak-m",
      authToken: "sk-m",
      syncScopes: ["images"],
      storageRole: "mirror",
      enabled: true
    })
  );
  assert.equal(saveMirror.status, 200);

  let mirrorAborted = false;
  const origFetch2 = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://picx.zhimg.com/")) {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
      return new Response(pngBytes, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(pngBytes.byteLength) }
      });
    }
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/slow-mirror-bucket/")) {
      return await new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          mirrorAborted = true;
          const err = new Error("mirror aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    }
    return origFetch2(input, init);
  };

  try {
    const callAndWait = async (pathname, init = {}) => {
      const pending = [];
      const req = new Request(`https://zhihu-backup.pages.dev${pathname}`, init);
      const res = await workerEntry.default.fetch(req, env, {
        waitUntil(p) {
          pending.push(Promise.resolve(p));
        }
      });
      await Promise.allSettled(pending);
      return res;
    };
    const startMs = Date.now();
    const ingestRes = await callAndWait(
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99001",
        sourceUrl: "https://www.zhihu.com/question/99001/answer/99001",
        title: "慢镜像隔离测试",
        contentHtml: `<p>图</p><img src="https://picx.zhimg.com/v2-slowmirror.png" />`
      })
    );
    assert.equal(ingestRes.status, 200);
    const batchRes = await callAndWait("/ingest/image-batch", authJson("test-secret", { limit: 1 }));
    assert.equal(batchRes.status, 200);
    const elapsedMs = Date.now() - startMs;
    assert.equal(mirrorAborted, true, "Slow mirror must be aborted by independent short timeout");
    assert.ok(elapsedMs < 10_000, `Expected slow mirror to abort in ~5s, took ${elapsedMs}ms`);
    const taskRow = env.DB.sqlite.prepare(`SELECT object_key, status FROM image_tasks WHERE content_pk = 'answer:99001'`).get();
    assert.equal(taskRow?.status, "done");
    assert.ok(await env.BUCKET.head(taskRow.object_key), "Main R2 must have stored the image despite slow mirror");
  } finally {
    globalThis.fetch = origFetch2;
  }
});

test("Batch 1 [P2-1 & P2-2]: Cache generation anti-stale, R2 corrupt JSON CAS recovery, omit-preserve accessKeyId/region, and atomic saveSyncConfig", async () => {
  const env = makeEnv();

  // P2-1(a): concurrent slow read must not overwrite newer saved cache, and cache hit includes d1ReadErr/r2ReadErr: null
  await dbMod.dbContext.run(env.DB, async () => {
    const oldTarget = {
      id: "t-old",
      name: "Old Target",
      provider: "turso",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "offload",
      overflowThresholdRows: 1000,
      endpointUrl: "https://old.turso.io",
      authToken: "tok",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const newTarget = {
      ...oldTarget,
      id: "t-new",
      name: "New Target",
      endpointUrl: "https://new.turso.io",
      updatedAt: "2026-01-02T00:00:00.000Z"
    };
    await authMod.saveExternalTargetsRaw(env.BUCKET, [oldTarget]);
    authMod.invalidateExternalTargetsCache();

    let releaseSlowRead;
    const slowReadGate = new Promise(resolve => { releaseSlowRead = resolve; });
    const origGet = env.BUCKET.get.bind(env.BUCKET);
    let interceptedOnce = false;
    env.BUCKET.get = async key => {
      if (!interceptedOnce && key === "meta/external_storage_targets.json") {
        interceptedOnce = true;
        const snapshot = await origGet(key);
        await slowReadGate;
        return snapshot;
      }
      return origGet(key);
    };

    const staleReadPromise = authMod.readExternalTargetsWithVersion(env.BUCKET);
    await new Promise(r => setTimeout(r, 10));
    await authMod.saveExternalTargetsRaw(env.BUCKET, [newTarget]);
    releaseSlowRead();
    await staleReadPromise;

    const afterHit = await authMod.readExternalTargetsWithVersion(env.BUCKET);
    assert.equal(afterHit.targets.length, 1);
    assert.equal(afterHit.targets[0].id, "t-new", "Stale concurrent read must not overwrite newer cache");
    assert.equal(afterHit.d1ReadErr, null);
    assert.equal(afterHit.r2ReadErr, null);
    env.BUCKET.get = origGet;
  });

  // P2-1(b): Corrupted R2 JSON preserves etag and allows CAS recovery instead of deadlocking
  await env.BUCKET.put("meta/external_storage_targets.json", "{not-valid-json");
  authMod.invalidateExternalTargetsCache();
  const healSave = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Healed B2",
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "healed-bucket",
      accessKeyId: "ak-keep",
      region: "us-west-004",
      authToken: "sk-keep",
      syncScopes: ["images"],
      storageRole: "offload"
    })
  );
  assert.equal(healSave.status, 200, "Corrupted R2 JSON must not deadlock CAS save");
  const healed = (await healSave.json()).target;
  const r2AfterHeal = JSON.parse(await (await env.BUCKET.get("meta/external_storage_targets.json")).text());
  assert.ok(Array.isArray(r2AfterHeal) && r2AfterHeal.some(t => t.id === healed.id));

  // P2-2(a): Omitting accessKeyId/region on same-origin update preserves existing values; explicit "" clears region
  const omitUpdate = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      id: healed.id,
      name: "Healed B2 Renamed",
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "healed-bucket",
      syncScopes: ["images"],
      storageRole: "offload"
    })
  );
  assert.equal(omitUpdate.status, 200);
  const afterOmit = (await omitUpdate.json()).target;
  assert.equal(afterOmit.accessKeyId, "ak-keep", "Omitted accessKeyId must be preserved on same-origin update");
  assert.equal(afterOmit.region, "us-west-004", "Omitted region must be preserved on same-origin update");
  assert.equal(afterOmit.hasToken, true);

  const clearRegionUpdate = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      id: healed.id,
      name: "Healed B2 Clear Region",
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: "healed-bucket",
      region: "",
      syncScopes: ["images"],
      storageRole: "offload"
    })
  );
  assert.equal(clearRegionUpdate.status, 200);
  const afterClearRegion = (await clearRegionUpdate.json()).target;
  assert.equal(afterClearRegion.accessKeyId, "ak-keep");
  assert.equal(afterClearRegion.region, undefined, "Explicit empty string must clear region");

  // P2-2(b): Concurrent saveSyncConfig calls serialize cleanly without lost updates, and D1 batch is atomic
  await dbMod.dbContext.run(env.DB, async () => {
    await Promise.all([
      authMod.saveSyncConfig(env.BUCKET, { commentsUpvotes: "full" }),
      authMod.saveSyncConfig(env.BUCKET, { imageQuality: "compressed" })
    ]);
    const merged = await authMod.getSyncConfig(env.BUCKET);
    assert.equal(merged.commentsUpvotes, "full");
    assert.equal(merged.imageQuality, "compressed");
  });

  const failingBatchDb = {
    ...env.DB,
    async batch() {
      throw new Error("D1 batch atomic fail");
    }
  };
  await dbMod.dbContext.run(failingBatchDb, async () => {
    await assert.rejects(
      () => authMod.saveSyncConfig(env.BUCKET, {
        fallbackAiBaseUrl: "https://atomic-fail.example.com/v1",
        fallbackAiApiKey: "sk-atomic-fail"
      }),
      /保存替补 AI 密钥失败/
    );
  });
  const keyRowAfterFail = env.DB.sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'fallback_ai_api_key'`).get();
  assert.equal(keyRowAfterFail, undefined, "Failed atomic batch must not leave partial fallback_ai_api_key");
  const cfgAfterFail = await dbMod.dbContext.run(env.DB, () => authMod.getSyncConfig(env.BUCKET));
  assert.notEqual(cfgAfterFail.fallbackAiBaseUrl, "https://atomic-fail.example.com/v1");
});

test("CodeRabbit review fixes: AI sensitivity/budget/2-model chain, ingest 412/upvote mirror, stats watermark, sync-config legacy model, S3 stream lifecycle, following/questions/recommend/upvotes", async () => {
  // 1. [P0 #25 + P1 #23/#24] sensitivityGuide strict vs relaxed + 2-model bounded retry + daily neuron budget
  const seenPrompts = [];
  const seenModels = [];
  const aiEnv = makeEnv({
    AI: {
      async run(model, payload) {
        seenModels.push(model);
        seenPrompts.push(String(payload?.messages?.[1]?.content || ""));
        if (seenModels.length === 1) {
          throw new Error("primary model transient 503");
        }
        return {
          response: JSON.stringify([{ id: 1, worth: true, risk: 65, reason: "备选模型通过" }])
        };
      }
    }
  });
  // Strict prompt must require high risk / high value, NOT "宁可多保留"
  const strictRes = await callWorker(
    aiEnv,
    "/api/recommend/evaluate-following",
    authJson("test-secret", {
      sensitivity: "strict",
      items: [{ sourceId: "cr-strict-1", sourceType: "answer", title: "严格策略测试", excerpt: "摘要", riskScore: 30 }]
    })
  );
  assert.equal(strictRes.status, 200);
  const strictBody = await strictRes.json();
  assert.equal(seenModels.length, 2, "Must retry bounded 2-model chain on first model failure");
  assert.equal(strictBody.model, seenModels[1]);
  assert.match(seenPrompts[0], /严格（strict）——仅对明确高危易和谐/);

  // Relaxed prompt must contain "宁可多保留"
  const relaxedRes = await callWorker(
    aiEnv,
    "/api/recommend/evaluate-following",
    authJson("test-secret", {
      sensitivity: "relaxed",
      items: [{ sourceId: "cr-relaxed-1", sourceType: "answer", title: "宽松策略测试", excerpt: "摘要", riskScore: 20 }]
    })
  );
  assert.equal(relaxedRes.status, 200);
  assert.match(seenPrompts[seenPrompts.length - 1], /宽松（relaxed）——宁可多保留/);

  // Primary returning empty [] must fall through to second model, and all-failing models must cap at 2 attempts
  const emptyFallbackModels = [];
  const emptyPrimaryEnv = makeEnv({
    AI: {
      async run(model) {
        emptyFallbackModels.push(model);
        if (emptyFallbackModels.length === 1) return { response: "[]" };
        return { response: JSON.stringify([{ id: 1, worth: false, risk: 10, reason: "次模型命中" }]) };
      }
    }
  });
  const emptyPrimaryRes = await callWorker(
    emptyPrimaryEnv,
    "/api/recommend/evaluate-following",
    authJson("test-secret", {
      sensitivity: "standard",
      items: [{ sourceId: "cr-empty-1", sourceType: "answer", title: "空数组回退", riskScore: 10 }]
    })
  );
  assert.equal(emptyPrimaryRes.status, 200);
  assert.equal(emptyFallbackModels.length, 2, "Empty [] response from primary must try second model");

  const alwaysFailModels = [];
  const alwaysFailEnv = makeEnv({
    AI: {
      async run(model) {
        alwaysFailModels.push(model);
        throw new Error("all models down");
      }
    }
  });
  const alwaysFailRes = await callWorker(
    alwaysFailEnv,
    "/api/recommend/evaluate-following",
    authJson("test-secret", {
      sensitivity: "standard",
      items: [{ sourceId: "cr-cap-1", sourceType: "answer", title: "重试上限", riskScore: 50 }]
    })
  );
  assert.equal(alwaysFailRes.status, 200);
  const alwaysFailBody = await alwaysFailRes.json();
  assert.equal(alwaysFailModels.length, 2, "Model retry chain must be strictly capped at 2 attempts");
  assert.equal(alwaysFailBody.model, "rule-fallback");

  // Daily neuron budget exhaustion skips env.AI and degrades cleanly to rule-fallback
  let exhaustedAiCalls = 0;
  const budgetEnv = makeEnv({
    AI: {
      async run() {
        exhaustedAiCalls += 1;
        return { response: "should not be called" };
      }
    }
  });
  budgetEnv.DB.sqlite.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_daily_neuron_budget', '100', '2026-12-29T00:00:00Z')`
  ).run();
  const budgetRes = await callWorker(
    budgetEnv,
    "/api/recommend/evaluate-following",
    authJson("test-secret", {
      sensitivity: "standard",
      items: [{ sourceId: "cr-budget-1", sourceType: "answer", title: "预算不足测试", riskScore: 50 }]
    })
  );
  assert.equal(budgetRes.status, 200);
  const budgetBody = await budgetRes.json();
  assert.equal(exhaustedAiCalls, 0, "Exhausted daily neuron budget must skip env.AI");
  assert.equal(budgetBody.model, "rule-fallback");

  // Transient D1 error on 5-minute budget refresh must preserve last-known-good custom budget (100), not clobber with 6000
  const origDateNow = Date.now;
  const origBudgetPrepare = budgetEnv.DB.prepare;
  try {
    const okFirst = await dbMod.dbContext.run(budgetEnv.DB, () => aiBudgetMod.reserveAiBudget(budgetEnv, 60));
    assert.equal(okFirst, true);
    const futureNow = origDateNow() + 6 * 60_000;
    Date.now = () => futureNow;
    budgetEnv.DB.prepare = (sql) => {
      if (String(sql).includes("app_settings")) {
        return {
          bind() {
            return {
              async first() { throw new Error("transient D1 timeout"); },
              async all() { throw new Error("transient D1 timeout"); }
            };
          }
        };
      }
      return origBudgetPrepare.call(budgetEnv.DB, sql);
    };
    const okSecond = await dbMod.dbContext.run(budgetEnv.DB, () => aiBudgetMod.reserveAiBudget(budgetEnv, 60));
    assert.equal(okSecond, false, "Transient D1 error must preserve custom budget cap (100) rather than fallback to 6000");
  } finally {
    Date.now = origDateNow;
    budgetEnv.DB.prepare = origBudgetPrepare;
  }

  // 2. [P1 #15 + P2 #14] FollowedUsersConflictError returns 412 (not 409) & duplicate upvote still triggers mirror
  const ingestEnv = makeEnv();
  const conflictBucket = {
    ...ingestEnv.BUCKET,
    async put(key, body, opts) {
      if (key === "meta/followed_users.json") return null;
      return ingestEnv.BUCKET.put(key, body, opts);
    }
  };
  const conflictEnv = { ...ingestEnv, BUCKET: conflictBucket };
  const fuConflict = await callWorker(
    conflictEnv,
    "/ingest/followed-users",
    authJson("test-secret", { users: [{ urlToken: "u1", name: "测试答主" }], incremental: true })
  );
  assert.equal(fuConflict.status, 412, "CAS conflict on /ingest/followed-users must return 412, not 409");
  const fuConflictBody = await fuConflict.json();
  assert.equal(fuConflictBody.conflict, true);
  assert.equal(fuConflictBody.code, "FOLLOWED_USERS_CONFLICT");

  await callWorker(
    ingestEnv,
    "/ingest/followed-users",
    authJson("test-secret", { users: [{ urlToken: "u1", name: "测试答主" }], incremental: true })
  );
  const progConflict = await callWorker(
    conflictEnv,
    "/ingest/followed-user-progress",
    authJson("test-secret", { urlToken: "u1", resumeOffset: 20, historyDone: false })
  );
  assert.equal(progConflict.status, 412, "CAS conflict on /ingest/followed-user-progress must return 412");

  // Duplicate upvote still triggers external mirror forward
  const mirrorHits = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://mirror-upvote.example.com")) {
      mirrorHits.push({ url, body: init?.body ? String(init.body) : "" });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return origFetch(input, init);
  };
  try {
    await callWorker(
      ingestEnv,
      "/api/auth/external-targets",
      authJson("test-secret", {
        name: "Upvote Mirror",
        provider: "webhook",
        endpointUrl: "https://mirror-upvote.example.com",
        authToken: "m-secret",
        syncScopes: ["upvotes"],
        storageRole: "mirror",
        enabled: true
      })
    );
    await callWorker(
      ingestEnv,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "77001",
        title: "赞同镜像测试",
        sourceUrl: "https://www.zhihu.com/question/77000/answer/77001",
        contentHtml: "<p>hello</p>"
      })
    );
    const up1 = await callWorker(
      ingestEnv,
      "/ingest/upvote",
      authJson("test-secret", { contentPk: "answer:77001", upvoteTime: "2026-12-01T00:00:00Z" })
    );
    assert.equal(up1.status, 200);
    await flushWaitUntil();
    const up2 = await callWorker(
      ingestEnv,
      "/ingest/upvote",
      authJson("test-secret", { contentPk: "answer:77001", upvoteTime: "2026-12-01T00:00:00Z" })
    );
    assert.equal(up2.status, 200);
    const up2Body = await up2.json();
    assert.equal(up2Body.unchanged, true);
    await flushWaitUntil();
    assert.equal(mirrorHits.length, 2, "Unchanged duplicate upvote must still forward to mirror target");
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
  }

  // 3. [P1 #16 + #17] Authenticated /api/stats?fresh=1 bypasses cache immediately, updates 0->1 immediately, and throttles 1->2 while exposing comments_max_rowid
  const statsAuth = { headers: { authorization: "Bearer test-secret" } };
  const stats1 = await (await callWorker(ingestEnv, "/api/stats?fresh=1", statsAuth)).json();
  assert.equal(stats1.comments_max_rowid, 0);
  assert.equal(stats1.total_comments, 0);
  ingestEnv.DB.sqlite.prepare(`
    INSERT INTO comments (id, content_pk, author_name, content_md, comment_hash, first_seen_at, last_seen_at)
    VALUES ('cr-c1', 'answer:77001', '路人', '新评论', 'h1', '2026-12-29T00:00:00Z', '2026-12-29T00:00:00Z')
  `).run();
  const stats2 = await (await callWorker(ingestEnv, "/api/stats?fresh=1", statsAuth)).json();
  assert.ok(stats2.comments_max_rowid > stats1.comments_max_rowid, "comments_max_rowid must reflect new comments immediately");
  assert.equal(stats2.total_comments, 1, "Empty-DB total_comments=0 must recount on ?fresh=1 once comments arrive");
  ingestEnv.DB.sqlite.prepare(`
    INSERT INTO comments (id, content_pk, author_name, content_md, comment_hash, first_seen_at, last_seen_at)
    VALUES ('cr-c2', 'answer:77001', '路人2', '新评论2', 'h2', '2026-12-29T00:01:00Z', '2026-12-29T00:01:00Z')
  `).run();
  const stats3 = await (await callWorker(ingestEnv, "/api/stats?fresh=1", statsAuth)).json();
  assert.ok(stats3.comments_max_rowid > stats2.comments_max_rowid, "comments_max_rowid must advance on subsequent comments");
  assert.equal(stats3.total_comments, 1, "Non-zero total_comments must remain throttled for 6h");

  // 4. [P2 #18] /api/upvotes?fresh=1 sets Cache-Control: no-store
  const upFreshRes = await callWorker(ingestEnv, "/api/upvotes?page=1&sort=time&fresh=1");
  assert.equal(upFreshRes.status, 200);
  assert.equal(upFreshRes.headers.get("cache-control"), "no-store");

  // 5. [P1 #27] sync-config legacy default fallbackAiModel respects env.FALLBACK_AI_MODEL unless explicitly saved
  const scEnv = makeEnv({ FALLBACK_AI_MODEL: "gpt-4o-mini", FALLBACK_AI_BASE_URL: "https://api.example.com/v1" });
  const legacyPayload = JSON.stringify({
    commentsMyAnswers: "full",
    fallbackAiModel: "deepseek-v4.1-flash",
    updatedAt: "2026-12-01T00:00:00Z"
  });
  scEnv.DB.sqlite.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_config', ?, '2026-12-01T00:00:00Z')`
  ).run(legacyPayload);
  await scEnv.BUCKET.put("meta/sync_config.json", legacyPayload);
  await dbMod.dbContext.run(scEnv.DB, async () => {
    const legacySyncCfg = await authMod.getSyncConfig(scEnv.BUCKET);
    assert.equal(legacySyncCfg.fallbackAiModel, "", "getSyncConfig must normalize legacy implicit default to empty string");
    const legacyFb = await authMod.getFallbackAiConfig(scEnv);
    assert.equal(legacyFb.model, "gpt-4o-mini", "Legacy default fallbackAiModel must fall back to env.FALLBACK_AI_MODEL");
    // Saving an unrelated AI section field with UI-echoed empty fallbackAiModel must NOT shadow env.FALLBACK_AI_MODEL
    await authMod.saveSyncConfig(scEnv.BUCKET, {
      preferredAiModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      fallbackAiModel: legacySyncCfg.fallbackAiModel
    });
    const afterUnrelatedSave = await authMod.getFallbackAiConfig(scEnv);
    assert.equal(afterUnrelatedSave.model, "gpt-4o-mini");
    await authMod.saveSyncConfig(scEnv.BUCKET, { fallbackAiModel: "deepseek-v4.1-flash" });
    const explicitFb = await authMod.getFallbackAiConfig(scEnv);
    assert.equal(explicitFb.model, "deepseek-v4.1-flash", "Explicitly saved default model must override env.FALLBACK_AI_MODEL");
  });

  // 6. [P2 #20] getExternalObject keeps abort signal wired past headers and detaches cleanup on cancel
  const origFetchS3 = globalThis.fetch;
  let capturedSignal = null;
  let upstreamCancelled = false;
  let releasePendingRead = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/stream-bucket/")) {
      capturedSignal = init.signal ?? null;
      let sent = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (sent === 0) {
            sent += 1;
            controller.enqueue(new Uint8Array([1, 2, 3]));
            return;
          }
          return new Promise(resolve => {
            releasePendingRead = resolve;
          });
        },
        cancel() {
          upstreamCancelled = true;
          releasePendingRead?.();
        }
      });
      return new Response(body, { status: 200, headers: { "content-type": "image/png", etag: '"e1"' } });
    }
    return origFetchS3(input, init);
  };
  const s3Target = {
    id: "b2-stream",
    name: "B2 Stream",
    provider: "backblaze_b2",
    endpointUrl: "https://s3.us-west-004.backblazeb2.com",
    databaseId: "stream-bucket",
    accessKeyId: "ak",
    authToken: "sk",
    syncScopes: ["images"],
    storageRole: "offload",
    enabled: true
  };
  let readerA = null;
  let readerB = null;
  try {
    // Case (a): outerSignal abort after headers propagates to fetch signal, cancels upstream, and errors consumer read
    const outerA = new AbortController();
    const objA = await s3ClientMod.getExternalObject(s3Target, "images/test-a.png", undefined, outerA.signal);
    assert.ok(objA?.body);
    assert.ok(capturedSignal && !capturedSignal.aborted);
    readerA = objA.body.getReader();
    const firstA = await readerA.read();
    assert.deepEqual(Array.from(firstA.value), [1, 2, 3]);
    const pendingRead = readerA.read();
    outerA.abort(new DOMException("aborted after headers", "AbortError"));
    assert.equal(capturedSignal.aborted, true, "Abort after headers must still propagate to scoped S3 signal");
    assert.equal(upstreamCancelled, true, "Abort after headers must cancel upstream reader");
    await assert.rejects(() => pendingRead, /AbortError|aborted/i);

    // Case (b): consumer cancel cleans up timer + outerSignal listener (subsequent outer abort does not fire scoped signal)
    capturedSignal = null;
    upstreamCancelled = false;
    releasePendingRead = null;
    const outerB = new AbortController();
    const objB = await s3ClientMod.getExternalObject(s3Target, "images/test-b.png", undefined, outerB.signal);
    assert.ok(objB?.body);
    const signalB = capturedSignal;
    assert.ok(signalB && !signalB.aborted);
    readerB = objB.body.getReader();
    const firstB = await readerB.read();
    assert.deepEqual(Array.from(firstB.value), [1, 2, 3]);
    await readerB.cancel("client-abort");
    assert.equal(upstreamCancelled, true, "Cancelling wrapped S3 body must cancel upstream reader");
    outerB.abort();
    assert.equal(signalB.aborted, false, "outerSignal listener must be detached once consumer cancels stream");
  } finally {
    await readerA?.cancel().catch(() => {});
    await readerB?.cancel().catch(() => {});
    globalThis.fetch = origFetchS3;
  }

  // 7. [P2 #21 + #22 + #26] Following untrimmed legacy name, Questions out-of-bounds total, Recommend author exclusion
  const queryEnv = makeEnv({ ZHIHU_USERNAME: "owner-token" });
  queryEnv.DB.sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, author_name, author_url_token, content_html, content_md, content_hash, voteup_count, first_seen_at, last_seen_at)
    VALUES
      ('answer:q1', 'answer', 'q1', '问题1', '1001', '问题1', 'https://zhihu.com/q/1001/a/q1', ' 空格答主 ', '', '', '', 'h1', 100, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
      ('answer:q2', 'answer', 'q2', '问题2', '1002', '问题2', 'https://zhihu.com/q/1002/a/q2', 'owner-token', 'other-author-token', '', '', 'h2', 200, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
      ('answer:q3', 'answer', 'q3', '问题3', '1003', '问题3', 'https://zhihu.com/q/1003/a/q3', 'owner-token', 'owner-token', '', '', 'h3', 300, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
      ('answer:q4', 'answer', 'q4', '问题4', '1004', '问题4', 'https://zhihu.com/q/1004/a/q4', '普通无token答主', NULL, '', '', 'h4', 150, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run();
  queryEnv.DB.sqlite.prepare(`
    INSERT INTO upvotes (content_pk, upvote_time, first_seen_at, last_seen_at)
    VALUES
      ('answer:q1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
      ('answer:q2', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run();
  await callWorker(
    queryEnv,
    "/ingest/followed-users",
    authJson("test-secret", { users: [{ urlToken: "space-author", name: " 空格答主 " }], incremental: true })
  );
  const fUserRes = await (await callWorker(queryEnv, "/api/following/users/space-author")).json();
  assert.equal(fUserRes.total, 1, "Untrimmed legacy author_name must match in getFollowedUserContents");

  const oobQuestions = await (await callWorker(queryEnv, "/api/questions?page=5")).json();
  assert.equal(oobQuestions.data.length, 0);
  assert.equal(oobQuestions.total, 2, "Out-of-bounds questions page must preserve real total count");

  const recRes = await (await callWorker(queryEnv, "/api/recommend?channel=mix&limit=20")).json();
  const recPks = recRes.data.map(r => r.pk);
  assert.ok(!recPks.includes("answer:q3"), "Owner content must be excluded from recommend feed");
  assert.ok(recPks.includes("answer:q2"), "Different author with distinct token sharing owner name must NOT be excluded");
  assert.ok(recPks.includes("answer:q4"), "Legacy row with NULL author_url_token from another author must NOT be excluded");

  // 8. [P1 #19] Cursor resume advances lastWatermark across confirmed-eliminated stale prefix
  const curEnv = makeEnv();
  curEnv.DB.sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_md, content_hash, first_seen_at, last_seen_at)
    VALUES ('answer:cur1', 'answer', 'cur1', '游标测试', 'https://zhihu.com/q/1/a/cur1', '', '', 'hc1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run();
  // Seed 320 stale rows in main D1 (likes 1000..681) where remote active Turso has fresher copies with likes=1
  const insMain = curEnv.DB.sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at)
    VALUES (?, 'answer:cur1', NULL, 'u', 'old', ?, 0, 'h', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `);
  for (let i = 0; i < 320; i++) {
    insMain.run(`rc-${String(i).padStart(4, "0")}`, 1000 - i);
  }
  await callWorker(
    curEnv,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Cursor Turso",
      provider: "turso",
      endpointUrl: "https://cursor-test.turso.io",
      authToken: "turso-tok",
      syncScopes: ["comments"],
      storageRole: "offload",
      enabled: true
    })
  );
  let probeCalls = 0;
  const origFetchCur = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://cursor-test.turso.io/v2/pipeline")) {
      const body = JSON.parse(String(init?.body || "{}"));
      const reqs = body.requests || [];
      const results = reqs.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt?.sql || "";
        const args = (r.stmt?.args || []).map(a => a.value);
        // Keyset scan returns empty (remote rows sit at likes=1 after watermark)
        if (/ORDER BY c\.is_top DESC/i.test(sql)) {
          return {
            type: "ok",
            response: { type: "execute", result: { cols: [], rows: [] } }
          };
        }
        // Authoritative probe for IDs: return fresher last_seen_at so every probed stale main row is eliminated!
        if (/AND c\.id IN\s*\(/i.test(sql)) {
          probeCalls += 1;
          const ids = args.slice(1);
          const cols = [
            { name: "id" }, { name: "is_top" }, { name: "likes" },
            { name: "last_seen_at" }, { name: "thread_synced_at" }
          ];
          const rows = ids.map(id => [
            { type: "text", value: String(id) },
            { type: "integer", value: "0" },
            { type: "integer", value: "1" },
            { type: "text", value: "2026-12-29T00:00:00Z" },
            { type: "text", value: "2026-12-29T00:00:00Z" }
          ]);
          return {
            type: "ok",
            response: { type: "execute", result: { cols, rows } }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetchCur(input, init);
  };
  try {
    const startCursor = commentsReadMod.encodeRootCommentCursor({
      v: 1,
      after: { isTop: 0, likes: 1001, id: "zzzz" },
      skip: 5
    });
    const pageRes = await dbMod.dbContext.run(curEnv.DB, () =>
      commentsReadMod.listRootCommentsPage(
        curEnv.DB,
        "answer:cur1",
        { limit: 1, cursor: startCursor },
        curEnv.BUCKET
      )
    );
    assert.ok(probeCalls > 0);
    assert.equal(pageRes.data.length, 0);
    assert.equal(pageRes.hasMore, true, "Budget exhaustion after eliminated prefix must keep hasMore=true");
    assert.ok(pageRes.nextCursor, "Must emit nextCursor advancing past confirmed-eliminated stale prefix");
    const decodedNext = commentsReadMod.decodeRootCommentCursor(pageRes.nextCursor);
    assert.ok(decodedNext && decodedNext.after.likes < 1000, "nextCursor watermark must advance");
    assert.equal(decodedNext.skip, 5, "Eliminated stale rows must NOT decrement skipRemaining");
  } finally {
    globalThis.fetch = origFetchCur;
  }
});

test("Comment change_events skips noisy comment.added and likes-only updates, keeps text edits and deletions", async () => {
  const env = makeEnv();
  const contentRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "ce-1",
      sourceUrl: "https://www.zhihu.com/question/10/answer/ce-1",
      title: "变更事件防膨胀测试",
      author: { name: "答主", urlToken: "author-ce" },
      contentHtml: "<p>正文</p>",
      contentMd: "正文",
      excerpt: "正文",
      voteupCount: 1,
      commentCount: 1
    })
  );
  assert.equal(contentRes.status, 200);

  const postRoot = (roots, partial = false) =>
    callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:ce-1",
        roots,
        allRootIds: roots.map(r => r.id),
        partial
      })
    );

  // 1) Initial insert must NOT emit comment.added
  const addRes = await postRoot([
    { id: "ce-r1", author: "A", content: "原始评论", likes: 5, childCount: 0, children: [], isChildrenComplete: true }
  ]);
  assert.equal((await addRes.json()).added, 1);

  // 2) Likes-only big bump (5 -> 99) refreshes comments.likes via lightweight branch without writing change_events
  const likeRes = await postRoot([
    { id: "ce-r1", author: "A", content: "原始评论", likes: 99, childCount: 0, children: [], isChildrenComplete: true }
  ]);
  assert.equal((await likeRes.json()).updated, 0);
  const rootCheck = await (await callWorker(env, "/api/contents/answer%3Ace-1/root-comments")).json();
  assert.equal(rootCheck.data[0].likes, 99);

  const afterLikesRes = await callWorker(env, "/api/changes?only_comments=true");
  assert.equal(afterLikesRes.status, 200);
  const afterLikesEvents = ((await afterLikesRes.json()).data || [])
    .filter(r => r.content_pk === "answer:ce-1")
    .map(r => r.event_type);
  assert.deepEqual(afterLikesEvents, []);

  // 3) Real text edit MUST emit comment.updated
  await postRoot([
    { id: "ce-r1", author: "A", content: "修改后的评论", likes: 99, childCount: 0, children: [], isChildrenComplete: true }
  ]);
  // 4) Soft delete MUST emit comment.deleted
  await postRoot([], false);
  // 5) Revival from soft-delete MUST emit comment.updated
  await postRoot([
    { id: "ce-r1", author: "A", content: "修改后的评论", likes: 99, childCount: 0, children: [], isChildrenComplete: true }
  ]);

  const finalEventsRes = await callWorker(env, "/api/changes?only_comments=true");
  assert.equal(finalEventsRes.status, 200);
  const finalCommentEvents = ((await finalEventsRes.json()).data || [])
    .filter(r => r.content_pk === "answer:ce-1")
    .sort((a, b) => a.id - b.id)
    .map(r => r.event_type);
  assert.deepEqual(finalCommentEvents, ["comment.updated", "comment.deleted", "comment.updated"]);
});

test("pruneStaleLogs enforces tiered retention: prunes old/overflow comment.* & finished sync_runs, preserves content/collection", async () => {
  const env = makeEnv();
  const dbMod = await import(await moduleUrlFor(path.join(workerSrc, "db.ts")));
  const changesMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "changes.ts")));

  const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
  const oldIso = new Date(nowMs - 120 * 86_400_000).toISOString();
  const recentIso = new Date(nowMs - 5 * 86_400_000).toISOString();

  await dbMod.dbContext.run(env.DB, async () => {
    // 2 expired comment.* events + 4 recent comment.* events
    for (let i = 1; i <= 2; i++) {
      await dbMod.db.prepare(
        `INSERT INTO change_events (event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at) VALUES (?, 'comment', ?, 'answer:p1', 'old', '{}', ?)`
      ).run("comment.deleted", `old-c-${i}`, oldIso);
    }
    for (let i = 1; i <= 4; i++) {
      await dbMod.db.prepare(
        `INSERT INTO change_events (event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at) VALUES (?, 'comment', ?, 'answer:p1', 'recent', '{}', ?)`
      ).run("comment.deleted", `new-c-${i}`, recentIso);
    }
    // 2 old core events (must NEVER be deleted)
    await dbMod.db.prepare(
      `INSERT INTO change_events (event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at) VALUES ('content.updated', 'content', 'answer:p1', 'answer:p1', 'core', '{}', ?)`
    ).run(oldIso);
    await dbMod.db.prepare(
      `INSERT INTO change_events (event_type, entity_type, entity_pk, content_pk, summary, payload_json, created_at) VALUES ('collection.item_removed', 'collection_item', 'col:1', 'answer:p1', 'col', '{}', ?)`
    ).run(oldIso);

    // sync_runs: 1 old finished (prune), 1 old running (preserve), 1 recent finished (preserve)
    await dbMod.db.prepare(
      `INSERT INTO sync_runs (job_type, status, message, started_at, finished_at) VALUES ('cron', 'success', 'old done', ?, ?)`
    ).run(oldIso, oldIso);
    await dbMod.db.prepare(
      `INSERT INTO sync_runs (job_type, status, message, started_at, finished_at) VALUES ('cron', 'running', 'still running', ?, NULL)`
    ).run(oldIso);
    await dbMod.db.prepare(
      `INSERT INTO sync_runs (job_type, status, message, started_at, finished_at) VALUES ('cron', 'success', 'recent done', ?, ?)`
    ).run(recentIso, recentIso);

    const res = await changesMod.pruneStaleLogs({
      nowMs,
      commentRetentionDays: 90,
      maxCommentRows: 2,
      syncRunRetentionDays: 90,
      batchLimit: 100
    });
    assert.equal(res.deletedExpiredCommentEvents, 2);
    assert.equal(res.deletedOverflowCommentEvents, 2);
    assert.equal(res.deletedSyncRuns, 1);

    const remainingCommentPks = (await dbMod.db.prepare(
      `SELECT entity_pk FROM change_events WHERE entity_type = 'comment' ORDER BY id ASC`
    ).all()).map(r => r.entity_pk);
    assert.deepEqual(remainingCommentPks, ["new-c-3", "new-c-4"]);

    const remainingCoreTypes = (await dbMod.db.prepare(
      `SELECT event_type FROM change_events WHERE entity_type != 'comment' ORDER BY id ASC`
    ).all()).map(r => r.event_type);
    assert.deepEqual(remainingCoreTypes, ["content.updated", "collection.item_removed"]);

    const remainingRuns = (await dbMod.db.prepare(
      `SELECT message FROM sync_runs ORDER BY id ASC`
    ).all()).map(r => r.message);
    assert.deepEqual(remainingRuns, ["still running", "recent done"]);
  });
});

test("Write-amplification guards: counter thresholds, likes-free comment hashes, CDN avatar normalization, and silent mirror skip", async () => {
  const env = makeEnv();

  // 1. Content counter threshold: +2 votes on 100-vote answer is a no-op; +15 votes updates D1
  const baseContent = {
    sourceType: "answer",
    sourceId: "wa-1",
    sourceUrl: "https://www.zhihu.com/question/99/answer/wa-1",
    title: "写放大测试",
    author: { name: "答主A", urlToken: "author-wa", avatarUrl: "https://pic1.zhimg.com/v2-abc_l.jpg?source=1" },
    contentHtml: "<p>稳定正文</p>",
    contentMd: "稳定正文",
    excerpt: "稳定正文",
    voteupCount: 100,
    commentCount: 5,
    favoriteCount: 50,
    visitCount: 1000
  };
  assert.equal((await callWorker(env, "/ingest/content", authJson("test-secret", baseContent))).status, 200);

  const minorBumpRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", { ...baseContent, voteupCount: 102, favoriteCount: 52, visitCount: 1020 })
  );
  const minorBumpJson = await minorBumpRes.json();
  assert.equal(minorBumpJson.changed, false);
  assert.equal(minorBumpJson.metadataUpdated, false);

  const majorBumpRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", { ...baseContent, voteupCount: 115 })
  );
  assert.equal((await majorBumpRes.json()).metadataUpdated, true);

  // 2. Comment likes +1 and child CDN avatar/likes churn hit 0-write fast path
  const postRoot = (root) =>
    callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:wa-1",
        roots: [root],
        allRootIds: [root.id],
        partial: true
      })
    );

  const c1 = await postRoot({
    id: "wa-r1",
    author: "甲",
    authorAvatar: "https://pic1.zhimg.com/v2-u1.jpg?sign=a",
    content: "一级评论",
    likes: 10,
    childCount: 1,
    isChildrenComplete: true,
    children: [
      {
        id: "wa-c1",
        parentId: "wa-r1",
        author: "乙",
        authorAvatar: "https://pic1.zhimg.com/v2-u2.jpg?sign=1",
        content: "二级回复",
        likes: 3
      }
    ]
  });
  const c1Json = await c1.json();
  assert.equal(c1Json.added, 1);
  assert.equal(c1Json.r2Puts, 1);

  const c2 = await postRoot({
    id: "wa-r1",
    author: "甲",
    authorAvatar: "https://picx.zhimg.com/v2-u1.jpg?sign=b",
    content: "一级评论",
    likes: 12, // +2 < max(10, 10%) -> 0 updates
    childCount: 1,
    isChildrenComplete: true,
    children: [
      {
        id: "wa-c1",
        parentId: "wa-r1",
        author: "乙",
        authorAvatar: "https://pica.zhimg.com/v2-u2.jpg?sign=2",
        content: "二级回复",
        likes: 9 // likes & CDN host rotated -> fast path hit, 0 R2 PUTs
      }
    ]
  });
  const c2Json = await c2.json();
  assert.equal(c2Json.updated, 0);
  assert.equal(c2Json.r2Puts, 0);
  assert.equal(c2Json.threadUpserts, 0);

  // 3. followed-users ignores followerCount & CDN avatar churn (0 R2 PUTs on unchanged second snapshot)
  const f1 = await callWorker(
    env,
    "/ingest/followed-users",
    authJson("test-secret", {
      users: [
        {
          urlToken: "u-wa",
          userId: "1",
          name: "测试答主",
          avatarUrl: "https://pic1.zhimg.com/v2-av.jpg?s=1",
          headline: "bio",
          answerCount: 10,
          articlesCount: 2,
          followerCount: 1000
        }
      ]
    })
  );
  assert.equal((await f1.json()).totalFollowed, 1);
  const etagAfterF1 = (await env.BUCKET.head("meta/followed_users.json"))?.etag;

  const f2 = await callWorker(
    env,
    "/ingest/followed-users",
    authJson("test-secret", {
      users: [
        {
          urlToken: "u-wa",
          userId: "1",
          name: "测试答主",
          avatarUrl: "https://picx.zhimg.com/v2-av.jpg?s=2",
          headline: "bio",
          answerCount: 10,
          articlesCount: 2,
          followerCount: 1050
        }
      ]
    })
  );
  assert.equal((await f2.json()).totalFollowed, 1);
  const etagAfterF2 = (await env.BUCKET.head("meta/followed_users.json"))?.etag;
  assert.equal(etagAfterF2, etagAfterF1);
});

test("Migration 0010: redundant comment indexes dropped, partial parent index active, and explicit Zhihu status tags preserved", async () => {
  const env = makeEnv();

  // 1. Verify 5 redundant comment indexes were dropped and partial parent index exists
  const indexes = (await env.DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'comments'`
  ).all()).results.map(r => r.name);
  for (const dropped of [
    "idx_comments_content_pk",
    "idx_comments_last_seen",
    "idx_comments_deleted",
    "idx_comments_content_seen",
    "idx_comments_parent"
  ]) {
    assert.ok(!indexes.includes(dropped), `Expected redundant index ${dropped} to be dropped`);
  }
  assert.ok(indexes.includes("idx_comments_parent_nonnull"), "Partial parent index must exist");
  assert.ok(indexes.includes("idx_comments_root_rank"), "Hot root rank index must remain");

  // 2. Content explicit status tags (collapseReason + restricted commentStatus) stored & returned by detail/list
  const cRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "99101",
      sourceUrl: "https://www.zhihu.com/question/99101/answer/99101",
      title: "状态标签实测回答",
      contentHtml: "<p>正文内容</p>",
      commentCount: 2,
      isCollapsed: true,
      collapseReason: "对问题或其他回答的评论",
      commentStatus: "restricted",
      commentStatusText: "只有作者关注的人才可以评论"
    })
  );
  assert.equal(cRes.status, 200);

  // 3. Root + child explicit status tags (isCollapsed, isReviewing, explicit isDeleted in partial mode)
  // Also verify commentStatus: "open" from comment_v5 does NOT clobber "restricted"
  const r1 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99101",
      partial: true,
      commentStatus: "open",
      roots: [
        {
          id: "st-r1",
          author: "评论者A",
          content: "一条被折叠且审核中的评论",
          likes: 5,
          isCollapsed: true,
          isReviewing: true,
          childCount: 1,
          isChildrenComplete: true,
          children: [
            {
              id: "st-c1",
              parentId: "st-r1",
              author: "回复者B",
              content: "显式已删子回复",
              likes: 1,
              isCollapsed: true,
              isDeleted: true
            }
          ]
        },
        {
          id: "st-r2",
          author: "评论者C",
          content: "知乎显式标删根评论",
          likes: 2,
          isDeleted: true,
          childCount: 0,
          isChildrenComplete: true,
          children: []
        }
      ]
    })
  );
  assert.equal(r1.status, 200);

  const detail = await (await callWorker(env, "/api/contents/answer:99101")).json();
  assert.equal(detail.content.is_collapsed, 1);
  assert.equal(detail.content.collapse_reason, "对问题或其他回答的评论");
  assert.equal(detail.content.comment_status, "restricted", "comment_v5 open must not clobber restricted");
  assert.equal(detail.content.comment_status_text, "只有作者关注的人才可以评论");

  const roots = await (await callWorker(env, "/api/contents/answer:99101/root-comments?limit=20")).json();
  const row1 = roots.data.find(r => r.id === "st-r1");
  const row2 = roots.data.find(r => r.id === "st-r2");
  assert.equal(row1.is_collapsed, 1);
  assert.equal(row1.is_reviewing, 1);
  assert.equal(row1.is_deleted, 0);
  assert.equal(row1.preview_replies[0]?.isCollapsed, true);
  assert.equal(row1.preview_replies[0]?.isDeleted, true);
  assert.equal(row2.is_deleted, 1, "Explicit isDeleted=true must mark root deleted even in partial mode");

  // 4. Reporting closed comment section (partial=true, roots=[]) sets comment_status='closed' WITHOUT deleting st-r1
  const closedRes = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99101",
      partial: true,
      commentStatus: "closed",
      commentStatusText: "评论区已关闭",
      roots: []
    })
  );
  assert.equal(closedRes.status, 200);
  const detailClosed = await (await callWorker(env, "/api/contents/answer:99101")).json();
  assert.equal(detailClosed.content.comment_status, "closed");
  assert.equal(detailClosed.content.comment_status_text, "评论区已关闭");

  const rootsAfterClose = await (await callWorker(env, "/api/contents/answer:99101/root-comments?limit=20")).json();
  assert.equal(rootsAfterClose.data.find(r => r.id === "st-r1")?.is_deleted, 0, "Closing comments must preserve archived live roots");
});

test("PR #24 review fixes: upvotes status fields, status text clear, image task retry, cache hash, mirror forward, legacy remote read, and harvest CLI guard", async () => {
  const env = makeEnv();

  // 1) #6 & #12: comment_status change clears stale comment_status_text; /api/upvotes returns status fields
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "content-type": "image/png" }
    });
    const c1 = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99201",
        sourceUrl: "https://www.zhihu.com/question/99201/answer/99201",
        title: "状态测试回答",
        contentHtml: "<p>正文带图 <img src=\"https://picx.zhimg.com/v2-99201abcdef1234567890abcdef12345_r.jpg\" /></p>",
        excerpt: "状态测试",
        isCollapsed: true,
        collapseReason: "折叠测试原因",
        commentStatus: "closed",
        commentStatusText: "评论区已关闭"
      })
    );
    assert.equal(c1.status, 200);
    await flushWaitUntil();

    // Transition closed -> restricted WITHOUT commentStatusText must clear old "评论区已关闭"
    const c2 = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99201",
        sourceUrl: "https://www.zhihu.com/question/99201/answer/99201",
        title: "状态测试回答",
        contentHtml: "<p>正文带图 <img src=\"https://picx.zhimg.com/v2-99201abcdef1234567890abcdef12345_r.jpg\" /></p>",
        excerpt: "状态测试",
        commentStatus: "restricted"
      })
    );
    assert.equal(c2.status, 200);
    await flushWaitUntil();
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
  }
  const detailRes = await (await callWorker(env, "/api/contents/answer:99201")).json();
  assert.equal(detailRes.content.comment_status, "restricted");
  assert.equal(detailRes.content.comment_status_text, null, "Switching commentStatus without new text must clear stale text");

  // Upvote & verify /api/upvotes exposes all 4 status columns (#6)
  const upPost = await callWorker(
    env,
    "/ingest/upvote",
    authJson("test-secret", { contentPk: "answer:99201", upvoteTime: "2026-12-29T10:00:00.000Z" })
  );
  assert.equal(upPost.status, 200);
  const upList = await (await callWorker(env, "/api/upvotes?page=1")).json();
  const upItem = upList.data.find(x => x.pk === "answer:99201");
  assert.ok(upItem, "Upvoted answer should appear in /api/upvotes");
  assert.equal(upItem.is_collapsed, 1);
  assert.equal(upItem.collapse_reason, "折叠测试原因");
  assert.equal(upItem.comment_status, "restricted");
  assert.equal(upItem.comment_status_text, null);

  // 2) #7: Simulate initial image_tasks enqueue failure (no row in image_tasks); unchanged resync must recover it
  env.DB.sqlite.prepare(`DELETE FROM image_tasks WHERE content_pk = 'answer:99201'`).run();
  assert.equal(
    env.DB.sqlite.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE content_pk = 'answer:99201'`).get().n,
    0
  );
  try {
    globalThis.fetch = async () => new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "content-type": "image/png" }
    });
    const c3 = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99201",
        sourceUrl: "https://www.zhihu.com/question/99201/answer/99201",
        title: "状态测试回答",
        contentHtml: "<p>正文带图 <img src=\"https://picx.zhimg.com/v2-99201abcdef1234567890abcdef12345_r.jpg\" /></p>",
        excerpt: "状态测试",
        commentStatus: "restricted"
      })
    );
    assert.equal(c3.status, 200);
    const c3Json = await c3.json();
    assert.equal(c3Json.created, false);
    assert.equal(c3Json.changed, false);
    await flushWaitUntil();
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
  }
  assert.equal(
    env.DB.sqlite.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE content_pk = 'answer:99201'`).get().n,
    1,
    "Unchanged content resync must re-enqueue missing image_tasks"
  );

  // 3) #10: readStoredChildThread cache validator must accept canonical thread_hash (with likes in R2 JSON)
  const rIngest = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99201",
      partial: true,
      roots: [
        {
          id: "cache-root-1",
          author: "根评论者",
          content: "测试缓存校验",
          likes: 10,
          childCount: 1,
          isChildrenComplete: true,
          children: [
            {
              id: "cache-child-1",
              parentId: "cache-root-1",
              author: "楼中楼作者",
              content: "带赞数的子评论",
              likes: 42
            }
          ]
        }
      ]
    })
  );
  assert.equal(rIngest.status, 200);
  const threadRow = env.DB.sqlite
    .prepare(`SELECT thread_hash FROM comment_threads WHERE root_id = 'cache-root-1'`)
    .get();
  assert.ok(threadRow?.thread_hash);

  let r2GetCalls = 0;
  const origGet = env.BUCKET.get.bind(env.BUCKET);
  env.BUCKET.get = async key => {
    r2GetCalls++;
    return origGet(key);
  };
  const read1 = await commentsSharedMod.readStoredChildThread(env.BUCKET, "cache-root-1", {
    threadHash: threadRow.thread_hash
  });
  const read2 = await commentsSharedMod.readStoredChildThread(env.BUCKET, "cache-root-1", {
    threadHash: threadRow.thread_hash
  });
  assert.equal(read1.status, "ok");
  assert.equal(read2.status, "ok");
  assert.equal(r2GetCalls, 1, "Second read with canonical threadHash must hit in-memory cache (1 R2 GET total)");
  env.BUCKET.get = origGet;

  // 4) #8: Status-only comment write (closed + empty roots) and root isCollapsed refresh trigger mirror forward
  const mirrorCalls = [];
  const createMirrorRes = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Mirror Webhook",
      provider: "webhook",
      endpointUrl: "https://mirror.example.com",
      authToken: "mirror-secret",
      enabled: true,
      storageRole: "mirror",
      syncScopes: ["comments"]
    })
  );
  assert.equal(createMirrorRes.status, 200);
  try {
    globalThis.fetch = async (url, init) => {
      mirrorCalls.push({ url: String(url), method: init?.method || "GET" });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    // First closed-status write -> changes comment_status -> must forward
    const st1 = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99201",
        partial: true,
        commentStatus: "closed",
        commentStatusText: "违反社区规范",
        roots: []
      })
    );
    assert.equal(st1.status, 200);
    const st1Json = await st1.json();
    assert.equal(st1Json.statusUpdated, true);
    await flushWaitUntil();
    assert.equal(mirrorCalls.length, 1, "Status-only closed update must trigger mirror forward");

    // Identical repeat -> no status change -> must skip mirror
    const st2 = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99201",
        partial: true,
        commentStatus: "closed",
        commentStatusText: "违反社区规范",
        roots: []
      })
    );
    assert.equal(st2.status, 200);
    const st2Json = await st2.json();
    assert.equal(st2Json.statusUpdated, false);
    await flushWaitUntil();
    assert.equal(mirrorCalls.length, 1, "Repeated identical closed status must skip mirror forward");

    // Lightweight root isCollapsed flag toggle (unchanged hash) -> refreshed=1 -> must forward
    const collapseToggle = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99201",
        partial: true,
        roots: [
          {
            id: "cache-root-1",
            author: "根评论者",
            content: "测试缓存校验",
            likes: 10,
            isCollapsed: true,
            childCount: 1,
            isChildrenComplete: false,
            children: []
          }
        ]
      })
    );
    assert.equal(collapseToggle.status, 200);
    const collapseJson = await collapseToggle.json();
    assert.equal(collapseJson.refreshed, 1);
    await flushWaitUntil();
    assert.equal(mirrorCalls.length, 2, "Root isCollapsed lightweight refresh must trigger mirror forward");

    // P2-1: Omitting commentStatusText on same status ("closed") must preserve existing text & report statusUpdated=false
    const stOmitText = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99201",
        partial: true,
        commentStatus: "closed",
        roots: []
      })
    );
    assert.equal(stOmitText.status, 200);
    const stOmitJson = await stOmitText.json();
    assert.equal(stOmitJson.statusUpdated, false);
    const detailPreserved = await (await callWorker(env, "/api/contents/answer:99201")).json();
    assert.equal(detailPreserved.content.comment_status, "closed");
    assert.equal(detailPreserved.content.comment_status_text, "违反社区规范");
    await flushWaitUntil();
    assert.equal(mirrorCalls.length, 2, "Omitted commentStatusText with unchanged status must not forward");

    // P1-3: !hasChildren branch when childCount grows on is_complete=1 root must downgrade is_complete -> 0
    const growNoChildren = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99201",
        partial: true,
        roots: [
          {
            id: "cache-root-1",
            author: "根评论者",
            content: "测试缓存校验",
            likes: 10,
            isCollapsed: true,
            childCount: 2,
            isChildrenComplete: false,
            children: []
          }
        ]
      })
    );
    assert.equal(growNoChildren.status, 200);
    const downgradedRow = env.DB.sqlite
      .prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'cache-root-1'`)
      .get();
    assert.equal(downgradedRow.child_count, 2);
    assert.equal(downgradedRow.is_complete, 0, "Growing childCount without children must downgrade is_complete to 0");
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
  }

  // 5) #9: Reading legacy remote comment DB missing is_collapsed / is_reviewing falls back cleanly
  const legacyEnv = makeEnv();
  const createLegacyRes = await callWorker(
    legacyEnv,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Legacy Turso",
      provider: "turso",
      endpointUrl: "https://legacy-turso.example.com",
      authToken: "turso-token",
      enabled: true,
      storageRole: "offload",
      syncScopes: ["comments"]
    })
  );
  assert.equal(createLegacyRes.status, 200);
  const remoteSqls = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body || "{}"));
      const sql = String(payload?.requests?.[0]?.stmt?.sql || "");
      remoteSqls.push(sql);
      if (sql.includes("is_collapsed")) {
        return new Response(
          JSON.stringify({
            results: [{ type: "error", error: { message: "SQLite error: no such column: c.is_collapsed" } }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              type: "ok",
              response: {
                type: "execute",
                result: {
                  cols: [
                    { name: "id" },
                    { name: "content_pk" },
                    { name: "author_name" },
                    { name: "content_md" },
                    { name: "likes" },
                    { name: "is_deleted" },
                    { name: "child_count" },
                    { name: "is_complete" }
                  ],
                  rows: [
                    [
                      { type: "text", value: "legacy-r1" },
                      { type: "text", value: "answer:99202" },
                      { type: "text", value: "老库用户" },
                      { type: "text", value: "来自未升级远端库的根评论" },
                      { type: "integer", value: "7" },
                      { type: "integer", value: "0" },
                      { type: "integer", value: "0" },
                      { type: "integer", value: "1" }
                    ]
                  ]
                }
              }
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const page = await dbMod.dbContext.run(legacyEnv.DB, () =>
      commentsReadMod.listRootCommentsPage(legacyEnv.DB, "answer:99202", { limit: 20 }, legacyEnv.BUCKET)
    );
    assert.equal(Boolean(page.degraded), false, "Legacy remote fallback should succeed without degrading");
    assert.equal(page.data.length, 1);
    assert.equal(page.data[0].id, "legacy-r1");
    assert.equal(page.data[0].is_collapsed, 0);
    assert.equal(page.data[0].is_reviewing, 0);
    assert.ok(remoteSqls.some(s => s.includes("is_collapsed")) && remoteSqls.some(s => !s.includes("is_collapsed")));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 6) #13 & P1-6: full-local-harvest.mjs must reject removed repair flags with exact replacement options
  const cliRes = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "full-local-harvest.mjs"), "--repair-images", "--dry-run"],
    { encoding: "utf8", timeout: 10_000 }
  );
  assert.equal(cliRes.status, 2, "Removed --repair-images --dry-run flags must exit with code 2");
  assert.match(cliRes.stderr, /repair-local-images\.mjs --repair-images/, "Hint must include required --repair-images flag");
  assert.match(cliRes.stderr, /--image-scan-only/, "Hint must use actual --image-scan-only flag");

  const cliCommentsRes = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "full-local-harvest.mjs"), "--repair-comments"],
    { encoding: "utf8", timeout: 10_000 }
  );
  assert.equal(cliCommentsRes.status, 2, "Removed --repair-comments flag must exit with code 2");
  assert.match(cliCommentsRes.stderr, /run-comment-repair\.mjs/, "Error message must point user to run-comment-repair.mjs");
});

test("PR #24 audit fixes: weak-payload short-body R2 backfill, permanent 404 image skip, and offloaded child-only mirror forward", async () => {
  const env = makeEnv();
  const origFetch = globalThis.fetch;

  // Register a webhook mirror for contents + comments
  const mirrorCalls = [];
  const regMirror = await callWorker(
    env,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Audit Mirror",
      provider: "webhook",
      endpointUrl: "https://audit-mirror.example.com",
      authToken: "secret-audit-mirror",
      enabled: true,
      storageRole: "mirror",
      syncScopes: ["contents", "comments"]
    })
  );
  assert.equal(regMirror.status, 200);

  try {
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://audit-mirror.example.com")) {
        mirrorCalls.push({ url: urlStr, body: init?.body ? String(init.body) : "" });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (urlStr.includes("dead-404")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    };

    // P1-1: Weak payload creates row with excerpt="短正文" & content_md="" -> full body backfill has same content_hash
    const weakRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99301",
        sourceUrl: "https://www.zhihu.com/question/99301/answer/99301",
        title: "弱载荷短正文",
        contentHtml: "",
        contentMd: "",
        excerpt: "短正文"
      })
    );
    assert.equal(weakRes.status, 200);
    await flushWaitUntil();
    const hashRow = env.DB.sqlite.prepare(`SELECT content_hash, content_md FROM contents WHERE pk = 'answer:99301'`).get();
    assert.equal(hashRow.content_md, "");
    assert.equal(env.BUCKET.store.has(`html/answer:99301/${hashRow.content_hash}`), false);
    const mirrorsAfterWeak = mirrorCalls.length;

    const fullRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99301",
        sourceUrl: "https://www.zhihu.com/question/99301/answer/99301",
        title: "弱载荷短正文",
        contentHtml: "<p>短正文</p>",
        contentMd: "短正文",
        excerpt: "短正文"
      })
    );
    assert.equal(fullRes.status, 200);
    await flushWaitUntil();
    assert.equal(
      env.BUCKET.store.has(`html/answer:99301/${hashRow.content_hash}`),
      true,
      "Full-body backfill of weak-payload short content must write R2 html even when hash equals excerpt hash"
    );
    assert.equal(
      mirrorCalls.length,
      mirrorsAfterWeak + 1,
      "Full-body backfill must trigger mirror forward even when hash did not change"
    );

    // P2-2: HTTP 404 image persists "HTTP 404" in last_error and is NOT revived even after 72h cooldown
    const imgContentRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99302",
        sourceUrl: "https://www.zhihu.com/question/99302/answer/99302",
        title: "404死图测试",
        contentHtml: "<p><img src=\"https://picx.zhimg.com/v2-dead-404-1234567890abcdef_r.jpg\" /></p>",
        excerpt: "死图"
      })
    );
    assert.equal(imgContentRes.status, 200);
    await flushWaitUntil();
    // Run image batches until attempts exhausted (3 attempts total)
    for (let i = 0; i < 4; i++) {
      await callWorker(env, "/ingest/image-batch", authJson("test-secret", { limit: 4 }));
    }
    const deadTask = env.DB.sqlite
      .prepare(`SELECT status, last_error FROM image_tasks WHERE content_pk = 'answer:99302'`)
      .get();
    assert.equal(deadTask.status, "failed");
    assert.match(deadTask.last_error || "", /\b404\b/, "HTTP 404 must be persisted in image_tasks.last_error");

    // Age updated_at past 72h cooldown and resync unchanged content -> must NOT resurrect permanent 404
    env.DB.sqlite
      .prepare(`UPDATE image_tasks SET updated_at = '2020-01-01T00:00:00.000Z' WHERE content_pk = 'answer:99302'`)
      .run();
    const resyncDead = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99302",
        sourceUrl: "https://www.zhihu.com/question/99302/answer/99302",
        title: "404死图测试",
        contentHtml: "<p><img src=\"https://picx.zhimg.com/v2-dead-404-1234567890abcdef_r.jpg\" /></p>",
        excerpt: "死图"
      })
    );
    assert.equal(resyncDead.status, 200);
    await flushWaitUntil();
    const deadAfter = env.DB.sqlite
      .prepare(`SELECT status FROM image_tasks WHERE content_pk = 'answer:99302'`)
      .get();
    assert.equal(deadAfter.status, "failed", "Permanent 404 image task must stay failed even past 72h cooldown");

    // Variant 404 + original URL transient network failure must NOT leak variant "HTTP 404" into last_error
    imagesModTop.resetImageQualityCache();
    try {
      const fetched1 = [];
      globalThis.fetch = async url => {
        const u = String(url);
        fetched1.push(u);
        if (u.includes("_720w.")) return new Response("Not Found", { status: 404 });
        throw new Error("socket timeout");
      };
      const localized = await dbMod.dbContext.run(env.DB, () =>
        imagesModTop.localizeImageDetailed(
          "https://picx.zhimg.com/v2-variant404-origtimeout-abcdef123456_r.jpg",
          env.BUCKET,
          "compressed"
        )
      );
      assert.equal(localized.localPath, null);
      assert.equal(fetched1.length, 2);
      assert.ok(fetched1[0].includes("_720w."), "First candidate must request _720w variant");
      assert.ok(fetched1[1].includes("_r.jpg"), "Second candidate must fall back to original _r.jpg");
      assert.equal(
        localized.lastError,
        "download failed",
        "Original transient failure must overwrite variant HTTP 404 so valid original is not treated as permanent 404"
      );

      // Symmetric #5: Variant transient failure + original 404 must ALSO stay retryable (not permanent 404),
      // while BOTH candidates returning 404 must surface "HTTP 404"
      const fetched2 = [];
      globalThis.fetch = async url => {
        const u = String(url);
        fetched2.push(u);
        if (u.includes("_720w.")) throw new Error("variant transient timeout");
        return new Response("Not Found", { status: 404 });
      };
      const variantTransient = await dbMod.dbContext.run(env.DB, () =>
        imagesModTop.localizeImageDetailed(
          "https://picx.zhimg.com/v2-varianttimeout-orig404-abcdef123456_r.jpg",
          env.BUCKET,
          "compressed"
        )
      );
      assert.equal(variantTransient.localPath, null);
      assert.equal(fetched2.length, 2);
      assert.ok(fetched2[0].includes("_720w.") && fetched2[1].includes("_r.jpg"));
      assert.equal(
        variantTransient.lastError,
        "download failed",
        "Original 404 must not mask variant transient failure into a permanent 404"
      );

      const fetched3 = [];
      globalThis.fetch = async url => {
        fetched3.push(String(url));
        return new Response("Not Found", { status: 404 });
      };
      const all404 = await dbMod.dbContext.run(env.DB, () =>
        imagesModTop.localizeImageDetailed(
          "https://picx.zhimg.com/v2-both404-abcdef123456_r.jpg",
          env.BUCKET,
          "compressed"
        )
      );
      assert.equal(all404.localPath, null);
      assert.equal(fetched3.length, 2);
      assert.ok(fetched3[0].includes("_720w.") && fetched3[1].includes("_r.jpg"));
      assert.equal(all404.lastError, "HTTP 404", "All candidates returning 404 must surface permanent HTTP 404");
    } finally {
      imagesModTop.resetImageQualityCache();
    }

    // #3: Status metadata change (open -> restricted) with unchanged body must trigger mirror forward,
    // while pure counter update (voteupCount only) must still skip mirror forward
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://audit-mirror.example.com")) {
        mirrorCalls.push({ url: urlStr, body: init?.body ? String(init.body) : "" });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    };
    const mirrorsBeforeStatus = mirrorCalls.length;
    const statusRestrictRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99301",
        sourceUrl: "https://www.zhihu.com/question/99301/answer/99301",
        title: "弱载荷短正文",
        contentHtml: "<p>短正文</p>",
        contentMd: "短正文",
        excerpt: "短正文",
        commentStatus: "restricted",
        commentStatusText: "作者已设置评论筛选"
      })
    );
    assert.equal(statusRestrictRes.status, 200);
    const statusRestrictJson = await statusRestrictRes.json();
    assert.equal(statusRestrictJson.changed, false);
    assert.equal(statusRestrictJson.statusMetadataChanged, true);
    await flushWaitUntil();
    assert.equal(
      mirrorCalls.length,
      mirrorsBeforeStatus + 1,
      "Status metadata change (open -> restricted) with full body must forward to mirror"
    );

    const counterOnlyRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99301",
        sourceUrl: "https://www.zhihu.com/question/99301/answer/99301",
        title: "弱载荷短正文",
        contentHtml: "<p>短正文</p>",
        contentMd: "短正文",
        excerpt: "短正文",
        voteupCount: 120,
        commentStatus: "restricted",
        commentStatusText: "作者已设置评论筛选"
      })
    );
    assert.equal(counterOnlyRes.status, 200);
    const counterOnlyJson = await counterOnlyRes.json();
    assert.equal(counterOnlyJson.profileMetadataChanged, false);
    assert.equal(counterOnlyJson.statusMetadataChanged, false);
    await flushWaitUntil();
    assert.equal(
      mirrorCalls.length,
      mirrorsBeforeStatus + 1,
      "Pure counter update with unchanged body & status must skip mirror forward"
    );

    // Non-counter profile metadata update (author rename, or headline + counter change) with full body MUST forward to mirror
    const authorRenameRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99301",
        sourceUrl: "https://www.zhihu.com/question/99301/answer/99301",
        title: "弱载荷短正文",
        author: { name: "改名后的作者", urlToken: "renamed-author" },
        contentHtml: "<p>短正文</p>",
        contentMd: "短正文",
        excerpt: "短正文",
        voteupCount: 120,
        commentStatus: "restricted",
        commentStatusText: "作者已设置评论筛选"
      })
    );
    assert.equal(authorRenameRes.status, 200);
    const authorRenameJson = await authorRenameRes.json();
    assert.equal(authorRenameJson.changed, false);
    assert.equal(authorRenameJson.profileMetadataChanged, true);
    assert.equal(authorRenameJson.statusMetadataChanged, false);
    await flushWaitUntil();
    assert.equal(
      mirrorCalls.length,
      mirrorsBeforeStatus + 2,
      "Author rename with unchanged body must still forward to mirror"
    );

    const headlineAndCounterRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "99301",
        sourceUrl: "https://www.zhihu.com/question/99301/answer/99301",
        title: "弱载荷短正文",
        author: { name: "改名后的作者", urlToken: "renamed-author", headline: "新简介" },
        contentHtml: "<p>短正文</p>",
        contentMd: "短正文",
        excerpt: "短正文",
        voteupCount: 250,
        commentStatus: "restricted",
        commentStatusText: "作者已设置评论筛选"
      })
    );
    assert.equal(headlineAndCounterRes.status, 200);
    const headlineAndCounterJson = await headlineAndCounterRes.json();
    assert.equal(headlineAndCounterJson.changed, false);
    assert.equal(headlineAndCounterJson.profileMetadataChanged, true);
    await flushWaitUntil();
    assert.equal(
      mirrorCalls.length,
      mirrorsBeforeStatus + 3,
      "Profile metadata update combined with counter update must forward to mirror"
    );

    // Pure-image content (empty content_md) repeated resync must NOT re-trigger mirror forward when R2 already has body
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://audit-mirror.example.com")) {
        mirrorCalls.push({ url: urlStr, body: init?.body ? String(init.body) : "" });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    };
    const pureImgPayload = {
      sourceType: "pin",
      sourceId: "99304",
      sourceUrl: "https://www.zhihu.com/pin/99304",
      title: "",
      contentHtml: "<p><img src=\"https://picx.zhimg.com/v2-pureimg-99304abcdef123456_r.jpg\" /></p>",
      contentMd: "",
      excerpt: ""
    };
    const pi1 = await callWorker(env, "/ingest/content", authJson("test-secret", pureImgPayload));
    assert.equal(pi1.status, 200);
    await flushWaitUntil();
    const mirrorsAfterPi1 = mirrorCalls.length;
    const pi2 = await callWorker(env, "/ingest/content", authJson("test-secret", pureImgPayload));
    assert.equal(pi2.status, 200);
    await flushWaitUntil();
    assert.equal(
      mirrorCalls.length,
      mirrorsAfterPi1,
      "Pure-image content resync with already-stored R2 body must skip redundant mirror forward"
    );
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
  }

  // P1-2: Offloaded child-only write (root unchanged, child updated) sets offloadedCounts.blobUpserts & triggers mirror
  const offEnv = makeEnv();
  const offMirrors = [];
  const remoteDb = new Database(":memory:");
  await callWorker(
    offEnv,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "99303",
      sourceUrl: "https://www.zhihu.com/question/99303/answer/99303",
      title: "分流镜像测试",
      contentHtml: "<p>正文</p>",
      excerpt: "正文"
    })
  );
  await callWorker(
    offEnv,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Offload Turso",
      provider: "turso",
      endpointUrl: "https://offload-audit.example.com",
      authToken: "turso-secret",
      enabled: true,
      storageRole: "offload",
      syncScopes: ["comments"]
    })
  );
  await callWorker(
    offEnv,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Offload Mirror",
      provider: "webhook",
      endpointUrl: "https://offload-mirror.example.com",
      authToken: "mirror-secret",
      enabled: true,
      storageRole: "mirror",
      syncScopes: ["comments"]
    })
  );
  try {
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://offload-mirror.example.com")) {
        offMirrors.push(urlStr);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const payload = JSON.parse(String(init?.body || "{}"));
      const results = (payload.requests || []).map(req => {
        if (req.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = req.stmt.sql;
        const args = (req.stmt.args || []).map(a =>
          a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value
        );
        const stmt = remoteDb.prepare(sql);
        if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
          const rows = stmt.all(...args);
          const cols = rows.length > 0 ? Object.keys(rows[0]).map(name => ({ name })) : [];
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols,
                rows: rows.map(r =>
                  cols.map(c => {
                    const v = r[c.name];
                    if (v === null || v === undefined) return { type: "null" };
                    if (typeof v === "number") return { type: "integer", value: String(v) };
                    return { type: "text", value: String(v) };
                  })
                )
              }
            }
          };
        }
        const info = stmt.run(...args);
        return {
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: info.changes }
          }
        };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    // First write: root + 1 child (incomplete)
    const o1 = await callWorker(
      offEnv,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99303",
        partial: true,
        roots: [
          {
            id: "off-r1",
            author: "用户A",
            content: "根评论",
            likes: 10,
            childCount: 1,
            isChildrenComplete: false,
            children: [
              { id: "off-c1", parentId: "off-r1", author: "用户B", content: "初始回复", likes: 1 }
            ]
          }
        ]
      })
    );
    assert.equal(o1.status, 200);
    await flushWaitUntil();
    assert.equal(offMirrors.length, 1);

    // Second write: identical root, child edited & thread completed -> root counts 0, blobUpserts=1 -> MUST forward!
    const o2 = await callWorker(
      offEnv,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99303",
        partial: true,
        roots: [
          {
            id: "off-r1",
            author: "用户A",
            content: "根评论",
            likes: 10,
            childCount: 1,
            isChildrenComplete: true,
            children: [
              { id: "off-c1", parentId: "off-r1", author: "用户B", content: "修改后的回复", likes: 1 }
            ]
          }
        ]
      })
    );
    assert.equal(o2.status, 200);
    const o2Json = await o2.json();
    assert.equal(o2Json.offloadedCounts.added, 0);
    assert.equal(o2Json.offloadedCounts.updated, 0);
    assert.equal(o2Json.offloadedCounts.blobUpserts, 1);
    assert.equal(o2Json.offloadedCounts.threadUpserts, 1);
    await flushWaitUntil();
    assert.equal(offMirrors.length, 2, "Offloaded child-only write must trigger mirror forward");

    // Third write: identical canonical child (only likes changed 1 -> 50) -> 0 writes, must skip mirror!
    const o3 = await callWorker(
      offEnv,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99303",
        partial: true,
        roots: [
          {
            id: "off-r1",
            author: "用户A",
            content: "根评论",
            likes: 10,
            childCount: 1,
            isChildrenComplete: true,
            children: [
              { id: "off-c1", parentId: "off-r1", author: "用户B", content: "修改后的回复", likes: 50 }
            ]
          }
        ]
      })
    );
    assert.equal(o3.status, 200);
    const o3Json = await o3.json();
    assert.equal(o3Json.offloadedCounts.blobUpserts, 0);
    assert.equal(o3Json.offloadedCounts.threadUpserts, 0);
    await flushWaitUntil();
    assert.equal(offMirrors.length, 2, "Canonical zero-write offload repeat must skip mirror forward");
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
    remoteDb.close();
  }
});

test("PR24 final audit: explicit isDeleted tombstones preserve archived root & child comments on main and offload without spurious updates", async () => {
  // Part A: Main D1 + R2
  const env = makeEnv();
  const cRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "99401",
      sourceUrl: "https://www.zhihu.com/question/99401/answer/99401",
      title: "评论墓碑防删保护测试",
      contentHtml: "<p>正文</p>",
      contentMd: "正文",
      excerpt: "正文",
      commentCount: 2
    })
  );
  assert.equal(cRes.status, 200);

  // 1. Archive live root + live child
  const liveRes = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: false,
      allRootIds: ["tomb-r1"],
      roots: [
        {
          id: "tomb-r1",
          author: "张三",
          authorAvatar: "https://picx.zhimg.com/v2-avatar-zhangsan_l.jpg",
          content: "重要原根评论内容",
          likes: 88,
          childCount: 1,
          isChildrenComplete: true,
          children: [
            {
              id: "tomb-c1",
              parentId: "tomb-r1",
              author: "李四",
              authorAvatar: "https://picx.zhimg.com/v2-avatar-lisi_l.jpg",
              content: "关键原楼中楼内容",
              likes: 12
            }
          ]
        }
      ]
    })
  );
  assert.equal(liveRes.status, 200);

  // 2. Receive Zhihu is_delete=true tombstone with anonymized/placeholder fields
  const tombRes1 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "tomb-r1",
          author: "匿名",
          content: "该评论已删除",
          likes: 0,
          isDeleted: true,
          childCount: 1,
          isChildrenComplete: true,
          children: [
            {
              id: "tomb-c1",
              parentId: "tomb-r1",
              author: "匿名",
              content: "该评论已删除",
              likes: 0,
              isDeleted: true
            }
          ]
        }
      ]
    })
  );
  assert.equal(tombRes1.status, 200);
  const tombJson1 = await tombRes1.json();
  assert.equal(tombJson1.deleted, 1);
  assert.equal(tombJson1.updated, 0);

  const rootAfter1 = env.DB.sqlite
    .prepare(`SELECT author_name, content_md, likes, is_deleted FROM comments WHERE id = 'tomb-r1'`)
    .get();
  assert.equal(rootAfter1.author_name, "张三", "Tombstone must NOT overwrite archived root author");
  assert.equal(rootAfter1.content_md, "重要原根评论内容", "Tombstone must NOT overwrite archived root content");
  assert.equal(rootAfter1.likes, 88, "Tombstone must NOT overwrite archived root likes");
  assert.equal(rootAfter1.is_deleted, 1);

  const childObj = await env.BUCKET.get("childcomments/tomb-r1.json");
  assert.ok(childObj);
  const childPayload = JSON.parse(await childObj.text());
  assert.equal(childPayload.children.length, 1);
  assert.equal(childPayload.children[0].author, "李四", "Tombstone must NOT overwrite archived child author");
  assert.equal(childPayload.children[0].content, "关键原楼中楼内容", "Tombstone must NOT overwrite archived child content");
  assert.equal(childPayload.children[0].likes, 12, "Tombstone must NOT overwrite archived child likes");
  assert.equal(childPayload.children[0].isDeleted, true);

  const eventsAfter1 = env.DB.sqlite
    .prepare(`SELECT event_type FROM change_events WHERE entity_pk = 'tomb-r1' ORDER BY id ASC`)
    .all()
    .map(r => r.event_type);
  assert.deepEqual(eventsAfter1, ["comment.deleted"]);

  // 3. Repeat same tombstone submission -> must NOT emit spurious comment.updated or increment updated/deleted
  const tombRes2 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "tomb-r1",
          author: "匿名",
          content: "该评论已删除",
          likes: 0,
          isDeleted: true,
          childCount: 1,
          isChildrenComplete: true,
          children: [
            {
              id: "tomb-c1",
              parentId: "tomb-r1",
              author: "匿名",
              content: "该评论已删除",
              likes: 0,
              isDeleted: true
            }
          ]
        }
      ]
    })
  );
  assert.equal(tombRes2.status, 200);
  const tombJson2 = await tombRes2.json();
  assert.equal(tombJson2.deleted, 0);
  assert.equal(tombJson2.updated, 0);
  const eventsAfter2 = env.DB.sqlite
    .prepare(`SELECT event_type FROM change_events WHERE entity_pk = 'tomb-r1' ORDER BY id ASC`)
    .all()
    .map(r => r.event_type);
  assert.deepEqual(eventsAfter2, ["comment.deleted"], "Repeated tombstone must not emit spurious comment.updated");

  // P1-4: grewWithoutChildren must compare against prior live comments.child_count (not only high-water comment_threads.child_count)
  // 5 archived -> 3 deleted (live=2, thread=5, complete=1) -> 1 new reply (live=3) with transient child-fetch failure (children=[])
  const g1 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "grew-r1",
          author: "甲",
          content: "先删后涨评根",
          likes: 10,
          childCount: 5,
          isChildrenComplete: true,
          children: [1, 2, 3, 4, 5].map(n => ({
            id: `grew-c${n}`,
            parentId: "grew-r1",
            author: `用户${n}`,
            content: `回复${n}`,
            likes: 1
          }))
        }
      ]
    })
  );
  assert.equal(g1.status, 200);

  const g2 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "grew-r1",
          author: "甲",
          content: "先删后涨评根",
          likes: 10,
          childCount: 2,
          isChildrenComplete: true,
          children: [1, 2].map(n => ({
            id: `grew-c${n}`,
            parentId: "grew-r1",
            author: `用户${n}`,
            content: `回复${n}`,
            likes: 1
          }))
        }
      ]
    })
  );
  assert.equal(g2.status, 200);
  const g2Row = env.DB.sqlite.prepare(`SELECT child_count FROM comments WHERE id = 'grew-r1'`).get();
  const g2Thread = env.DB.sqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'grew-r1'`).get();
  assert.equal(g2Row.child_count, 2);
  assert.equal(g2Thread.child_count, 5);
  assert.equal(g2Thread.is_complete, 1);

  const g3 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "grew-r1",
          author: "甲",
          content: "先删后涨评根",
          likes: 10,
          childCount: 3,
          isChildrenComplete: false,
          children: []
        }
      ]
    })
  );
  assert.equal(g3.status, 200);
  const g3Thread = env.DB.sqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'grew-r1'`).get();
  assert.equal(g3Thread.child_count, 5, "Archived thread child_count must stay monotonic");
  assert.equal(g3Thread.is_complete, 0, "Growth above prior live child_count without children must downgrade is_complete 1->0");

  // Round-5 P2-1: Frozen closed thread (is_complete=2) that later reopens and grows childCount during hot/partial sync must unfreeze to is_complete=0
  const fr1 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "frozen-r1",
          author: "乙",
          content: "闭评后重开根",
          likes: 5,
          childCount: 3,
          isChildrenComplete: false,
          isChildrenClosed: true,
          children: []
        }
      ]
    })
  );
  assert.equal(fr1.status, 200);
  assert.equal(
    env.DB.sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'frozen-r1'`).get().is_complete,
    2
  );
  const fr2 = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:99401",
      partial: true,
      roots: [
        {
          id: "frozen-r1",
          author: "乙",
          content: "闭评后重开根",
          likes: 5,
          childCount: 4,
          isChildrenComplete: false,
          children: [{ id: "frozen-c1", parentId: "frozen-r1", author: "丙", content: "热评内联1", likes: 1 }]
        }
      ]
    })
  );
  assert.equal(fr2.status, 200);
  assert.equal(
    env.DB.sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'frozen-r1'`).get().is_complete,
    0,
    "Reopened frozen root whose childCount grew during partial sync must unfreeze to is_complete=0"
  );

  // Part B: Offloaded Turso root & child tombstone preservation
  const offEnv = makeEnv();
  const remoteDb = new Database(":memory:");
  const offContent = await callWorker(
    offEnv,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "99402",
      sourceUrl: "https://www.zhihu.com/question/99402/answer/99402",
      title: "外库评论墓碑防删保护测试",
      contentHtml: "<p>正文</p>",
      contentMd: "正文",
      excerpt: "正文",
      commentCount: 2
    })
  );
  assert.equal(offContent.status, 200);
  const regOffload = await callWorker(
    offEnv,
    "/api/auth/external-targets",
    authJson("test-secret", {
      name: "Tombstone Offload Turso",
      provider: "turso",
      endpointUrl: "https://tombstone-offload.turso.io",
      authToken: "tomb-token",
      syncScopes: ["comments"],
      storageRole: "offload",
      enabled: true
    })
  );
  assert.equal(regOffload.status, 200);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body || "{}"));
      const results = (payload.requests || []).map(req => {
        if (req.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = req.stmt.sql;
        const args = (req.stmt.args || []).map(a =>
          a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value
        );
        const stmt = remoteDb.prepare(sql);
        if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
          const rows = stmt.all(...args);
          const cols = rows.length > 0 ? Object.keys(rows[0]).map(name => ({ name })) : [];
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols,
                rows: rows.map(r =>
                  cols.map(c => {
                    const v = r[c.name];
                    if (v === null || v === undefined) return { type: "null" };
                    if (typeof v === "number") return { type: "integer", value: String(v) };
                    return { type: "text", value: String(v) };
                  })
                )
              }
            }
          };
        }
        const info = stmt.run(...args);
        return {
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: info.changes }
          }
        };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    // Seed a pre-offload stale live copy of off-tomb-r1 in main D1 to verify offload explicit tombstone converges main D1 too
    offEnv.DB.sqlite
      .prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
         VALUES ('off-tomb-r1', 'answer:99402', NULL, '主库老作者', '主库原评论', 66, 'h-main', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0)`
      )
      .run();

    const offLive = await callWorker(
      offEnv,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99402",
        partial: true,
        roots: [
          {
            id: "off-tomb-r1",
            author: "王五",
            content: "外库原根评论",
            likes: 66,
            childCount: 1,
            isChildrenComplete: true,
            children: [
              { id: "off-tomb-c1", parentId: "off-tomb-r1", author: "赵六", content: "外库原楼中楼", likes: 9 }
            ]
          }
        ]
      })
    );
    assert.equal(offLive.status, 200);

    const offTomb = await callWorker(
      offEnv,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:99402",
        partial: true,
        roots: [
          {
            id: "off-tomb-r1",
            author: "匿名",
            content: "该评论已删除",
            likes: 0,
            isDeleted: true,
            childCount: 1,
            isChildrenComplete: true,
            children: [
              { id: "off-tomb-c1", parentId: "off-tomb-r1", author: "匿名", content: "该评论已删除", likes: 0, isDeleted: true }
            ]
          }
        ]
      })
    );
    assert.equal(offTomb.status, 200);
    const offTombJson = await offTomb.json();
    assert.equal(offTombJson.offloadedCounts.deleted, 1);
    assert.equal(offTombJson.offloadedCounts.updated, 0);

    const remoteRoot = remoteDb
      .prepare(`SELECT author_name, content_md, likes, is_deleted FROM comments WHERE id = 'off-tomb-r1'`)
      .get();
    assert.equal(remoteRoot.author_name, "王五");
    assert.equal(remoteRoot.content_md, "外库原根评论");
    assert.equal(remoteRoot.likes, 66);
    assert.equal(remoteRoot.is_deleted, 1);

    const remoteBlob = remoteDb
      .prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'off-tomb-r1'`)
      .get();
    const remoteChildren = JSON.parse(remoteBlob.payload_json).children;
    assert.equal(remoteChildren[0].author, "赵六");
    assert.equal(remoteChildren[0].content, "外库原楼中楼");
    assert.equal(remoteChildren[0].likes, 9);
    assert.equal(remoteChildren[0].isDeleted, true);

    // P1-2: Pre-offload stale live copy in main D1 must also be soft-deleted without overwriting archived fields,
    // and live_only=1 must not leak it back to incremental crawlers
    const mainStaleAfter = offEnv.DB.sqlite
      .prepare(`SELECT author_name, content_md, is_deleted FROM comments WHERE id = 'off-tomb-r1'`)
      .get();
    assert.equal(mainStaleAfter.author_name, "主库老作者");
    assert.equal(mainStaleAfter.content_md, "主库原评论");
    assert.equal(mainStaleAfter.is_deleted, 1, "Offload explicit tombstone must soft-delete stale live copy in main D1");

    const liveProbeRes = await callWorker(offEnv, "/api/contents/answer:99402/root-comments?limit=50&live_only=1", {
      headers: { authorization: "Bearer test-secret" }
    });
    assert.equal(liveProbeRes.status, 200);
    const liveProbeJson = await liveProbeRes.json();
    assert.equal(
      (liveProbeJson.data || []).some(r => r.id === "off-tomb-r1"),
      false,
      "Soft-deleted tombstone must not leak via live_only=1"
    );

    // Round-5 P2-2: Even if an inactive DB (main D1 here) still has a stale is_deleted=0 row while active offload DB has a newer tombstone,
    // live_only=1 must suppress the stale inactive live copy via active-source tombstone check
    offEnv.DB.sqlite
      .prepare(`UPDATE comments SET is_deleted = 0, deleted_at = NULL, last_seen_at = '2026-01-01T00:00:00.000Z' WHERE id = 'off-tomb-r1'`)
      .run();
    const liveProbeSuppressed = await callWorker(offEnv, "/api/contents/answer:99402/root-comments?limit=50&live_only=1", {
      headers: { authorization: "Bearer test-secret" }
    });
    assert.equal(liveProbeSuppressed.status, 200);
    const liveProbeSuppressedJson = await liveProbeSuppressed.json();
    assert.equal(
      (liveProbeSuppressedJson.data || []).some(r => r.id === "off-tomb-r1"),
      false,
      "Active-source tombstone must suppress stale inactive live row on live_only=1"
    );
  } finally {
    await flushWaitUntil();
    globalThis.fetch = origFetch;
    remoteDb.close();
  }
});

test("External storage archive role (read-only) & ordered multi-target write rollover", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();

  // 1. Seed 3 external targets for contents:
  //    - Target 1: archive (read-only, holds historical HTML, must NEVER receive writes)
  //    - Target 2: offload (simulated quota-full 500 error on write -> must roll over to Target 3)
  //    - Target 3: offload (healthy active target -> receives new write)
  const saveTarget = body =>
    callWorker(env, "/api/auth/external-targets", authJson("test-secret", body));

  assert.equal((await saveTarget({
    name: "Shard #1 Archived",
    provider: "turso",
    endpointUrl: "https://shard1-archive.turso.io",
    authToken: "tok-1",
    storageRole: "archive",
    syncScopes: ["contents", "comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Shard #2 Full",
    provider: "turso",
    endpointUrl: "https://shard2-full.turso.io",
    authToken: "tok-2",
    storageRole: "offload",
    syncScopes: ["contents"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Shard #3 Active",
    provider: "turso",
    endpointUrl: "https://shard3-active.turso.io",
    authToken: "tok-3",
    storageRole: "offload",
    syncScopes: ["contents"]
  })).status, 200);

  // Also add an archived B2 image bucket holding a historical image
  assert.equal((await saveTarget({
    name: "B2 Archived Images",
    provider: "backblaze_b2",
    endpointUrl: "https://s3.us-west-004.backblazeb2.com",
    databaseId: "zhihu-old-b2",
    accessKeyId: "004keyold",
    authToken: "secret-old",
    storageRole: "archive",
    syncScopes: ["images"]
  })).status, 200);

  const shard1Writes = [];
  const shard3Blobs = new Map();
  const archivedImgKey = `${"b".repeat(64)}.png`;
  const archivedPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 8, 9]);
  let b2PutCalled = false;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method || "GET").toUpperCase();
    if (url.startsWith("https://shard1-archive.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt.sql;
        if (/^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i.test(sql)) {
          shard1Writes.push(sql);
        }
        if (/SELECT content_html FROM content_blob_versions/i.test(sql)) {
          const pk = r.stmt.args?.[0]?.value;
          const hit = pk === "answer:77001" ? "<p>From Archived Shard #1</p>" : null;
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "content_html" }],
                rows: hit ? [[{ type: "text", value: hit }]] : []
              }
            }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } };
      });
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("https://shard2-full.turso.io/v2/pipeline")) {
      return new Response("database quota exceeded", { status: 500 });
    }
    if (url.startsWith("https://shard3-active.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt.sql;
        const args = (r.stmt.args || []).map(a => a.value ?? null);
        if (/INSERT OR REPLACE INTO content_blob_versions/i.test(sql)) {
          shard3Blobs.set(`${args[0]}|${args[1]}`, args[2]);
          return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: 1 } } };
        }
        if (/SELECT content_html FROM content_blob_versions/i.test(sql)) {
          const hit = shard3Blobs.get(`${args[0]}|${args[1]}`);
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "content_html" }],
                rows: hit ? [[{ type: "text", value: hit }]] : []
              }
            }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } };
      });
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/zhihu-old-b2/")) {
      if (method === "PUT") {
        b2PutCalled = true;
        return new Response(null, { status: 200 });
      }
      if (method === "GET" && url.endsWith(`/images/${archivedImgKey}`)) {
        return new Response(archivedPng, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response("Not Found", { status: 404 });
    }
    return origFetch(input, init);
  };

  try {
    // Write new content: skips Shard #1 (archive), fails on Shard #2, rolls over cleanly to Shard #3
    const ingestRes = await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "77002",
        title: "顺延切库测试",
        sourceUrl: "https://www.zhihu.com/question/77000/answer/77002",
        contentHtml: "<p>Rolled over to Shard #3</p>"
      })
    );
    assert.equal(ingestRes.status, 200);
    const ingestBody = await ingestRes.json();
    assert.equal(ingestBody.offloadedTo, "Shard #3 Active");
    assert.equal(shard1Writes.length, 0, "Archived target must never receive writes");

    // Seed metadata row for historical content stored in Archived Shard #1 -> transparent readback works
    await env.DB.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
       VALUES ('answer:77001', 'answer', '77001', '归档旧回答', 'https://www.zhihu.com/question/77000/answer/77001', '', 'hash-old', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run();
    const oldDetail = await (await callWorker(env, "/api/contents/answer%3A77001")).json();
    assert.equal(oldDetail.content.content_html, "<p>From Archived Shard #1</p>");

    const newDetail = await (await callWorker(env, "/api/contents/answer%3A77002")).json();
    assert.equal(newDetail.content.content_html, "<p>Rolled over to Shard #3</p>");

    // Archived B2 image bucket remains readable via /api/images/* without receiving writes
    const imgRes = await callWorker(env, `/api/images/${archivedImgKey}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    assert.equal(b2PutCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Federated uploader helper: comment shard planning, export integrity, and S3 SigV4 signing", async () => {
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);
  const env = makeEnv();
  const db = env.DB.sqlite;

  for (let i = 1; i <= 3; i++) {
    db.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_hash, first_seen_at, last_seen_at)
       VALUES (?, 'answer', ?, ?, ?, 'h', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run(`answer:${i}`, String(i), `T${i}`, `https://www.zhihu.com/question/1/answer/${i}`);
    for (let j = 1; j <= 4; j++) {
      const cid = `c-${i}-${j}`;
      db.prepare(
        `INSERT INTO comments (id, content_pk, content_md, comment_hash, first_seen_at, last_seen_at, is_collapsed, is_reviewing)
         VALUES (?, ?, ?, 'ch', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, 0)`
      ).run(cid, `answer:${i}`, `正文评论内容-${i}-${j}-`.repeat(10), j === 1 ? 1 : 0);
      db.prepare(
        `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
         VALUES (?, ?, ?, 1, 1, '2026-01-01T00:00:00Z')`
      ).run(cid, `answer:${i}`, `childcomments/${cid}.json`);
    }
  }

  const plans = fedMod.planCommentShards(db, { maxShardMb: 20 });
  assert.equal(plans.length, 1);
  assert.equal(plans[0].commentRows, 12);
  assert.equal(plans[0].threadRows, 12);

  const shardOutDir = path.join(tempDir, "test-shards");
  const exported = fedMod.exportCommentShards({
    d1: db,
    shardRootDir: shardOutDir,
    shardPlans: plans,
    chunkRows: 5,
    chunkBytes: 1024 * 1024,
    maxStatementBytes: 90 * 1024,
    maxSingleRowHardBytes: 98 * 1024,
    sqlLiteral: v => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`),
    quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
    tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
    atomicWrite: (f, c) => writeFileSync(f, c, "utf8")
  });
  assert.equal(exported.shards.length, 1);
  assert.ok(exported.shards[0].chunks.length >= 2);

  // Execute exported schema + chunks into a clean standalone SQLite DB
  const replay = new Database(":memory:");
  replay.exec(readFileSync(exported.shards[0].schemaFile, "utf8"));
  for (const ch of exported.shards[0].chunks) {
    replay.exec(readFileSync(ch.file, "utf8"));
  }
  assert.equal(replay.prepare(`SELECT COUNT(*) AS n FROM comments`).get().n, 12);
  assert.equal(replay.prepare(`SELECT COUNT(*) AS n FROM comments WHERE is_collapsed = 1`).get().n, 3);
  assert.equal(replay.prepare(`SELECT COUNT(*) AS n FROM comment_threads`).get().n, 12);
  replay.close();

  // Verify S3 region inference & EXACT byte-for-byte SigV4 signature parity with Worker s3-client.ts
  assert.equal(fedMod.resolveS3RegionNode("https://s3.us-west-004.backblazeb2.com"), "us-west-004");
  assert.equal(fedMod.resolveS3RegionNode("https://acc123.r2.cloudflarestorage.com"), "auto");
  assert.equal(fedMod.resolveS3RegionNode("https://fly.storage.tigris.dev"), "auto");
  const testDate = new Date("2026-12-29T00:00:00Z");
  const s3Url = fedMod.buildS3ObjectUrlNode("https://s3.us-west-004.backblazeb2.com", "my-bucket", "images/测试 1(a).png") + "?partNumber=1&uploadId=u-9";
  const signedNode = fedMod.signS3RequestNode({
    method: "PUT",
    url: s3Url,
    accessKeyId: "key123",
    secretAccessKey: "sec456",
    region: "us-west-004",
    headers: { "Content-Type": "image/png", "X-Amz-Meta-Note": "ok" },
    now: testDate
  });
  const signedWorker = await authMod.signS3Request({
    method: "PUT",
    url: s3Url,
    accessKeyId: "key123",
    secretAccessKey: "sec456",
    region: "us-west-004",
    headers: { "Content-Type": "image/png", "X-Amz-Meta-Note": "ok" },
    now: testDate
  });
  assert.equal(signedNode.authorization || signedNode.Authorization, signedWorker.get("Authorization"), "Node SigV4 must match Worker s3-client byte-for-byte");
  assert.equal(signedNode["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");

  // Verify secret redaction, per-target S3 done log scoping, and Turso blob encoding + target mismatch guard
  assert.equal(fedMod.redactSecrets("err tok-secret-999 and ak-1234", ["tok-secret-999", "ak-1234"]), "err *** and ***");
  assert.notEqual(
    fedMod.resolveS3DoneLogPath(tempDir, "https://s3.us-west-004.backblazeb2.com", "bucket-a"),
    fedMod.resolveS3DoneLogPath(tempDir, "https://s3.us-west-004.backblazeb2.com", "bucket-b")
  );
  assert.deepEqual(fedMod.toTursoArg(Buffer.from([1, 2, 3])), { type: "blob", base64: "AQID" });

  // Verify Turso targetKey mismatch fails fast (never silently skips a new target DB)
  const badProgressPath = path.join(tempDir, "turso-mismatch.json");
  writeFileSync(badProgressPath, JSON.stringify({ targetKey: "https://old-db.turso.io", schemaDone: true, commentsLastRowid: 999 }), "utf8");
  await assert.rejects(
    () =>
      fedMod.uploadCommentsToTurso({
        d1: db,
        r2: null,
        r2BlobDir: tempDir,
        tursoUrl: "libsql://new-db.turso.io",
        authToken: "secret-tok",
        progressPath: badProgressPath,
        atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
        withRetry: fn => fn(),
        fmtInt: n => String(n),
        tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
        quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
        isInterrupted: () => false
      }),
    /目标库不匹配/
  );
});

test("PR #25 fixes: shared-budget HTML read (#2), forceRewriteBody delete fallback (#3), and readable sort + latest child blob (#9)", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();

  // Register two active Turso targets (broken #1 + healthy #2) plus two archive targets to verify sort order & failover
  const saveTarget = body =>
    callWorker(env, "/api/auth/external-targets", authJson("test-secret", body));

  assert.equal((await saveTarget({
    name: "Active-1-Broken",
    provider: "turso",
    endpointUrl: "https://active1.turso.io",
    authToken: "tok-a1",
    storageRole: "offload",
    syncScopes: ["contents", "comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Active-2-Healthy",
    provider: "turso",
    endpointUrl: "https://active2.turso.io",
    authToken: "tok-a2",
    storageRole: "offload",
    syncScopes: ["contents", "comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Archive-Old",
    provider: "turso",
    endpointUrl: "https://arch-old.turso.io",
    authToken: "tok-o",
    storageRole: "archive",
    syncScopes: ["contents", "comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Archive-New",
    provider: "turso",
    endpointUrl: "https://arch-new.turso.io",
    authToken: "tok-n",
    storageRole: "archive",
    syncScopes: ["contents", "comments"]
  })).status, 200);

  // #9: active targets stay in forward add order [Active-1, Active-2]; archives reverse [Archive-New, Archive-Old]
  const sortedNames = (await authMod.listReadableCommentOffloadTargets(env.BUCKET)).map(t => t.name);
  assert.deepEqual(sortedNames, ["Active-1-Broken", "Active-2-Healthy", "Archive-New", "Archive-Old"]);

  await env.DB.prepare(
    `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
     VALUES ('answer:78001', 'answer', '78001', '预算与回落测试', 'https://www.zhihu.com/question/1/answer/78001', '', 'h-exact', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
  ).run();

  let active1Calls = 0;
  let active2LegacyCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://active1.turso.io/v2/pipeline")) {
      active1Calls += 1;
      const reqBody = JSON.parse(String(init.body));
      const sql = reqBody.requests?.[0]?.stmt?.sql || "";
      if (/FROM child_comment_blobs/i.test(sql)) {
        return new Response(JSON.stringify({
          results: [{
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "payload_json" }, { name: "complete" }, { name: "updated_at" }],
                rows: [[
                  { type: "text", value: JSON.stringify({ children: [{ id: "c-old", content: "older", likes: 0 }], complete: true, updatedAt: "2026-01-01T00:00:00Z" }) },
                  { type: "integer", value: "1" },
                  { type: "text", value: "2026-01-01T00:00:00Z" }
                ]]
              }
            }
          }, { type: "close" }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      // Simulate transport 500 on Active-1 content_blob_versions
      return new Response("upstream timeout", { status: 500 });
    }
    if (url.startsWith("https://active2.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt.sql;
        if (/FROM child_comment_blobs/i.test(sql)) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "payload_json" }, { name: "complete" }, { name: "updated_at" }],
                rows: [[
                  { type: "text", value: JSON.stringify({ children: [{ id: "c-new-1", content: "newer1", likes: 0 }, { id: "c-new-2", content: "newer2", likes: 0 }], complete: true, updatedAt: "2026-02-01T00:00:00Z" }) },
                  { type: "integer", value: "1" },
                  { type: "text", value: "2026-02-01T00:00:00Z" }
                ]]
              }
            }
          };
        }
        if (/FROM content_blobs/i.test(sql)) {
          active2LegacyCalls += 1;
          return {
            type: "ok",
            response: {
              type: "execute",
              result: { cols: [{ name: "content_html" }], rows: [[{ type: "text", value: "<p>Legacy from Active-2</p>" }]] }
            }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } };
      });
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (/https:\/\/(arch-old|arch-new)\.turso\.io/.test(url)) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r =>
        r.type === "close"
          ? { type: "ok", response: { type: "close" } }
          : { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } }
      );
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return origFetch(input, init);
  };

  try {
    // #2: Active-1 errors on versioned SQL -> must NOT query legacy content_blobs on Active-1 AND must be skipped in pass 2
    const detailRes = await callWorker(env, "/api/contents/answer%3A78001");
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.content.content_html, "<p>Legacy from Active-2</p>");
    assert.equal(active1Calls, 1, "Broken target must fail fast without 2nd SQL or pass-2 retry");
    assert.equal(active2LegacyCalls, 1);

    // #9: Active-2 holds newer updated_at child_comment_blobs -> must win over Active-1's older snapshot
    const childRes = await callWorker(env, "/api/contents/answer%3A78001/comments/r-latest/children");
    assert.equal(childRes.status, 200);
    const childJson = await childRes.json();
    assert.deepEqual(childJson.data.map(c => c.id), ["c-new-1", "c-new-2"]);

    // #3: forceRewriteBody preserves & overwrites main R2 copy (never calls bucket.delete)
    let deleteCalled = false;
    const origDelete = env.BUCKET.delete.bind(env.BUCKET);
    env.BUCKET.delete = async (...args) => {
      deleteCalled = true;
      return origDelete(...args);
    };
    try {
      const rewriteRes = await callWorker(
        env,
        "/ingest/content",
        authJson("test-secret", {
          sourceType: "answer",
          sourceId: "78002",
          title: "强制重写自愈测试",
          sourceUrl: "https://www.zhihu.com/question/1/answer/78002",
          contentHtml: "<p>Healed Body</p>",
          forceRewriteBody: true
        })
      );
      assert.equal(rewriteRes.status, 200);
      const rewriteBody = await rewriteRes.json();
      assert.equal(rewriteBody.offloadedTo, "Active-2-Healthy");
      assert.equal(deleteCalled, false, "forceRewriteBody must not delete main R2 copy");
      const row = await env.DB.prepare(`SELECT content_hash FROM contents WHERE pk = 'answer:78002'`).first();
      const obj = await env.BUCKET.get(`html/answer:78002/${row.content_hash}`);
      assert.equal(await obj.text(), "<p>Healed Body</p>");
    } finally {
      env.BUCKET.delete = origDelete;
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR #25 fixes: cross-shard child merge (#7), stale live-root tombstone (#8), multi-active live_only (#4), and convergence (#5/#6)", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();

  const saveTarget = body =>
    callWorker(env, "/api/auth/external-targets", authJson("test-secret", body));

  assert.equal((await saveTarget({
    name: "Shard-A-Archive",
    provider: "turso",
    endpointUrl: "https://shard-a.turso.io",
    authToken: "tok-a",
    storageRole: "archive",
    syncScopes: ["comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Shard-B-Active",
    provider: "turso",
    endpointUrl: "https://shard-b.turso.io",
    authToken: "tok-b",
    storageRole: "offload",
    syncScopes: ["comments"]
  })).status, 200);

  const dbA = new Database(":memory:");
  const dbB = new Database(":memory:");
  const schemaStatements = [
    `CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS content_blob_versions (pk TEXT NOT NULL, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (pk, content_hash))`
  ];
  for (const s of schemaStatements) {
    dbA.exec(s);
    dbB.exec(s);
  }

  // Seed parent content in main D1
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "78010",
      title: "跨库归档与收敛测试",
      sourceUrl: "https://www.zhihu.com/question/1/answer/78010",
      contentHtml: "<p>Body</p>"
    })
  );

  // Seed Shard-A (archive): stale live root r-stale, incomplete root r-inc, and historical child reply c-hist on r-keep
  dbA.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('r-stale', 'answer:78010', NULL, 'OldUser', 'Old archive live text', 5, 'h-stale', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
  ).run();
  dbA.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('r-keep', 'answer:78010', NULL, 'KeepUser', 'Keep text', 10, 'h-keep', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 2)`
  ).run();
  dbA.prepare(
    `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
     VALUES ('r-keep', 'answer:78010', ?, 1, '2026-01-01T00:00:00Z')`
  ).run(JSON.stringify({
    children: [
      { id: "c-hist", parentId: "r-keep", author: "OldChild", content: "Historical child", likes: 0 },
      { id: "c-live", parentId: "r-keep", author: "LiveChild", content: "Still live", likes: 1 }
    ],
    complete: true,
    updatedAt: "2026-01-01T00:00:00Z"
  }));

  const runTursoSqlOnDb = (sqliteDb, requests) => requests.map(r => {
    if (r.type === "close") return { type: "ok", response: { type: "close" } };
    const sql = r.stmt.sql;
    const args = (r.stmt.args || []).map(a => {
      if (a.type === "null") return null;
      if (a.type === "integer" || a.type === "float") return Number(a.value);
      return a.value;
    });
    const stmt = sqliteDb.prepare(sql);
    if (stmt.reader) {
      const cols = stmt.columns().map(c => ({ name: c.name }));
      const rawRows = stmt.raw().all(...args);
      const rows = rawRows.map(row => row.map(v => {
        if (v === null || v === undefined) return { type: "null" };
        if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "float", value: String(v) };
        return { type: "text", value: String(v) };
      }));
      return { type: "ok", response: { type: "execute", result: { cols, rows } } };
    }
    const info = stmt.run(...args);
    return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
  });

  let shardAFailOnce = false;
  const shardADmlCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://shard-a.turso.io/v2/pipeline")) {
      if (shardAFailOnce) return new Response("shard-a down", { status: 500 });
      const reqBody = JSON.parse(String(init.body));
      // Enforce archive stays read-only: record & reject writes if ever attempted
      for (const r of reqBody.requests || []) {
        if (r.type === "execute" && /^\s*(INSERT|UPDATE|DELETE)\b/i.test(r.stmt.sql)) {
          shardADmlCalls.push(r.stmt.sql);
          throw new Error(`Archive Shard-A must never receive DML: ${r.stmt.sql}`);
        }
      }
      return new Response(JSON.stringify({ results: runTursoSqlOnDb(dbA, reqBody.requests) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.startsWith("https://shard-b.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: runTursoSqlOnDb(dbB, reqBody.requests) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetch(input, init);
  };

  try {
    // Full sync to Shard-B with only r-keep (and only child c-live):
    // #7 must archive c-hist as isDeleted=true into Shard-B;
    // #8 must write soft-delete tombstone for r-stale into Shard-B (preserving Shard-A untouched)
    const syncRes = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:78010",
        partial: false,
        allRootIds: ["r-keep"],
        roots: [{
          id: "r-keep",
          author: "KeepUser",
          content: "Keep text",
          likes: 10,
          childCount: 1,
          isChildrenComplete: true,
          children: [{ id: "c-live", parentId: "r-keep", author: "LiveChild", content: "Still live", likes: 1 }]
        }]
      })
    );
    assert.equal(syncRes.status, 200);
    assert.equal(shardADmlCalls.length, 0, "Archive Shard-A must receive zero DML statements");

    // #7 verification: c-hist preserved with isDeleted=true inside Shard-B
    const blobB = JSON.parse(dbB.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-keep'`).get().payload_json);
    assert.equal(blobB.children.find(c => c.id === "c-hist")?.isDeleted, true);
    assert.equal(blobB.children.find(c => c.id === "c-live")?.isDeleted, undefined);

    // #8 verification: Shard-A r-stale still is_deleted=0; Shard-B has tombstone with original content_md
    assert.equal(dbA.prepare(`SELECT is_deleted FROM comments WHERE id = 'r-stale'`).get().is_deleted, 0);
    const staleTombB = dbB.prepare(`SELECT is_deleted, content_md FROM comments WHERE id = 'r-stale'`).get();
    assert.equal(staleTombB?.is_deleted, 1);
    assert.equal(staleTombB?.content_md, "Old archive live text");

    // Both live_only=1 (suppressed) and default list (shown deleted) reflect tombstone
    const liveList = await (await callWorker(env, "/api/contents/answer%3A78010/root-comments?live_only=1")).json();
    assert.equal((liveList.data || []).some(r => r.id === "r-stale"), false);
    const fullList = await (await callWorker(env, "/api/contents/answer%3A78010/root-comments")).json();
    const staleOut = (fullList.data || []).find(r => r.id === "r-stale");
    assert.equal(staleOut?.is_deleted, 1);
    assert.equal(staleOut?.content_md, "Old archive live text");

    // #4/#5/#6: Promote Shard-A to active offload too (2 active sources)
    const targetsRes = await (await callWorker(env, "/api/auth/external-targets")).json();
    const shardA = targetsRes.targets.find(t => t.name === "Shard-A-Archive");
    await saveTarget({
      id: shardA.id,
      name: shardA.name,
      provider: shardA.provider,
      endpointUrl: shardA.endpointUrl,
      authToken: "tok-a",
      storageRole: "offload",
      syncScopes: ["comments"]
    });
    // Remove r-stale from Shard-B only when testing multi-active, or add r-m in A (live) & B (deleted newer)
    dbA.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES ('r-inc', 'answer:78010', NULL, 'U', 'inc', 1, 'h-inc', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 1)`
    ).run();
    dbA.prepare(
      `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
       VALUES ('r-inc', 'answer:78010', 'childcomments/r-inc.json', 1, 0, '2026-01-01T00:00:00Z')`
    ).run();
    dbB.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES ('r-inc', 'answer:78010', NULL, 'U', 'inc', 1, 'h-inc', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 0, 1)`
    ).run();
    dbB.prepare(
      `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
       VALUES ('r-inc', 'answer:78010', 'childcomments/r-inc.json', 1, 1, '2026-02-01T00:00:00Z')`
    ).run();

    // #4 + #5: multi-active live_only=1 suppresses active Shard-A live row r-stale using active Shard-B tombstone,
    // AND multi-active B1+B3 resolves older incomplete root r-inc in A using newer complete copy in B
    const convRes = await (await callWorker(env, "/api/contents/answer%3A78010/root-comments?live_only=1")).json();
    assert.equal(
      (convRes.data || []).some(r => r.id === "r-stale"),
      false,
      "Multi-active live_only=1 must suppress active Shard-A live root using active Shard-B tombstone"
    );
    assert.equal(convRes.has_incomplete_roots, false, "Backup active shard B convergence must resolve older incomplete root in A");

    // #6: when one active shard errors and the other is empty/settled, probe must return unknown (never has_incomplete_roots=false)
    shardAFailOnce = true;
    const partialActiveRes = await (await callWorker(env, "/api/contents/answer%3A78010/root-comments?live_only=1")).json();
    assert.equal(partialActiveRes.has_incomplete_roots, undefined, "Failed active shard must return unknown instead of false");
  } finally {
    globalThis.fetch = origFetch;
    dbA.close();
    dbB.close();
  }
});

test("PR #25 fixes: federated Turso snapshot fingerprint (#11), runPool shouldStop (#12), shard identity (#13), and bundle wipe guard (#14)", async () => {
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);

  // #11: Turso snapshot fingerprint changes when DB mutates; mismatch rejects without --reset-turso-progress
  const d1Db = new Database(":memory:");
  d1Db.exec(`
    CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, last_seen_at TEXT, deleted_at TEXT);
    CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, synced_at TEXT);
    INSERT INTO comments VALUES ('c1', 'a:1', NULL, '2026-01-01T00:00:00Z', NULL);
  `);
  const fp1 = fedMod.computeTursoSourceFingerprint({ d1: d1Db, d1Path: "/tmp/test-d1.sqlite", includeChildBlobs: false });
  const fp1Same = fedMod.computeTursoSourceFingerprint({ d1: d1Db, d1Path: "/tmp/test-d1.sqlite", includeChildBlobs: false });
  assert.equal(fp1, fp1Same);

  const tursoProgressPath = path.join(tempDir, "turso-fp-progress.json");
  writeFileSync(tursoProgressPath, JSON.stringify({
    targetKey: "https://fp-db.turso.io",
    sourceFingerprint: fp1,
    schemaDone: true,
    commentsLastRowid: 1,
    threadsLastRowid: 0,
    childBlobsLastKey: ""
  }), "utf8");

  d1Db.prepare(`INSERT INTO comments VALUES ('c2', 'a:1', NULL, '2026-01-02T00:00:00Z', NULL)`).run();
  const fp2 = fedMod.computeTursoSourceFingerprint({ d1: d1Db, d1Path: "/tmp/test-d1.sqlite", includeChildBlobs: false });
  assert.notEqual(fp2, fp1);

  await assert.rejects(
    () => fedMod.uploadCommentsToTurso({
      d1: d1Db,
      r2: null,
      r2BlobDir: tempDir,
      d1Path: "/tmp/test-d1.sqlite",
      tursoUrl: "https://fp-db.turso.io",
      authToken: "tok",
      progressPath: tursoProgressPath,
      atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
      withRetry: fn => fn(),
      fmtInt: n => String(n),
      tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
      quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
      isInterrupted: () => false
    }),
    /--reset-turso-progress/
  );
  d1Db.close();

  // #12: runPool stops claiming new tasks immediately when shouldStop() flips true
  let stopFlag = false;
  const processed = [];
  await fedMod.runPool([1, 2, 3, 4], 1, async item => {
    processed.push(item);
    stopFlag = true;
  }, { shouldStop: () => stopFlag });
  assert.deepEqual(processed, [1]);

  // #13: validateAndBindShardProgress checks & binds (targetDb, accountId, databaseUuid)
  const bound = fedMod.validateAndBindShardProgress(null, {
    targetDb: "shard-db",
    accountId: "acc-1",
    databaseUuid: "uuid-1"
  });
  assert.equal(bound.databaseUuid, "uuid-1");
  assert.throws(
    () => fedMod.validateAndBindShardProgress(bound, { targetDb: "shard-db", accountId: "acc-1", databaseUuid: "uuid-2" }),
    /--reset-shard-progress/
  );
  assert.throws(
    () => fedMod.validateAndBindShardProgress(bound, { targetDb: "shard-db", accountId: "acc-2", databaseUuid: "uuid-1" }),
    /--reset-shard-progress/
  );

  // #14: resolveBundleR2WipeScope fails closed on missing / corrupt / invalid r2Prefixes
  assert.deepEqual(fedMod.resolveBundleR2WipeScope("", false).valid, false);
  assert.deepEqual(fedMod.resolveBundleR2WipeScope("{bad json", true), { valid: false, reason: "corrupt", profile: "full", prefixes: null });
  assert.deepEqual(fedMod.resolveBundleR2WipeScope(JSON.stringify({ profile: "federated" }), true), { valid: false, reason: "invalid_r2_prefixes", profile: "federated", prefixes: null });
  assert.deepEqual(fedMod.resolveBundleR2WipeScope(JSON.stringify({ profile: "federated", r2Prefixes: ["html", "childcomments"] }), true), {
    valid: true,
    reason: "ok",
    profile: "federated",
    prefixes: ["html", "childcomments"]
  });
  assert.deepEqual(fedMod.resolveBundleR2WipeScope(JSON.stringify({ profile: "full", r2Prefixes: null }), true), {
    valid: true,
    reason: "ok",
    profile: "full",
    prefixes: null
  });
});

test("Post-PR25 fixes #1 & #5: cloudflare_d1 VALUES bulk update, single-commit reads-before-writes, quarantine, full-sync safety, and no archive probe", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();

  const saveTarget = body =>
    callWorker(env, "/api/auth/external-targets", authJson("test-secret", body));

  assert.equal((await saveTarget({
    name: "D1-Active-1",
    provider: "cloudflare_d1",
    endpointUrl: "https://api.cloudflare.com",
    databaseId: "11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222",
    authToken: "cf-tok-1",
    storageRole: "offload",
    syncScopes: ["comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Turso-Backup-2",
    provider: "turso",
    endpointUrl: "https://backup2.turso.io",
    authToken: "tok-2",
    storageRole: "offload",
    syncScopes: ["comments"]
  })).status, 200);

  assert.equal((await saveTarget({
    name: "Turso-Archive-3",
    provider: "turso",
    endpointUrl: "https://arch3.turso.io",
    authToken: "tok-3",
    storageRole: "archive",
    syncScopes: ["comments"]
  })).status, 200);

  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "88001",
      title: "批量更新与熔断测试",
      sourceUrl: "https://www.zhihu.com/question/1/answer/88001",
      contentHtml: "<p>Body</p>"
    })
  );

  const db1 = new Database(":memory:");
  const db2 = new Database(":memory:");
  const db3 = new Database(":memory:");
  const schemaStatements = [
    `CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS content_blob_versions (pk TEXT NOT NULL, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (pk, content_hash))`
  ];
  for (const s of schemaStatements) {
    db1.exec(s);
    db2.exec(s);
    db3.exec(s);
  }

  // Seed 20 existing roots in D1-Active-1 (10 to be updated, 10 to be refreshed) + 1 stale live root 'r-stale-1'
  for (let i = 1; i <= 20; i++) {
    db1.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:88001', NULL, ?, ?, 1, 'old-hash', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
    ).run(`r-${i}`, `User${i}`, `Old content ${i}`);
  }
  db1.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('r-stale-1', 'answer:88001', NULL, 'StaleUser', 'Must be tombstoned on failover', 3, 'h-stale', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
  ).run();

  // Seed Archive #3 incomplete row to verify write-offload does NOT probe archive targets
  db3.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('r-fast-arch', 'answer:88001', NULL, 'Arch', 'A', 1, 'ha', '2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z', 0, 1)`
  ).run();

  let d1HttpWrites = 0;
  let d1FailMode = "none"; // "none" | "quota" | "offline"
  let d1CallCountOnBatch = 0;
  let archiveProbeCalls = 0;

  const execTurso = (sqliteDb, requests) => requests.map(r => {
    if (r.type === "close") return { type: "ok", response: { type: "close" } };
    const sql = r.stmt.sql;
    const args = (r.stmt.args || []).map(a =>
      a.type === "null" ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : a.value
    );
    const stmt = sqliteDb.prepare(sql);
    if (stmt.reader) {
      const cols = stmt.columns().map(c => ({ name: c.name }));
      const rawRows = stmt.raw().all(...args);
      const rows = rawRows.map(row => row.map(v => {
        if (v === null || v === undefined) return { type: "null" };
        if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "float", value: String(v) };
        return { type: "text", value: String(v) };
      }));
      return { type: "ok", response: { type: "execute", result: { cols, rows } } };
    }
    const info = stmt.run(...args);
    return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://api.cloudflare.com/client/v4/")) {
      d1CallCountOnBatch += 1;
      const body = JSON.parse(String(init.body));
      const sql = String(body.sql || "");
      const params = Array.isArray(body.params) ? body.params : [];
      const isWrite = /^\s*(?:WITH\b[\s\S]*?\bUPDATE|INSERT|UPDATE|DELETE)\b/i.test(sql) && !/^\s*PRAGMA\b/i.test(sql);
      if (d1FailMode === "offline") {
        return new Response("upstream timeout", { status: 504 });
      }
      if (d1FailMode === "quota" && isWrite) {
        d1HttpWrites += 1;
        return new Response("database quota exceeded", { status: 413 });
      }
      if (/PRAGMA table_info/i.test(sql) && sql.includes(";")) {
        const rows = db1.prepare(`PRAGMA table_info(comments)`).all();
        return new Response(JSON.stringify({ success: true, result: [{ results: rows, meta: { changes: 0 } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      const stmt = db1.prepare(sql);
      if (stmt.reader) {
        const rows = stmt.all(...params);
        return new Response(JSON.stringify({ success: true, result: [{ results: rows, meta: { changes: 0 } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      d1HttpWrites += 1;
      const info = stmt.run(...params);
      return new Response(JSON.stringify({ success: true, result: [{ results: [], meta: { changes: info.changes } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.startsWith("https://backup2.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: execTurso(db2, reqBody.requests) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.startsWith("https://arch3.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      for (const r of reqBody.requests || []) {
        if (r.type === "execute" && /COALESCE\(t\.is_complete, 0\) = 0/i.test(r.stmt.sql)) {
          archiveProbeCalls += 1;
        }
      }
      return new Response(JSON.stringify({ results: execTurso(db3, reqBody.requests) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetch(input, init);
  };

  try {
    // 1(a) & 5: 19 updated/refreshed roots + 1 r-fast-arch (20 roots total = batch limit) -> multi-row WITH VALUES UPDATE
    // reduces 19 writes to <= 5 D1 HTTP calls, and probeInactiveIncompleteTimestamps never queries archive shard #3.
    const batch20 = Array.from({ length: 19 }, (_, idx) => ({
      id: `r-${idx + 1}`,
      author: `User${idx + 1}`,
      content: idx < 10 ? `Updated content ${idx + 1}` : `Old content ${idx + 1}`,
      likes: 10 + idx,
      childCount: 0,
      isChildrenComplete: true,
      children: []
    }));
    batch20.push({
      id: "r-fast-arch",
      author: "Arch",
      content: "A",
      likes: 1,
      childCount: 1,
      isChildrenComplete: true,
      children: [{ id: "c-arch", parentId: "r-fast-arch", author: "C", content: "C", likes: 0 }]
    });
    const bulkRes = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", { contentPk: "answer:88001", partial: true, roots: batch20 })
    );
    assert.equal(bulkRes.status, 200);
    assert.ok(d1HttpWrites <= 8, `19 updated/refreshed roots + 1 add must batch into <=8 D1 write HTTP calls, got ${d1HttpWrites}`);
    assert.equal(db1.prepare(`SELECT content_md FROM comments WHERE id = 'r-1'`).get().content_md, "Updated content 1");
    assert.equal(db1.prepare(`SELECT likes FROM comments WHERE id = 'r-19'`).get().likes, 28);

    // Fast-path sync confirming archive is NOT probed by probeInactiveIncompleteTimestamps
    archiveProbeCalls = 0;
    const fastRes = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:88001",
        partial: true,
        roots: [{
          id: "r-fast-arch",
          author: "Arch",
          content: "A",
          likes: 1,
          childCount: 1,
          isChildrenComplete: true,
          children: [{ id: "c-arch", parentId: "r-fast-arch", author: "C", content: "C", likes: 0 }]
        }]
      })
    );
    assert.equal(fastRes.status, 200);
    assert.equal(archiveProbeCalls, 0, "probeInactiveIncompleteTimestamps must skip archive targets");

    // 1(b): D1 quota-exceeded write failure on failover must:
    // - leave zero half-writes on D1-1,
    // - still read D1-1's r-stale-1 so Turso-2 tombstones it,
    // - trip quarantine after 2nd quota error so 3rd sync skips D1-1 writes completely!
    d1FailMode = "quota";
    d1HttpWrites = 0;
    const failoverRes1 = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:88001",
        partial: false,
        allRootIds: ["r-1"],
        roots: [{ id: "r-1", author: "User1", content: "Failover round 1", likes: 99, childCount: 0, isChildrenComplete: true, children: [] }]
      })
    );
    assert.equal(failoverRes1.status, 200);
    assert.equal((await failoverRes1.json()).offloadedTo, "Turso-Backup-2");
    assert.equal(db1.prepare(`SELECT likes FROM comments WHERE id = 'r-1'`).get().likes, 10, "D1-1 must have zero half-writes");
    assert.equal(db2.prepare(`SELECT is_deleted FROM comments WHERE id = 'r-stale-1'`).get()?.is_deleted, 1, "Backup-2 must still read & tombstone D1-1 live root on write-full failover");

    // 2nd quota failure trips quarantine
    const failoverRes2 = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:88001",
        partial: true,
        roots: [{ id: "r-2", author: "User2", content: "Failover round 2", likes: 55, childCount: 0, isChildrenComplete: true, children: [] }]
      })
    );
    assert.equal(failoverRes2.status, 200);

    // 3rd call must skip D1-1 write path completely due to quarantine (0 write attempts to D1-1)
    d1HttpWrites = 0;
    const failoverRes3 = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:88001",
        partial: true,
        roots: [{ id: "r-3", author: "User3", content: "Quarantined skip", likes: 77, childCount: 0, isChildrenComplete: true, children: [] }]
      })
    );
    assert.equal(failoverRes3.status, 200);
    assert.equal(d1HttpWrites, 0, "Quarantined write-full target must be skipped on subsequent rounds");

    // Also test: when historical shard is completely offline on full-sync failover (otherLiveRootsRes.failed),
    // empty full sync does NOT clear contents.comment_count = 0, and non-empty keeps anchor is_complete=0 retry signal!
    authMod.resetExternalWriteCircuitBreakers();
    d1FailMode = "offline";
    await env.DB.prepare(`UPDATE contents SET comment_count = 12 WHERE pk = 'answer:88001'`).run();
    const emptyFailover = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", { contentPk: "answer:88001", partial: false, roots: [] })
    );
    assert.equal(emptyFailover.status, 200);
    const cRowAfterEmpty = await env.DB.prepare(`SELECT comment_count FROM contents WHERE pk = 'answer:88001'`).first();
    assert.equal(cRowAfterEmpty.comment_count, 12, "Failed cross-shard live scan must NOT zero comment_count");

    const nonEmptyFailover = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:88001",
        partial: false,
        allRootIds: ["r-keep-anchor"],
        roots: [{
          id: "r-keep-anchor",
          author: "Anchor",
          content: "Anchor body",
          likes: 5,
          childCount: 1,
          isChildrenComplete: true,
          children: [{ id: "c-a1", parentId: "r-keep-anchor", author: "X", content: "Y", likes: 0 }]
        }]
      })
    );
    assert.equal(nonEmptyFailover.status, 200);
    const anchorThread = db2.prepare(`SELECT is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r-keep-anchor'`).get();
    assert.equal(anchorThread?.is_complete, 0, "Unreconciled failed historical shard must keep anchor is_complete=0 for next reconciliation");
    assert.equal(anchorThread?.incoming_hash, "");
  } finally {
    globalThis.fetch = origFetch;
    db1.close();
    db2.close();
    db3.close();
  }
});

test("Post-PR25 fixes #2, #3, #4: in-loop live_only tombstone merge, readOffloadedHtml shared deadline, multi-bucket images & take<=2", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();
  const imageTasksMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "image-tasks.ts"), workerOverrides));
  const remoteSqlMod = authMod;
  const imgMod = imagesModTop;

  const saveTarget = body =>
    callWorker(env, "/api/auth/external-targets", authJson("test-secret", body));

  // #2: In-loop live_only tombstone filtering prevents empty page with hasMore=true
  assert.equal((await saveTarget({
    name: "Comm-Archive",
    provider: "turso",
    endpointUrl: "https://comm-arch.turso.io",
    authToken: "tok-ca",
    storageRole: "archive",
    syncScopes: ["comments"]
  })).status, 200);
  assert.equal((await saveTarget({
    name: "Comm-Active",
    provider: "turso",
    endpointUrl: "https://comm-act.turso.io",
    authToken: "tok-cb",
    storageRole: "offload",
    syncScopes: ["comments"]
  })).status, 200);

  const dbArch = new Database(":memory:");
  const dbAct = new Database(":memory:");
  const commSchema = [
    `CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL)`
  ];
  for (const s of commSchema) {
    dbArch.exec(s);
    dbAct.exec(s);
  }
  // Seed 4 archive rows (likes 40, 30, 20, 10); active shard tombstones ALL 4 initially
  for (const [id, likes] of [["c1", 40], ["c2", 30], ["c3", 20], ["c4", 10]]) {
    dbArch.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:88002', NULL, 'U', 'T', ?, 'h', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
    ).run(id, likes);
    dbAct.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
       VALUES (?, 'answer:88002', NULL, 'U', 'T', ?, 'h', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 1, '2026-02-01T00:00:00Z', 0)`
    ).run(id, likes);
  }

  // Register 1 active + 6 archive B2 buckets (7 total) for image dedup, >4 archive reconciliation, batch take<=2 & /api/images read
  assert.equal((await saveTarget({
    name: "Img-Active-1",
    provider: "backblaze_b2",
    endpointUrl: "https://s3.us-west-004.backblazeb2.com",
    databaseId: "img-act-1",
    accessKeyId: "ak-act-1",
    authToken: "sk-act-1",
    storageRole: "offload",
    syncScopes: ["images"]
  })).status, 200);
  for (let i = 1; i <= 6; i++) {
    assert.equal((await saveTarget({
      name: `Img-Arch-${i}`,
      provider: "backblaze_b2",
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: `img-arch-${i}`,
      accessKeyId: `ak-${i}`,
      authToken: `sk-${i}`,
      storageRole: "archive",
      syncScopes: ["images"]
    })).status, 200);
  }

  // Seed parent content in main D1 (FK constraint on image_tasks)
  await env.DB.prepare(
    `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
     VALUES ('answer:88002', 'answer', '88002', '读优化与多桶图测试', 'https://www.zhihu.com/question/1/answer/88002', '', 'h-88002', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
  ).run();

  // Seed 4 pending image tasks to verify multi-bucket take<=2
  for (let i = 1; i <= 4; i++) {
    await env.DB.prepare(
      `INSERT INTO image_tasks (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
       VALUES ('answer:88002', ?, ?, 'pending', 0, ?, ?)`
    ).bind(
      `https://pic1.zhimg.com/v2-missing-${i}.png`,
      `images/${"1".repeat(63)}${i}.png`,
      `2026-01-01T00:00:0${i}Z`,
      `2026-01-01T00:00:0${i}Z`
    ).run();
  }

  // Wait: compute sha256 identity hash for img6 in archive #6 (earliest archive, position #6 after newest-first sort!)
  // Notice sortReadableTargets reverses archive order: Img-Arch-6..1 -> let's place target key in Img-Arch-1 (index 6 in readable list!)
  const missingZhihuUrl = "https://pic1.zhimg.com/v2-archive6-only-hash.png";
  const { tasks: [missingTask] } = await imgMod.prepareContentImages(`<img src="${missingZhihuUrl}">`);
  const activeDedupUrl = "https://pic1.zhimg.com/v2-active1-dedup.png";
  const { tasks: [activeDedupTask] } = await imgMod.prepareContentImages(`<img src="${activeDedupUrl}">`);

  let zhihuDownloadCalls = 0;
  let imgArch1GetCalls = 0;
  let step2TimeoutSaw = null;
  let deadlineTestStart = 0;
  let step2Start = 0;
  let step2Elapsed = 0;
  let deadlineTotalElapsed = 0;

  const execTurso = (sqliteDb, requests) => requests.map(r => {
    if (r.type === "close") return { type: "ok", response: { type: "close" } };
    const sql = r.stmt.sql;
    const args = (r.stmt.args || []).map(a =>
      a.type === "null" ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : a.value
    );
    const stmt = sqliteDb.prepare(sql);
    if (stmt.reader) {
      const cols = stmt.columns().map(c => ({ name: c.name }));
      const rawRows = stmt.raw().all(...args);
      const rows = rawRows.map(row => row.map(v => {
        if (v === null || v === undefined) return { type: "null" };
        if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "float", value: String(v) };
        return { type: "text", value: String(v) };
      }));
      return { type: "ok", response: { type: "execute", result: { cols, rows } } };
    }
    const info = stmt.run(...args);
    return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method || "GET").toUpperCase();
    if (url.startsWith("https://comm-arch.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: execTurso(dbArch, reqBody.requests) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.startsWith("https://comm-act.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: execTurso(dbAct, reqBody.requests) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.startsWith("https://deadline-test.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const sql = reqBody.requests?.[0]?.stmt?.sql || "";
      if (/FROM content_blob_versions/i.test(sql)) {
        await new Promise(r => setTimeout(r, 95));
        return new Response(JSON.stringify({
          results: [{ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } }, { type: "close" }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      step2Start = Date.now();
      // 2nd SQL waits for signal abort triggered by decremented remaining deadline!
      await new Promise((resolve, reject) => {
        if (init.signal?.aborted) {
          step2Elapsed = Date.now() - step2Start;
          deadlineTotalElapsed = Date.now() - deadlineTestStart;
          return reject(init.signal.reason || new Error("aborted"));
        }
        init.signal?.addEventListener("abort", () => {
          step2TimeoutSaw = "aborted_by_remaining_deadline";
          step2Elapsed = Date.now() - step2Start;
          deadlineTotalElapsed = Date.now() - deadlineTestStart;
          reject(init.signal.reason || new Error("aborted"));
        }, { once: true });
      });
    }
    if (url.startsWith("https://pic1.zhimg.com/")) {
      zhihuDownloadCalls += 1;
      return new Response("Not Found", { status: 404 });
    }
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/img-act-1/")) {
      if (method === "HEAD" && url.endsWith(`/${activeDedupTask.objectKey}`)) {
        return new Response(null, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/img-arch-1/")) {
      if (method === "HEAD" && url.endsWith(`/${missingTask.objectKey}`)) {
        return new Response(null, { status: 200 });
      }
      if (method === "GET" && url.endsWith(`/${missingTask.objectKey}`)) {
        imgArch1GetCalls += 1;
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/png" }
        });
      }
      return new Response("Not Found", { status: 404 });
    }
    if (url.startsWith("https://s3.us-west-004.backblazeb2.com/img-arch-")) {
      return new Response("Not Found", { status: 404 });
    }
    return origFetch(input, init);
  };

  try {
    // #2 part A: ALL rows in Archive tombstoned in Active -> non-cursor live_only=1 returns [] with hasMore=false!
    const allDeletedPage = await dbMod.dbContext.run(env.DB, () =>
      commentsReadMod.listRootCommentsPage(env.DB, "answer:88002", { limit: 2, offset: 0, liveOnly: true }, env.BUCKET)
    );
    assert.deepEqual(allDeletedPage.data, []);
    assert.equal(allDeletedPage.hasMore, false, "All-tombstoned non-cursor live_only must return hasMore=false");

    // #2 part B: Un-tombstone c3 & c4 (likes 20, 10) while c1 & c2 remain tombstoned -> limit=2 skips tombstones cleanly in-loop!
    dbAct.prepare(`UPDATE comments SET is_deleted = 0, deleted_at = NULL WHERE id IN ('c3', 'c4')`).run();
    const mixedPage = await dbMod.dbContext.run(env.DB, () =>
      commentsReadMod.listRootCommentsPage(env.DB, "answer:88002", { limit: 1, offset: 0, liveOnly: true }, env.BUCKET)
    );
    assert.deepEqual(mixedPage.data.map(r => r.id), ["c3"]);
    assert.equal(mixedPage.hasMore, true, "Remaining un-tombstoned c4 must report hasMore=true");

    // #3: queryVersionedWithLegacyFallback shared deadline decrements across versioned -> legacy SQL
    deadlineTestStart = Date.now();
    await assert.rejects(
      () => remoteSqlMod.readOffloadedContentHtml(
        {
          id: "deadline-1",
          name: "Deadline",
          provider: "turso",
          enabled: true,
          syncScopes: ["contents"],
          storageRole: "offload",
          overflowThresholdRows: 100,
          endpointUrl: "https://deadline-test.turso.io",
          authToken: "tok",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z"
        },
        "answer:dl",
        "h1",
        undefined,
        { allowLegacyFallback: true, timeoutMs: 180, throwOnTransportError: true }
      ),
      /超时|aborted/i
    );
    assert.equal(step2TimeoutSaw, "aborted_by_remaining_deadline");
    assert.ok(step2Elapsed < 140, `Step 2 must abort within remaining ~85ms budget, not reset 180ms (saw ${step2Elapsed}ms)`);
    assert.ok(deadlineTotalElapsed < 235, `Total elapsed must stay near 180ms shared deadline (saw ${deadlineTotalElapsed}ms)`);

    // #4(a): Precheck dedup hits active bucket -> 0 Zhihu download calls
    const dedupRes = await dbMod.dbContext.run(env.DB, () =>
      imgMod.localizeImageDetailed(activeDedupUrl, env.BUCKET, "original")
    );
    assert.equal(dedupRes.localPath, `/api/${activeDedupTask.objectKey}`);
    assert.equal(zhihuDownloadCalls, 0);

    // #4(a): Archive bucket #6 (index 6 beyond old .slice(0,4) cap) resolves dead Zhihu link!
    const archRes = await dbMod.dbContext.run(env.DB, () =>
      imgMod.localizeImageDetailed(missingZhihuUrl, env.BUCKET, "original")
    );
    assert.equal(archRes.localPath, `/api/${missingTask.objectKey}`);

    // #4(b): processImageBatch clamps take to 2 when >= 2 external image buckets exist
    const batchResult = await dbMod.dbContext.run(env.DB, () =>
      imageTasksMod.processImageBatch(env.BUCKET, 6)
    );
    assert.equal(batchResult.claimed, 2, "Multi-bucket image batch must tighten take to 2");

    // #4(c): /api/images/* finds image stored in 7th bucket via bounded concurrent probes
    const getImgRes = await callWorker(env, `/api/${missingTask.objectKey}`);
    assert.equal(getImgRes.status, 200);
    assert.equal(imgArch1GetCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
    dbArch.close();
    dbAct.close();
  }
});

test("Round-2 upload script fixes: interruptible withRetry & runWrangler SIGINT, R2 Step-C prefix scoping, done image tasks flag, progress JSON guard, Turso ALTER retry, S3 newline safety, and FFD >9 shard warning", async () => {
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);

  // 1a & 1b: withRetry aborts & wakes immediately on interrupt without sleeping full backoff/Retry-After; buildWranglerError marks SIGINT fatal
  let stopNow = false;
  let attemptsMade = 0;
  const t0 = Date.now();
  setTimeout(() => {
    stopNow = true;
  }, 40);
  await assert.rejects(
    () =>
      fedMod.withRetry(
        async () => {
          attemptsMade += 1;
          const err = new Error("HTTP 429 rate limited");
          err.retryAfterMs = 60_000;
          throw err;
        },
        { attempts: 4, label: "interruptible test", baseDelayMs: 100, shouldStop: () => stopNow }
      ),
    err => err?.interrupted === true && err?.fatal === true
  );
  const elapsedMs = Date.now() - t0;
  assert.equal(attemptsMade, 1, "Interrupted withRetry must not spawn another attempt");
  assert.ok(elapsedMs < 1500, `Expected early interrupt wakeup, took ${elapsedMs}ms`);

  await assert.rejects(
    () =>
      fedMod.withRetry(
        async () => {
          throw new Error("should never run");
        },
        { attempts: 2, label: "pre-stopped", shouldStop: () => true }
      ),
    err => err?.interrupted === true && err?.fatal === true
  );

  const sigintErr = fedMod.buildWranglerError({ code: -1, signal: "SIGINT", stdout: "", stderr: "" });
  assert.equal(sigintErr.fatal, true);
  assert.equal(sigintErr.interrupted, true);
  const normalErr = fedMod.buildWranglerError({ code: 1, signal: null, stdout: "", stderr: "boom" });
  assert.equal(Boolean(normalErr.fatal), false);

  // 2a: Step-C R2 listing plan skips after fresh A2 wipe, uses scoped prefixes on resume, never "" unless full/unlisted
  assert.deepEqual(
    fedMod.planRemoteR2ResumeListing({
      hasApi: true,
      wipeR2Done: true,
      wipeR2Skipped: false,
      wipedR2InCurrentRun: true,
      hasPriorR2Progress: false,
      bundleMetaScope: { valid: true, prefixes: ["html", "childcomments"] }
    }),
    { action: "skip", reason: "wiped_in_current_run", prefixes: [] }
  );
  assert.deepEqual(
    fedMod.planRemoteR2ResumeListing({
      hasApi: true,
      wipeR2Done: true,
      wipeR2Skipped: false,
      wipedR2InCurrentRun: false,
      hasPriorR2Progress: true,
      bundleMetaScope: { valid: true, prefixes: ["html", "childcomments"] },
      wipeUnlistedR2Prefixes: false
    }),
    { action: "list_prefixes", reason: "scoped_prefixes", prefixes: ["html/", "childcomments/"] }
  );
  assert.deepEqual(
    fedMod.planRemoteR2ResumeListing({
      hasApi: true,
      wipeR2Done: true,
      wipeR2Skipped: false,
      wipedR2InCurrentRun: false,
      bundleMetaScope: { valid: false, reason: "corrupt", prefixes: null },
      wipeUnlistedR2Prefixes: false
    }),
    { action: "skip", reason: "invalid_bundle_meta", prefixes: [] }
  );
  assert.deepEqual(
    fedMod.planRemoteR2ResumeListing({
      hasApi: true,
      wipeR2Done: true,
      wipeR2Skipped: false,
      wipedR2InCurrentRun: false,
      bundleMetaScope: { valid: true, prefixes: ["html"] },
      wipeUnlistedR2Prefixes: true
    }),
    { action: "list_all", reason: "full_bucket", prefixes: [""] }
  );

  // 2b: --include-done-image-tasks option resolution & CLI smoke check
  assert.equal(fedMod.resolveSkipDoneImageTasksOption({ profile: "federated" }), true);
  assert.equal(fedMod.resolveSkipDoneImageTasksOption({ profile: "federated", includeDoneFlag: true }), false);
  assert.equal(fedMod.resolveSkipDoneImageTasksOption({ profile: "full", skipDoneFlag: true }), true);
  assert.throws(
    () => fedMod.resolveSkipDoneImageTasksOption({ profile: "full", skipDoneFlag: true, includeDoneFlag: true }),
    /--skip-done-image-tasks.*--include-done-image-tasks/
  );
  const uploadScriptPath = path.join(repoRoot, "scripts", "upload-to-cloudflare.mjs");
  const helpRun = spawnSync(process.execPath, [uploadScriptPath, "--help"], { encoding: "utf8" });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /--include-done-image-tasks/);
  const conflictRun = spawnSync(
    process.execPath,
    [uploadScriptPath, "--skip-done-image-tasks", "--include-done-image-tasks"],
    { encoding: "utf8" }
  );
  assert.equal(conflictRun.status, 2);

  // 3a: Corrupt JSON progress guards for both shard & Turso
  const corruptShardPath = path.join(tempDir, "progress.corrupt-db.json");
  writeFileSync(corruptShardPath, "{corrupt-json", "utf8");
  assert.throws(
    () =>
      fedMod.readJsonProgressFile(corruptShardPath, {
        resetFlag: "--reset-shard-progress",
        label: "分片断点文件"
      }),
    err => err.message.includes("progress.corrupt-db.json") && err.message.includes("--reset-shard-progress")
  );

  const tursoDb = new Database(":memory:");
  tursoDb.exec(`
    CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, content_md TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER, is_author INTEGER, is_top INTEGER, is_featured INTEGER, comment_hash TEXT, first_seen_at TEXT, last_seen_at TEXT, is_deleted INTEGER, is_collapsed INTEGER, is_reviewing INTEGER, deleted_at TEXT, child_count INTEGER);
    CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, r2_key TEXT, child_count INTEGER, is_complete INTEGER, thread_hash TEXT, incoming_hash TEXT, preview_json TEXT, synced_at TEXT);
  `);
  const corruptTursoPath = path.join(tempDir, "turso-corrupt.json");
  writeFileSync(corruptTursoPath, "[1,2", "utf8");
  await assert.rejects(
    () =>
      fedMod.uploadCommentsToTurso({
        d1: tursoDb,
        r2: null,
        r2BlobDir: tempDir,
        tursoUrl: "https://turso-alter-test.turso.io",
        authToken: "tok",
        progressPath: corruptTursoPath,
        atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
        withRetry: fedMod.withRetry,
        fmtInt: n => String(n),
        tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
        quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
        isInterrupted: () => false
      }),
    err => err.message.includes("turso-corrupt.json") && err.message.includes("--reset-turso-progress")
  );

  // 3b: Turso ALTER TABLE retry & PRAGMA column check
  const origFetch = globalThis.fetch;
  let alterAttempts = 0;
  let sawAlterReviewing = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "https://turso-alter-test.turso.io/v2/pipeline") {
      const body = JSON.parse(String(init.body));
      const execReqs = body.requests.filter(r => r.type === "execute");
      const firstSql = execReqs[0]?.stmt?.sql || "";
      if (/PRAGMA table_info\(comments\)/i.test(firstSql)) {
        return new Response(
          JSON.stringify({
            results: [
              {
                type: "ok",
                response: {
                  type: "execute",
                  result: {
                    cols: [{ name: "cid" }, { name: "name" }],
                    rows: [
                      [{ type: "integer", value: "0" }, { type: "text", value: "id" }],
                      [{ type: "integer", value: "1" }, { type: "text", value: "is_collapsed" }]
                    ]
                  }
                }
              },
              { type: "ok" }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (/ALTER TABLE comments ADD COLUMN is_reviewing/i.test(firstSql)) {
        alterAttempts += 1;
        sawAlterReviewing = true;
        if (alterAttempts === 1) {
          return new Response("temporary 503", { status: 503 });
        }
      }
      return new Response(
        JSON.stringify({ results: body.requests.map(() => ({ type: "ok" })) }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return origFetch(input, init);
  };

  try {
    const okTursoProgress = path.join(tempDir, "turso-alter-ok.json");
    await fedMod.uploadCommentsToTurso({
      d1: tursoDb,
      r2: null,
      r2BlobDir: tempDir,
      tursoUrl: "https://turso-alter-test.turso.io",
      authToken: "tok",
      progressPath: okTursoProgress,
      atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
      withRetry: (fn, opts) => fedMod.withRetry(fn, { ...opts, baseDelayMs: 10 }),
      fmtInt: n => String(n),
      tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
      quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
      isInterrupted: () => false
    });
    assert.equal(sawAlterReviewing, true);
    assert.equal(alterAttempts, 2, "Transient 503 during ALTER TABLE must be retried");

    // 3c: S3 doneLogPath trailing non-newline line must get leading '\n' before new writes
    const s3Blob = path.join(tempDir, "s3-test.bin");
    writeFileSync(s3Blob, Buffer.from([1, 2, 3, 4]));
    const s3DonePath = path.join(tempDir, "s3-done-newline.log");
    writeFileSync(s3DonePath, "images/prev.png\tetag-prev", "utf8"); // intentionally missing trailing '\n'

    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://s3.mock.example/")) {
        return new Response(null, { status: 200 });
      }
      return origFetch(input);
    };
    await fedMod.uploadManifestToS3({
      manifest: [{ key: "images/next.png", blobPath: s3Blob, size: 4, etag: "etag-next", contentType: "image/png" }],
      prefixes: ["images"],
      endpoint: "https://s3.mock.example",
      bucket: "test-bucket",
      accessKeyId: "ak-1",
      secretAccessKey: "sk-1",
      region: "auto",
      concurrency: 1,
      doneLogPath: s3DonePath,
      runPool: fedMod.runPool,
      withRetry: fedMod.withRetry,
      fmtInt: n => String(n),
      fmtBytes: n => `${n} B`,
      isInterrupted: () => false
    });
    const finalDoneLog = readFileSync(s3DonePath, "utf8");
    assert.equal(finalDoneLog, "images/prev.png\tetag-prev\nimages/next.png\tetag-next\n");
  } finally {
    globalThis.fetch = origFetch;
    tursoDb.close();
  }

  // 3d: FFD packing reduces shard count compared to alphabetical next-fit & warns when shards > 9
  const ffdDb = new Database(":memory:");
  ffdDb.exec(`
    CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, content_md TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER, is_author INTEGER, is_top INTEGER, is_featured INTEGER, comment_hash TEXT, first_seen_at TEXT, last_seen_at TEXT, is_deleted INTEGER, is_collapsed INTEGER, is_reviewing INTEGER, deleted_at TEXT, child_count INTEGER);
    CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, r2_key TEXT, child_count INTEGER, is_complete INTEGER, thread_hash TEXT, incoming_hash TEXT, preview_json TEXT, synced_at TEXT);
  `);
  // Under maxShardMb=20: EST bytes ~= raw * 1.6. Create 4 groups sized ~13MB, ~11MB, ~8MB, ~6MB in alphabetical order A, B, C, D:
  // Next-fit alphabetical: [A(13)], [B(11)+C(8)], [D(6)] => 3 shards
  // FFD descending: [A(13)+D(6)], [B(11)+C(8)] => 2 shards!
  const insertComment = ffdDb.prepare(
    `INSERT INTO comments (id, content_pk, content_md, comment_hash, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'h', '2026-01-01', '2026-01-01')`
  );
  const ffdSizesMb = [
    ["pk-1-a", 8_100_000], // * 1.6 ~= 13.0 MB
    ["pk-2-b", 6_800_000], // * 1.6 ~= 10.9 MB
    ["pk-3-c", 5_000_000], // * 1.6 ~= 8.0 MB
    ["pk-4-d", 3_800_000]  // * 1.6 ~= 6.1 MB
  ];
  for (const [pk, rawLen] of ffdSizesMb) {
    insertComment.run(`id-${pk}`, pk, "x".repeat(rawLen));
  }
  const ffdPlans = fedMod.planCommentShards(ffdDb, { maxShardMb: 20 });
  assert.equal(ffdPlans.length, 2, `FFD must pack 13/11/8/6 MB into 2 shards under 20MB cap (got ${ffdPlans.length})`);
  ffdDb.close();

  // >9 shards triggers excess warning in exportCommentShards & metadata
  const tenDb = new Database(":memory:");
  tenDb.exec(`
    CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, content_md TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER, is_author INTEGER, is_top INTEGER, is_featured INTEGER, comment_hash TEXT, first_seen_at TEXT, last_seen_at TEXT, is_deleted INTEGER, is_collapsed INTEGER, is_reviewing INTEGER, deleted_at TEXT, child_count INTEGER);
    CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, r2_key TEXT, child_count INTEGER, is_complete INTEGER, thread_hash TEXT, incoming_hash TEXT, preview_json TEXT, synced_at TEXT);
  `);
  const insTen = tenDb.prepare(
    `INSERT INTO comments (id, content_pk, content_md, comment_hash, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'h', '2026-01-01', '2026-01-01')`
  );
  for (let i = 1; i <= 10; i++) {
    insTen.run(`t-${i}`, `pk-${String(i).padStart(2, "0")}`, "a".repeat(8_000_000)); // ~12.8MB each -> 10 shards at 20MB cap
  }
  const tenPlans = fedMod.planCommentShards(tenDb, { maxShardMb: 20 });
  assert.equal(tenPlans.length, 10);

  const origWarn = console.warn;
  const warns = [];
  console.warn = (...args) => warns.push(args.map(String).join(" "));
  try {
    const tenExport = fedMod.exportCommentShards({
      d1: tenDb,
      shardRootDir: path.join(tempDir, "ten-shards"),
      shardPlans: tenPlans,
      chunkRows: 100,
      chunkBytes: 10 * 1024 * 1024,
      maxStatementBytes: 90 * 1024,
      maxSingleRowHardBytes: 16 * 1024 * 1024,
      sqlLiteral: v => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`),
      quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
      tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
      atomicWrite: (f, c) => writeFileSync(f, c, "utf8")
    });
    assert.equal(tenExport.exceedsFreeShardLimit, true);
    const metaParsed = JSON.parse(readFileSync(tenExport.metaPath, "utf8"));
    assert.equal(metaParsed.exceedsFreeShardLimit, true);
    assert.ok(warns.some(w => /10/.test(w) && /免费/.test(w)), "exportCommentShards must emit warning when shards > 9");
  } finally {
    console.warn = origWarn;
    tenDb.close();
  }
});

test("PR #25 CodeRabbit 14 fixes: forceRewrite main R2, scanGuard empty nextCursor, cross-shard timestamps/switchback, 2-phase flush, anchor count, circuit isolation, image drain/abort/precheck/probe, S3 ETag & dry-run commands", async () => {
  const writeMainMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "comments", "write-main.ts"), workerOverrides));
  const writeOffloadMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "comments", "write-offload.ts"), workerOverrides));
  const imageTasksMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "image-tasks.ts"), workerOverrides));
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);

  const execTurso = (sqliteDb, requests) => requests.map(r => {
    if (r.type === "close") return { type: "ok", response: { type: "close" } };
    const sql = r.stmt.sql;
    const args = (r.stmt.args || []).map(a =>
      a.type === "null" ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : a.value
    );
    const stmt = sqliteDb.prepare(sql);
    if (stmt.reader) {
      const cols = stmt.columns().map(c => ({ name: c.name }));
      const rawRows = stmt.raw().all(...args);
      const rows = rawRows.map(row => row.map(v => {
        if (v === null || v === undefined) return { type: "null" };
        if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "float", value: String(v) };
        return { type: "text", value: String(v) };
      }));
      return { type: "ok", response: { type: "execute", result: { cols, rows } } };
    }
    const info = stmt.run(...args);
    return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
  });

  const remoteSchemaSql = `
    CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT NOT NULL, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS content_blob_versions (pk TEXT NOT NULL, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (pk, content_hash));
  `;

  // #7: invalidateExternalTargetsCache must NOT clear writeCircuitState, while delete clears that target
  authMod.resetExternalWriteCircuitBreakers();
  const dummyTarget = {
    id: "cb-t1",
    name: "CB-T1",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 100,
    endpointUrl: "https://cb-t1.turso.io",
    authToken: "tok",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z"
  };
  authMod.recordExternalWriteFailure(dummyTarget, new Error("D1 quota exceeded"));
  const tripped = authMod.recordExternalWriteFailure(dummyTarget, new Error("D1 quota exceeded"));
  assert.equal(tripped, true);
  assert.equal(authMod.isExternalWriteQuarantined(dummyTarget), true);
  authMod.invalidateExternalTargetsCache();
  assert.equal(authMod.isExternalWriteQuarantined(dummyTarget), true, "invalidateExternalTargetsCache must preserve quarantine state");

  const cbEnv = makeEnv();
  await cbEnv.BUCKET.put(
    "meta/external_targets.json",
    JSON.stringify({ updatedAt: "2026-01-01T00:00:00Z", targets: [dummyTarget] })
  );
  authMod.recordExternalWriteFailure(dummyTarget, new Error("D1 quota exceeded"));
  authMod.recordExternalWriteFailure(dummyTarget, new Error("D1 quota exceeded"));
  assert.equal(authMod.isExternalWriteQuarantined(dummyTarget), true);
  const delRes = await callWorker(cbEnv, "/api/auth/external-targets/delete", authJson("test-secret", { id: "cb-t1" }));
  assert.equal(delRes.status, 200);
  assert.equal(authMod.isExternalWriteQuarantined(dummyTarget), false, "Deleting target must clear its circuit breaker");

  // #2: non-cursor empty page with nextCursor reports hasMore=true
  {
    const envRead = makeEnv();
    await envRead.DB.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
       VALUES ('answer:99010', 'answer', '99010', 'Guard Test', 'https://www.zhihu.com/question/1/answer/99010', '', 'h', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run();
    const dbArchRead = new Database(":memory:");
    dbArchRead.exec(remoteSchemaSql);
    const dbActRead = new Database(":memory:");
    dbActRead.exec(remoteSchemaSql);
    for (let i = 1; i <= 150; i++) {
      const id = `g-${String(i).padStart(3, "0")}`;
      dbArchRead.prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
         VALUES (?, 'answer:99010', NULL, 'U', 'T', ?, 'h', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
      ).run(id, 1000 - i);
      dbActRead.prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
         VALUES (?, 'answer:99010', NULL, 'U', 'T', ?, 'h', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 1, 0)`
      ).run(id, 1000 - i);
    }
    const dbActEmpty = new Database(":memory:");
    dbActEmpty.exec(remoteSchemaSql);
    const origFetchRead = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://guard-arch.turso.io/v2/pipeline")) {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execTurso(dbArchRead, body.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.startsWith("https://guard-act-0.turso.io/v2/pipeline")) {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execTurso(dbActRead, body.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.startsWith("https://guard-act-")) {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execTurso(dbActEmpty, body.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetchRead(input, init);
    };
    try {
      await callWorker(envRead, "/api/auth/external-targets", authJson("test-secret", {
        name: "Guard-Arch", provider: "turso", endpointUrl: "https://guard-arch.turso.io", authToken: "t1", storageRole: "archive", syncScopes: ["comments"]
      }));
      for (let k = 0; k < 4; k++) {
        await callWorker(envRead, "/api/auth/external-targets", authJson("test-secret", {
          name: `Guard-Act-${k}`, provider: "turso", endpointUrl: `https://guard-act-${k}.turso.io`, authToken: `tk${k}`, storageRole: "offload", syncScopes: ["comments"]
        }));
      }
      const page1 = await dbMod.dbContext.run(envRead.DB, () =>
        commentsReadMod.listRootCommentsPage(envRead.DB, "answer:99010", { limit: 20, offset: 0, liveOnly: true, sort: "likes" }, envRead.BUCKET)
      );
      assert.deepEqual(page1.data, []);
      assert.ok(page1.nextCursor, "scanGuardHit empty page must produce nextCursor");
      assert.equal(page1.hasMore, true, "Non-cursor empty page with nextCursor must report hasMore=true");
    } finally {
      globalThis.fetch = origFetchRead;
      dbArchRead.close();
      dbActRead.close();
      dbActEmpty.close();
    }
  }

  // #1 (forceRewriteBody preserves main R2) + #3 (cross-shard child merge by timestamp) + #4 (2-phase flush) + #5 (switch back with is_complete=1) + #6 (anchor keeps updated count)
  {
    const envMs = makeEnv();
    const dbA = new Database(":memory:");
    dbA.exec(remoteSchemaSql);
    const dbB = new Database(":memory:");
    dbB.exec(remoteSchemaSql);
    await envMs.DB.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
       VALUES ('answer:99020', 'answer', '99020', 'Switchback & TwoPhase', 'https://www.zhihu.com/question/1/answer/99020', '', 'h0', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run();

    const executedBatchesOnA = [];
    let failBlobOnA = false;
    let suspendBlobOnA = false;
    let onBlobSuspended = null;
    let releaseSuspendedBlob = null;
    let shardBDown = false;
    const origFetchMs = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://ms-a.turso.io/v2/pipeline")) {
        const body = JSON.parse(String(init.body));
        const sqls = (body.requests || []).filter(r => r.type === "execute").map(r => r.stmt.sql);
        if (sqls.some(s => /\b(INSERT|UPDATE|DELETE)\b/i.test(s))) {
          executedBatchesOnA.push(sqls);
          if (failBlobOnA && sqls.some(s => /INTO child_comment_blobs/i.test(s))) {
            return new Response("injected blob flush failure", { status: 500 });
          }
          if (suspendBlobOnA && sqls.some(s => /INTO child_comment_blobs/i.test(s))) {
            const blocker = new Promise(resolve => {
              releaseSuspendedBlob = resolve;
            });
            onBlobSuspended?.();
            onBlobSuspended = null;
            await blocker;
          }
        }
        return new Response(JSON.stringify({ results: execTurso(dbA, body.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.startsWith("https://ms-b.turso.io/v2/pipeline")) {
        if (shardBDown) return new Response("b down", { status: 500 });
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execTurso(dbB, body.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetchMs(input, init);
    };

    try {
      const saveTarget = body => callWorker(envMs, "/api/auth/external-targets", authJson("test-secret", body));
      const resA = await (await saveTarget({
        name: "MS-A", provider: "turso", endpointUrl: "https://ms-a.turso.io", authToken: "ta", storageRole: "offload", syncScopes: ["contents", "comments"]
      })).json();
      const targetA = resA.target;
      const resB = await (await saveTarget({
        name: "MS-B", provider: "turso", endpointUrl: "https://ms-b.turso.io", authToken: "tb", storageRole: "offload", syncScopes: ["comments"]
      })).json();
      const targetB = resB.target;

      // #1: forceRewriteBody while offload active still writes main R2 html/{pk}/{hash}
      const forceRes = await callWorker(envMs, "/ingest/content", authJson("test-secret", {
        pk: "answer:99020",
        sourceType: "answer",
        sourceId: "99020",
        title: "Switchback & TwoPhase",
        sourceUrl: "https://www.zhihu.com/question/1/answer/99020",
        contentHtml: "<p>Repaired canonical HTML</p>",
        forceRewriteBody: true
      }));
      assert.equal(forceRes.status, 200);
      const forceJson = await forceRes.json();
      assert.equal(forceJson.offloadedTo, "MS-A", "forceRewriteBody should succeed on offload MS-A");
      const savedContentRow = envMs.DB.sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = 'answer:99020'`).get();
      const mainR2Copy = await envMs.BUCKET.get(`html/answer:99020/${savedContentRow.content_hash}`);
      assert.ok(mainR2Copy, "forceRewriteBody must retain & overwrite main R2 HTML copy even when offloaded");
      assert.match(await mainR2Copy.text(), /Repaired canonical HTML/);

      // #4(a): 2-phase flush puts child_comment_blobs strictly before comment_threads (verified while blob write is suspended)
      executedBatchesOnA.length = 0;
      suspendBlobOnA = true;
      const blobStarted = new Promise(resolve => {
        onBlobSuspended = resolve;
      });
      const sync1Promise = callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-sb"],
        roots: [{
          id: "r-sb", author: "U", content: "Root", likes: 1, childCount: 1, isChildrenComplete: true,
          children: [{ id: "c-x", parentId: "r-sb", author: "X", content: "child-X", likes: 1 }]
        }]
      }));
      await blobStarted;
      await new Promise(r => setTimeout(r, 20));
      assert.equal(
        executedBatchesOnA.some(sqls => sqls.some(s => /comment_threads/i.test(s))),
        false,
        "comment_threads must NOT be flushed before child_comment_blobs phase completes"
      );
      suspendBlobOnA = false;
      releaseSuspendedBlob?.();
      const sync1 = await sync1Promise;
      assert.equal(sync1.status, 200);
      const blobBatchIdx = executedBatchesOnA.findIndex(sqls => sqls.some(s => /child_comment_blobs/i.test(s)));
      const threadBatchIdx = executedBatchesOnA.findIndex(sqls => sqls.some(s => /comment_threads/i.test(s)));
      assert.ok(blobBatchIdx >= 0 && threadBatchIdx > blobBatchIdx, "Blob write phase must precede comment_threads write phase");

      // #4(b): blob flush failure (HTTP 500) must abort phase 1 without issuing any comment_threads write on A
      executedBatchesOnA.length = 0;
      failBlobOnA = true;
      const syncFail = await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-sb-fail"],
        roots: [{
          id: "r-sb-fail", author: "U", content: "RootFail", likes: 1, childCount: 1, isChildrenComplete: true,
          children: [{ id: "c-fail", parentId: "r-sb-fail", author: "F", content: "child-F", likes: 1 }]
        }]
      }));
      failBlobOnA = false;
      assert.equal(syncFail.status, 200);
      assert.equal(
        executedBatchesOnA.some(sqls => sqls.some(s => /INTO comment_threads/i.test(s))),
        false,
        "Failed child_comment_blobs flush must NOT issue comment_threads writes"
      );

      // Fail phase 2 on A and ensure previous complete state works only when both phases succeed (test partial phase error propagation)
      // Simulate failover to B writing [X, Y] at T2 > T1:
      await saveTarget({ ...targetA, id: targetA.id, enabled: false, authToken: "ta" });
      await new Promise(r => setTimeout(r, 10));
      const syncB = await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-sb"],
        roots: [{
          id: "r-sb", author: "U", content: "Root", likes: 1, childCount: 2, isChildrenComplete: true,
          children: [
            { id: "c-x", parentId: "r-sb", author: "X", content: "child-X", likes: 1 },
            { id: "c-y", parentId: "r-sb", author: "Y", content: "child-Y", likes: 2 }
          ]
        }]
      }));
      assert.equal(syncB.status, 200);

      // #5: Re-enable A at higher priority & sync [X, Z] (Y deleted on Zhihu). A already had is_complete=1!
      await saveTarget({ ...targetA, id: targetA.id, enabled: true, authToken: "ta" });
      const syncBack = await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-sb"],
        roots: [{
          id: "r-sb", author: "U", content: "Root", likes: 1, childCount: 2, isChildrenComplete: true,
          children: [
            { id: "c-x", parentId: "r-sb", author: "X", content: "child-X", likes: 1 },
            { id: "c-z", parentId: "r-sb", author: "Z", content: "child-Z", likes: 3 }
          ]
        }]
      }));
      assert.equal(syncBack.status, 200);
      const mergedBlobA = JSON.parse(dbA.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-sb'`).get().payload_json);
      assert.equal(mergedBlobA.children.find(c => c.id === "c-y")?.isDeleted, true, "Switching back to A with is_complete=1 must preserve B's c-y as isDeleted");
      assert.ok(mergedBlobA.children.some(c => c.id === "c-z"), "New c-z must also be saved on A");

      // #5 stale fast-path check: B gets newer c-w at T3, then Y/W deleted so A receives exact old incoming [X, Z]
      await saveTarget({ ...targetA, id: targetA.id, enabled: false, authToken: "ta" });
      await new Promise(r => setTimeout(r, 10));
      await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-sb"],
        roots: [{
          id: "r-sb", author: "U", content: "Root", likes: 1, childCount: 3, isChildrenComplete: true,
          children: [
            { id: "c-x", parentId: "r-sb", author: "X", content: "child-X", likes: 1 },
            { id: "c-z", parentId: "r-sb", author: "Z", content: "child-Z", likes: 3 },
            { id: "c-w", parentId: "r-sb", author: "W", content: "child-W", likes: 4 }
          ]
        }]
      }));
      await saveTarget({ ...targetA, id: targetA.id, enabled: true, authToken: "ta" });
      await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-sb"],
        roots: [{
          id: "r-sb", author: "U", content: "Root", likes: 1, childCount: 2, isChildrenComplete: true,
          children: [
            { id: "c-x", parentId: "r-sb", author: "X", content: "child-X", likes: 1 },
            { id: "c-z", parentId: "r-sb", author: "Z", content: "child-Z", likes: 3 }
          ]
        }]
      }));
      const staleFastBlobA = JSON.parse(dbA.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-sb'`).get().payload_json);
      assert.equal(staleFastBlobA.children.find(c => c.id === "c-w")?.isDeleted, true, "Matching old incoming_hash on A must NOT skip newer B history c-w");

      // #3: fetchOtherExternalChildHistory merges union & picks newer timestamp regardless of config order
      // Seed root 'r-ts': target B (index 1, newer timestamp 2026-03-01) has updated text vs target A (index 0, older 2026-01-01)
      dbA.prepare(
        `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
         VALUES ('r-ts', 'answer:99020', ?, 0, '2026-01-01T00:00:00Z')`
      ).run(JSON.stringify({
        children: [{ id: "c-dup", parentId: "r-ts", author: "U", content: "Old A", likes: 1 }],
        complete: false,
        updatedAt: "2026-01-01T00:00:00Z"
      }));
      dbA.prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
         VALUES ('c-flat-newer', 'answer:99020', 'r-ts', 'Flat', 'Flat newest', 2, 'hf', '2026-01-01T00:00:00Z', '2026-04-01T00:00:00Z', 0)`
      ).run();
      dbB.prepare(
        `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
         VALUES ('r-ts', 'answer:99020', ?, 0, '2026-03-01T00:00:00Z')`
      ).run(JSON.stringify({
        children: [
          { id: "c-dup", parentId: "r-ts", author: "U", content: "Newer B", likes: 9 },
          { id: "c-flat-newer", parentId: "r-ts", author: "Flat", content: "Older B flat copy", likes: 1 }
        ],
        complete: false,
        updatedAt: "2026-03-01T00:00:00Z"
      }));
      const histRes = await dbMod.dbContext.run(envMs.DB, () =>
        commentsSharedMod.fetchOtherExternalChildHistory({
          bucket: envMs.BUCKET,
          contentPk: "answer:99020",
          rootIds: ["r-ts"]
        })
      );
      const tsList = histRes.childrenByRoot.get("r-ts") || [];
      assert.equal(tsList.find(c => c.id === "c-dup")?.content, "Newer B", "Newer timestamp in B must win over older A even if A has higher target priority");
      assert.equal(tsList.find(c => c.id === "c-flat-newer")?.content, "Flat newest", "Newer flat row last_seen_at must win over older blob");

      // #6: anchor count update preserved when otherLiveRootsRes.failed and removedRow != null
      dbA.prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
         VALUES ('r-anchor', 'answer:99020', NULL, 'Anchor', 'Anchor body', 1, 'ha', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 5)`
      ).run();
      dbA.prepare(
        `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
         VALUES ('r-anchor', 'answer:99020', 'childcomments/r-anchor.json', 5, 0, 'th-anchor', '', '[]', '2026-01-01T00:00:00Z')`
      ).run();
      shardBDown = true;
      const anchorSync = await dbMod.dbContext.run(envMs.DB, () =>
        writeOffloadMod.replaceCommentsByRootOffloaded(
          {
            contentPk: "answer:99020",
            partial: false,
            allRootIds: ["r-anchor"],
            roots: [{ id: "r-anchor", author: "Anchor", content: "Anchor body", likes: 1, childCount: 10, isChildrenComplete: false, children: [] }]
          },
          targetA,
          { BUCKET: envMs.BUCKET, DB: envMs.DB }
        )
      );
      assert.equal(anchorSync.offloadedCounts.threadUpserts >= 1, true);
      const anchorAfter = dbA.prepare(`SELECT child_count, is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r-anchor'`).get();
      assert.equal(anchorAfter.child_count, 10, "Removed threadCountOnlyKeepRow must still update comment_threads.child_count");
      assert.equal(anchorAfter.is_complete, 0);
      assert.equal(anchorAfter.incoming_hash, "");

      // #5 write-main.ts switchback check: disable A & B -> main has old is_complete=1 -> enable B write [X, M] -> disable B -> write-main merges M!
      shardBDown = false;
      await saveTarget({ ...targetA, id: targetA.id, enabled: false, authToken: "ta" });
      await saveTarget({ ...targetB, id: targetB.id, enabled: false, authToken: "tb" });
      await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-wm"],
        roots: [{ id: "r-wm", author: "WM", content: "WM", likes: 1, childCount: 1, isChildrenComplete: true, children: [{ id: "c-m1", parentId: "r-wm", author: "M1", content: "m1", likes: 1 }] }]
      }));
      await saveTarget({ ...targetB, id: targetB.id, enabled: true, authToken: "tb" });
      await new Promise(r => setTimeout(r, 10));
      await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-wm"],
        roots: [{
          id: "r-wm", author: "WM", content: "WM", likes: 1, childCount: 2, isChildrenComplete: true,
          children: [
            { id: "c-m1", parentId: "r-wm", author: "M1", content: "m1", likes: 1 },
            { id: "c-m2", parentId: "r-wm", author: "M2", content: "m2", likes: 2 }
          ]
        }]
      }));
      // Now make B archive (readable but inactive for writes) -> fallback writes to write-main with [c-m1, c-m3]
      await saveTarget({ ...targetB, id: targetB.id, storageRole: "archive", authToken: "tb" });
      await callWorker(envMs, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:99020",
        partial: false,
        allRootIds: ["r-wm"],
        roots: [{
          id: "r-wm", author: "WM", content: "WM", likes: 1, childCount: 2, isChildrenComplete: true,
          children: [
            { id: "c-m1", parentId: "r-wm", author: "M1", content: "m1", likes: 1 },
            { id: "c-m3", parentId: "r-wm", author: "M3", content: "m3", likes: 3 }
          ]
        }]
      }));
      const mainBlobWm = JSON.parse(await (await envMs.BUCKET.get("childcomments/r-wm.json")).text());
      assert.equal(mainBlobWm.children.find(c => c.id === "c-m2")?.isDeleted, true, "write-main switchback must preserve B's c-m2 as isDeleted");
    } finally {
      globalThis.fetch = origFetchMs;
      dbA.close();
      dbB.close();
    }
  }

  // #8 (drain uses effectiveTake) + #9 (outer abort no failure count) + #10 (HEAD precheck budget) + #11 (/api/images/* early stop & no 404 neg-cache)
  {
    const envImg = makeEnv();
    await envImg.DB.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
       VALUES ('answer:99030', 'answer', '99030', 'Img Fixes', 'https://www.zhihu.com/question/1/answer/99030', '', 'hi', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run();
    const tImg1 = (await (await callWorker(envImg, "/api/auth/external-targets", authJson("test-secret", {
      name: "Img1", provider: "backblaze_b2", endpointUrl: "https://s3.us-west-004.backblazeb2.com", databaseId: "b1-img", accessKeyId: "a1", authToken: "s1", storageRole: "offload", syncScopes: ["images"]
    }))).json()).target;
    await callWorker(envImg, "/api/auth/external-targets", authJson("test-secret", {
      name: "Img2", provider: "backblaze_b2", endpointUrl: "https://s3.us-west-004.backblazeb2.com", databaseId: "b2-img", accessKeyId: "a2", authToken: "s2", storageRole: "archive", syncScopes: ["images"]
    }));
    await callWorker(envImg, "/api/auth/external-targets", authJson("test-secret", {
      name: "Img3", provider: "backblaze_b2", endpointUrl: "https://s3.us-west-004.backblazeb2.com", databaseId: "b3-img", accessKeyId: "a3", authToken: "s3", storageRole: "archive", syncScopes: ["images"]
    }));
    for (let i = 1; i <= 4; i++) {
      await envImg.DB.prepare(
        `INSERT INTO image_tasks (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
         VALUES ('answer:99030', ?, ?, 'pending', 0, ?, ?)`
      ).bind(`https://pic1.zhimg.com/v2-drain-${i}.png`, `images/${"a".repeat(63)}${i}.png`, `2026-01-01T00:00:0${i}Z`, `2026-01-01T00:00:0${i}Z`).run();
    }

    const negCacheWrites = [];
    const origCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        match: async () => undefined,
        put: async (url, res) => { negCacheWrites.push({ url, status: res.status }); }
      }
    };

    let b2Mode = "hang_on_b2_b3";
    const abortedUrls = [];
    let hangPutStartedCount = 0;
    let onHangPutSubscribed = null;
    const origFetchImg = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (init.method || "GET").toUpperCase();
      if (url.startsWith("https://pic1.zhimg.com/")) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]), { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.startsWith("https://s3.us-west-004.backblazeb2.com/b1-img/")) {
        if (method === "HEAD") return new Response(null, { status: 404 });
        if (method === "PUT") {
          if (b2Mode === "hang_put") {
            hangPutStartedCount += 1;
            return await new Promise((_, reject) => {
              init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
              onHangPutSubscribed?.();
            });
          }
          return new Response(null, { status: 200 });
        }
        if (method === "GET") {
          if (b2Mode === "err_b1") return new Response("err", { status: 500 });
          if (b2Mode === "clean_404") return new Response("not found", { status: 404 });
          await new Promise(r => setTimeout(r, 15));
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]), { status: 200, headers: { "content-type": "image/png" } });
        }
      }
      if (url.startsWith("https://s3.us-west-004.backblazeb2.com/b2-img/") || url.startsWith("https://s3.us-west-004.backblazeb2.com/b3-img/")) {
        if (method === "HEAD") return new Response(null, { status: 404 });
        if (b2Mode === "clean_404") return new Response("not found", { status: 404 });
        if (init.signal?.aborted) {
          abortedUrls.push(url);
          throw new Error("aborted");
        }
        return await new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => {
            abortedUrls.push(url);
            reject(new Error("aborted"));
          }, { once: true });
        });
      }
      return origFetchImg(input, init);
    };

    try {
      // #8: drainImageTasks with limitPerBatch=4, maxTotal=4, 3 buckets (take=2) drains all 4 tasks!
      const drainSummary = await dbMod.dbContext.run(envImg.DB, () => imageTasksMod.drainImageTasks(envImg.BUCKET, 4, 4));
      assert.equal(drainSummary.claimed, 4, "drainImageTasks must drain all 4 tasks across tightened take=2 batches");
      assert.equal(drainSummary.done, 4);

      // #11(a): early termination — b1 returns immediately while b2/b3 hang -> fast 200 & aborts b2/b3!
      const earlyStart = Date.now();
      const earlyRes = await callWorker(envImg, `/api/images/${"b".repeat(64)}.png`);
      const earlyMs = Date.now() - earlyStart;
      assert.equal(earlyRes.status, 200);
      assert.ok(earlyMs < 500, `Expected immediate return without waiting slow peer, took ${earlyMs}ms`);
      assert.equal(abortedUrls.length, 2, "Hanging peer probes must be aborted immediately");

      // #11(b): b1 returns 500 -> miss must NOT cache 404 negatively (Cache-Control: no-store)
      b2Mode = "err_b1";
      negCacheWrites.length = 0;
      const errMissRes = await callWorker(envImg, `/api/images/${"c".repeat(64)}.png`);
      assert.equal(errMissRes.status, 404);
      assert.equal(errMissRes.headers.get("cache-control"), "no-store");
      assert.equal(negCacheWrites.length, 0, "Errored/incomplete probe must NOT write 404 negative cache");

      // Clean 404 from all buckets -> writes 404 negative cache
      b2Mode = "clean_404";
      const cleanMissRes = await callWorker(envImg, `/api/images/${"d".repeat(64)}.png`);
      assert.equal(cleanMissRes.status, 404);
      assert.equal(cleanMissRes.headers.get("cache-control"), "public, max-age=30");
      assert.equal(negCacheWrites.length, 1);

      // #9: outer abort during offload PUT must NOT invoke onOffloadFailure / trip quarantine & still fall back to bucket.put
      const tImg1Creds = { ...tImg1, accessKeyId: "a1", authToken: "s1" };
      b2Mode = "hang_put";
      hangPutStartedCount = 0;
      let offloadFailureCallbacks = 0;
      const abortCtrl = new AbortController();
      onHangPutSubscribed = () => {
        onHangPutSubscribed = null;
        queueMicrotask(() => abortCtrl.abort());
      };
      const abortFallbackRes = await imagesModTop.localizeImageDetailed(
        "https://pic1.zhimg.com/v2-outer-abort-test.png",
        envImg.BUCKET,
        "original",
        abortCtrl.signal,
        {
          offloadTargets: [tImg1Creds, tImg1Creds, tImg1Creds],
          readableTargets: [],
          onOffloadFailure: () => { offloadFailureCallbacks += 1; }
        }
      );
      assert.equal(hangPutStartedCount, 1, "Outer abort right after listener hook must stop after 1st PUT attempt");
      assert.equal(offloadFailureCallbacks, 0, "Outer abort must not trigger onOffloadFailure callback");
      assert.equal(authMod.isExternalWriteQuarantined(tImg1Creds), false, "Outer abort must not record target failure/quarantine");
      assert.ok(abortFallbackRes.localPath, "Outer abort after download must fall back to main R2 and return localPath");
      const abortFallbackObj = await envImg.BUCKET.get(`images/${abortFallbackRes.localPath.slice("/api/images/".length)}`);
      assert.ok(abortFallbackObj, "Main R2 bucket must store the fallback image object after outer abort");

      // #10: HEAD precheck independent short budget (60ms) preserves outer 400ms download signal & writes main R2
      b2Mode = "hang_all_head";
      globalThis.fetch = async (input, init = {}) => {
        const url = typeof input === "string" ? input : input.url;
        const method = (init.method || "GET").toUpperCase();
        if (url.startsWith("https://pic1.zhimg.com/")) {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 8]), { status: 200, headers: { "content-type": "image/png" } });
        }
        if (method === "HEAD") {
          return await new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("head aborted")), { once: true });
          });
        }
        return new Response("Not Found", { status: 404 });
      };
      const fiveTargets = Array.from({ length: 5 }, (_, idx) => ({
        ...tImg1Creds,
        id: `hang-head-${idx}`,
        name: `Hang-${idx}`,
        databaseId: `hang-${idx}`
      }));
      const outerTaskCtrl = new AbortController();
      const outerTimer = setTimeout(() => outerTaskCtrl.abort(), 400);
      try {
        const precheckRes = await imagesModTop.localizeImageDetailed(
          "https://pic1.zhimg.com/v2-precheck-budget-ok.png",
          envImg.BUCKET,
          "original",
          outerTaskCtrl.signal,
          {
            offloadTargets: [],
            mirrorTargets: [],
            readableTargets: fiveTargets.map(t => ({ ...t, storageRole: "archive" })),
            headPrecheckBudgetMs: 60
          }
        );
        // Wait — test offloadTargets with 5 hanging targets specifically:
        const precheckOffloadRes = await imagesModTop.localizeImageDetailed(
          "https://pic1.zhimg.com/v2-precheck-budget-offload.png",
          envImg.BUCKET,
          "original",
          outerTaskCtrl.signal,
          {
            offloadTargets: fiveTargets,
            mirrorTargets: [],
            readableTargets: [],
            headPrecheckBudgetMs: 60
          }
        );
        assert.ok(precheckRes.localPath, "Archive precheck budget timeout must still proceed to download");
        assert.ok(precheckOffloadRes.localPath, "5-offload HEAD timeout must stay inside precheck budget & finish download");
        assert.equal(outerTaskCtrl.signal.aborted, false, "Outer download signal must remain un-aborted");
      } finally {
        clearTimeout(outerTimer);
      }
    } finally {
      globalThis.fetch = origFetchImg;
      globalThis.caches = origCaches;
    }
  }

  // #12: S3 doneLog Map<key, latestEtag> re-uploads reverted A -> B -> A key
  {
    const s3Dir = path.join(tempDir, "s3-revert-etag");
    mkdirSync(s3Dir, { recursive: true });
    const blobFile = path.join(s3Dir, "obj.bin");
    writeFileSync(blobFile, Buffer.from("reverted-payload-A"));
    const doneLog = path.join(s3Dir, "s3-done.jsonl");
    writeFileSync(doneLog, "images/k1.png\tetag-A\nimages/k1.png\tetag-B\n", "utf8");
    const putKeys = [];
    const origFetchS3 = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://s3.us-west-004.backblazeb2.com/test-bucket/")) {
        putKeys.push({ method: init.method, url });
        return new Response(null, { status: 200 });
      }
      return origFetchS3(input, init);
    };
    try {
      const run1 = await fedMod.uploadManifestToS3({
        manifest: [{ key: "images/k1.png", etag: "etag-A", blobPath: blobFile, contentType: "image/png" }],
        prefixes: ["images"],
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        bucket: "test-bucket",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        region: "us-west-004",
        concurrency: 1,
        doneLogPath: doneLog,
        runPool: fedMod.runPool,
        withRetry: fedMod.withRetry,
        fmtInt: n => String(n),
        fmtBytes: n => `${n} B`
      });
      assert.equal(run1.uploaded, 1, "Reverted A -> B -> A key must be re-uploaded");
      assert.equal(putKeys.length, 1);

      const run2 = await fedMod.uploadManifestToS3({
        manifest: [{ key: "images/k1.png", etag: "etag-A", blobPath: blobFile, contentType: "image/png" }],
        prefixes: ["images"],
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        bucket: "test-bucket",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        region: "us-west-004",
        concurrency: 1,
        doneLogPath: doneLog,
        runPool: fedMod.runPool,
        withRetry: fedMod.withRetry,
        fmtInt: n => String(n),
        fmtBytes: n => `${n} B`
      });
      assert.equal(run2.uploaded, 0, "Matching latest etag-A on subsequent run must be skipped");
    } finally {
      globalThis.fetch = origFetchS3;
    }
  }

  // #13: buildDryRunFollowUpCommands preserves filter options for all profiles
  {
    const fedCmds = fedMod.buildDryRunFollowUpCommands(
      {
        profile: "federated",
        r2Prefixes: ["html"],
        includeDoneFlag: true,
        skipDoneFlag: false,
        maxShardMb: 360,
        concurrency: 8,
        chunkRows: 2000,
        chunkMb: 5,
        s3Prefixes: ["images", "covers"],
        skipR2Wipe: true,
        tursoIncludeChildBlobs: true,
        allowMissingBlobs: true
      },
      { concurrency: true }
    );
    assert.ok(fedCmds.exportCmd.includes("--profile=federated"));
    assert.ok(fedCmds.exportCmd.includes("--r2-prefixes=html"));
    assert.ok(!fedCmds.exportCmd.includes("html,childcomments"), "Explicit --r2-prefixes must NOT be overwritten by federated default");
    assert.ok(fedCmds.exportCmd.includes("--include-done-image-tasks"));
    assert.ok(fedCmds.exportCmd.includes("--allow-missing-blobs"));
    assert.ok(fedCmds.executeRemoteCmd.includes("--skip-r2-wipe"));
    assert.ok(fedCmds.uploadTursoCmd.includes("--turso-include-child-blobs"));
    assert.ok(fedCmds.uploadTursoCmd.includes("--allow-missing-blobs"), "Turso command must preserve --allow-missing-blobs when child blobs are included");
    assert.ok(fedCmds.uploadS3Cmd.includes("--s3-prefixes=images,covers"));
    assert.ok(fedCmds.uploadS3Cmd.includes("--allow-missing-blobs"), "S3 command must preserve --allow-missing-blobs");

    const fedWithoutBlobsCmds = fedMod.buildDryRunFollowUpCommands(
      {
        profile: "federated",
        r2Prefixes: ["html"],
        includeDoneFlag: false,
        skipDoneFlag: false,
        maxShardMb: 360,
        concurrency: 8,
        chunkRows: 2000,
        chunkMb: 5,
        s3Prefixes: ["images"],
        tursoIncludeChildBlobs: false,
        allowMissingBlobs: true
      },
      {}
    );
    assert.ok(!fedWithoutBlobsCmds.uploadTursoCmd.includes("--allow-missing-blobs"), "Turso command must omit --allow-missing-blobs when --turso-include-child-blobs is disabled");
    assert.ok(fedWithoutBlobsCmds.uploadS3Cmd.includes("--allow-missing-blobs"), "S3 command must still preserve --allow-missing-blobs even when Turso child blobs are disabled");

    const shardedCmds = fedMod.buildDryRunFollowUpCommands(
      {
        profile: "cf-sharded",
        r2Prefixes: ["html", "md"],
        includeDoneFlag: false,
        skipDoneFlag: true,
        maxShardMb: 240,
        concurrency: 16,
        chunkRows: 2000,
        chunkMb: 5,
        s3Prefixes: ["images"]
      },
      { maxShardMb: true }
    );
    assert.ok(shardedCmds.exportCmd.includes("--profile=cf-sharded"));
    assert.ok(shardedCmds.exportCmd.includes("--max-shard-mb=240"));
    assert.ok(shardedCmds.exportCmd.includes("--r2-prefixes=html,md"));
    assert.ok(shardedCmds.exportCmd.includes("--skip-done-image-tasks"));
    assert.deepEqual(shardedCmds.commands, [shardedCmds.exportCmd, shardedCmds.executeRemoteCmd, shardedCmds.executeShardCmd]);
  }
});

test("PR #25 6 follow-up fixes: per-child timestamps, pre-batch image budget & coalescing, head batch timeout split", async () => {
  const imageTasksMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "image-tasks.ts"), workerOverrides));
  const storeMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "external-storage", "store.ts"), workerOverrides));

  // Fix #1: fetchOtherExternalChildHistory preserves per-child itemTsById without polluting ChildCommentRecord,
  // and mergeChildSourcesByTimestamp avoids letting a newer sibling reply promote an older reply's timestamp.
  {
    const envTs = makeEnv();
    const remoteSchemaSql = readFileSync(path.join(workerSrc, "services", "external-storage", "remote-sql.ts"), "utf8");
    const ddlMatches = [...remoteSchemaSql.matchAll(/`((?:CREATE TABLE|CREATE INDEX)[^`]+)`/g)].map(m => m[1]);
    const dbB = new Database(":memory:");
    dbB.exec(ddlMatches.join(";\n"));
    // Shard-B has two flat child replies under r-perchild: c-old seen at T1, sibling c-new seen at T3
    const t1Iso = "2026-01-01T00:01:00.000Z";
    const t2Iso = "2026-01-01T00:02:00.000Z";
    const t3Iso = "2026-01-01T00:03:00.000Z";
    dbB.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_author, is_deleted, comment_hash, first_seen_at, last_seen_at)
      VALUES
        ('c-old', 'answer:99100', 'r-perchild', 'AuthorOld', 'Shard-B T1 stale c-old', 1, 0, 0, 'h1', ?, ?),
        ('c-new', 'answer:99100', 'r-perchild', 'AuthorNew', 'Shard-B T3 c-new', 2, 0, 0, 'h2', ?, ?)
    `).run(t1Iso, t1Iso, t3Iso, t3Iso);

    const execTursoLocal = (sqliteDb, requests) => requests.map(r => {
      if (r.type === "close") return { type: "ok", response: { type: "close" } };
      const sql = r.stmt.sql;
      const args = (r.stmt.args || []).map(a =>
        a.type === "null" ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : a.value
      );
      const stmt = sqliteDb.prepare(sql);
      if (stmt.reader) {
        const cols = stmt.columns().map(c => ({ name: c.name }));
        const rawRows = stmt.raw().all(...args);
        const rows = rawRows.map(row => row.map(v => {
          if (v === null || v === undefined) return { type: "null" };
          if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "float", value: String(v) };
          return { type: "text", value: String(v) };
        }));
        return { type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0 } } };
      }
      const info = stmt.run(...args);
      return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://perchild-b.turso.io/v2/pipeline")) {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execTursoLocal(dbB, body.requests) }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return origFetch(input, init);
    };

    try {
      await callWorker(envTs, "/api/auth/external-targets", authJson("test-secret", {
        name: "PerChild-B",
        provider: "turso",
        endpointUrl: "https://perchild-b.turso.io",
        authToken: "tb",
        storageRole: "archive",
        syncScopes: ["comments"]
      }));

      const history = await dbMod.dbContext.run(envTs.DB, () =>
        commentsSharedMod.fetchOtherExternalChildHistory({
          bucket: envTs.BUCKET,
          contentPk: "answer:99100",
          rootIds: ["r-perchild"]
        })
      );
      assert.equal(history.failed, false);
      assert.equal(history.latestTsByRoot.get("r-perchild"), Date.parse(t3Iso));
      const perChildTs = history.childTsByRoot.get("r-perchild");
      assert.ok(perChildTs, "childTsByRoot must be populated for r-perchild");
      assert.equal(perChildTs.get("c-old"), Date.parse(t1Iso), "c-old must keep its own T1 timestamp rather than sibling T3");
      assert.equal(perChildTs.get("c-new"), Date.parse(t3Iso));

      const bRecords = history.childrenByRoot.get("r-perchild") || [];
      for (const rec of bRecords) {
        assert.equal("tsMs" in rec, false, "Internal tsMs must NEVER pollute ChildCommentRecord");
        assert.equal("itemTsById" in rec, false, "Internal metadata must NEVER pollute ChildCommentRecord");
      }

      const merged = commentsSharedMod.mergeChildSourcesByTimestamp([
        {
          children: bRecords,
          tsMs: history.latestTsByRoot.get("r-perchild") ?? null,
          itemTsById: perChildTs
        },
        {
          children: [{ id: "c-old", parentId: "r-perchild", author: "AuthorOld", content: "Main T2 newer c-old", likes: 9 }],
          tsMs: Date.parse(t2Iso)
        }
      ]);
      assert.equal(merged.find(c => c.id === "c-old")?.content, "Main T2 newer c-old", "c-old must pick T2 over T1 instead of being overridden by sibling T3");
      assert.equal(merged.find(c => c.id === "c-new")?.content, "Shard-B T3 c-new", "c-new from Shard-B must be preserved");
    } finally {
      globalThis.fetch = origFetch;
      dbB.close();
    }
  }

  // Fix #2: Pre-batch subrequest budget reservation (0 external buckets & 12 external buckets + cold-start coalescing)
  {
    // (a) 0 external buckets: oversized limit=20 is clamped BEFORE claimImageTasks, and tight budget stops drain before Batch 2 claim
    const envZero = makeEnv();
    storeMod.invalidateExternalTargetsCache();
    imageTasksMod.resetImageQualityCache();
    await envZero.DB.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
       VALUES ('answer:99110', 'answer', '99110', 'Zero Buckets Budget', 'https://www.zhihu.com/question/1/answer/99110', '', 'hz', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run();
    for (let i = 1; i <= 12; i++) {
      await envZero.DB.prepare(
        `INSERT INTO image_tasks (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
         VALUES ('answer:99110', ?, ?, 'pending', 0, ?, ?)`
      ).bind(`https://pic1.zhimg.com/v2-zero-${i}.png`, `images/${"1".repeat(62)}${String(i).padStart(2, "0")}.png`, `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`, `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`).run();
    }

    const origFetchZero = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://pic1.zhimg.com/")) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]), { status: 200, headers: { "content-type": "image/png" } });
      }
      return origFetchZero(input, init);
    };
    try {
      const batchRes = await dbMod.dbContext.run(envZero.DB, () => imageTasksMod.processImageBatch(envZero.BUCKET, 20));
      assert.ok(batchRes.claimed >= 1 && batchRes.claimed <= 8, `0-bucket batch limit=20 must be clamped <=8 under 48 subrequest budget (got ${batchRes.claimed})`);
      assert.equal(batchRes.done, batchRes.claimed);

      const pendingCountBefore = envZero.DB.sqlite.prepare(`SELECT COUNT(*) AS c FROM image_tasks WHERE status = 'pending'`).get().c;
      const drainZero = await dbMod.dbContext.run(envZero.DB, () => imageTasksMod.drainImageTasks(envZero.BUCKET, 10, 12, 12));
      assert.equal(drainZero.claimed, 1, "Budget=12 with warm caches allows only 1 task (3+1+5=9 <= 12) and stops before Batch 2");
      const pendingCountAfter = envZero.DB.sqlite.prepare(`SELECT COUNT(*) AS c FROM image_tasks WHERE status = 'pending'`).get().c;
      assert.equal(pendingCountAfter, pendingCountBefore - 1);
    } finally {
      globalThis.fetch = origFetchZero;
    }

    // (b) 12 external buckets (6 offload + 4 mirror + 2 archive): cold-start coalescing hits R2 targets once,
    // and Batch 1 itself clamps effectiveTake from 2 -> 1 before claimImageTasks & stops before Batch 2.
    const envMany = makeEnv();
    await envMany.DB.prepare(
      `INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_hash, first_seen_at, last_seen_at)
       VALUES ('answer:99111', 'answer', '99111', 'Many Buckets Budget', 'https://www.zhihu.com/question/1/answer/99111', '', 'hm', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run();
    for (let i = 0; i < 6; i++) {
      await callWorker(envMany, "/api/auth/external-targets", authJson("test-secret", {
        name: `Many-Off-${i}`, provider: "backblaze_b2", endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: `many-off-${i}`, accessKeyId: `ak-${i}`, authToken: `sk-${i}`, storageRole: "offload", syncScopes: ["images"]
      }));
    }
    for (let i = 0; i < 4; i++) {
      await callWorker(envMany, "/api/auth/external-targets", authJson("test-secret", {
        name: `Many-Mir-${i}`, provider: "backblaze_b2", endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: `many-mir-${i}`, accessKeyId: `ak-m${i}`, authToken: `sk-m${i}`, storageRole: "mirror", syncScopes: ["images"]
      }));
    }
    for (let i = 0; i < 2; i++) {
      await callWorker(envMany, "/api/auth/external-targets", authJson("test-secret", {
        name: `Many-Arch-${i}`, provider: "backblaze_b2", endpointUrl: "https://s3.us-west-004.backblazeb2.com",
        databaseId: `many-arch-${i}`, accessKeyId: `ak-a${i}`, authToken: `sk-a${i}`, storageRole: "archive", syncScopes: ["images"]
      }));
    }
    for (let i = 1; i <= 3; i++) {
      await envMany.DB.prepare(
        `INSERT INTO image_tasks (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
         VALUES ('answer:99111', ?, ?, 'pending', 0, ?, ?)`
      ).bind(`https://pic1.zhimg.com/v2-many-${i}.png`, `images/${"2".repeat(62)}${String(i).padStart(2, "0")}.png`, `2026-01-01T00:00:0${i}Z`, `2026-01-01T00:00:0${i}Z`).run();
    }

    storeMod.invalidateExternalTargetsCache();
    imageTasksMod.resetImageQualityCache();
    let r2TargetsGetCount = 0;
    const origManyGet = envMany.BUCKET.get.bind(envMany.BUCKET);
    envMany.BUCKET.get = async key => {
      if (key === "meta/external_storage_targets.json") r2TargetsGetCount += 1;
      return origManyGet(key);
    };
    let claimSelectCount = 0;
    const origManyPrepare = envMany.DB.prepare.bind(envMany.DB);
    envMany.DB.prepare = sql => {
      if (/FROM image_tasks\s+WHERE status = 'pending'/i.test(sql)) claimSelectCount += 1;
      return origManyPrepare(sql);
    };

    const origFetchMany = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (init.method || "GET").toUpperCase();
      if (url.startsWith("https://pic1.zhimg.com/")) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6]), { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.startsWith("https://s3.us-west-004.backblazeb2.com/")) {
        return new Response(null, { status: method === "HEAD" ? 404 : 200 });
      }
      return origFetchMany(input, init);
    };
    try {
      const drainMany = await dbMod.dbContext.run(envMany.DB, () => imageTasksMod.drainImageTasks(envMany.BUCKET, 4, 4));
      assert.equal(r2TargetsGetCount, 1, "Cold-start concurrent target reads must coalesce to 1 R2 read instead of 3");
      assert.equal(drainMany.claimed, 1, "12-bucket perImageCost=23 must tighten Batch 1 itself to take=1 & stop before Batch 2");
      assert.equal(drainMany.done, 1);
      assert.equal(claimSelectCount, 1, "Stopped Batch 2 must NOT call claimImageTasks when budget cannot fit 1 task");
      const remainingPending = envMany.DB.sqlite.prepare(`SELECT COUNT(*) AS c FROM image_tasks WHERE status = 'pending'`).get().c;
      assert.equal(remainingPending, 2);
    } finally {
      globalThis.fetch = origFetchMany;
    }
  }

  // Fix #3: headAnyExternalTarget splits remaining budget across remaining batches so hanging batches 0..1 don't starve target #9
  {
    const envHead = makeEnv();
    const nineTargets = Array.from({ length: 9 }, (_, idx) => ({
      id: `split-head-${idx}`,
      name: `Split-${idx}`,
      provider: "backblaze_b2",
      enabled: true,
      syncScopes: ["images"],
      storageRole: "offload",
      overflowThresholdRows: 0,
      endpointUrl: "https://s3.us-west-004.backblazeb2.com",
      databaseId: `split-bucket-${idx}`,
      accessKeyId: `ak-${idx}`,
      authToken: `sk-${idx}`,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z"
    }));
    const headCalls = [];
    let zhihuFetched = false;
    const origFetchHead = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://s3.us-west-004.backblazeb2.com/split-bucket-8/")) {
        headCalls.push("split-bucket-8");
        return new Response(null, { status: 200 });
      }
      if (url.startsWith("https://s3.us-west-004.backblazeb2.com/split-bucket-")) {
        const idx = url.match(/split-bucket-(\d+)/)?.[1] ?? "?";
        headCalls.push(`split-bucket-${idx}`);
        return await new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("batch head slice aborted")), { once: true });
        });
      }
      if (url.startsWith("https://pic1.zhimg.com/")) {
        zhihuFetched = true;
        return new Response("unexpected fetch", { status: 500 });
      }
      return origFetchHead(input, init);
    };
    const outerCtrl = new AbortController();
    const outerTimer = setTimeout(() => outerCtrl.abort(), 800);
    try {
      const start = Date.now();
      const hitRes = await dbMod.dbContext.run(envHead.DB, () =>
        imagesModTop.localizeImageDetailed(
          "https://pic1.zhimg.com/v2-split-head-9th.png",
          envHead.BUCKET,
          "original",
          outerCtrl.signal,
          {
            offloadTargets: nineTargets,
            mirrorTargets: [],
            readableTargets: nineTargets,
            headPrecheckBudgetMs: 240
          }
        )
      );
      const elapsed = Date.now() - start;
      assert.ok(hitRes.localPath, "9th bucket in Batch 2 must still be reached and return localPath despite batches 0..1 hanging");
      assert.ok(headCalls.includes("split-bucket-8"), "Batch 2 target #9 (split-bucket-8) must be probed");
      assert.equal(zhihuFetched, false, "Precheck hit on 9th bucket must skip upstream Zhihu fetch");
      assert.equal(outerCtrl.signal.aborted, false, "Outer signal must remain un-aborted");
      assert.ok(elapsed < 600, `Expected split batch precheck to finish well inside 240ms budget, took ${elapsed}ms`);
    } finally {
      clearTimeout(outerTimer);
      globalThis.fetch = origFetchHead;
    }
  }
});

test("validateUploadEndpointUrl rejects insecure/private/metadata/credential S3 & Turso endpoints before any fetch", async () => {
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);

  const rejectedUrls = [
    "http://s3.us-west-004.backblazeb2.com",
    "https://user:supersecret@example.com",
    "https://token@example.com",
    "https://169.254.169.254",
    "https://100.100.100.200",
    "https://[fd00:ec2::254]",
    "https://127.0.0.1",
    "https://2130706433",
    "https://0177.0.0.1",
    "https://0x7f000001",
    "https://192.168.1.1",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://[2002:7f00:1::]",
    "https://[64:ff9b::169.254.169.254]",
    "https://s3.mock.local",
    "https://service.internal",
    "https://metadata",
    "not a url",
    "https://example.com?foo=bar",
    "https://example.com#frag"
  ];

  // libsql:// is allowed only when allowLibsql=true and still validates normalized https host
  assert.equal(
    fedMod.validateUploadEndpointUrl("libsql://my-db.turso.io/", { label: "Turso", allowLibsql: true }),
    "https://my-db.turso.io"
  );
  assert.throws(
    () => fedMod.validateUploadEndpointUrl("libsql://my-db.turso.io", { label: "S3" }),
    /https:\/\//
  );
  assert.throws(
    () => fedMod.validateUploadEndpointUrl("libsql://127.0.0.1", { label: "Turso", allowLibsql: true }),
    /内网|回环|不允许/
  );

  for (const bad of rejectedUrls) {
    assert.throws(() => fedMod.validateUploadEndpointUrl(bad, { label: "端点", allowLibsql: true }), err => {
      assert.equal(err.message.includes("supersecret"), false, "Error must never echo credentials");
      return true;
    });
  }

  const s3Dir = path.join(tempDir, "ssrf-upload-guard");
  mkdirSync(s3Dir, { recursive: true });
  const blobPath = path.join(s3Dir, "obj.bin");
  writeFileSync(blobPath, Buffer.from("abc"));
  const s3DoneLog = path.join(s3Dir, "s3-done.log");
  const tursoProgPath = path.join(s3Dir, "turso-progress.json");

  const tursoDb = new Database(":memory:");
  tursoDb.exec(`
    CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, comment_hash TEXT, first_seen_at TEXT, last_seen_at TEXT);
    CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, r2_key TEXT, child_count INTEGER, is_complete INTEGER, thread_hash TEXT, incoming_hash TEXT, preview_json TEXT, synced_at TEXT);
  `);

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("fetch must never be called for rejected upload endpoints");
  };

  try {
    for (const bad of rejectedUrls) {
      await assert.rejects(() =>
        fedMod.uploadManifestToS3({
          manifest: [{ key: "images/a.png", blobPath, size: 3, etag: "etag-1", contentType: "image/png" }],
          prefixes: ["images"],
          endpoint: bad,
          bucket: "test-bucket",
          accessKeyId: "ak",
          secretAccessKey: "sk",
          region: "auto",
          concurrency: 1,
          doneLogPath: s3DoneLog,
          runPool: fedMod.runPool,
          withRetry: fedMod.withRetry,
          fmtInt: n => String(n),
          fmtBytes: n => `${n} B`
        })
      );
      await assert.rejects(() =>
        fedMod.uploadCommentsToTurso({
          d1: tursoDb,
          r2: null,
          r2BlobDir: s3Dir,
          tursoUrl: bad,
          authToken: "tok",
          progressPath: tursoProgPath,
          atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
          withRetry: fedMod.withRetry,
          fmtInt: n => String(n),
          tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
          quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
          isInterrupted: () => false
        })
      );
      await assert.rejects(() => fedMod.execTursoPipeline(bad, "tok", [{ sql: "SELECT 1" }]));
    }
    assert.equal(fetchCalls, 0, "Zero fetch calls allowed when upload endpoint fails validation");
  } finally {
    globalThis.fetch = origFetch;
    tursoDb.close();
  }
});

test("PR #25 follow-up round 3: synced_at ignored in history merge, Turso blob updatedAt preserved, blob identity fingerprint, and readOffloadedHtml split budget", async () => {
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);
  const contentsMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "contents.ts"), workerOverrides));

  // 1) write-offload & write-main must NOT let comment_threads.synced_at inflate stale snapshot priority
  {
    authMod.invalidateExternalTargetsCache();
    authMod.resetRemoteSchemaCache();
    authMod.resetExternalWriteCircuitBreakers();
    const env = makeEnv();
    const saveTarget = body => callWorker(env, "/api/auth/external-targets", authJson("test-secret", body));

    assert.equal((await saveTarget({
      name: "Old-Arch",
      provider: "turso",
      endpointUrl: "https://ts-arch.turso.io",
      authToken: "tok-arch",
      storageRole: "archive",
      syncScopes: ["comments"]
    })).status, 200);
    assert.equal((await saveTarget({
      name: "Active-Shard",
      provider: "turso",
      endpointUrl: "https://ts-active.turso.io",
      authToken: "tok-act",
      storageRole: "offload",
      syncScopes: ["comments"]
    })).status, 200);

    const dbArch = new Database(":memory:");
    const dbAct = new Database(":memory:");
    const ddl = [
      `CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`
    ];
    for (const s of ddl) {
      dbArch.exec(s);
      dbAct.exec(s);
    }

    await callWorker(env, "/ingest/content", authJson("test-secret", {
      sourceType: "answer",
      sourceId: "79100",
      title: "synced_at 优先级回归",
      sourceUrl: "https://www.zhihu.com/question/1/answer/79100",
      contentHtml: "<p>Body</p>"
    }));

    // Old-Arch has newer deletion snapshot (2026-02-01) for both r-ts and r-zero
    dbArch.prepare(
      `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at) VALUES (?, 'answer:79100', ?, 1, '2026-02-01T00:00:00Z')`
    ).run("r-ts", JSON.stringify({
      children: [{ id: "c-target", parentId: "r-ts", author: "U", content: "newer-deleted", likes: 0, isDeleted: true }],
      complete: true,
      updatedAt: "2026-02-01T00:00:00Z"
    }));
    dbArch.prepare(
      `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at) VALUES (?, 'answer:79100', ?, 1, '2026-02-01T00:00:00Z')`
    ).run("r-zero", JSON.stringify({
      children: [{ id: "c-z1", parentId: "r-zero", author: "U", content: "newer-arch-v2", likes: 0, isDeleted: true }],
      complete: true,
      updatedAt: "2026-02-01T00:00:00Z"
    }));

    // Active-Shard has older snapshot (2026-01-01) with isDeleted absent / older content,
    // BUT comment_threads.synced_at bumped to 2026-03-01 (must NOT override 2026-02-01!)
    dbAct.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES ('r-ts', 'answer:79100', NULL, 'R', 'root', 1, 'h-ts', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 1)`
    ).run();
    dbAct.prepare(
      `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
       VALUES ('r-ts', 'answer:79100', 'childcomments/r-ts.json', 1, 0, '2026-03-01T00:00:00Z')`
    ).run();
    dbAct.prepare(
      `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at) VALUES (?, 'answer:79100', ?, 1, '2026-01-01T00:00:00Z')`
    ).run("r-ts", JSON.stringify({
      children: [{ id: "c-target", parentId: "r-ts", author: "U", content: "stale-live", likes: 0 }],
      complete: true,
      updatedAt: "2026-01-01T00:00:00Z"
    }));

    dbAct.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES ('r-zero', 'answer:79100', NULL, 'Z', 'zero-root', 1, 'h-z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
    ).run();
    dbAct.prepare(
      `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
       VALUES ('r-zero', 'answer:79100', 'childcomments/r-zero.json', 1, 0, '2026-03-01T00:00:00Z')`
    ).run();
    dbAct.prepare(
      `INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at) VALUES (?, 'answer:79100', ?, 1, '2026-01-01T00:00:00Z')`
    ).run("r-zero", JSON.stringify({
      children: [{ id: "c-z1", parentId: "r-zero", author: "U", content: "stale-live-v1", likes: 0 }],
      complete: true,
      updatedAt: "2026-01-01T00:00:00Z"
    }));

    const execSqliteReq = (sqliteDb, requests) => requests.map(r => {
      if (r.type === "close") return { type: "ok", response: { type: "close" } };
      const args = (r.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" || a.type === "float" ? Number(a.value) : a.value));
      const stmt = sqliteDb.prepare(r.stmt.sql);
      if (stmt.reader) {
        const cols = stmt.columns().map(c => ({ name: c.name }));
        const rows = stmt.raw().all(...args).map(row => row.map(v => (
          v == null ? { type: "null" } : typeof v === "number" ? { type: Number.isInteger(v) ? "integer" : "float", value: String(v) } : { type: "text", value: String(v) }
        )));
        return { type: "ok", response: { type: "execute", result: { cols, rows } } };
      }
      const info = stmt.run(...args);
      return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://ts-arch.turso.io/v2/pipeline")) {
        const reqBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execSqliteReq(dbArch, reqBody.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.startsWith("https://ts-active.turso.io/v2/pipeline")) {
        const reqBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ results: execSqliteReq(dbAct, reqBody.requests) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    };

    try {
      const resOffload = await callWorker(env, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:79100",
        partial: false,
        allRootIds: ["r-ts", "r-zero"],
        roots: [
          {
            id: "r-ts",
            author: "R",
            content: "root",
            likes: 1,
            childCount: 2,
            isChildrenComplete: false,
            children: [{ id: "c-fresh", parentId: "r-ts", author: "F", content: "fresh", likes: 0 }]
          },
          {
            id: "r-zero",
            author: "Z",
            content: "zero-root",
            likes: 1,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          }
        ]
      }));
      assert.equal(resOffload.status, 200);
      const blobTsAct = JSON.parse(dbAct.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-ts'`).get().payload_json);
      assert.equal(blobTsAct.children.find(c => c.id === "c-target")?.isDeleted, true, "write-offload active must not let synced_at override newer deleted external snapshot");
      assert.equal(blobTsAct.children.find(c => c.id === "c-target")?.content, "newer-deleted");
      const blobZeroAct = JSON.parse(dbAct.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-zero'`).get().payload_json);
      assert.equal(blobZeroAct.children.find(c => c.id === "c-z1")?.content, "newer-arch-v2", "write-offload zero-reply archive must ignore synced_at");

      // Now test write-main path: remove Active-Shard offload role, keep Old-Arch readable, seed Main R2 stale snapshot (2026-01-01) + newer D1 synced_at (2026-03-01)
      const listTargets = await (await callWorker(env, "/api/auth/external-targets")).json();
      const activeObj = listTargets.targets.find(t => t.name === "Active-Shard");
      assert.equal((await callWorker(env, "/api/auth/external-targets/delete", authJson("test-secret", { id: activeObj.id }))).status, 200);

      await env.DB.prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
         VALUES ('r-ts', 'answer:79100', NULL, 'R', 'root', 1, 'h-ts', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 1)`
      ).run();
      await env.DB.prepare(
        `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
         VALUES ('r-ts', 'answer:79100', 'childcomments/r-ts.json', 1, 0, '2026-03-01T00:00:00Z')`
      ).run();
      await env.BUCKET.put("childcomments/r-ts.json", JSON.stringify({
        children: [{ id: "c-target", parentId: "r-ts", author: "U", content: "main-stale-live", likes: 0 }],
        complete: true,
        updatedAt: "2026-01-01T00:00:00Z"
      }));

      await env.DB.prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
         VALUES ('r-zero', 'answer:79100', NULL, 'Z', 'zero-root', 1, 'h-z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
      ).run();
      await env.DB.prepare(
        `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
         VALUES ('r-zero', 'answer:79100', 'childcomments/r-zero.json', 1, 0, '2026-03-01T00:00:00Z')`
      ).run();
      await env.BUCKET.put("childcomments/r-zero.json", JSON.stringify({
        children: [{ id: "c-z1", parentId: "r-zero", author: "U", content: "main-stale-v1", likes: 0 }],
        complete: true,
        updatedAt: "2026-01-01T00:00:00Z"
      }));

      const resMain = await callWorker(env, "/ingest/comments-by-root", authJson("test-secret", {
        contentPk: "answer:79100",
        partial: false,
        allRootIds: ["r-ts", "r-zero"],
        roots: [
          {
            id: "r-ts",
            author: "R",
            content: "root",
            likes: 1,
            childCount: 2,
            isChildrenComplete: false,
            children: [{ id: "c-fresh", parentId: "r-ts", author: "F", content: "fresh", likes: 0 }]
          },
          {
            id: "r-zero",
            author: "Z",
            content: "zero-root",
            likes: 1,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          }
        ]
      }));
      assert.equal(resMain.status, 200);
      const mainTsObj = JSON.parse(await (await env.BUCKET.get("childcomments/r-ts.json")).text());
      assert.equal(mainTsObj.children.find(c => c.id === "c-target")?.isDeleted, true, "write-main must not let synced_at override newer deleted external snapshot");
      assert.equal(mainTsObj.children.find(c => c.id === "c-target")?.content, "newer-deleted");
      const mainZeroObj = JSON.parse(await (await env.BUCKET.get("childcomments/r-zero.json")).text());
      assert.equal(mainZeroObj.children.find(c => c.id === "c-z1")?.content, "newer-arch-v2", "write-main zero-reply archive must ignore synced_at");
    } finally {
      globalThis.fetch = origFetch;
      dbArch.close();
      dbAct.close();
    }
  }

  // 2) uploadCommentsToTurso preserves valid parsedPayload.updatedAt and writes "" on missing/invalid + computeTursoSourceFingerprint detects blob_id/etag changes
  {
    const dir = path.join(tempDir, "turso-blob-ts-fp");
    const blobDir = path.join(dir, "blobs");
    mkdirSync(blobDir, { recursive: true });
    const d1 = new Database(":memory:");
    d1.exec(`
      CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, comment_hash TEXT, first_seen_at TEXT, last_seen_at TEXT, deleted_at TEXT);
      CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, r2_key TEXT, child_count INTEGER, is_complete INTEGER, thread_hash TEXT, incoming_hash TEXT, preview_json TEXT, synced_at TEXT);
      INSERT INTO comment_threads VALUES ('r-valid', 'a:1', 'childcomments/r-valid.json', 1, 1, 'th', 'ih', '[]', '2026-03-01T00:00:00Z');
      INSERT INTO comment_threads VALUES ('r-missing', 'a:1', 'childcomments/r-missing.json', 1, 0, '', '', '[]', '2026-03-01T00:00:00Z');
      INSERT INTO comment_threads VALUES ('r-bad', 'a:1', 'childcomments/r-bad.json', 1, 1, 'th', 'ih', '[]', '2026-03-01T00:00:00Z');
    `);
    const r2 = new Database(":memory:");
    r2.exec(`CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, size INTEGER, etag TEXT);`);
    const writeBlob = (key, blobId, etag, obj) => {
      const txt = JSON.stringify(obj);
      writeFileSync(path.join(blobDir, blobId), txt, "utf8");
      r2.prepare(`INSERT OR REPLACE INTO _mf_objects (key, blob_id, size, etag) VALUES (?, ?, ?, ?)`)
        .run(key, blobId, Buffer.byteLength(txt), etag);
    };
    writeBlob("childcomments/r-valid.json", "b-valid", "et-1", { children: [{ id: "c1" }], complete: true, updatedAt: " 2026-01-15T08:09:10Z " });
    writeBlob("childcomments/r-missing.json", "b-missing", "et-2", { children: [{ id: "c2" }], complete: false });
    writeBlob("childcomments/r-bad.json", "b-bad", "et-3", { children: [{ id: "c3" }], complete: true, updatedAt: "not-a-date" });

    const writtenBlobs = new Map();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "https://turso-ts-test.turso.io/v2/pipeline") {
        const body = JSON.parse(String(init.body));
        for (const r of body.requests || []) {
          if (r.type === "execute" && /INTO child_comment_blobs/i.test(r.stmt.sql)) {
            const args = r.stmt.args;
            writtenBlobs.set(args[0].value, args[4]);
          }
        }
        return new Response(JSON.stringify({ results: body.requests.map(() => ({ type: "ok" })) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    };

    try {
      const progPath = path.join(dir, "turso-progress.json");
      await fedMod.uploadCommentsToTurso({
        d1,
        r2,
        r2BlobDir: blobDir,
        d1Path: "/tmp/fp-test.sqlite",
        tursoUrl: "https://turso-ts-test.turso.io",
        authToken: "tok",
        includeChildBlobs: true,
        progressPath: progPath,
        atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
        withRetry: (fn, opts) => fedMod.withRetry(fn, { ...opts, baseDelayMs: 5 }),
        fmtInt: n => String(n),
        tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
        quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
        isInterrupted: () => false
      });

      assert.deepEqual(writtenBlobs.get("r-valid"), { type: "text", value: "2026-01-15T08:09:10Z" });
      assert.deepEqual(writtenBlobs.get("r-missing"), { type: "text", value: "" });
      assert.deepEqual(writtenBlobs.get("r-bad"), { type: "text", value: "" });

      // Fingerprint detects blob_id and etag changes even when count and size stay identical
      const fp1 = fedMod.computeTursoSourceFingerprint({ d1, r2, d1Path: "/tmp/fp-test.sqlite", includeChildBlobs: true });
      r2.prepare(`UPDATE _mf_objects SET blob_id = 'b-valid-v2' WHERE key = 'childcomments/r-valid.json'`).run();
      const fp2 = fedMod.computeTursoSourceFingerprint({ d1, r2, d1Path: "/tmp/fp-test.sqlite", includeChildBlobs: true });
      assert.notEqual(fp2, fp1, "Fingerprint must change when blob_id changes at constant count & size");

      r2.prepare(`UPDATE _mf_objects SET blob_id = 'b-valid', etag = 'et-1-v2' WHERE key = 'childcomments/r-valid.json'`).run();
      const fp3 = fedMod.computeTursoSourceFingerprint({ d1, r2, d1Path: "/tmp/fp-test.sqlite", includeChildBlobs: true });
      assert.notEqual(fp3, fp1, "Fingerprint must change when etag changes at constant count & size");

      // Resume attempt after mutation must reject
      writeFileSync(progPath, JSON.stringify({
        targetKey: "https://turso-ts-test.turso.io",
        sourceFingerprint: fp1,
        schemaDone: true,
        commentsLastRowid: 0,
        threadsLastRowid: 0,
        childBlobsLastKey: "childcomments/r-bad.json"
      }), "utf8");
      await assert.rejects(
        () => fedMod.uploadCommentsToTurso({
          d1,
          r2,
          r2BlobDir: blobDir,
          d1Path: "/tmp/fp-test.sqlite",
          tursoUrl: "https://turso-ts-test.turso.io",
          authToken: "tok",
          includeChildBlobs: true,
          progressPath: progPath,
          atomicWrite: (f, c) => writeFileSync(f, c, "utf8"),
          withRetry: fedMod.withRetry,
          fmtInt: n => String(n),
          tableInfo: (conn, t) => conn.prepare(`PRAGMA table_info("${t}")`).all(),
          quoteIdent: n => `"${String(n).replace(/"/g, '""')}"`,
          isInterrupted: () => false
        }),
        /--reset-turso-progress/
      );

      // Minimal _mf_objects table (no etag/version/uploaded columns) must not fall into catch
      const minR2 = new Database(":memory:");
      minR2.exec(`CREATE TABLE _mf_objects (key TEXT PRIMARY KEY, blob_id TEXT, size INTEGER);`);
      minR2.prepare(`INSERT INTO _mf_objects VALUES ('childcomments/r1.json', 'blob-a', 42)`).run();
      const minFp1 = fedMod.computeTursoSourceFingerprint({ d1, r2: minR2, d1Path: "/tmp/min.sqlite", includeChildBlobs: true });
      minR2.prepare(`UPDATE _mf_objects SET blob_id = 'blob-b' WHERE key = 'childcomments/r1.json'`).run();
      const minFp2 = fedMod.computeTursoSourceFingerprint({ d1, r2: minR2, d1Path: "/tmp/min.sqlite", includeChildBlobs: true });
      assert.notEqual(minFp2, minFp1, "Minimal _mf_objects fixture without optional cols must still fingerprint blob_id");
      minR2.close();
    } finally {
      globalThis.fetch = origFetch;
      d1.close();
      r2.close();
    }
  }

  // 3) readOffloadedHtml splits remaining timeout across remaining targets so 4 hanging active targets do not starve 5th archive target
  {
    authMod.invalidateExternalTargetsCache();
    authMod.resetRemoteSchemaCache();
    const env = makeEnv();
    for (let i = 1; i <= 4; i++) {
      assert.equal((await callWorker(env, "/api/auth/external-targets", authJson("test-secret", {
        name: `Hang-${i}`,
        provider: "turso",
        endpointUrl: `https://hang-${i}.turso.io`,
        authToken: `tok-${i}`,
        storageRole: "offload",
        syncScopes: ["contents"]
      }))).status, 200);
    }
    assert.equal((await callWorker(env, "/api/auth/external-targets", authJson("test-secret", {
      name: "Healthy-5",
      provider: "turso",
      endpointUrl: "https://healthy-5.turso.io",
      authToken: "tok-5",
      storageRole: "archive",
      syncScopes: ["contents"]
    }))).status, 200);

    const probedHosts = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const u = new URL(url);
      if (/^hang-\d\.turso\.io$/.test(u.hostname)) {
        probedHosts.push(u.hostname);
        return await new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
        });
      }
      if (u.hostname === "healthy-5.turso.io") {
        probedHosts.push(u.hostname);
        const body = JSON.parse(String(init.body));
        const sql = body.requests?.[0]?.stmt?.sql || "";
        const rows = /content_blob_versions/i.test(sql)
          ? [[{ type: "text", value: "<p>5th Archive HTML Survived</p>" }]]
          : [];
        return new Response(JSON.stringify({
          results: [{ type: "ok", response: { type: "execute", result: { cols: [{ name: "content_html" }], rows } } }, { type: "close" }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    };

    try {
      const html = await contentsMod.readOffloadedHtml(
        "answer:79901",
        "hash-79901",
        env.BUCKET,
        undefined,
        { budgetMs: 320, perTargetTimeoutMs: 150, minTimeoutMs: 25 }
      );
      assert.equal(html, "<p>5th Archive HTML Survived</p>");
      assert.deepEqual(probedHosts, ["hang-1.turso.io", "hang-2.turso.io", "hang-3.turso.io", "hang-4.turso.io", "healthy-5.turso.io"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

test("PR25 review follow-ups: offload full sync reconciles main-D1 tombstones and /api/stats includes readable offload rows", async () => {
  authMod.invalidateExternalTargetsCache();
  authMod.invalidateMainCommentCountCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();

  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "79950",
      title: "主库墓碑对账与评论统计扩容测试",
      sourceUrl: "https://www.zhihu.com/question/1/answer/79950",
      contentHtml: "<p>Body</p>"
    })
  );

  // Seed a historical live root in main D1 (0 child replies, no comment_threads row) BEFORE enabling offload
  env.DB.sqlite.prepare(
    `INSERT INTO comments (
       id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
     ) VALUES (
       'main-legacy-live', 'answer:79950', NULL, 'MainLegacyUser', 'Main D1 historical root', 9, 'h-main-legacy',
       '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, 0
     )`
  ).run();

  const remoteDb = new Database(":memory:");
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS content_blob_versions (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`
  ]) {
    remoteDb.exec(sql);
  }

  let remoteSelectCountCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://stats-reconcile.turso.io/v2/pipeline")) {
      const body = JSON.parse(String(init.body));
      const results = (body.requests || []).map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt.sql;
        if (/SELECT\s+count\(\*\)/i.test(sql)) remoteSelectCountCalls += 1;
        const args = (r.stmt.args || []).map(a => {
          if (a.type === "null") return null;
          if (a.type === "integer" || a.type === "float") return Number(a.value);
          return a.value;
        });
        const stmt = remoteDb.prepare(sql);
        if (stmt.reader) {
          const cols = stmt.columns().map(c => ({ name: c.name }));
          const rows = stmt.raw().all(...args).map(row =>
            row.map(v => {
              if (v === null || v === undefined) return { type: "null" };
              if (typeof v === "number") return { type: Number.isInteger(v) ? "integer" : "float", value: String(v) };
              return { type: "text", value: String(v) };
            })
          );
          return { type: "ok", response: { type: "execute", result: { cols, rows } } };
        }
        const info = stmt.run(...args);
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetch(input, init);
  };

  try {
    assert.equal(
      (await callWorker(
        env,
        "/api/auth/external-targets",
        authJson("test-secret", {
          name: "Stats-Reconcile-Offload",
          provider: "turso",
          endpointUrl: "https://stats-reconcile.turso.io",
          authToken: "tok-stats",
          storageRole: "offload",
          syncScopes: ["comments"]
        })
      )).status,
      200
    );

    // Full sync omits 'main-legacy-live' -> active shard must receive soft-delete tombstone so live_only=1 hides it
    const syncRes = await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:79950",
        partial: false,
        allRootIds: ["off-live-r1", "off-live-r2"],
        roots: [
          {
            id: "off-live-r1",
            author: "OffUser1",
            content: "New offloaded root 1",
            likes: 5,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          },
          {
            id: "off-live-r2",
            author: "OffUser2",
            content: "New offloaded root 2",
            likes: 3,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          }
        ]
      })
    );
    assert.equal(syncRes.status, 200);

    const mainRowAfter = env.DB.sqlite.prepare(`SELECT is_deleted FROM comments WHERE id = 'main-legacy-live'`).get();
    assert.equal(mainRowAfter?.is_deleted, 1, "Writable Main D1 also completes best-effort cleanup");

    const remoteTomb = remoteDb.prepare(`SELECT is_deleted, content_md FROM comments WHERE id = 'main-legacy-live'`).get();
    assert.equal(remoteTomb?.is_deleted, 1, "Offload shard must record tombstone for removed main-D1 live root");
    assert.equal(remoteTomb?.content_md, "Main D1 historical root");

    const liveList = await (await callWorker(env, "/api/contents/answer%3A79950/root-comments?live_only=1")).json();
    assert.equal(
      (liveList.data || []).some(r => r.id === "main-legacy-live"),
      false,
      "live_only=1 must suppress main-D1 root removed by offload full snapshot"
    );
    const fullList = await (await callWorker(env, "/api/contents/answer%3A79950/root-comments")).json();
    assert.equal(
      (fullList.data || []).find(r => r.id === "main-legacy-live")?.is_deleted,
      1,
      "Archived main-D1 deleted root remains visible when live_only is omitted"
    );

    // Case 2: Even when Main D1 post-commit cleanup fails (e.g. D1 quota full), offload shard tombstone still suppresses main-D1 live root
    await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "79951",
        title: "主库只读写入失败时墓碑压制测试",
        sourceUrl: "https://www.zhihu.com/question/1/answer/79951",
        contentHtml: "<p>Body 2</p>"
      })
    );
    env.DB.sqlite.prepare(
      `INSERT INTO comments (
         id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
       ) VALUES (
         'main-legacy-ro', 'answer:79951', NULL, 'MainROUser', 'Main D1 readonly root', 4, 'h-main-ro',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, 0
       )`
    ).run();

    const origPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = sql => {
      const prepared = origPrepare(sql);
      if (/UPDATE\s+comments\s+SET\s+is_deleted\s*=\s*1/i.test(sql)) {
        return {
          _sql: sql,
          _bound: [],
          bind: (...args) => ({
            _sql: sql,
            _bound: args,
            run: async () => {
              throw new Error("D1 quota exceeded");
            },
            all: async () => {
              throw new Error("D1 quota exceeded");
            },
            first: async () => {
              throw new Error("D1 quota exceeded");
            },
            raw: async () => {
              throw new Error("D1 quota exceeded");
            }
          }),
          run: async () => {
            throw new Error("D1 quota exceeded");
          }
        };
      }
      return prepared;
    };
    const origBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async stmts => {
      if (Array.isArray(stmts) && stmts.some(s => /UPDATE\s+comments\s+SET\s+is_deleted\s*=\s*1/i.test(String(s?._sql ?? "")))) {
        throw new Error("D1 quota exceeded");
      }
      return origBatch(stmts);
    };

    try {
      const roSyncRes = await callWorker(
        env,
        "/ingest/comments-by-root",
        authJson("test-secret", {
          contentPk: "answer:79951",
          partial: false,
          allRootIds: ["off-live-r1b"],
          roots: [
            {
              id: "off-live-r1b",
              author: "OffUser1b",
              content: "New offloaded root 1b",
              likes: 2,
              childCount: 0,
              isChildrenComplete: true,
              children: []
            }
          ]
        })
      );
      assert.equal(roSyncRes.status, 200);
    } finally {
      env.DB.prepare = origPrepare;
      env.DB.batch = origBatch;
    }

    const mainRoAfter = env.DB.sqlite.prepare(`SELECT is_deleted FROM comments WHERE id = 'main-legacy-ro'`).get();
    assert.equal(mainRoAfter?.is_deleted, 0, "Main D1 remains is_deleted=0 when post-commit D1 cleanup fails");

    const remoteRoTomb = remoteDb.prepare(`SELECT is_deleted, content_md FROM comments WHERE id = 'main-legacy-ro'`).get();
    assert.equal(remoteRoTomb?.is_deleted, 1, "Offload shard still writes tombstone from main-D1 scan");
    assert.equal(remoteRoTomb?.content_md, "Main D1 readonly root");

    const roLiveList = await (await callWorker(env, "/api/contents/answer%3A79951/root-comments?live_only=1")).json();
    assert.equal(
      (roLiveList.data || []).some(r => r.id === "main-legacy-ro"),
      false,
      "live_only=1 must suppress stale main-D1 root via active offload tombstone even when main D1 stays is_deleted=0"
    );

    // /api/stats?fresh=1 includes main D1 (2 rows) + offload shard (5 rows) = 7, and throttles subsequent recount
    remoteSelectCountCalls = 0;
    const statsFirst = await (await callWorker(env, "/api/stats?fresh=1")).json();
    assert.equal(statsFirst.main_total_comments, 2);
    assert.equal(statsFirst.total_comments, 7);
    assert.equal(remoteSelectCountCalls, 1);

    remoteDb.prepare(
      `INSERT INTO comments (id, content_pk, author_name, content_md, comment_hash, first_seen_at, last_seen_at)
       VALUES ('off-live-r3', 'answer:79950', 'OffUser3', 'Extra row', 'h3', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`
    ).run();
    const statsThrottled = await (await callWorker(env, "/api/stats?fresh=1")).json();
    assert.equal(statsThrottled.total_comments, 7, "6h throttle must skip remote COUNT(*) after non-zero count");
    assert.equal(remoteSelectCountCalls, 1);

    // Overflow threshold must still measure main_total_comments rather than combined offload total
    assert.equal(
      (await callWorker(
        env,
        "/api/auth/external-targets",
        authJson("test-secret", {
          name: "Overflow-Check",
          provider: "turso",
          endpointUrl: "https://overflow-check.turso.io",
          authToken: "tok-ov",
          storageRole: "overflow",
          overflowThresholdRows: 3,
          syncScopes: ["comments"]
        })
      )).status,
      200
    );
    await dbMod.dbContext.run(env.DB, async () => {
      authMod.invalidateMainCommentCountCache();
      const activeTargets = await authMod.resolveActiveOffloadTargets(env.BUCKET, "comments");
      assert.equal(
        activeTargets.some(t => t.name === "Overflow-Check"),
        false,
        "Overflow check must compare against main_total_comments (2 < 3), not combined offload total (7 >= 3)"
      );
    });
  } finally {
    globalThis.fetch = origFetch;
    remoteDb.close();
  }
});

test("Incremental check-existing, sort=latest comment watermark, refresh-queue lifecycle, and explicit manual delete APIs", async () => {
  const env = makeEnv();
  const sharedHash = await import(await moduleUrlFor(path.join(repoRoot, "packages", "shared", "src", "content-hash.ts")));

  // 1. 入库两篇内容、一条赞同、一条收藏、以及跨位数评论 ID（999 vs 1000）
  const htmlWithImg = `<p data-pid="1">增量哈希测试正文</p><img src="https://pic1.zhimg.com/v2-inc-hash-test_720w.jpg?sig=1" data-actualsrc="https://pic1.zhimg.com/v2-inc-hash-test_720w.jpg?sig=1" />`;
  const htmlVariant = `<p data-pid="2">增量哈希测试正文</p><img src="https://picx.zhimg.com/v2-inc-hash-test_1440w.jpg?sig=999" data-actualsrc="https://picx.zhimg.com/v2-inc-hash-test_1440w.jpg?sig=999" />`;
  const ingest1 = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "70001",
      sourceUrl: "https://www.zhihu.com/question/70001/answer/70001",
      title: "增量测试回答",
      author: {
        name: "原答主",
        urlToken: "orig-author",
        headline: "原简介",
        avatarUrl: "https://pic1.zhimg.com/v2-avatar-a_l.jpg?sig=1"
      },
      contentHtml: htmlWithImg,
      voteupCount: 120,
      favoriteCount: 88,
      commentCount: 2
    })
  );
  assert.equal(ingest1.status, 200);
  const ingest1Body = await ingest1.json();

  // 真实验证 packages/shared/src/content-hash.ts 与 Worker /ingest/content 落库 hash 100% 一致（含 data-actualsrc 变体）
  assert.equal(await sharedHash.computeIngestContentHash("", htmlWithImg, ""), ingest1Body.hash);
  assert.equal(await sharedHash.computeIngestContentHash("", htmlVariant, ""), ingest1Body.hash);

  await callWorker(
    env,
    "/ingest/upvote",
    authJson("test-secret", { contentPk: "answer:70001", upvoteTime: "2026-12-28T10:00:00.000Z" })
  );
  await callWorker(
    env,
    "/ingest/collection-snapshot",
    authJson("test-secret", {
      collection: { id: "col-manual-1", title: "手动移出测试收藏夹" },
      incremental: true,
      items: [
        {
          sourceType: "answer",
          sourceId: "70001",
          title: "增量测试回答",
          authorName: "测试作者",
          sourceUrl: "https://www.zhihu.com/question/70001/answer/70001"
        }
      ]
    })
  );

  // 写入根评论：999（高赞 500，但 ID 更旧）与 1000（0 赞，但 ID 最新且位数更长）
  const cmRes = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:70001",
      partial: false,
      allRootIds: ["999", "1000"],
      roots: [
        { id: "999", author: "老热评", content: "高赞旧评论", likes: 500, childCount: 0, children: [], isChildrenComplete: true },
        { id: "1000", author: "新评论", content: "最新发表评论", likes: 0, childCount: 0, children: [], isChildrenComplete: true }
      ]
    })
  );
  assert.equal(cmRes.status, 200);

  // 2. 验证 POST /ingest/check-existing（含 includeUpvotes、hasMainComments、hasBody、isDeleted、commentOffloadActive）
  const checkRes = await callWorker(
    env,
    "/ingest/check-existing",
    authJson("test-secret", { pks: ["answer:70001", "answer:999999"], includeUpvotes: true })
  );
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json();
  assert.equal(checkBody.existing["answer:70001"].contentHash, ingest1Body.hash);
  assert.equal(checkBody.existing["answer:70001"].favoriteCount, 88);
  assert.equal(checkBody.existing["answer:70001"].authorName, "原答主");
  assert.equal(checkBody.existing["answer:70001"].authorUrlToken, "orig-author");
  assert.equal(checkBody.existing["answer:70001"].authorHeadline, "原简介");
  assert.equal(checkBody.existing["answer:70001"].authorAvatar, "https://pic1.zhimg.com/v2-avatar-a_l.jpg?sig=1");
  assert.equal(checkBody.existing["answer:70001"].hasMainComments, true);
  assert.equal(checkBody.existing["answer:70001"].hasBody, true);
  assert.equal(checkBody.existing["answer:70001"].isDeleted, false);
  assert.equal(checkBody.commentOffloadActive, false);
  assert.equal(checkBody.existing["answer:999999"], undefined);
  assert.equal(checkBody.upvotes["answer:70001"], "2026-12-28T10:00:00.000Z");

  // 3. 验证 GET /api/contents/:pk/root-comments 默认热度序 vs sort=latest 最新时间序（含单库 offset 分页）
  const hotComments = await (await callWorker(env, "/api/contents/answer:70001/root-comments?limit=10&live_only=1")).json();
  assert.equal(hotComments.data[0].id, "999", "Default sort=hot must return highest-likes root first");

  const latestComments = await (await callWorker(env, "/api/contents/answer:70001/root-comments?limit=1&offset=0&live_only=1&sort=latest")).json();
  assert.equal(latestComments.data[0].id, "1000", "sort=latest must order numeric comment ID 1000 ahead of 999");
  assert.equal(latestComments.hasMore, true);
  const latestPage2 = await (await callWorker(env, "/api/contents/answer:70001/root-comments?limit=1&offset=1&live_only=1&sort=latest")).json();
  assert.equal(latestPage2.data[0].id, "999");
  assert.equal(latestPage2.hasMore, false);

  // 4. 验证 comment_refresh_queue 完整闭环（无密码 401 -> 不存在 404 -> 重复入队幂等 -> sync-state 可见 -> ack 出队）
  const unauthRefresh = await callWorker(env, "/api/contents/answer:70001/refresh-comments", { method: "POST" });
  assert.equal(unauthRefresh.status, 401);

  const notFoundRefresh = await callWorker(env, "/api/contents/answer:404040/refresh-comments", authJson("test-secret", {}));
  assert.equal(notFoundRefresh.status, 404);

  const enqueueRes = await callWorker(env, "/api/contents/answer:70001/refresh-comments", authJson("test-secret", {}));
  assert.equal(enqueueRes.status, 200);
  const enq1 = await enqueueRes.json();
  assert.equal(enq1.queued, true);
  assert.equal(enq1.alreadyQueued, false);

  const enqueueDup = await (await callWorker(env, "/api/contents/answer:70001/refresh-comments", authJson("test-secret", {}))).json();
  assert.equal(enqueueDup.alreadyQueued, true);
  assert.equal(enqueueDup.count, 1);

  const detailQueued = await (await callWorker(env, "/api/contents/answer:70001")).json();
  assert.equal(detailQueued.commentRefreshQueued, true);

  const syncStateBeforeAck = await (
    await callWorker(env, "/ingest/sync-state", { headers: { authorization: "Bearer test-secret" } })
  ).json();
  assert.ok(syncStateBeforeAck.commentRefreshQueue.includes("answer:70001"));

  const ackRes = await callWorker(
    env,
    "/ingest/comment-refresh-queue/ack",
    authJson("test-secret", { pks: ["answer:70001"] })
  );
  assert.equal(ackRes.status, 200);
  assert.equal((await ackRes.json()).removed, 1);

  const detailAfterAck = await (await callWorker(env, "/api/contents/answer:70001")).json();
  assert.equal(detailAfterAck.commentRefreshQueued, false);

  // 5. 验证 syncConfig.upvotesIncrementalDays（30 -> null 保持 30 -> 显式切回 0）
  const set30 = await callWorker(env, "/api/auth/settings", authJson("test-secret", { upvotesIncrementalDays: 30 }));
  assert.equal(set30.status, 200);
  assert.equal((await set30.json()).syncConfig.upvotesIncrementalDays, 30);

  const patchNull = await callWorker(env, "/api/auth/settings", authJson("test-secret", { upvotesIncrementalDays: null }));
  assert.equal(patchNull.status, 200);
  assert.equal((await patchNull.json()).syncConfig.upvotesIncrementalDays, 30, "null must preserve existing 30 instead of coercing to 0");

  const set0 = await callWorker(env, "/api/auth/settings", authJson("test-secret", { upvotesIncrementalDays: 0 }));
  assert.equal(set0.status, 200);
  assert.equal((await set0.json()).syncConfig.upvotesIncrementalDays, 0);

  // 6. 验证显式手动「移出收藏」与「删除备份」（无密码 401；不存在 404；幂等重调；级联清理 D1+R2）
  const unauthRemove = await callWorker(
    env,
    "/api/collections/col-manual-1/items/remove",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceType: "answer", sourceId: "70001" }) }
  );
  assert.equal(unauthRemove.status, 401);

  const removeMissing = await callWorker(
    env,
    "/api/collections/col-manual-1/items/remove",
    authJson("test-secret", { sourceType: "answer", sourceId: "999999" })
  );
  assert.equal(removeMissing.status, 404);

  const removeRes = await callWorker(
    env,
    "/api/collections/col-manual-1/items/remove",
    authJson("test-secret", { sourceType: "answer", sourceId: "70001" })
  );
  assert.equal(removeRes.status, 200);
  assert.equal((await removeRes.json()).removed, true);

  const removeRepeat = await (
    await callWorker(
      env,
      "/api/collections/col-manual-1/items/remove",
      authJson("test-secret", { sourceType: "answer", sourceId: "70001" })
    )
  ).json();
  assert.equal(removeRepeat.removed, false, "Repeat remove must return removed: false");

  const colDetailAfterRemove = await (await callWorker(env, "/api/collections/col-manual-1")).json();
  assert.equal(colDetailAfterRemove.activeCount, 0);
  assert.equal(colDetailAfterRemove.removedCount, 1);

  // 再次入队以验证删除备份会同步把刷新队列中的孤儿 pk 清理掉
  await callWorker(env, "/api/contents/answer:70001/refresh-comments", authJson("test-secret", {}));

  const unauthDelete = await callWorker(env, "/api/contents/answer:70001/delete", { method: "POST" });
  assert.equal(unauthDelete.status, 401);

  const deleteRes = await callWorker(env, "/api/contents/answer:70001/delete", authJson("test-secret", {}));
  assert.equal(deleteRes.status, 200);
  assert.equal((await deleteRes.json()).deleted, true);

  const deleteRepeat = await callWorker(env, "/api/contents/answer:70001/delete", authJson("test-secret", {}));
  assert.equal(deleteRepeat.status, 404);

  const detailAfterDelete = await (await callWorker(env, "/api/contents/answer:70001")).json();
  assert.equal(detailAfterDelete.content, null);
  assert.equal(await env.BUCKET.head(`html/answer:70001/${ingest1Body.hash}`), null, "R2 HTML object must be batch-deleted");
  assert.equal((await env.DB.prepare(`SELECT COUNT(*) AS n FROM comments WHERE content_pk = 'answer:70001'`).first()).n, 0);
  assert.equal((await env.DB.prepare(`SELECT COUNT(*) AS n FROM upvotes WHERE content_pk = 'answer:70001'`).first()).n, 0);
  const syncStateAfterDelete = await (
    await callWorker(env, "/ingest/sync-state", { headers: { authorization: "Bearer test-secret" } })
  ).json();
  assert.equal(syncStateAfterDelete.commentRefreshQueue.includes("answer:70001"), false);
});

test("PR #26 review fixes: check-existing image/visit/rootCount, serialized delete vs ingest, archive delete, sort=latest multi-source, queue bounds, concurrent remove", async () => {
  const env = makeEnv();

  // 1. check-existing: pure-<img> hasBody=true, visitCount, mainRootCount, hasRetryableFailedImages
  const imgOnlyRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "71001",
      title: "纯图回答",
      sourceUrl: "https://www.zhihu.com/question/71000/answer/71001",
      contentHtml: `<img src="https://pic1.zhimg.com/v2-pureonly.png" />`,
      voteupCount: 10,
      commentCount: 2,
      visitCount: 888
    })
  );
  assert.equal(imgOnlyRes.status, 200);
  // 预留老于 72h 的非 404 failed 图片任务应触发 hasRetryableFailedImages=true
  const staleIso = new Date(Date.now() - 80 * 60 * 60 * 1000).toISOString();
  env.DB.sqlite
    .prepare(`UPDATE image_tasks SET status = 'failed', last_error = 'timeout', updated_at = ? WHERE content_pk = 'answer:71001'`)
    .run(staleIso);

  const cmAdd = await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:71001",
      partial: false,
      roots: [
        { id: "711", author: "A", content: "r1", likes: 1, childCount: 0, isChildrenComplete: true, children: [] },
        { id: "712", author: "B", content: "r2", likes: 2, childCount: 0, isChildrenComplete: true, children: [] }
      ]
    })
  );
  assert.equal(cmAdd.status, 200);

  const chk1 = await (await callWorker(
    env,
    "/ingest/check-existing",
    authJson("test-secret", { pks: ["answer:71001"] })
  )).json();
  assert.equal(chk1.existing["answer:71001"].hasBody, true, "pure-<img> content with content_versions must report hasBody=true");
  assert.equal(chk1.existing["answer:71001"].visitCount, 888);
  assert.equal(chk1.existing["answer:71001"].mainRootCount, 2);
  assert.equal(chk1.existing["answer:71001"].hasRetryableFailedImages, true);

  // 404 永久错误或未过冷却期的 failed 不得触发 hasRetryableFailedImages
  env.DB.sqlite
    .prepare(`UPDATE image_tasks SET last_error = 'HTTP 404' WHERE content_pk = 'answer:71001'`)
    .run();
  const chk404 = await (await callWorker(
    env,
    "/ingest/check-existing",
    authJson("test-secret", { pks: ["answer:71001"] })
  )).json();
  assert.equal(chk404.existing["answer:71001"].hasRetryableFailedImages, false);

  // hasIncompleteMainComments must exclude soft-deleted roots whose comment_threads row still has is_complete=0
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "71998",
      title: "Deleted Incomplete Root",
      sourceUrl: "https://www.zhihu.com/question/1/answer/71998",
      contentHtml: "<p>hello</p>",
      voteupCount: 1,
      commentCount: 1
    })
  );
  await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:71998",
      partial: false,
      roots: [
        { id: "719981", author: "A", content: "r1", likes: 1, childCount: 1, isChildrenComplete: false, children: [] }
      ]
    })
  );
  const chkIncLive = await (await callWorker(
    env,
    "/ingest/check-existing",
    authJson("test-secret", { pks: ["answer:71998"] })
  )).json();
  assert.equal(chkIncLive.existing["answer:71998"].hasIncompleteMainComments, true);
  // Full reconcile deletes root 719981 while preserving comment_threads(is_complete=0)
  await callWorker(
    env,
    "/ingest/comments-by-root",
    authJson("test-secret", {
      contentPk: "answer:71998",
      partial: false,
      roots: [],
      allRootIds: []
    })
  );
  const chkIncDeleted = await (await callWorker(
    env,
    "/ingest/check-existing",
    authJson("test-secret", { pks: ["answer:71998"] })
  )).json();
  assert.equal(chkIncDeleted.existing["answer:71998"].hasIncompleteMainComments, false);

  // 2. refresh-comments 拒收 pin:* 且满 100 条队列返回 409 不挤掉最早项
  assert.equal(
    (await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "pin",
        sourceId: "71002",
        title: "想法",
        sourceUrl: "https://www.zhihu.com/pin/71002",
        contentHtml: "<p>pin</p>",
        voteupCount: 1,
        commentCount: 0
      })
    )).status,
    200
  );
  const pinRefresh = await callWorker(env, "/api/contents/pin:71002/refresh-comments", authJson("test-secret", {}));
  assert.equal(pinRefresh.status, 400);

  const fullQueue = Array.from({ length: 100 }, (_, i) => ({
    pk: `answer:900${i}`,
    requestedAt: "2026-12-30T00:00:00.000Z"
  }));
  env.DB.sqlite
    .prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('comment_refresh_queue', ?, ?)`)
    .run(JSON.stringify(fullQueue), new Date().toISOString());
  const overflowEnq = await callWorker(env, "/api/contents/answer:71001/refresh-comments", authJson("test-secret", {}));
  assert.equal(overflowEnq.status, 409);
  const storedQueue = JSON.parse(
    env.DB.sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'comment_refresh_queue'`).get().value
  );
  assert.equal(storedQueue.length, 100);
  assert.equal(storedQueue[0].pk, "answer:9000", "Oldest queued item must not be evicted when full");

  // 3. 并发移出收藏夹不重复写 collection.item_removed 审计事件
  assert.equal(
    (await callWorker(
      env,
      "/ingest/collection-snapshot",
      authJson("test-secret", {
        collection: { id: "col-conc-1", title: "并发移出测试" },
        incremental: true,
        items: [{ sourceType: "answer", sourceId: "71001", title: "纯图回答", authorName: "A", sourceUrl: "https://www.zhihu.com/question/71000/answer/71001" }]
      })
    )).status,
    200
  );
  const [remA, remB] = await Promise.all([
    callWorker(env, "/api/collections/col-conc-1/items/remove", authJson("test-secret", { sourceType: "answer", sourceId: "71001" })),
    callWorker(env, "/api/collections/col-conc-1/items/remove", authJson("test-secret", { sourceType: "answer", sourceId: "71001" }))
  ]);
  const remARes = await remA.json();
  const remBRes = await remB.json();
  assert.equal((remARes.removed ? 1 : 0) + (remBRes.removed ? 1 : 0), 1);
  const removedEvents = env.DB.sqlite
    .prepare(`SELECT COUNT(*) AS n FROM change_events WHERE event_type = 'collection.item_removed' AND entity_pk = 'col-conc-1:answer:71001'`)
    .get();
  assert.equal(removedEvents.n, 1, "Concurrent remove must emit only 1 collection.item_removed event");

  // 4. deleteContentByPk 与 /ingest/content 同 pk 锁内串行、>1000 thread 分批删、R2 失败保留 D1 返 503、覆盖归档库并阻断删后回源
  assert.equal(
    (await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "71003",
        title: "删后重建",
        sourceUrl: "https://www.zhihu.com/question/71000/answer/71003",
        contentHtml: "<p>important body</p>",
        voteupCount: 10,
        commentCount: 0
      })
    )).status,
    200
  );
  // 模拟正在检查/删除瞬间同 pk 交错入库：并发 delete 与相同 payload ingest，若 delete 先执行则 ingest 必重建 HTML 对象；若 ingest 先执行则 delete 必全清
  const [concDel, concIngest] = await Promise.all([
    callWorker(env, "/api/contents/answer:71003/delete", authJson("test-secret", {})),
    callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "71003",
        title: "删后重建",
        sourceUrl: "https://www.zhihu.com/question/71000/answer/71003",
        contentHtml: "<p>important body</p>",
        voteupCount: 10,
        commentCount: 0
      })
    )
  ]);
  assert.equal(concDel.status, 200);
  assert.equal(concIngest.status, 200);
  const row71003 = env.DB.sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = 'answer:71003'`).get();
  if (row71003) {
    assert.ok(
      await env.BUCKET.head(`html/answer:71003/${row71003.content_hash}`),
      "Serialized lock must guarantee R2 HTML exists whenever contents row exists"
    );
  }

  // >1000 thread R2 objects batch delete & R2 failure retryability
  for (let i = 0; i < 1005; i++) {
    env.DB.sqlite
      .prepare(`INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at) VALUES (?, 'answer:71001', ?, 0, 1, '2026-12-30T00:00:00Z')`)
      .run(`rt-${i}`, `childcomments/rt-${i}.json`);
    await env.BUCKET.put(`childcomments/rt-${i}.json`, "{}");
  }
  const origDel = env.BUCKET.delete.bind(env.BUCKET);
  let failDelOnce = true;
  env.BUCKET.delete = async keys => {
    if (failDelOnce) {
      failDelOnce = false;
      throw new Error("R2 transient failure");
    }
    return origDel(keys);
  };
  const delFailRes = await callWorker(env, "/api/contents/answer:71001/delete", authJson("test-secret", {}));
  assert.equal(delFailRes.status, 503);
  assert.ok(env.DB.sqlite.prepare(`SELECT 1 FROM contents WHERE pk = 'answer:71001'`).get(), "D1 row must remain when R2 delete fails");

  // Setup an archive Turso shard holding stale comments for answer:71001 & active/legacy schema shards for sort=latest tests
  const createTursoSqlite = () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS content_blob_versions (pk TEXT NOT NULL, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (pk, content_hash));
    `);
    return sqlite;
  };
  const archiveDb = createTursoSqlite();
  archiveDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('arch-r1', 'answer:71001', NULL, 'ArchUser', 'Archive old', 5, 'h-a', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)`
  ).run();
  const activeDb = createTursoSqlite();
  const legacyNoColsDb = new Database(":memory:");
  legacyNoColsDb.exec(`
    CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER, is_author INTEGER, is_top INTEGER, is_featured INTEGER, comment_hash TEXT, first_seen_at TEXT, last_seen_at TEXT, is_deleted INTEGER DEFAULT 0, deleted_at TEXT, child_count INTEGER DEFAULT 0);
    CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT, r2_key TEXT, child_count INTEGER, is_complete INTEGER, preview_json TEXT, synced_at TEXT);
  `);
  // Seed answer:71005 for sort=latest multi-source tests (legacy missing columns + active tombstone)
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "71005",
      title: "sort=latest 多源",
      sourceUrl: "https://www.zhihu.com/question/71000/answer/71005",
      contentHtml: "<p>body</p>",
      voteupCount: 1,
      commentCount: 2
    })
  );
  // Active shard holds newer tombstone for id '500' and live id '400'; legacy archive shard holds live '500' & '600'
  activeDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
     VALUES ('500', 'answer:71005', NULL, 'U', 'deleted newer', 1, 'h1', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 1, '2026-12-30T00:00:00Z', 0),
            ('400', 'answer:71005', NULL, 'U', 'active live', 1, 'h2', '2026-01-01T00:00:00Z', '2026-12-29T00:00:00Z', 0, NULL, 0)`
  ).run();
  legacyNoColsDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('600', 'answer:71005', NULL, 'Legacy', 'legacy live 600', 1, 'h3', '2026-01-01T00:00:00Z', '2026-12-28T00:00:00Z', 0, 0),
            ('500', 'answer:71005', NULL, 'Legacy', 'legacy stale 500', 1, 'h4', '2026-01-01T00:00:00Z', '2026-12-28T00:00:00Z', 0, 0)`
  ).run();

  const runTursoSql = (sqliteDb, requests) => requests.map(r => {
    if (r.type === "close") return { type: "ok", response: { type: "close" } };
    const sql = r.stmt.sql;
    const args = (r.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" || a.type === "float" ? Number(a.value) : a.value));
    const stmt = sqliteDb.prepare(sql);
    if (stmt.reader) {
      const cols = stmt.columns().map(c => ({ name: c.name }));
      const rows = stmt.raw().all(...args).map(row => row.map(v => (v == null ? { type: "null" } : typeof v === "number" ? { type: Number.isInteger(v) ? "integer" : "float", value: String(v) } : { type: "text", value: String(v) })));
      return { type: "ok", response: { type: "execute", result: { cols, rows } } };
    }
    const info = stmt.run(...args);
    return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
  });

  let blockArchiveDelete = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://arch-del.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      if (blockArchiveDelete && (reqBody.requests || []).some(r => r.type === "execute" && /^\s*DELETE\b/i.test(r.stmt.sql))) {
        return new Response("archive readonly", { status: 500 });
      }
      return new Response(JSON.stringify({ results: runTursoSql(archiveDb, reqBody.requests) }), { status: 200 });
    }
    if (url.startsWith("https://act-lat.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: runTursoSql(activeDb, reqBody.requests) }), { status: 200 });
    }
    if (url.startsWith("https://leg-lat.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      try {
        return new Response(JSON.stringify({ results: runTursoSql(legacyNoColsDb, reqBody.requests) }), { status: 200 });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 400 });
      }
    }
    return origFetch(input, init);
  };

  try {
    for (const cfgTarget of [
      { name: "Active-Shard", endpointUrl: "https://act-lat.turso.io", authToken: "tok-act", storageRole: "offload", syncScopes: ["comments"] },
      { name: "Archive-Del", endpointUrl: "https://arch-del.turso.io", authToken: "tok-ad", storageRole: "archive", syncScopes: ["comments"] },
      { name: "Legacy-Arch", endpointUrl: "https://leg-lat.turso.io", authToken: "tok-leg", storageRole: "archive", syncScopes: ["comments"] }
    ]) {
      const res = await callWorker(env, "/api/auth/external-targets", authJson("test-secret", { provider: "turso", ...cfgTarget }));
      assert.equal(res.status, 200);
    }

    // Retry delete after transient R2 error: >1000 keys cleared, partialCleanup=true since Archive-Del failed DELETE
    const delRetryRes = await callWorker(env, "/api/contents/answer:71001/delete", authJson("test-secret", {}));
    assert.equal(delRetryRes.status, 200);
    const delRetryBody = await delRetryRes.json();
    assert.equal(delRetryBody.deleted, true);
    assert.equal(delRetryBody.partialCleanup, true);
    assert.equal(await env.BUCKET.head("childcomments/rt-1004.json"), null, "Keys beyond 1000 must also be deleted");

    // Deleted content must NOT leak stale comments from Archive-Del on /root-comments or /comments
    const blockedRoot = await (await callWorker(env, "/api/contents/answer:71001/root-comments")).json();
    assert.deepEqual(blockedRoot.data, [], "Deleted content must not expose read-only archive root comments");
    const blockedComments = await (await callWorker(env, "/api/contents/answer:71001/comments")).json();
    assert.deepEqual(blockedComments.data, [], "Deleted content must not expose read-only archive comments");

    // sort=latest > 1000 window rejected with 400
    const overWindow = await callWorker(env, "/api/contents/answer:71005/root-comments?sort=latest&offset=980&limit=30");
    assert.equal(overWindow.status, 400);

    // sort=latest multi-source: legacy schema fallback works, active tombstone hides '500', survives ['600', '400']
    const latestMulti = await (
      await callWorker(env, "/api/contents/answer:71005/root-comments?sort=latest&live_only=1&limit=2")
    ).json();
    assert.deepEqual(
      (latestMulti.data || []).map(r => r.id),
      ["600", "400"],
      "sort=latest must preserve legacy shard row '600', suppress tombstoned '500', and keep '400'"
    );
    assert.equal(latestMulti.hasMore, false);

    // sort=latest hitting 1000-row merge cap at offset=990, limit=10 must report hasMore=true and degraded=true
    await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "71006",
        title: "sort=latest 1000 cap",
        sourceUrl: "https://www.zhihu.com/question/71000/answer/71006",
        contentHtml: "<p>body</p>",
        voteupCount: 1,
        commentCount: 1005
      })
    );
    const insCap = activeDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:71006', NULL, 'U', 'c', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 0, 0)`
    );
    const insMany = activeDb.transaction(() => {
      for (let i = 1; i <= 1005; i++) insCap.run(String(10_000 + i));
    });
    insMany();
    const capPage = await (
      await callWorker(env, "/api/contents/answer:71006/root-comments?sort=latest&live_only=1&offset=990&limit=10")
    ).json();
    assert.equal(capPage.data.length, 10);
    assert.equal(capPage.hasMore, true, "Hitting 1000-row multi-source merge cap must keep hasMore=true");
    assert.equal(capPage.degraded, true, "Hitting 1000-row multi-source merge cap must set degraded=true");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR #26 round-2 fixes: r2PutFailures, atomic image_tasks + superseded:410, sort=latest batch/window, atomic collection remove, thread cap delete", async () => {
  const env = makeEnv();

  // 1. atomic image_tasks creation (rollback contents on batch failure) & unchanged resync error propagation & superseded:410
  const origBatch = env.DB.batch.bind(env.DB);
  let failImageInsertOnce = true;
  env.DB.batch = async stmts => {
    if (failImageInsertOnce && stmts.some(s => /INSERT OR IGNORE INTO image_tasks/i.test(s._sql))) {
      failImageInsertOnce = false;
      throw new Error("simulated image_tasks batch failure");
    }
    return origBatch(stmts);
  };
  const atomicFailRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72001",
      title: "原子图片入队回滚",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72001",
      contentHtml: `<p>hi</p><img src="https://pic1.zhimg.com/v2-atom1.png" />`,
      voteupCount: 5,
      commentCount: 0
    })
  );
  assert.equal(atomicFailRes.status, 500, "Failed image_tasks inside create batch must fail the request");
  assert.equal(
    env.DB.sqlite.prepare(`SELECT COUNT(*) AS n FROM contents WHERE pk = 'answer:72001'`).get().n,
    0,
    "contents row must roll back atomically when image_tasks insert fails"
  );

  const okCreateRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72001",
      title: "原子图片入队成功",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72001",
      contentHtml: `<p>hi</p><img src="https://pic1.zhimg.com/v2-atom1.png" />`,
      voteupCount: 5,
      commentCount: 0
    })
  );
  assert.equal(okCreateRes.status, 200);
  assert.equal(
    env.DB.sqlite.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE content_pk = 'answer:72001'`).get().n,
    1
  );

  // Unchanged resync with past-cooldown failed image: error must NOT be swallowed and row stays failed
  const staleIso = new Date(Date.now() - 80 * 60 * 60 * 1000).toISOString();
  env.DB.sqlite
    .prepare(`UPDATE image_tasks SET status = 'failed', last_error = 'timeout', updated_at = ? WHERE content_pk = 'answer:72001'`)
    .run(staleIso);
  let failReviveOnce = true;
  env.DB.batch = async stmts => {
    if (failReviveOnce && stmts.some(s => /UPDATE image_tasks\s+SET status = 'pending'/i.test(s._sql))) {
      failReviveOnce = false;
      throw new Error("simulated revive batch failure");
    }
    return origBatch(stmts);
  };
  const reviveFailRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72001",
      title: "原子图片入队成功",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72001",
      contentHtml: `<p>hi</p><img src="https://pic1.zhimg.com/v2-atom1.png" />`,
      voteupCount: 5,
      commentCount: 0
    })
  );
  assert.equal(reviveFailRes.status, 500, "Unchanged resync image_tasks batch error must NOT be swallowed");
  assert.equal(
    env.DB.sqlite.prepare(`SELECT status FROM image_tasks WHERE content_pk = 'answer:72001'`).get().status,
    "failed",
    "Failed image task must stay retryable after batch error"
  );

  // Full HTML removing the failed image supersedes it with superseded:removed while keeping image_url
  const removeImgRes = await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72001",
      title: "原子图片入队成功",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72001",
      contentHtml: `<p>image removed</p>`,
      voteupCount: 5,
      commentCount: 0
    })
  );
  assert.equal(removeImgRes.status, 200);
  const supersededRow = env.DB.sqlite
    .prepare(`SELECT status, last_error, image_url FROM image_tasks WHERE content_pk = 'answer:72001'`)
    .get();
  assert.equal(supersededRow.status, "failed");
  assert.equal(supersededRow.last_error, "superseded:removed");
  assert.equal(supersededRow.image_url, "https://pic1.zhimg.com/v2-atom1.png");
  const chkSuperseded = await (
    await callWorker(env, "/ingest/check-existing", authJson("test-secret", { pks: ["answer:72001"] }))
  ).json();
  assert.equal(chkSuperseded.existing["answer:72001"].hasRetryableFailedImages, false);

  // 2. r2PutFailures reported when child R2 put fails, and omitted when R2 put succeeds
  const origPut = env.BUCKET.put.bind(env.BUCKET);
  env.BUCKET.put = async (key, body, opts) => {
    if (String(key).startsWith("childcomments/r-fail-put.json")) {
      throw new Error("R2 put error");
    }
    return origPut(key, body, opts);
  };
  const r2FailCommentRes = await (
    await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:72001",
        partial: false,
        allRootIds: ["r-fail-put", "r-ok-put"],
        roots: [
          {
            id: "r-fail-put",
            author: "A",
            content: "root fail",
            likes: 1,
            childCount: 1,
            isChildrenComplete: true,
            children: [{ id: "c-f1", parentId: "r-fail-put", author: "B", content: "child", likes: 0 }]
          },
          {
            id: "r-ok-put",
            author: "A",
            content: "root ok",
            likes: 1,
            childCount: 1,
            isChildrenComplete: true,
            children: [{ id: "c-o1", parentId: "r-ok-put", author: "B", content: "child", likes: 0 }]
          }
        ]
      })
    )
  ).json();
  assert.equal(r2FailCommentRes.r2PutFailures, 1, "R2 put failure must surface r2PutFailures > 0");
  env.BUCKET.put = origPut;
  const r2OkCommentRes = await (
    await callWorker(
      env,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:72001",
        partial: false,
        allRootIds: ["r-fail-put", "r-ok-put"],
        roots: [
          {
            id: "r-fail-put",
            author: "A",
            content: "root fail",
            likes: 1,
            childCount: 1,
            isChildrenComplete: true,
            children: [{ id: "c-f1", parentId: "r-fail-put", author: "B", content: "child", likes: 0 }]
          },
          {
            id: "r-ok-put",
            author: "A",
            content: "root ok",
            likes: 1,
            childCount: 1,
            isChildrenComplete: true,
            children: [{ id: "c-o1", parentId: "r-ok-put", author: "B", content: "child", likes: 0 }]
          }
        ]
      })
    )
  ).json();
  assert.equal("r2PutFailures" in r2OkCommentRes, false, "r2PutFailures must be omitted when 0");

  // 3. removeCollectionItemManual: single db.batch atomic event vs cross-isolate 0-change race
  assert.equal(
    (
      await callWorker(
        env,
        "/ingest/collection-snapshot",
        authJson("test-secret", {
          collection: { id: "col-batch-1", title: "原子移出收藏夹" },
          incremental: true,
          items: [
            {
              sourceType: "answer",
              sourceId: "72001",
              title: "原子图片入队成功",
              authorName: "A",
              sourceUrl: "https://www.zhihu.com/question/72000/answer/72001"
            }
          ]
        })
      )
    ).status,
    200
  );
  // Simulate cross-isolate race: right before db.batch runs, another isolate sets is_removed = 1
  env.DB.batch = async stmts => {
    env.DB.sqlite
      .prepare(`UPDATE collection_items SET is_removed = 1 WHERE collection_id = 'col-batch-1' AND source_id = '72001'`)
      .run();
    return origBatch(stmts);
  };
  const raceRemoved = await dbMod.dbContext.run(env.DB, () =>
    collectionsSvcMod.removeCollectionItemManual("col-batch-1", "answer", "72001")
  );
  assert.equal(raceRemoved.removed, false, "Zero-row update in batch must return removed: false");
  assert.equal(
    env.DB.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM change_events WHERE event_type = 'collection.item_removed' AND entity_pk = 'col-batch-1:answer:72001'`)
      .get().n,
    0,
    "Zero-row update in batch must NOT emit collection.item_removed event"
  );
  env.DB.batch = origBatch;
  // Reset back to is_removed = 0 and perform real remove -> 1 row changed, 1 event emitted
  env.DB.sqlite
    .prepare(`UPDATE collection_items SET is_removed = 0, removed_at = NULL WHERE collection_id = 'col-batch-1' AND source_id = '72001'`)
    .run();
  const realRemoved = await dbMod.dbContext.run(env.DB, () =>
    collectionsSvcMod.removeCollectionItemManual("col-batch-1", "answer", "72001")
  );
  assert.equal(realRemoved.removed, true);
  assert.equal(
    env.DB.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM change_events WHERE event_type = 'collection.item_removed' AND entity_pk = 'col-batch-1:answer:72001'`)
      .get().n,
    1
  );

  // 4. deleteContentByPk aborts with 409 tooManyThreads when > 20,000 comment_threads exist
  assert.equal(
    (
      await callWorker(
        env,
        "/ingest/content",
        authJson("test-secret", {
          sourceType: "answer",
          sourceId: "72002",
          title: "超限线程保护",
          sourceUrl: "https://www.zhihu.com/question/72000/answer/72002",
          contentHtml: "<p>keep me safe</p>",
          voteupCount: 1,
          commentCount: 20001
        })
      )
    ).status,
    200
  );
  const content72002 = env.DB.sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = 'answer:72002'`).get();
  const insThread = env.DB.sqlite.prepare(
    `INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, synced_at)
     VALUES (?, 'answer:72002', ?, 0, 1, '2026-12-30T00:00:00Z')`
  );
  const seedManyThreads = env.DB.sqlite.transaction(() => {
    for (let i = 1; i <= 20001; i++) {
      const id = String(i).padStart(5, "0");
      insThread.run(`th-${id}`, `childcomments/th-${id}.json`);
    }
  });
  seedManyThreads();
  const tooManyDelRes = await callWorker(env, "/api/contents/answer:72002/delete", authJson("test-secret", {}));
  assert.equal(tooManyDelRes.status, 409);
  const tooManyDelJson = await tooManyDelRes.json();
  assert.equal(tooManyDelJson.tooManyThreads, true);
  assert.ok(env.DB.sqlite.prepare(`SELECT 1 FROM contents WHERE pk = 'answer:72002'`).get(), "contents row must remain intact");
  assert.equal(
    env.DB.sqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = 'answer:72002'`).get().n,
    20001,
    "comment_threads must NOT be deleted when cap exceeded"
  );
  assert.ok(await env.BUCKET.head(`html/answer:72002/${content72002.content_hash}`), "R2 HTML must remain intact");

  // 5. sort=latest L427 batch probe before exit & L489 expansion window
  const createTursoDb = () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL);
    `);
    return sqlite;
  };
  const actDb = createTursoDb();
  const arcDb = createTursoDb();

  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72003",
      title: "sort=latest batch & window",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72003",
      contentHtml: "<p>c</p>",
      voteupCount: 1,
      commentCount: 10
    })
  );
  // L427 case: '700' is archive live (ranked 1st), tombstoned in active; '650','640','630' are active live -> limit=2 must probe '700' and return ['650','640']
  arcDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES ('700', 'answer:72003', NULL, 'Arc', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-20T00:00:00Z', 0, 0)`
  ).run();
  actDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
     VALUES ('700', 'answer:72003', NULL, 'Act', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 1, '2026-12-30T00:00:00Z', 0),
            ('650', 'answer:72003', NULL, 'Act', 'live1', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-29T00:00:00Z', 0, NULL, 0),
            ('640', 'answer:72003', NULL, 'Act', 'live2', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-29T00:00:00Z', 0, NULL, 0),
            ('630', 'answer:72003', NULL, 'Act', 'live3', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-29T00:00:00Z', 0, NULL, 0)`
  ).run();

  // L489 window expansion case: answer:72004 has 8 items in archive (999..992); top 5 (999..995) are tombstoned in active -> limit=2 initial fetchCount=3 gets 0 survivors and expands to fetch ['994','993','992']
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72004",
      title: "sort=latest window expand",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72004",
      contentHtml: "<p>d</p>",
      voteupCount: 1,
      commentCount: 8
    })
  );
  for (let id = 999; id >= 992; id--) {
    arcDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:72004', NULL, 'Arc', ?, 0, 'h', '2026-01-01T00:00:00Z', '2026-12-20T00:00:00Z', 0, 0)`
    ).run(String(id), `item ${id}`);
  }
  for (let id = 999; id >= 995; id--) {
    actDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
       VALUES (?, 'answer:72004', NULL, 'Act', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 1, '2026-12-30T00:00:00Z', 0)`
    ).run(String(id));
  }

  // L489 budget/round-cap exhaustion case: answer:72005 has 500 archive items, first 400 all tombstoned -> must return hasMore: true, degraded: true
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "72005",
      title: "sort=latest expand exhausted",
      sourceUrl: "https://www.zhihu.com/question/72000/answer/72005",
      contentHtml: "<p>e</p>",
      voteupCount: 1,
      commentCount: 500
    })
  );
  const insArc500 = arcDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES (?, 'answer:72005', NULL, 'Arc', 'old', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-20T00:00:00Z', 0, 0)`
  );
  const insAct400 = actDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
     VALUES (?, 'answer:72005', NULL, 'Act', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 1, '2026-12-30T00:00:00Z', 0)`
  );
  arcDb.transaction(() => {
    for (let i = 1; i <= 500; i++) insArc500.run(String(2000 + i));
  })();
  actDb.transaction(() => {
    for (let i = 101; i <= 500; i++) insAct400.run(String(2000 + i));
  })();

  const runTursoPipeline = (sqliteDb, requests) =>
    requests.map(r => {
      if (r.type === "close") return { type: "ok", response: { type: "close" } };
      const sql = r.stmt.sql;
      const args = (r.stmt.args || []).map(a =>
        a.type === "null" ? null : a.type === "integer" || a.type === "float" ? Number(a.value) : a.value
      );
      const stmt = sqliteDb.prepare(sql);
      if (stmt.reader) {
        const cols = stmt.columns().map(c => ({ name: c.name }));
        const rows = stmt
          .raw()
          .all(...args)
          .map(row =>
            row.map(v =>
              v == null
                ? { type: "null" }
                : typeof v === "number"
                  ? { type: Number.isInteger(v) ? "integer" : "float", value: String(v) }
                  : { type: "text", value: String(v) }
            )
          );
        return { type: "ok", response: { type: "execute", result: { cols, rows } } };
      }
      const info = stmt.run(...args);
      return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
    });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://act-r2.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: runTursoPipeline(actDb, reqBody.requests) }), { status: 200 });
    }
    if (url.startsWith("https://arc-r2.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: runTursoPipeline(arcDb, reqBody.requests) }), { status: 200 });
    }
    return origFetch(input, init);
  };
  try {
    for (const cfg of [
      { name: "Act-R2", endpointUrl: "https://act-r2.turso.io", authToken: "tok-act", storageRole: "offload", syncScopes: ["comments"] },
      { name: "Arc-R2", endpointUrl: "https://arc-r2.turso.io", authToken: "tok-arc", storageRole: "archive", syncScopes: ["comments"] }
    ]) {
      assert.equal(
        (await callWorker(env, "/api/auth/external-targets", authJson("test-secret", { provider: "turso", ...cfg }))).status,
        200
      );
    }

    const batchProbeRes = await (
      await callWorker(env, "/api/contents/answer:72003/root-comments?sort=latest&live_only=1&limit=2")
    ).json();
    assert.deepEqual(
      batchProbeRes.data.map(r => r.id),
      ["650", "640"],
      "L427 batch must be tombstone-probed before exiting even when confirmedLiveCount reached targetSurvivors"
    );
    assert.equal(batchProbeRes.hasMore, true);

    const expandRes = await (
      await callWorker(env, "/api/contents/answer:72004/root-comments?sort=latest&live_only=1&limit=2")
    ).json();
    assert.deepEqual(
      expandRes.data.map(r => r.id),
      ["994", "993"],
      "L489 must expand fetch window past 5 tombstones to recover live rows 994, 993"
    );
    assert.equal(expandRes.hasMore, true);
    assert.equal(expandRes.degraded, undefined);

    const capExhaustedRes = await (
      await callWorker(env, "/api/contents/answer:72005/root-comments?sort=latest&live_only=1&limit=20")
    ).json();
    assert.deepEqual(capExhaustedRes.data, []);
    assert.equal(capExhaustedRes.hasMore, true, "Unexhausted capped source wiped by tombstones must keep hasMore=true");
    assert.equal(capExhaustedRes.degraded, true, "Unexhausted capped source wiped by tombstones must set degraded=true");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR4 round-3 fixes: sort=latest tombstone cache + tail boundary + deferred image window", async () => {
  const env = makeEnv();
  const createTursoDb = () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL);
    `);
    return sqlite;
  };
  const actDb = createTursoDb();
  const arcADb = createTursoDb();
  const arcCDb = createTursoDb();

  // Case 1 (L410-508): ArcA has old copy of '731900' (12-20) tombstoned in Act (12-25);
  // expansion brings newer copy of '731900' (12-28, 'fresh-c') from ArcC -> must not be suppressed.
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "73001",
      title: "sort=latest newer copy takeover",
      sourceUrl: "https://www.zhihu.com/question/73000/answer/73001",
      contentHtml: "<p>c1</p>",
      voteupCount: 1,
      commentCount: 10
    })
  );
  for (const [id, md] of [["731900", "old-a"], ["731890", "dead-890"], ["731880", "dead-880"], ["731870", "live-870"], ["731860", "live-860"]]) {
    arcADb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:73001', NULL, 'ArcA', ?, 0, 'h', '2026-01-01T00:00:00Z', '2026-12-20T00:00:00Z', 0, 0)`
    ).run(id, md);
  }
  for (const [id, ts, md] of [
    ["731950", "2026-12-20T00:00:00Z", "dead-950"],
    ["731940", "2026-12-20T00:00:00Z", "dead-940"],
    ["731930", "2026-12-20T00:00:00Z", "dead-930"],
    ["731900", "2026-12-28T00:00:00Z", "fresh-c"]
  ]) {
    arcCDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:73001', NULL, 'ArcC', ?, 0, 'h', '2026-01-01T00:00:00Z', ?, 0, 0)`
    ).run(id, md, ts);
  }
  for (const id of ["731950", "731940", "731930", "731900", "731890", "731880"]) {
    actDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
       VALUES (?, 'answer:73001', NULL, 'Act', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-25T00:00:00Z', 1, '2026-12-25T00:00:00Z', 0)`
    ).run(id);
  }

  // Case 2a (L511 boundary): Act already has 3 survivors ('732600','732500','732400'), but ArcA's initial 3 rows ('732999','732998','732997') are all tombstoned
  // and ArcA still has live '732950' at row #4 -> must NOT stop before expanding ArcA past pageLast ('732500').
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "73002",
      title: "sort=latest uncovered prefix",
      sourceUrl: "https://www.zhihu.com/question/73000/answer/73002",
      contentHtml: "<p>c2</p>",
      voteupCount: 1,
      commentCount: 10
    })
  );
  for (const id of ["732600", "732500", "732400"]) {
    actDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:73002', NULL, 'Act', ?, 0, 'h', '2026-01-01T00:00:00Z', '2026-12-29T00:00:00Z', 0, 0)`
    ).run(id, `live-${id}`);
  }
  for (const id of ["732999", "732998", "732997", "732950"]) {
    arcADb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:73002', NULL, 'ArcA', ?, 0, 'h', '2026-01-01T00:00:00Z', '2026-12-20T00:00:00Z', 0, 0)`
    ).run(id, id === "732950" ? "live-950" : "dead");
  }
  for (const id of ["732999", "732998", "732997"]) {
    actDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
       VALUES (?, 'answer:73002', NULL, 'Act', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 1, '2026-12-30T00:00:00Z', 0)`
    ).run(id);
  }

  // Case 2b (L551-564): Act has 3 survivors ('733600','733500','733400'), ArcA has 450 tombstoned rows (734550..734999) so after 2 expansions (fetchCount=400)
  // ArcA tailRow ('734600') is STILL > pageLast ('733500') even though surviving.length === 3 > limit=2 -> must set degraded: true.
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "73003",
      title: "sort=latest boundary degraded",
      sourceUrl: "https://www.zhihu.com/question/73000/answer/73003",
      contentHtml: "<p>c3</p>",
      voteupCount: 1,
      commentCount: 500
    })
  );
  for (const id of ["733600", "733500", "733400"]) {
    actDb.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:73003', NULL, 'Act', ?, 0, 'h', '2026-01-01T00:00:00Z', '2026-12-29T00:00:00Z', 0, 0)`
    ).run(id, `live-${id}`);
  }
  const insArc450 = arcADb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES (?, 'answer:73003', NULL, 'ArcA', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-20T00:00:00Z', 0, 0)`
  );
  const insAct450 = actDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
     VALUES (?, 'answer:73003', NULL, 'Act', 'dead', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 1, '2026-12-30T00:00:00Z', 0)`
  );
  arcADb.transaction(() => {
    for (let id = 734550; id < 735000; id++) insArc450.run(String(id));
  })();
  actDb.transaction(() => {
    for (let id = 734550; id < 735000; id++) insAct450.run(String(id));
  })();

  const runTursoPipeline = (sqliteDb, requests) =>
    requests.map(r => {
      if (r.type === "close") return { type: "ok", response: { type: "close" } };
      const sql = r.stmt.sql;
      const args = (r.stmt.args || []).map(a =>
        a.type === "null" ? null : a.type === "integer" || a.type === "float" ? Number(a.value) : a.value
      );
      const stmt = sqliteDb.prepare(sql);
      if (stmt.reader) {
        const cols = stmt.columns().map(c => ({ name: c.name }));
        const rows = stmt
          .raw()
          .all(...args)
          .map(row =>
            row.map(v =>
              v == null
                ? { type: "null" }
                : typeof v === "number"
                  ? { type: Number.isInteger(v) ? "integer" : "float", value: String(v) }
                  : { type: "text", value: String(v) }
            )
          );
        return { type: "ok", response: { type: "execute", result: { cols, rows } } };
      }
      const info = stmt.run(...args);
      return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
    });

  let actListQueries = 0;
  let imageMockStatus = 500;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://act-r3.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      for (const r of reqBody.requests) {
        if (r.type === "execute" && /ORDER BY .*LIMIT \? OFFSET \?/s.test(r.stmt.sql)) {
          actListQueries++;
        }
      }
      return new Response(JSON.stringify({ results: runTursoPipeline(actDb, reqBody.requests) }), { status: 200 });
    }
    if (url.startsWith("https://arca-r3.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: runTursoPipeline(arcADb, reqBody.requests) }), { status: 200 });
    }
    if (url.startsWith("https://arcc-r3.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ results: runTursoPipeline(arcCDb, reqBody.requests) }), { status: 200 });
    }
    if (url.startsWith("https://pic1.zhimg.com/")) {
      if (imageMockStatus === 200) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" }
        });
      }
      return new Response("upstream error", { status: imageMockStatus });
    }
    return origFetch(input, init);
  };

  try {
    for (const cfg of [
      { name: "Act-R3", endpointUrl: "https://act-r3.turso.io", authToken: "tok-act", storageRole: "offload", syncScopes: ["comments"] },
      { name: "ArcA-R3", endpointUrl: "https://arca-r3.turso.io", authToken: "tok-arca", storageRole: "archive", syncScopes: ["comments"] },
      { name: "ArcC-R3", endpointUrl: "https://arcc-r3.turso.io", authToken: "tok-arcc", storageRole: "archive", syncScopes: ["comments"] }
    ]) {
      assert.equal(
        (await callWorker(env, "/api/auth/external-targets", authJson("test-secret", { provider: "turso", ...cfg }))).status,
        200
      );
    }

    const takeoverRes = await (
      await callWorker(env, "/api/contents/answer:73001/root-comments?sort=latest&live_only=1&limit=2")
    ).json();
    assert.deepEqual(
      takeoverRes.data.map(r => ({ id: r.id, content_md: r.content_md })),
      [
        { id: "731900", content_md: "fresh-c" },
        { id: "731870", content_md: "live-870" }
      ],
      "Newer copy of 731900 discovered during expansion must overwrite tombstone-suppressed stale copy"
    );
    assert.equal(takeoverRes.hasMore, true);
    assert.equal(takeoverRes.degraded, undefined);

    actListQueries = 0;
    const prefixRes = await (
      await callWorker(env, "/api/contents/answer:73002/root-comments?sort=latest&live_only=1&limit=2")
    ).json();
    assert.deepEqual(
      prefixRes.data.map(r => r.id),
      ["732950", "732600"],
      "Must expand unexhausted archive whose tailRow exceeds pageLast even when surviving >= targetSurvivors"
    );
    assert.equal(prefixRes.degraded, undefined);
    assert.equal(actListQueries, 1, "Covered active source whose tailRow <= pageLast must NOT be re-queried on expansion");

    const degradedRes = await (
      await callWorker(env, "/api/contents/answer:73003/root-comments?sort=latest&live_only=1&limit=2")
    ).json();
    assert.deepEqual(degradedRes.data.map(r => r.id), ["733600", "733500"]);
    assert.equal(degradedRes.hasMore, true);
    assert.equal(degradedRes.degraded, true, "Must report degraded=true when unexhausted source tail still exceeds pageLast at cap");

    // Case 3 (deferred:window vs superseded:410):
    const imageTasksMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "image-tasks.ts"), workerOverrides));
    const img0Url = "https://pic1.zhimg.com/v2-deferred000.jpg";
    const { tasks: [img0Task] } = await imagesModTop.prepareContentImages(`<img src="${img0Url}">`);
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "73004",
        title: "deferred image window",
        sourceUrl: "https://www.zhihu.com/question/73000/answer/73004",
        contentHtml: `<img src="${img0Url}">`,
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    await flushWaitUntil();
    const oldTs = new Date(Date.now() - 80 * 60 * 60 * 1000).toISOString();
    env.DB.sqlite.prepare(
      `UPDATE image_tasks SET status = 'failed', attempts = 3, last_error = 'HTTP 500', updated_at = ? WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).run(oldTs, img0Task.objectKey);

    const checkBefore = await (
      await callWorker(env, "/ingest/check-existing", authJson("test-secret", { pks: ["answer:73004"] }))
    ).json();
    assert.equal(checkBefore.existing["answer:73004"].hasRetryableFailedImages, true);

    // Prepend 50 other images so img0 is pushed out as the 51st image
    const front50Html = Array.from({ length: 50 }, (_, i) => `<img src="https://pic1.zhimg.com/v2-front${i}.jpg">`).join("");
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "73004",
        title: "deferred image window",
        sourceUrl: "https://www.zhihu.com/question/73000/answer/73004",
        contentHtml: `${front50Html}<img src="${img0Url}">`,
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    await flushWaitUntil();
    const rowAfterDefer = env.DB.sqlite.prepare(
      `SELECT status, last_error FROM image_tasks WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).get(img0Task.objectKey);
    assert.equal(rowAfterDefer.status, "failed");
    assert.equal(rowAfterDefer.last_error, "deferred:window", "51st image pushed out of top-50 window must be deferred:window, not superseded:410");

    // Push updated_at back > 72h to verify /check-existing never treats deferred:window as retryable
    env.DB.sqlite.prepare(
      `UPDATE image_tasks SET updated_at = ? WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).run(oldTs, img0Task.objectKey);
    const checkDeferred = await (
      await callWorker(env, "/ingest/check-existing", authJson("test-secret", { pks: ["answer:73004"] }))
    ).json();
    assert.equal(checkDeferred.existing["answer:73004"].hasRetryableFailedImages, false, "deferred:window must not trigger infinite re-upload loop");

    // Re-entering top-50 window with fresh updated_at within 72h cooldown: verify exact pending/attempts=0/last_error=null reset
    const recentTs = new Date().toISOString();
    env.DB.sqlite.prepare(
      `UPDATE image_tasks SET updated_at = ? WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).run(recentTs, img0Task.objectKey);
    const prepBackInWindow = await imagesModTop.prepareContentImages(`<img src="${img0Url}">`);
    const enqRes = await dbMod.dbContext.run(env.DB, () =>
      imageTasksMod.enqueueImageTasksDetailed("answer:73004", prepBackInWindow.tasks, {
        supersedeMissingFailed: true,
        referencedObjectKeys: prepBackInWindow.referencedObjectKeys
      })
    );
    assert.equal(enqRes.enqueued, 1);
    const rowRequeued = env.DB.sqlite.prepare(
      `SELECT status, attempts, last_error FROM image_tasks WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).get(img0Task.objectKey);
    assert.equal(rowRequeued.status, "pending");
    assert.equal(rowRequeued.attempts, 0);
    assert.equal(rowRequeued.last_error, null, "deferred:window image re-entering top-50 window must re-queue immediately");

    // Also test full /ingest/content endpoint path from deferred:window -> drained done when upstream recovers
    env.DB.sqlite.prepare(
      `DELETE FROM image_tasks WHERE content_pk = 'answer:73004' AND object_key <> ?`
    ).run(img0Task.objectKey);
    env.DB.sqlite.prepare(
      `UPDATE image_tasks SET status = 'failed', attempts = 3, last_error = 'deferred:window', updated_at = ? WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).run(recentTs, img0Task.objectKey);
    imageMockStatus = 200;
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "73004",
        title: "deferred image window",
        sourceUrl: "https://www.zhihu.com/question/73000/answer/73004",
        contentHtml: `<img src="${img0Url}">`,
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    await flushWaitUntil();
    const rowDrained = env.DB.sqlite.prepare(
      `SELECT status, last_error FROM image_tasks WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).get(img0Task.objectKey);
    assert.equal(rowDrained.status, "done");
    assert.equal(rowDrained.last_error, null);

    // Truly removing img0 after it fails again marks superseded:removed (not matching 404/410)
    env.DB.sqlite.prepare(
      `UPDATE image_tasks SET status = 'failed', attempts = 3, last_error = 'HTTP 500' WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).run(img0Task.objectKey);
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "73004",
        title: "deferred image window",
        sourceUrl: "https://www.zhihu.com/question/73000/answer/73004",
        contentHtml: `<p>all images removed</p>`,
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    await flushWaitUntil();
    const rowSuperseded = env.DB.sqlite.prepare(
      `SELECT status, last_error FROM image_tasks WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).get(img0Task.objectKey);
    assert.equal(rowSuperseded.status, "failed");
    assert.equal(rowSuperseded.last_error, "superseded:removed");

    // Re-adding the previously removed image revives it immediately without waiting 72h
    const prepReadded = await imagesModTop.prepareContentImages(`<img src="${img0Url}">`);
    const reviveRes = await dbMod.dbContext.run(env.DB, () =>
      imageTasksMod.enqueueImageTasksDetailed("answer:73004", prepReadded.tasks, {
        supersedeMissingFailed: true,
        referencedObjectKeys: prepReadded.referencedObjectKeys
      })
    );
    assert.equal(reviveRes.enqueued, 1);
    const rowRevived = env.DB.sqlite.prepare(
      `SELECT status, attempts, last_error FROM image_tasks WHERE content_pk = 'answer:73004' AND object_key = ?`
    ).get(img0Task.objectKey);
    assert.equal(rowRevived.status, "pending");
    assert.equal(rowRevived.attempts, 0);
    assert.equal(rowRevived.last_error, null, "Re-adding a superseded:removed image must revive it immediately");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR #26 deep-audit worker fixes: legacy external D1 delete, discovery degraded flag, external S3 delete, write-offload r2PutFailures", async () => {
  const env = makeEnv();
  const origFetch = globalThis.fetch;

  const executedD1Sql = [];
  const deletedS3Urls = [];
  let s3DeleteStatus = 204;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method || "GET").toUpperCase();
    // Mock Cloudflare D1 REST API for legacy target lacking content_blob_versions
    if (url.startsWith("https://api.cloudflare.com/client/v4/accounts/aaaaaaaaaaaaaaaa/d1/database/bbbbbbbbbbbbbbbb/query")) {
      const parsed = JSON.parse(String(init.body));
      const sql = String(parsed.sql || "");
      executedD1Sql.push(sql);
      if (sql.includes("content_blob_versions")) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ message: "no such table: content_blob_versions" }] }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ success: true, result: [{ results: [], meta: { changes: 1 } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    // Mock external S3/R2 object storage DELETE
    if (url.startsWith("https://s3-del-test.example.com/my-bucket/") && method === "DELETE") {
      deletedS3Urls.push(url);
      return new Response(s3DeleteStatus === 204 ? null : "", { status: s3DeleteStatus });
    }
    // Mock Turso offload target for write-offload r2PutFailures test
    if (url.startsWith("https://offload-fail.turso.io/v2/pipeline")) {
      const reqBody = JSON.parse(String(init.body));
      const results = reqBody.requests.map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = String(r.stmt?.sql || "");
        if (/SELECT\s+root_id,\s*payload_json/i.test(sql)) {
          // Return malformed JSON so readFailed triggers on existing root
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "root_id" }, { name: "payload_json" }, { name: "updated_at" }],
                rows: [[{ type: "text", value: "r-bad-1" }, { type: "text", value: "{corrupted-json" }, { type: "text", value: "2026-01-01T00:00:00Z" }]]
              }
            }
          };
        }
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: 0 } } };
      });
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return origFetch(input, init);
  };

  try {
    // Register legacy cloudflare_d1 (contents) + external R2 (contents)
    assert.equal(
      (await callWorker(env, "/api/auth/external-targets", authJson("test-secret", {
        provider: "cloudflare_d1",
        name: "Legacy D1",
        endpointUrl: "https://api.cloudflare.com",
        databaseId: "aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
        authToken: "d1-token",
        storageRole: "archive",
        syncScopes: ["contents"]
      }))).status,
      200
    );
    assert.equal(
      (await callWorker(env, "/api/auth/external-targets", authJson("test-secret", {
        provider: "cloudflare_r2",
        name: "Ext R2",
        endpointUrl: "https://s3-del-test.example.com",
        databaseId: "my-bucket",
        accessKeyId: "ak-test",
        authToken: "sk-test",
        storageRole: "archive",
        syncScopes: ["contents"]
      }))).status,
      200
    );

    // Seed content answer:74001 and delete it
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "74001",
        title: "External cleanup test",
        sourceUrl: "https://www.zhihu.com/question/74000/answer/74001",
        contentHtml: "<p>hello external cleanup</p>",
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );

    const delRes1 = await (await callWorker(env, "/api/contents/answer%3A74001/delete", authJson("test-secret", {}))).json();
    assert.equal(delRes1.ok, true);
    assert.equal(delRes1.deleted, true);
    assert.equal(delRes1.partialCleanup, undefined, "Missing content_blob_versions on legacy D1 must not trigger partialCleanup");
    assert.ok(
      executedD1Sql.some(s => s.includes("DELETE FROM content_blobs")),
      "DELETE FROM content_blobs must run before optional content_blob_versions cleanup"
    );
    assert.ok(
      deletedS3Urls.some(u => u.includes("html/answer%3A74001") || u.includes("html/answer:74001")),
      "External S3/R2 offloaded HTML keys must be deleted"
    );

    // S3 delete 500 -> sets partialCleanup: true
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "74002",
        title: "External S3 fail test",
        sourceUrl: "https://www.zhihu.com/question/74000/answer/74002",
        contentHtml: "<p>hello s3 fail</p>",
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    s3DeleteStatus = 500;
    const delRes2 = await (await callWorker(env, "/api/contents/answer%3A74002/delete", authJson("test-secret", {}))).json();
    assert.equal(delRes2.deleted, true);
    assert.equal(delRes2.partialCleanup, true, "Failed external S3 delete must report partialCleanup: true");
    s3DeleteStatus = 204;

    // Target discovery failure (both R2 and D1 target config reads throw) -> sets partialCleanup: true
    assert.equal(
      (await callWorker(env, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "74003",
        title: "Discovery fail test",
        sourceUrl: "https://www.zhihu.com/question/74000/answer/74003",
        contentHtml: "<p>hello discovery fail</p>",
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    authMod.invalidateExternalTargetsCache();
    const origBucketGet = env.BUCKET.get.bind(env.BUCKET);
    env.BUCKET.get = async key => {
      if (String(key) === "meta/external_storage_targets.json") throw new Error("R2 config unavailable");
      return origBucketGet(key);
    };
    const delRes3 = await (await callWorker(env, "/api/contents/answer%3A74003/delete", authJson("test-secret", {}))).json();
    env.BUCKET.get = origBucketGet;
    authMod.invalidateExternalTargetsCache();
    assert.equal(delRes3.deleted, true);
    assert.equal(delRes3.partialCleanup, true, "Degraded external target discovery must report partialCleanup: true");

    // write-offload.ts reports r2PutFailures when prior child blob is corrupted/unreadable
    const envOff = makeEnv();
    assert.equal(
      (await callWorker(envOff, "/api/auth/external-targets", authJson("test-secret", {
        provider: "turso",
        name: "Offload Fail",
        endpointUrl: "https://offload-fail.turso.io",
        authToken: "tok-off",
        storageRole: "offload",
        syncScopes: ["comments"]
      }))).status,
      200
    );
    assert.equal(
      (await callWorker(envOff, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "74004",
        title: "Offload r2PutFailures test",
        sourceUrl: "https://www.zhihu.com/question/74000/answer/74004",
        contentHtml: "<p>body</p>",
        voteupCount: 1,
        commentCount: 2
      }))).status,
      200
    );
    const offRes = await (await callWorker(
      envOff,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:74004",
        partial: true,
        roots: [
          {
            id: "r-bad-1",
            author: "A",
            content: "root",
            likes: 1,
            childCount: 1,
            isChildrenComplete: false,
            children: [{ id: "ch-1", parentId: "r-bad-1", author: "B", content: "reply", likes: 0 }]
          }
        ]
      })
    )).json();
    assert.equal(offRes.r2PutFailures, 1, "write-offload must report r2PutFailures when prior child blob is unreadable");

    // #9: Corrupted R2 targets JSON with no D1 targets must surface partialCleanup: true on delete
    const envCorrupt = makeEnv();
    assert.equal(
      (await callWorker(envCorrupt, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "74005",
        title: "R2 corrupt config delete test",
        sourceUrl: "https://www.zhihu.com/question/74000/answer/74005",
        contentHtml: "<p>corrupt config body</p>",
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    await envCorrupt.BUCKET.put("meta/external_storage_targets.json", "{not-valid-json");
    authMod.invalidateExternalTargetsCache();
    const delCorrupt = await (
      await callWorker(envCorrupt, "/api/contents/answer%3A74005/delete", authJson("test-secret", {}))
    ).json();
    authMod.invalidateExternalTargetsCache();
    assert.equal(delCorrupt.deleted, true);
    assert.equal(delCorrupt.partialCleanup, true, "Corrupted R2 external targets JSON must set partialCleanup: true");

    // #7: Edge cache purge respects remaining subrequest budget and sets partialCleanup when truncated
    const envBudget = makeEnv();
    assert.equal(
      (await callWorker(envBudget, "/ingest/content", authJson("test-secret", {
        sourceType: "answer",
        sourceId: "74006",
        title: "Budget cache purge test",
        sourceUrl: "https://www.zhihu.com/question/74000/answer/74006",
        contentHtml: "<p>v0</p>",
        voteupCount: 1,
        commentCount: 0
      }))).status,
      200
    );
    // Insert 50 distinct version hashes so (50 + 2) * cacheOrigins.length > remaining subrequest budget
    for (let v = 1; v <= 50; v++) {
      envBudget.DB.sqlite.prepare(`
        INSERT INTO content_versions (content_pk, version_hash, title, content_html, content_md, excerpt, voteup_count, comment_count, snapshot_at)
        VALUES (?, ?, ?, '', '', '', 1, 0, ?)
      `).run("answer:74006", `hash-budget-${v}`, "Budget cache purge test", "2026-12-31T00:00:00.000Z");
    }
    const prevCaches = globalThis.caches;
    let cacheDeletes = 0;
    globalThis.caches = {
      default: {
        match: async () => undefined,
        put: async () => {},
        delete: async () => {
          cacheDeletes++;
          return true;
        }
      }
    };
    try {
      authMod.invalidateExternalTargetsCache();
      const delBudget = await (
        await callWorker(envBudget, "/api/contents/answer%3A74006/delete", authJson("test-secret", {}))
      ).json();
      assert.equal(delBudget.deleted, true);
      assert.equal(delBudget.partialCleanup, true, "Truncated edge cache purge must report partialCleanup: true");
      assert.ok(cacheDeletes > 0 && cacheDeletes <= 44, `Edge cache deletes (${cacheDeletes}) must be capped within safe subrequest budget`);
    } finally {
      if (prevCaches === undefined) delete globalThis.caches;
      else globalThis.caches = prevCaches;
    }

    // Two-phase safe delete: if R2 body delete succeeds and D1 db.batch fails,
    // (a) normal re-ingest without forceRewriteBody still detects missing body (hasBody=false) and restores R2 + D1 cleanly without duplicate versions;
    // (b) retrying delete still reconstructs the original content_hash from __deleting__:<hash> and cleans up both R2 and D1.
    const envTwoPhase = makeEnv();
    const bodyHtml = "<p>two-phase safe delete body content</p>";
    const ingestPayload = {
      sourceType: "answer",
      sourceId: "74007",
      title: "Two-phase delete recovery",
      sourceUrl: "https://www.zhihu.com/question/74000/answer/74007",
      contentHtml: bodyHtml,
      voteupCount: 12,
      commentCount: 0
    };
    const initIngest = await (await callWorker(envTwoPhase, "/ingest/content", authJson("test-secret", ingestPayload))).json();
    const origHash = initIngest.hash;
    assert.ok(origHash && origHash.length > 8, "Initial ingest must produce a content_hash");
    assert.ok(await envTwoPhase.BUCKET.get(`html/answer:74007/${origHash}`), "Initial R2 HTML object must exist");
    assert.equal(
      envTwoPhase.DB.sqlite.prepare(`SELECT COUNT(*) AS c FROM content_versions WHERE content_pk = ?`).get("answer:74007").c,
      1
    );

    // Fault injection (a): fail D1 db.batch after R2 delete, then recover via normal ingest (no retry delete)
    const origBatch = envTwoPhase.DB.batch.bind(envTwoPhase.DB);
    let failNextBatch = true;
    envTwoPhase.DB.batch = async stmts => {
      if (failNextBatch) {
        failNextBatch = false;
        throw new Error("injected D1 batch failure during delete");
      }
      return origBatch(stmts);
    };
    const failedDelRes = await callWorker(envTwoPhase, "/api/contents/answer%3A74007/delete", authJson("test-secret", {}));
    assert.ok(failedDelRes.status >= 500, `Failed D1 batch delete must return 5xx, got ${failedDelRes.status}`);
    assert.equal(await envTwoPhase.BUCKET.get(`html/answer:74007/${origHash}`), null, "R2 body was deleted before D1 batch failed");

    const checkAfterFail = await (
      await callWorker(envTwoPhase, "/ingest/check-existing", authJson("test-secret", { pks: ["answer:74007"] }))
    ).json();
    assert.equal(checkAfterFail.existing["answer:74007"].hasBody, false, "Interrupted delete must mark hasBody=false so normal sync repairs body");
    assert.equal(checkAfterFail.existing["answer:74007"].contentHash, `__deleting__:${origHash}`);

    // Normal ingest with identical body (no forceRewriteBody) must rewrite R2 and restore D1 without duplicate version rows
    const repairRes = await (await callWorker(envTwoPhase, "/ingest/content", authJson("test-secret", ingestPayload))).json();
    assert.equal(repairRes.hash, origHash);
    const repairedObj = await envTwoPhase.BUCKET.get(`html/answer:74007/${origHash}`);
    assert.ok(repairedObj && (await repairedObj.text()).includes("two-phase safe delete body content"), "Normal ingest must rewrite deleted R2 body");
    const checkAfterRepair = await (
      await callWorker(envTwoPhase, "/ingest/check-existing", authJson("test-secret", { pks: ["answer:74007"] }))
    ).json();
    assert.equal(checkAfterRepair.existing["answer:74007"].hasBody, true, "Repaired content must restore hasBody=true");
    assert.equal(checkAfterRepair.existing["answer:74007"].contentHash, origHash, "Repaired content must restore original contentHash");
    assert.equal(
      envTwoPhase.DB.sqlite.prepare(`SELECT COUNT(*) AS c FROM content_versions WHERE content_pk = ?`).get("answer:74007").c,
      1,
      "Recovering identical body hash must not insert duplicate content_versions rows"
    );

    // Fault injection (b): fail R2 delete before removing body objects -> GET detail must still read intact R2 body by stripping __deleting__: prefix
    const origR2Delete = envTwoPhase.BUCKET.delete.bind(envTwoPhase.BUCKET);
    let failNextR2Delete = true;
    envTwoPhase.BUCKET.delete = async keys => {
      if (failNextR2Delete) {
        failNextR2Delete = false;
        throw new Error("injected R2 delete failure before body removal");
      }
      return origR2Delete(keys);
    };
    const r2FailDelRes = await callWorker(envTwoPhase, "/api/contents/answer%3A74007/delete", authJson("test-secret", {}));
    assert.ok(r2FailDelRes.status >= 500, `R2 delete failure must return 5xx, got ${r2FailDelRes.status}`);
    const detailWhileDeleting = await (await callWorker(envTwoPhase, "/api/contents/answer%3A74007")).json();
    assert.ok(
      String(detailWhileDeleting?.content?.content_html || "").includes("two-phase safe delete body content"),
      "GET /api/contents/:pk must strip __deleting__: prefix and still serve intact R2 body after R2 delete failure"
    );

    // Fault injection (c): fail D1 batch again, simulate residual R2 object, then retry delete and verify full cleanup
    failNextBatch = true;
    const failedDelRes2 = await callWorker(envTwoPhase, "/api/contents/answer%3A74007/delete", authJson("test-secret", {}));
    assert.ok(failedDelRes2.status >= 500);
    await envTwoPhase.BUCKET.put(`html/answer:74007/${origHash}`, "<p>residual</p>");
    const retryDelRes = await (
      await callWorker(envTwoPhase, "/api/contents/answer%3A74007/delete", authJson("test-secret", {}))
    ).json();
    assert.equal(retryDelRes.deleted, true, "Retry delete after failed D1 batch must succeed");
    assert.equal(await envTwoPhase.BUCKET.get(`html/answer:74007/${origHash}`), null, "Retry delete must still reconstruct origHash and delete residual R2 object");
    assert.equal(
      envTwoPhase.DB.sqlite.prepare(`SELECT COUNT(*) AS c FROM contents WHERE pk = ?`).get("answer:74007").c,
      0,
      "Retry delete must remove D1 content row"
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Post-merge hardening: P0-1 redaction, P1-1..4 recommend/changes/questions, P2-6 ssrf & stats total_pins", async () => {
  const ssrfMod = await import(await moduleUrlFor(path.join(workerSrc, "utils", "ssrf.ts"), workerOverrides));
  const remoteSqlMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "external-storage", "remote-sql.ts"), workerOverrides));
  const origFetch = globalThis.fetch;

  try {
    // [P0-1] Redact BEFORE slice for long Turso JWT and boundary-straddling S3 credentials
    const longJwt = "eyJhbGciOiJFZERTQSJ9." + "A1b2C3d4E5f6G7h8I9j0".repeat(11) + ".sig999";
    assert.ok(longJwt.length > 220);
    const ak40 = "AKIA1234567890ABCDEFGHIJKLMN1234567890AB";
    const sk64 = "SecretKey1234567890abcdefghijklmnopqrstuvwxyz1234567890ABCDEFGH";
    globalThis.fetch = async url => {
      const u = String(url);
      if (u.includes("turso-redact.turso.io")) {
        return new Response(JSON.stringify({ error: `Unauthorized: Bearer ${longJwt} token rejected` }), { status: 401 });
      }
      if (u.includes("s3.redact-ak.example.com")) {
        const pad = "x".repeat(95);
        return new Response(`<Error><Message>${pad}${ak40}</Message></Error>`, { status: 500 });
      }
      if (u.includes("s3.redact-sk.example.com")) {
        const pad = "x".repeat(95);
        return new Response(`<Error><Message>${pad}${sk64}</Message></Error>`, { status: 500 });
      }
      return origFetch(url);
    };
    await assert.rejects(
      () =>
        remoteSqlMod.executeRemoteSql(
          {
            id: "t-redact",
            name: "Turso Redact",
            provider: "turso",
            endpointUrl: "https://turso-redact.turso.io",
            authToken: longJwt,
            syncScopes: ["comments"],
            storageRole: "offload",
            enabled: true
          },
          "SELECT 1"
        ),
      err => {
        const msg = String(err?.message || err);
        assert.ok(!msg.includes(longJwt), "Full long JWT must not leak");
        assert.ok(!msg.includes(longJwt.slice(0, 16)), "Long JWT prefix must not leak after truncation");
        assert.ok(msg.includes("***"), "Redacted marker must appear");
        return true;
      }
    );
    const s3ProbeAk = await s3ClientMod.probeExternalObjectBucket({
      id: "s3-redact-ak",
      name: "S3 Redact AK",
      provider: "s3_r2",
      endpointUrl: "https://s3.redact-ak.example.com",
      databaseId: "bucket-redact",
      accessKeyId: ak40,
      authToken: sk64,
      syncScopes: ["images"],
      storageRole: "offload",
      enabled: true
    });
    assert.equal(s3ProbeAk.ok, false);
    assert.ok(!s3ProbeAk.message.includes(ak40.slice(0, 5)), "Boundary-straddling accessKeyId short prefix must not leak");
    assert.ok(s3ProbeAk.message.includes("***"), "S3 AK probe error must contain redaction placeholder");

    const s3ProbeSk = await s3ClientMod.probeExternalObjectBucket({
      id: "s3-redact-sk",
      name: "S3 Redact SK",
      provider: "s3_r2",
      endpointUrl: "https://s3.redact-sk.example.com",
      databaseId: "bucket-redact",
      accessKeyId: ak40,
      authToken: sk64,
      syncScopes: ["images"],
      storageRole: "offload",
      enabled: true
    });
    assert.equal(s3ProbeSk.ok, false);
    assert.ok(!s3ProbeSk.message.includes(sk64.slice(0, 5)), "Boundary-straddling authToken short prefix must not leak");
    assert.ok(s3ProbeSk.message.includes("***"), "S3 SK probe error must contain redaction placeholder");

    // [P0-1 + Sourcery #1 + CodeRabbit #6] Exact credential & lowercase percent-encoded variants must be redacted BEFORE generic Bearer regex
    const httpUtilsMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "external-storage", "http-utils.ts"), workerOverrides));
    const secretWithSlash = "sec/ret+val=123";
    const lowerEncoded = encodeURIComponent(secretWithSlash).replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
    assert.equal(
      httpUtilsMod.redactSecret(`echo=${lowerEncoded}&ok=1`, secretWithSlash),
      "echo=***&ok=1",
      "redactSecret must redact lowercase percent-encoded credential variants"
    );
    const specialBearerSecret = "abcdefgh!longsecret1234567890";
    const redactedSpecialBearer = httpUtilsMod.redactSecret(
      `Authorization: Bearer ${specialBearerSecret}`,
      specialBearerSecret
    );
    assert.equal(
      redactedSpecialBearer,
      "Authorization: Bearer ***",
      "Exact secret replacement must run before generic Bearer regex so special-char secrets do not leak suffix"
    );

    // [P2-6] SSRF blocks GCP metadata.goog alias
    assert.ok(
      ssrfMod.validateOutboundUrl("https://metadata.goog/computeMetadata/v1/"),
      "metadata.goog must be blocked by validateOutboundUrl"
    );

    // [P1-1 + Sourcery #2/#10] Even when >=450 deleted/collapsed rows have HIGHER votes than normal rows,
    // topVoteRows must filter to normal rows and preserve the 270/180 quota split.
    const envRec = makeEnv();
    const insRec = envRec.DB.sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, content_hash, voteup_count, is_deleted, is_collapsed, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `);
    envRec.DB.sqlite.exec("BEGIN");
    for (let i = 0; i < 240; i++) {
      insRec.run(`answer:del-${i}`, "answer", `del-${i}`, `已删 ${i}`, `https://zhihu.com/q/1/a/del-${i}`, "u1", `hd${i}`, 50000 + i, 1, 0);
    }
    for (let i = 0; i < 240; i++) {
      insRec.run(`answer:col-${i}`, "answer", `col-${i}`, `已折叠 ${i}`, `https://zhihu.com/q/1/a/col-${i}`, "u2", `hc${i}`, 40000 + i, 0, 1);
    }
    for (let i = 0; i < 300; i++) {
      insRec.run(`answer:norm-${i}`, "answer", `norm-${i}`, `普通日常笔记 ${i}`, `https://zhihu.com/q/2/a/norm-${i}`, "u3", `hn${i}`, 100 + i, 0, 0);
    }
    envRec.DB.sqlite.exec("COMMIT");
    const mixRes = await (await callWorker(envRec, "/api/recommend?channel=mix&limit=30")).json();
    assert.equal(mixRes.stats.candidate_pool, 450);
    // All 180 rescued items are high/medium risk, and normal items occupy the remaining 270 slots
    assert.equal(mixRes.stats.high_risk_count + mixRes.stats.medium_risk_count, 180, "Rescued deleted/collapsed rows must be capped at 180 when normal rows fill 270 quota");
    const normalInMix = (mixRes.data || []).filter(item => item.is_deleted === 0 && item.is_collapsed === 0);
    assert.ok(normalInMix.length > 0, "Normal answers must survive in mix feed even when >=450 deleted+collapsed rows outrank them by votes");

    // [P1-2 + Sourcery #6/#11/#13] GET /api/recommend/similar/:pk caches repeat calls, sets exact max-age=60,
    // bounds Stage 3 SQL window before LIKE, and invalidates cache when content is deleted.
    envRec.DB.sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, content_hash, voteup_count, is_deleted, is_collapsed, first_seen_at, last_seen_at)
      VALUES ('article:sim-target', 'article', 'sim-target', '分布式 共识算法指南', 'https://zhuanlan.zhihu.com/p/sim-target', '匿名', '', '', 'hsim0', 50, 0, 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
             ('article:sim-match', 'article', 'sim-match', '分布式系统工程笔记', 'https://zhuanlan.zhihu.com/p/sim-match', 'other-author', '', '', 'hsim1', 99999, 0, 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `).run();
    const simSqlLog = [];
    const origPrepareSim1 = envRec.DB.prepare.bind(envRec.DB);
    envRec.DB.prepare = sql => {
      simSqlLog.push(String(sql));
      return origPrepareSim1(sql);
    };
    const simResp1 = await callWorker(envRec, "/api/recommend/similar/article%3Asim-target");
    assert.equal(simResp1.status, 200);
    const ccDirectives = (simResp1.headers.get("cache-control") || "").split(",").map(s => s.trim().toLowerCase());
    assert.ok(ccDirectives.includes("max-age=60"), "Similar endpoint must set exact max-age=60 directive in public read mode");
    const simJson1 = await simResp1.json();
    assert.ok(simJson1.data.some(x => x.pk === "article:sim-match"), "Stage 3 bounded window must still find high-vote similar title");
    assert.ok(
      simSqlLog.some(s => /FROM\s*\([\s\S]*LIMIT\s*\?\s*\)\s*c[\s\S]*LIKE/i.test(s)),
      "Stage 3 SQL must apply bounded subquery LIMIT before LIKE title filtering"
    );
    let simDbPrepares = 0;
    envRec.DB.prepare = sql => {
      simDbPrepares++;
      return origPrepareSim1(sql);
    };
    const simResp2 = await callWorker(envRec, "/api/recommend/similar/article%3Asim-target");
    assert.equal(simResp2.status, 200);
    assert.equal(simDbPrepares, 0, "Second GET /api/recommend/similar/:pk must hit in-memory cache with 0 D1 queries");
    // Delete matched content -> similar cache must be invalidated so deleted item disappears immediately
    envRec.DB.prepare = origPrepareSim1;
    const delSimMatch = await callWorker(envRec, "/api/contents/article%3Asim-match/delete", authJson("test-secret", {}));
    assert.equal(delSimMatch.status, 200);
    const simAfterDel = await (await callWorker(envRec, "/api/recommend/similar/article%3Asim-target")).json();
    assert.equal(
      simAfterDel.data.some(x => x.pk === "article:sim-match"),
      false,
      "Deleting content must invalidate similarCache so deleted item no longer appears"
    );

    // [P1-3] /api/changes: D1 timeout must NOT fallback to NOT LIKE; only_comments uses range predicate
    const envChg = makeEnv();
    envChg.DB.sqlite.prepare(`
      INSERT INTO change_events (event_type, entity_type, entity_pk, content_pk, summary, created_at)
      VALUES ('content.created', 'content', 'answer:1', 'answer:1', 'created', '2026-12-01T00:00:00Z'),
             ('comment.added', 'comment', 'c1', 'answer:1', 'commented', '2026-12-02T00:00:00Z')
    `).run();
    const onlyChgSql = [];
    const origChgPrepare = envChg.DB.prepare.bind(envChg.DB);
    envChg.DB.prepare = sql => {
      onlyChgSql.push(String(sql));
      return origChgPrepare(sql);
    };
    const onlyRes = await (await callWorker(envChg, "/api/changes?only_comments=true")).json();
    assert.equal(onlyRes.data.length, 1);
    assert.equal(onlyRes.data[0].event_type, "comment.added");
    const capturedOnlySql = onlyChgSql.find(
      s =>
        s.includes("event_type = 'comment.added'") &&
        s.includes("event_type = 'comment.updated'") &&
        s.includes("event_type = 'comment.deleted'") &&
        s.includes("UNION ALL")
    );
    assert.ok(
      capturedOnlySql,
      "only_comments=true must use 3-branch indexed equality UNION ALL to avoid TEMP B-TREE"
    );
    const onlyPlan = envChg.DB.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${capturedOnlySql}`)
      .all(100, 100, 100, 100)
      .map(r => String(r.detail || ""))
      .join("\n");
    assert.ok(
      onlyPlan.includes("idx_change_events_type_time"),
      `Captured only_comments SQL must hit idx_change_events_type_time, got:\n${onlyPlan}`
    );
    let timeoutCalls = 0;
    envChg.DB.prepare = sql => {
      timeoutCalls++;
      return {
        bind() { return this; },
        async all() { throw new Error("D1_ERROR: timeout"); },
        async first() { throw new Error("D1_ERROR: timeout"); },
        async run() { throw new Error("D1_ERROR: timeout"); }
      };
    };
    const timeoutResp = await callWorker(envChg, "/api/changes?exclude_comments=true");
    assert.ok(timeoutResp.status >= 500, "D1 timeout on exclude_comments must propagate error instead of falling back to slow NOT LIKE");
    assert.equal(timeoutCalls, 1, "D1 timeout must NOT issue second fallback query");

    // [P1-4] & [P2-7] /api/questions: tolerate slight clock skew on R2 snapshot and throttle public ?fresh=1
    const envQ = makeEnv();
    await envQ.BUCKET.put(
      "meta/questions_page1.json",
      JSON.stringify({ at: Date.now() + 300, data: [{ question_id: "q-r2", question_title: "R2快照" }], total: 80 })
    );
    let qDbCalls = 0;
    let qR2Puts = 0;
    const origQPrepare = envQ.DB.prepare.bind(envQ.DB);
    const origQPut = envQ.BUCKET.put.bind(envQ.BUCKET);
    envQ.DB.prepare = sql => { qDbCalls++; return origQPrepare(sql); };
    envQ.BUCKET.put = (...args) => { qR2Puts++; return origQPut(...args); };
    const qRes1 = await (await callWorker(envQ, "/api/questions?page=1")).json();
    assert.equal(qRes1.total, 80);
    assert.equal(qDbCalls, 0, "Slightly future-skewed R2 snapshot must hit without falling through to D1");
    assert.equal(qR2Puts, 0, "Slightly future-skewed R2 snapshot must not rewrite R2");
    const qResFreshThrottled = await (await callWorker(envQ, "/api/questions?page=1&fresh=1")).json();
    assert.equal(qResFreshThrottled.total, 80);
    assert.equal(qDbCalls, 0, "Repeated ?fresh=1 within 15s cooldown must serve cached page 1");

    // [UI-P2] /api/stats returns total_pins alongside total_answers & total_articles
    const envStats = makeEnv();
    envStats.DB.sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_md, content_hash, first_seen_at, last_seen_at)
      VALUES ('answer:s1', 'answer', 's1', 'A1', 'https://zhihu.com/q/1/a/s1', '', '', 'hs1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
             ('article:s2', 'article', 's2', 'Ar1', 'https://zhuanlan.zhihu.com/p/s2', '', '', 'hs2', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
             ('pin:s3', 'pin', 's3', 'P1', 'https://www.zhihu.com/pin/s3', '', '', 'hs3', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
             ('pin:s4', 'pin', 's4', 'P2', 'https://www.zhihu.com/pin/s4', '', '', 'hs4', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `).run();
    const statsJson = await (await callWorker(envStats, "/api/stats?fresh=1")).json();
    assert.equal(statsJson.total_contents, 4);
    assert.equal(statsJson.total_answers, 1);
    assert.equal(statsJson.total_articles, 1);
    assert.equal(statsJson.total_pins, 2, "/api/stats must report total_pins count");

    // [Tail P0-1] probeExternalTarget must redact long JWT before slicing so persisted lastTestMsg never leaks via GET /api/auth/external-targets
    const envProbe = makeEnv();
    const saveProbeRes = await (
      await callWorker(
        envProbe,
        "/api/auth/external-targets",
        authJson("test-secret", {
          name: "Probe JWT Leak Check",
          provider: "turso",
          endpointUrl: "https://turso-redact.turso.io",
          authToken: longJwt,
          syncScopes: ["comments"],
          storageRole: "offload",
          enabled: true
        })
      )
    ).json();
    assert.ok(saveProbeRes.target?.id);
    const probeResp = await (
      await callWorker(
        envProbe,
        "/api/auth/external-targets/test",
        authJson("test-secret", { id: saveProbeRes.target.id })
      )
    ).json();
    assert.equal(probeResp.ok, false);
    assert.ok(!String(probeResp.message || "").includes(longJwt.slice(0, 16)), "Probe response must not leak long JWT prefix");
    assert.ok(String(probeResp.message || "").includes("***"), "Probe response must include redacted placeholder");
    const anonTargets = await (await callWorker(envProbe, "/api/auth/external-targets")).json();
    const persistedTarget = (anonTargets.targets || []).find(t => t.id === saveProbeRes.target.id);
    assert.ok(persistedTarget, "Target should appear in public list");
    assert.ok(!String(persistedTarget.lastTestMsg || "").includes(longJwt.slice(0, 16)), "Persisted lastTestMsg must not leak long JWT prefix");
    assert.ok(String(persistedTarget.lastTestMsg || "").includes("***"), "Persisted lastTestMsg must contain redaction placeholder");

    // [Tail P0-2] readExternalTargetsWithVersion must not share in-flight I/O Promise across concurrent requests
    const storeMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "external-storage", "store.ts"), workerOverrides));
    const envIso = makeEnv();
    await envIso.BUCKET.put(
      "meta/external_storage_targets.json",
      JSON.stringify([
        {
          id: "iso-t1",
          name: "Isolated Target",
          provider: "turso",
          endpointUrl: "https://iso.turso.io",
          authToken: "tok",
          syncScopes: ["comments"],
          storageRole: "offload",
          enabled: true,
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z"
        }
      ])
    );
    authMod.invalidateExternalTargetsCache();
    let r2ReadCalls = 0;
    let releaseFirstRead;
    const origIsoGet = envIso.BUCKET.get.bind(envIso.BUCKET);
    envIso.BUCKET.get = async key => {
      if (key === "meta/external_storage_targets.json") {
        r2ReadCalls++;
        if (r2ReadCalls === 1) {
          await new Promise(resolve => { releaseFirstRead = resolve; });
          throw new Error("request-1 IoContext cancelled");
        }
      }
      return origIsoGet(key);
    };
    const p1 = dbMod.dbContext.run(envIso.DB, () => storeMod.readExternalTargetsWithVersion(envIso.BUCKET));
    await new Promise(resolve => setTimeout(resolve, 5));
    const p2 = dbMod.dbContext.run(envIso.DB, () => storeMod.readExternalTargetsWithVersion(envIso.BUCKET));
    const r2 = await p2;
    releaseFirstRead?.();
    const r1 = await p1;
    assert.equal(r2ReadCalls, 2, "Separate concurrent HTTP requests must NOT share an in-flight Promise across IoContexts");
    assert.equal(r2.targets.length, 1, "Second concurrent request must succeed independently even if first request fails");
    assert.ok(r1.r2ReadErr, "First request records its own R2 error without failing the second request");

    // [Tail P2-1] Non-existent followed user with 0 backed-up items returns user: null
    const envFol = makeEnv();
    const missingUserRes = await (await callWorker(envFol, "/api/following/users/nonexistent-token-xyz")).json();
    assert.equal(missingUserRes.user, null, "Non-existent urlToken with 0 items must return user: null");
    assert.equal(missingUserRes.backed_up_count, 0);
    assert.equal(missingUserRes.total, 0);
    assert.deepEqual(missingUserRes.data, []);

    // [CodeRabbit #4 & #5] questions.ts invalidation races: (a) concurrent R2 read during delete must not repopulate memory cache; (b) late R2 put after invalidation must delete stale snapshot
    const questionsRouteMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "questions.ts"), workerOverrides));
    const envQRace = makeEnv();
    await envQRace.BUCKET.put(
      "meta/questions_page1.json",
      JSON.stringify({ at: Date.now(), data: [{ question_id: "q-stale", title: "Stale Q" }], total: 1 })
    );
    let releaseQInv;
    const origQRacePut = envQRace.BUCKET.put.bind(envQRace.BUCKET);
    let invPutIntercepted = false;
    envQRace.BUCKET.put = async (key, val, opts) => {
      if (key === "meta/questions_page1.json" && !invPutIntercepted) {
        invPutIntercepted = true;
        await new Promise(resolve => { releaseQInv = resolve; });
      }
      return origQRacePut(key, val, opts);
    };
    const invPromise = questionsRouteMod.invalidateQuestionsPage1Cache(envQRace);
    await new Promise(resolve => setTimeout(resolve, 5));
    // Concurrent read while invalidation tombstone put is pending must bypass stale R2 object (invalidatingCount > 0)
    const duringDelRes = await (await callWorker(envQRace, "/api/questions?page=1")).json();
    assert.equal(duringDelRes.total, 0, "In-flight invalidation must prevent concurrent reads from serving stale R2 snapshot");
    releaseQInv?.();
    await invPromise;
    // After invalidation completes, memory cache must stay invalidated so next read recomputes from empty D1
    const afterDelRes = await (await callWorker(envQRace, "/api/questions?page=1")).json();
    assert.equal(afterDelRes.total, 0, "Post-invalidation cache check must prevent stale R2 read from sticking in memory");

    // Race (b): late BUCKET.put finishing after invalidateQuestionsPage1Cache must not resurrect pre-delete data in R2
    const envQPutRace = makeEnv();
    envQPutRace.DB.sqlite
      .prepare(
        `INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, author_name, content_html, content_md, content_hash, first_seen_at, last_seen_at)
         VALUES ('answer:qrace-1', 'answer', 'qrace-1', 'Q Stale', 'q-race-1', 'Q Stale', 'https://zhihu.com/q/q-race-1/a/qrace-1', 'A', '', '', 'h', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`
      )
      .run();
    envQPutRace.DB.sqlite
      .prepare(`INSERT INTO upvotes (content_pk, upvote_time, first_seen_at, last_seen_at) VALUES ('answer:qrace-1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`)
      .run();
    let releaseQPut;
    let notifyPutEntered;
    const putEntered = new Promise(resolve => { notifyPutEntered = resolve; });
    let putIntercepted = false;
    let delayedPutResult = Symbol("pending");
    const origQPutRace = envQPutRace.BUCKET.put.bind(envQPutRace.BUCKET);
    envQPutRace.BUCKET.put = async (key, val, opts) => {
      let isSnapshotPut = false;
      if (key === "meta/questions_page1.json") {
        try {
          isSnapshotPut = Number(JSON.parse(String(val))?.at) > 0;
        } catch {
          isSnapshotPut = false;
        }
      }
      if (isSnapshotPut && !putIntercepted) {
        putIntercepted = true;
        notifyPutEntered?.();
        await new Promise(resolve => { releaseQPut = resolve; });
        delayedPutResult = await origQPutRace(key, val, opts);
        return delayedPutResult;
      }
      return origQPutRace(key, val, opts);
    };
    const coldPageReq = callWorker(envQPutRace, "/api/questions?page=1");
    await putEntered;
    envQPutRace.DB.sqlite.prepare(`DELETE FROM upvotes WHERE content_pk = 'answer:qrace-1'`).run();
    envQPutRace.DB.sqlite.prepare(`DELETE FROM contents WHERE pk = 'answer:qrace-1'`).run();
    await questionsRouteMod.invalidateQuestionsPage1Cache(envQPutRace);
    releaseQPut?.();
    const coldPageJson = await (await coldPageReq).json();
    assert.equal(delayedPutResult, null, "Delayed stale snapshot put must be rejected by R2 ETag CAS (return null)");
    assert.equal(coldPageJson.total, 0, "Foreground request invalidated mid-put must retry and return post-delete total=0");
    const r2AfterLatePut = await envQPutRace.BUCKET.get("meta/questions_page1.json");
    const r2AfterLateParsed = r2AfterLatePut ? JSON.parse(await r2AfterLatePut.text()) : null;
    assert.ok(
      r2AfterLateParsed === null || (r2AfterLateParsed.total === 0 && !JSON.stringify(r2AfterLateParsed).includes("q-race-1")),
      "Late BUCKET.put after invalidation must never resurrect deleted question q-race-1 in R2"
    );

    // [CodeRabbit #7 & #8] recommend-feed: (a) single rescued category fills up to 450 when normal rows are absent; (b) in-flight pool/feed writeback skips stale cache after invalidateRecommendCache
    const recFeedMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "recommend-feed.ts"), workerOverrides));
    const envRecOnlyDel = makeEnv();
    const insDelOnly = envRecOnlyDel.DB.sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, content_hash, voteup_count, is_deleted, is_collapsed, first_seen_at, last_seen_at)
      VALUES (?, 'answer', ?, ?, 'https://zhihu.com/q/1/a/x', ?, '', '', 'h', ?, 1, 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `);
    envRecOnlyDel.DB.sqlite.exec("BEGIN");
    for (let i = 1; i <= 300; i++) {
      insDelOnly.run(`answer:delonly-${i}`, `delonly-${i}`, `Del ${i}`, `Author-${i % 40}`, 1000 + i);
    }
    envRecOnlyDel.DB.sqlite.exec("COMMIT");
    const delOnlyFeed = await dbMod.dbContext.run(envRecOnlyDel.DB, () =>
      recFeedMod.getRecommendFeed(envRecOnlyDel, { channel: "mix", seed: 7, limit: 20 })
    );
    assert.equal(
      delOnlyFeed.stats.candidate_pool,
      300,
      "Single rescued category must not be artificially capped at 250 when normal rows are absent"
    );

    const envRecRace = makeEnv();
    envRecRace.DB.sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, content_hash, voteup_count, is_deleted, is_collapsed, first_seen_at, last_seen_at)
      VALUES ('answer:race-del', 'answer', 'race-del', 'Race Del', 'https://zhihu.com/q/1/a/r1', 'AuthR', '', '', 'hr1', 500, 0, 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `).run();
    let releaseRecSql;
    let signalSqlCaptured;
    const sqlCaptured = new Promise(resolve => { signalSqlCaptured = resolve; });
    let recSqlIntercepted = false;
    const origRecPrepare = envRecRace.DB.prepare.bind(envRecRace.DB);
    envRecRace.DB.prepare = sql => {
      const stmt = origRecPrepare(sql);
      if (typeof sql === "string" && sql.includes("WHERE c.is_deleted = 0 AND c.is_collapsed = 0")) {
        const wrapAll = s => {
          const origAll = s.all.bind(s);
          const origBind = s.bind.bind(s);
          return {
            ...s,
            bind: (...args) => wrapAll(origBind(...args)),
            all: async (...args) => {
              const res = await origAll(...args);
              if (!recSqlIntercepted) {
                recSqlIntercepted = true;
                signalSqlCaptured?.();
                await new Promise(resolve => { releaseRecSql = resolve; });
              }
              return res;
            }
          };
        };
        return wrapAll(stmt);
      }
      return stmt;
    };
    const inFlightFeedPromise = dbMod.dbContext.run(envRecRace.DB, () =>
      recFeedMod.getRecommendFeed(envRecRace, { channel: "mix", seed: 99, limit: 10 })
    );
    await sqlCaptured;
    // SQL has already fetched stale 'answer:race-del' row; now delete and invalidate before returning
    envRecRace.DB.sqlite.prepare(`DELETE FROM contents WHERE pk = 'answer:race-del'`).run();
    recFeedMod.invalidateRecommendCache(envRecRace);
    releaseRecSql?.();
    await inFlightFeedPromise;
    const freshFeedAfterRace = await dbMod.dbContext.run(envRecRace.DB, () =>
      recFeedMod.getRecommendFeed(envRecRace, { channel: "mix", seed: 99, limit: 10 })
    );
    assert.equal(
      freshFeedAfterRace.data.some(item => item.pk === "answer:race-del"),
      false,
      "In-flight getScoredPool/getRecommendFeed must not repopulate cache after invalidateRecommendCache"
    );

    // [CodeRabbit #1 round-2] End-to-end degraded sort=latest final page (healthy empty external shard + 1005 main rows) stops pager via windowEnd without advancing committed offset
    const envLatestDeg = makeEnv();
    await envLatestDeg.BUCKET.put(
      "meta/external_storage_targets.json",
      JSON.stringify([
        {
          id: "empty-latest-shard",
          name: "Empty Comment Shard",
          provider: "turso",
          endpointUrl: "https://empty-latest.turso.io",
          authToken: "tok-empty",
          syncScopes: ["comments"],
          storageRole: "offload",
          enabled: true,
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z"
        }
      ])
    );
    const prevFetchForDeg = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("empty-latest.turso.io")) {
        return new Response(
          JSON.stringify({ results: [{ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return prevFetchForDeg(url, init);
    };
    try {
      envLatestDeg.DB.sqlite.prepare(`
        INSERT INTO contents (pk, source_type, source_id, title, source_url, content_html, content_md, content_hash, comment_count, first_seen_at, last_seen_at)
        VALUES ('answer:deg1005', 'answer', 'deg1005', 'Deg 1005', 'https://zhihu.com/q/1/a/deg1005', '', '', 'hdeg', 1005, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
      `).run();
      const insDeg = envLatestDeg.DB.sqlite.prepare(`
        INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
        VALUES (?, 'answer:deg1005', NULL, 'U', 'c', 0, 'h', '2026-01-01T00:00:00Z', '2026-12-30T00:00:00Z', 0, 0)
      `);
      envLatestDeg.DB.sqlite.exec("BEGIN");
      for (let i = 1; i <= 1005; i++) insDeg.run(String(20_000 + i));
      envLatestDeg.DB.sqlite.exec("COMMIT");
      const degResp = await (
        await callWorker(envLatestDeg, "/api/contents/answer:deg1005/root-comments?sort=latest&offset=980&limit=20")
      ).json();
      assert.equal(degResp.data.length, 20);
      assert.equal(degResp.hasMore, true);
      assert.equal(degResp.degraded, true);
      const pagerUrl = await moduleUrlFor(path.join(repoRoot, "apps", "web", "src", "lib", "root-comment-pager.ts"), {});
      const pagerMod = await import(pagerUrl);
      const nextPager = pagerMod.applyRootCommentsPage(
        { items: Array.from({ length: 980 }, (_, i) => ({ id: String(21_005 - i) })), committedCount: 980, offset: 980, cursor: undefined, hasMore: true },
        degResp,
        20,
        980
      );
      assert.equal(nextPager.offset, 980);
      assert.equal(nextPager.windowEnd, 1000);
      assert.equal(nextPager.degraded, true);
      assert.equal(pagerMod.isRootCommentsWindowReached(nextPager, "latest"), true);
    } finally {
      globalThis.fetch = prevFetchForDeg;
    }

    // [CodeRabbit #2 round-2] ETag CAS + at=0 tombstone in computeAndStoreQuestionsPage1 rejects late pre-delete put so concurrent GET never sees resurrected stale data
    const envQCompRace = makeEnv();
    let releaseCompPut;
    let notifyCompPutEntered;
    const compPutEntered = new Promise(resolve => { notifyCompPutEntered = resolve; });
    let compPutHit = false;
    let delayedCompPutResult = Symbol("pending");
    const origCompPut = envQCompRace.BUCKET.put.bind(envQCompRace.BUCKET);
    envQCompRace.BUCKET.put = async (key, val, opts) => {
      let isSnapshotPut = false;
      if (key === "meta/questions_page1.json") {
        try {
          isSnapshotPut = Number(JSON.parse(String(val))?.at) > 0;
        } catch {
          isSnapshotPut = false;
        }
      }
      if (isSnapshotPut && !compPutHit) {
        compPutHit = true;
        notifyCompPutEntered?.();
        await new Promise(resolve => { releaseCompPut = resolve; });
        delayedCompPutResult = await origCompPut(key, val, opts);
        return delayedCompPutResult;
      }
      return origCompPut(key, val, opts);
    };
    envQCompRace.DB.sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, content_html, content_md, content_hash, first_seen_at, last_seen_at)
      VALUES ('answer:qcomp', 'answer', 'qcomp', 'QComp', '99111', 'QComp Title', 'https://zhihu.com/q/99111/a/qcomp', '', '', 'hqc', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `).run();
    envQCompRace.DB.sqlite.prepare(`
      INSERT INTO upvotes (content_pk, first_seen_at, last_seen_at, upvote_time)
      VALUES ('answer:qcomp', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
    `).run();
    const coldCompReq = callWorker(envQCompRace, "/api/questions?page=1");
    await compPutEntered;
    envQCompRace.DB.sqlite.prepare(`DELETE FROM upvotes WHERE content_pk = 'answer:qcomp'`).run();
    envQCompRace.DB.sqlite.prepare(`DELETE FROM contents WHERE pk = 'answer:qcomp'`).run();
    await questionsRouteMod.invalidateQuestionsPage1Cache(envQCompRace);
    releaseCompPut?.();
    const coldCompJson = await (await coldCompReq).json();
    assert.equal(delayedCompPutResult, null, "Delayed pre-delete put must hit R2 ETag CAS conflict (return null)");
    assert.equal(coldCompJson.total, 0, "Stale put rejected by ETag CAS must retry and return post-delete total=0");
    const afterCompRead = await (await callWorker(envQCompRace, "/api/questions?page=1")).json();
    assert.equal(afterCompRead.total, 0, "ETag CAS tombstone must prevent resurrected stale data from sticking in R2 or memory");

    authMod.invalidateExternalTargetsCache();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Post-PR28 hardening: stats skew/cooldown/invalidation (preserving 6h comment throttle) & questions R2 body cancel", async () => {
  // [P1-1a] /api/stats tolerates slight future clock skew (+30s) without hitting D1,
  // throttles unauthenticated public ?fresh=1 for 15s, and allows private / Bearer ?fresh=1
  const envS = makeEnv();
  const nowS = Date.now();
  await envS.BUCKET.put(
    "meta/stats_cache.json",
    JSON.stringify({
      at: nowS + 30_000,
      data: {
        total_contents: 100,
        total_answers: 90,
        total_articles: 5,
        total_pins: 5,
        total_upvotes: 10,
        total_comments: 2_800_000,
        main_total_comments: 2_800_000,
        comments_counted_at: nowS,
        comments_max_rowid: 2_800_000,
        total_collections: 2,
        total_collection_items: 20,
        total_followed_users: 3,
        my_answers_count: null
      }
    })
  );
  let statsBatchCalls = 0;
  let lastBatchSqls = [];
  const origSBatch = envS.DB.batch.bind(envS.DB);
  envS.DB.batch = async stmts => {
    statsBatchCalls++;
    lastBatchSqls = stmts.map(s => s._sql);
    return origSBatch(stmts);
  };
  let statsBucketDeletes = 0;
  const origSBDel = envS.BUCKET.delete.bind(envS.BUCKET);
  envS.BUCKET.delete = async key => {
    if (key === "meta/stats_cache.json") statsBucketDeletes++;
    return origSBDel(key);
  };

  const sHit = await (await callWorker(envS, "/api/stats")).json();
  assert.equal(sHit.total_contents, 100);
  assert.equal(statsBatchCalls, 0, "Future-skewed R2 stats snapshot (+30s) must hit cache without D1 batch");

  const sPubFresh = await (await callWorker(envS, "/api/stats?fresh=1")).json();
  assert.equal(sPubFresh.total_contents, 100);
  assert.equal(statsBatchCalls, 0, "Unauthenticated public ?fresh=1 within 15s cooldown must serve cached stats");

  const envSPriv = { ...envS, READ_AUTH_REQUIRED: "true" };
  const sPrivFresh = await (
    await callWorker(envSPriv, "/api/stats?fresh=1", { headers: { authorization: "Bearer test-secret" } })
  ).json();
  assert.equal(sPrivFresh.total_contents, 0, "Private-mode ?fresh=1 must bypass cooldown and recompute");
  assert.equal(statsBatchCalls, 1);
  assert.match(lastBatchSqls[4] || "", /SELECT 0 as c/i, "Recount must preserve 6h comment throttle");

  // [P1-1b] Delete content & remove collection item invalidate stats via at=0 (never BUCKET.delete)
  // while preserving comments_counted_at so next GET /api/stats returns updated counts with SELECT 0 as c
  const envDel = makeEnv();
  await callWorker(
    envDel,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "88001",
      title: "Stats Del",
      sourceUrl: "https://www.zhihu.com/question/88000/answer/88001",
      contentHtml: "<p>body</p>",
      voteupCount: 1,
      commentCount: 1
    })
  );
  const collSnapRes = await callWorker(
    envDel,
    "/ingest/collection-snapshot",
    authJson("test-secret", {
      collection: { id: "col-stats-1", title: "Stats Col" },
      items: [
        {
          sourceType: "answer",
          sourceId: "88001",
          title: "Stats Del",
          sourceUrl: "https://www.zhihu.com/question/88000/answer/88001"
        }
      ]
    })
  );
  assert.equal(collSnapRes.status, 200);
  const countedAt = Date.now();
  await envDel.BUCKET.put(
    "meta/stats_cache.json",
    JSON.stringify({
      at: countedAt,
      data: {
        total_contents: 99,
        total_answers: 99,
        total_articles: 0,
        total_pins: 0,
        total_upvotes: 0,
        total_comments: 2_800_000,
        main_total_comments: 2_800_000,
        comments_counted_at: countedAt,
        comments_max_rowid: 2_800_000,
        total_collections: 1,
        total_collection_items: 1,
        total_followed_users: 0,
        my_answers_count: null
      }
    })
  );
  let delStatsDeletes = 0;
  let delBatchSqls = [];
  const origDelSBDel = envDel.BUCKET.delete.bind(envDel.BUCKET);
  envDel.BUCKET.delete = async key => {
    if (key === "meta/stats_cache.json") delStatsDeletes++;
    return origDelSBDel(key);
  };
  const origDelBatch = envDel.DB.batch.bind(envDel.DB);
  envDel.DB.batch = async stmts => {
    if (stmts.length >= 10) delBatchSqls = stmts.map(s => s._sql);
    return origDelBatch(stmts);
  };
  // Warm memory cache with stale total_contents=99
  const warmStats = await (await callWorker(envDel, "/api/stats")).json();
  assert.equal(warmStats.total_contents, 99);

  // Remove collection item -> invalidates stats without deleting R2 snapshot
  const rmRes = await callWorker(
    envDel,
    "/api/collections/col-stats-1/items/remove",
    authJson("test-secret", { sourceType: "answer", sourceId: "88001" })
  );
  assert.equal(rmRes.status, 200);
  assert.equal(delStatsDeletes, 0, "invalidateStatsCache must NEVER delete meta/stats_cache.json");
  const rawAfterRm = JSON.parse(await (await envDel.BUCKET.get("meta/stats_cache.json")).text());
  assert.equal(rawAfterRm.at, 0, "Invalidated R2 stats snapshot must set top-level at=0");
  assert.equal(rawAfterRm.data.comments_counted_at, countedAt, "Invalidated R2 stats snapshot must preserve comments_counted_at");
  const afterRmStats = await (await callWorker(envDel, "/api/stats")).json();
  assert.equal(afterRmStats.total_collection_items, 0, "Stats after collection remove must immediately reflect 0 items");
  assert.equal(afterRmStats.total_comments, 2_800_000);
  assert.match(delBatchSqls[4] || "", /SELECT 0 as c/i, "Stats recompute after collection remove must keep SELECT 0 as c");

  // Seed 2 main-D1 comments on answer:88001 so deleteContentByPk decrements cached total_comments by 2 (no full table scan!)
  envDel.DB.sqlite.prepare(`
    INSERT INTO comments (id, content_pk, author_name, content_md, comment_hash, first_seen_at, last_seen_at)
    VALUES ('sd-c1', 'answer:88001', 'A', 'c1', 'h1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
           ('sd-c2', 'answer:88001', 'B', 'c2', 'h2', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run();

  // Delete content -> invalidates stats without deleting R2 snapshot or recounting comments (6h approximate throttle preserved)
  const delRes = await callWorker(
    envDel,
    "/api/contents/answer%3A88001/delete",
    authJson("test-secret", {})
  );
  assert.equal(delRes.status, 200);
  assert.equal(delStatsDeletes, 0, "Content delete must NEVER delete meta/stats_cache.json");
  const afterDelStats = await (await callWorker(envDel, "/api/stats")).json();
  assert.equal(afterDelStats.total_contents, 0, "Stats after content delete must immediately reflect 0 contents");
  assert.equal(afterDelStats.total_comments, 2_800_000, "6h comment recount throttle keeps cached total_comments without full scan");
  assert.match(delBatchSqls[4] || "", /SELECT 0 as c/i, "Stats recompute after content delete must keep SELECT 0 as c");

  // [Sourcery r5116554875 + r5116554853] (a) While invalidateStatsCache R2 put is pending, GET skips stale R2 snapshot;
  // (b) Cross-isolate R2 ETag CAS rejects stale compute from overwriting at=0 invalidation
  const statsMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "stats.ts"), workerOverrides));
  const envSInv = makeEnv();
  await envSInv.BUCKET.put(
    "meta/stats_cache.json",
    JSON.stringify({
      at: Date.now(),
      data: {
        total_contents: 77,
        total_answers: 77,
        total_articles: 0,
        total_pins: 0,
        total_upvotes: 0,
        total_comments: 500,
        main_total_comments: 500,
        comments_counted_at: Date.now(),
        comments_max_rowid: 500,
        total_collections: 0,
        total_collection_items: 0,
        total_followed_users: 0,
        my_answers_count: null
      }
    })
  );
  let releaseInvPut;
  let invPutEntered;
  let invPutPaused = false;
  const invPutStarted = new Promise(resolve => { invPutEntered = resolve; });
  const origInvSPut = envSInv.BUCKET.put.bind(envSInv.BUCKET);
  envSInv.BUCKET.put = async (key, val, opts) => {
    if (key === "meta/stats_cache.json" && !invPutPaused && typeof val === "string" && JSON.parse(val).at === 0) {
      invPutPaused = true;
      invPutEntered?.();
      await new Promise(resolve => { releaseInvPut = resolve; });
    }
    return origInvSPut(key, val, opts);
  };
  const pendingInv = statsMod.invalidateStatsCache(envSInv);
  await invPutStarted;
  // GET starting AFTER generation increment, while R2 put(at=0) is still pending, must NOT return stale total_contents=77
  const midInvStats = await (await callWorker(envSInv, "/api/stats")).json();
  assert.equal(midInvStats.total_contents, 0, "GET during active invalidation must NOT serve stale R2 snapshot");
  releaseInvPut?.();
  await pendingInv;

  // Cross-isolate CAS [CodeRabbit #5116646636]:
  // 1) Stale compute fails ETag CAS when another isolate updated R2 first;
  // 2) Second normal GET must read the fresh R2 snapshot (NOT stay pinned to stale memory cache/ETag!).
  const envSCas = makeEnv();
  await envSCas.BUCKET.put(
    "meta/stats_cache.json",
    JSON.stringify({ at: Date.now() - 6 * 60_000, data: { total_contents: 55, total_comments: 100, main_total_comments: 100, comments_counted_at: Date.now() } })
  );
  let casInjected = false;
  const origCasPut = envSCas.BUCKET.put.bind(envSCas.BUCKET);
  envSCas.BUCKET.put = async (key, val, opts) => {
    if (key === "meta/stats_cache.json" && opts?.onlyIf?.etagMatches && !casInjected) {
      casInjected = true;
      // Simulate another isolate publishing fresh total_contents=42 (advancing R2 ETag) before isolate A's put lands
      await origCasPut(key, JSON.stringify({ at: Date.now(), data: { total_contents: 42, total_comments: 100, main_total_comments: 100, comments_counted_at: Date.now() } }));
    }
    return origCasPut(key, val, opts);
  };
  await callWorker(envSCas, "/api/stats");
  await flushWaitUntil();
  const secondNormalGet = await (await callWorker(envSCas, "/api/stats")).json();
  assert.equal(secondNormalGet.total_contents, 42, "After ETag CAS conflict, second normal GET must serve the newer R2 snapshot instead of stale local cache");

  // Consecutive invalidations must emit distinct payloads (so content-MD5 R2 ETags always advance, preventing ABA overwrite)
  const envSAba = makeEnv();
  await envSAba.BUCKET.put(
    "meta/stats_cache.json",
    JSON.stringify({ at: 0, data: { total_contents: 10, total_comments: 50, main_total_comments: 50, comments_counted_at: Date.now() } })
  );
  await statsMod.invalidateStatsCache(envSAba);
  const abaPayload1 = await (await envSAba.BUCKET.get("meta/stats_cache.json")).text();
  await statsMod.invalidateStatsCache(envSAba);
  const abaPayload2 = await (await envSAba.BUCKET.get("meta/stats_cache.json")).text();
  assert.notEqual(abaPayload1, abaPayload2, "Consecutive invalidateStatsCache calls must produce distinct R2 payloads (distinct MD5 ETags)");
  const abaParsed2 = JSON.parse(abaPayload2);
  assert.equal(abaParsed2.at, 0);
  assert.ok(typeof abaParsed2.rev === "string" && abaParsed2.rev.length > 0, "Invalidation payload must include a non-empty rev nonce");

  // [P1 Fuzzing] Long Chinese / escaped '%' search queries must NOT hit D1 LIKE pattern byte limit
  const envLongQ = makeEnv();
  const longChinese = "分布式共识算法实践指南".repeat(50); // >500 Chinese chars (>1500 UTF-8 bytes)
  const matchPrefix = longChinese.slice(0, 100);
  envLongQ.DB.sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, author_name, excerpt, content_html, content_md, content_hash, first_seen_at, last_seen_at)
    VALUES ('answer:lq1', 'answer', 'lq1', ?, '77001', ?, 'https://zhihu.com/q/77001/a/lq1', 'AuthLQ', ?, '', ?, 'hlq1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run(matchPrefix, matchPrefix, matchPrefix, matchPrefix);
  envLongQ.DB.sqlite.prepare(`
    INSERT INTO upvotes (content_pk, first_seen_at, last_seen_at, upvote_time)
    VALUES ('answer:lq1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run();
  const cLongRes = await callWorker(envLongQ, `/api/contents?q=${encodeURIComponent(longChinese)}`);
  assert.equal(cLongRes.status, 200);
  const cLongJson = await cLongRes.json();
  assert.equal(cLongJson.data.length, 1, "500-char Chinese search on /api/contents must succeed and match truncated 100-char title via instr()");
  const qLongRes = await callWorker(envLongQ, `/api/questions?q=${encodeURIComponent(longChinese)}`);
  assert.equal(qLongRes.status, 200);
  const qLongJson = await qLongRes.json();
  assert.equal(qLongJson.data.length, 1, "500-char Chinese search on /api/questions must succeed via instr()");
  const pctQuery = "%".repeat(100);
  const cPctRes = await callWorker(envLongQ, `/api/contents?q=${encodeURIComponent(pctQuery)}`);
  assert.equal(cPctRes.status, 200, "100 '%' chars must not trigger LIKE pattern too complex");
  const searchClauseShort = dbMod.buildSubstringSearchClause(["c.title"], "Hello", 100);
  assert.match(searchClauseShort.clause, /LIKE \? ESCAPE/i, "Short ASCII queries continue using LIKE");
  const searchClauseLong = dbMod.buildSubstringSearchClause(["c.title"], longChinese, 100);
  assert.match(searchClauseLong.clause, /instr\(lower\(c\.title\), \?\) > 0/i, "Long UTF-8 queries switch to instr(lower(...), ?)");
  // Non-ASCII uppercase characters (e.g. É) must NOT be lowercased so JS param matches SQLite ASCII-only lower()
  const nonAsciiLong = `ÉCOLE-${"分布式".repeat(20)}`;
  const nonAsciiClause = dbMod.buildSubstringSearchClause(["c.title"], nonAsciiLong, 100);
  assert.equal(
    nonAsciiClause.params[0],
    `École-${"分布式".repeat(20)}`,
    "Long instr() query must fold only ASCII A-Z to match SQLite lower()"
  );
  envLongQ.DB.sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, author_name, excerpt, content_html, content_md, content_hash, first_seen_at, last_seen_at)
    VALUES ('answer:lq2', 'answer', 'lq2', ?, '77002', ?, 'https://zhihu.com/q/77002/a/lq2', 'AuthLQ', ?, '', ?, 'hlq2', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')
  `).run(nonAsciiLong, nonAsciiLong, nonAsciiLong, nonAsciiLong);
  const nonAsciiRes = await callWorker(envLongQ, `/api/contents?q=${encodeURIComponent(nonAsciiLong)}`);
  assert.equal(nonAsciiRes.status, 200);
  const nonAsciiJson = await nonAsciiRes.json();
  assert.equal(nonAsciiJson.data.length, 1, "Long query containing non-ASCII uppercase 'É' must match exact title in SQLite");

  // [P2-1 + Sourcery r5116554896] /api/questions?page=1 cancels skipped R2ObjectBody stream WITHOUT calling text(), and rejects stale snapshot invalidated during obj.text()
  const questionsMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "questions.ts"), workerOverrides));
  const envQR2A = makeEnv();
  let getInvTriggered = false;
  let cancelledBodies = 0;
  let textCalled = false;
  let releaseGetA;
  const origGetA = envQR2A.BUCKET.get.bind(envQR2A.BUCKET);
  envQR2A.BUCKET.get = async key => {
    if (key === "meta/questions_page1.json" && !getInvTriggered) {
      getInvTriggered = true;
      await new Promise(resolve => { releaseGetA = resolve; });
      return {
        body: { cancel: async () => { cancelledBodies++; } },
        bodyUsed: false,
        text: async () => {
          textCalled = true;
          throw new Error("Should not consume body after generation changed");
        }
      };
    }
    return origGetA(key);
  };
  const qReqA = callWorker(envQR2A, "/api/questions?page=1");
  await new Promise(resolve => setTimeout(resolve, 10));
  await questionsMod.invalidateQuestionsPage1Cache(envQR2A);
  releaseGetA?.();
  const qRespA = await qReqA;
  const qJsonA = await qRespA.json();
  assert.equal(textCalled, false, "Pre-text() generation check must prevent calling obj.text()");
  assert.equal(cancelledBodies, 1, "Skipped R2ObjectBody after concurrent invalidation must be cancelled");
  assert.equal(qJsonA.total, 0);

  const envQR2B = makeEnv();
  let textInvTriggered = false;
  let releaseTextB;
  const origGetB = envQR2B.BUCKET.get.bind(envQR2B.BUCKET);
  envQR2B.BUCKET.get = async key => {
    if (key === "meta/questions_page1.json" && !textInvTriggered) {
      textInvTriggered = true;
      return {
        body: { cancel: async () => {} },
        bodyUsed: false,
        text: async () => {
          await new Promise(resolve => { releaseTextB = resolve; });
          return JSON.stringify({ at: Date.now(), data: [{ question_id: "stale-b" }], total: 99 });
        }
      };
    }
    return origGetB(key);
  };
  const qReqB = callWorker(envQR2B, "/api/questions?page=1");
  await new Promise(resolve => setTimeout(resolve, 10));
  await questionsMod.invalidateQuestionsPage1Cache(envQR2B);
  releaseTextB?.();
  const qRespB = await qReqB;
  const qJsonB = await qRespB.json();
  assert.equal(qJsonB.total, 0, "Snapshot invalidated during obj.text() must NOT be returned");
  assert.equal((qJsonB.data || []).length, 0);
  // Check cache-control header only if fresh recompute set it? Wait: fresh recompute calls setCacheHeader() in public mode.
  // The critical invariant is stale parsed.data (total=99, stale-b) is NEVER returned!
  assert.ok(!JSON.stringify(qJsonB).includes("stale-b"), "Stale question must never leak after invalidation during obj.text()");
});

test("Operational scripts audit fixes: SSRF block, secret redaction, and fail-closed target-bound upload progress", async () => {
  const fedMod = await import(pathToFileURL(path.join(repoRoot, "scripts", "lib", "federated-upload.mjs")).href);

  // 1. SSRF protection blocks metadata.goog matching Worker ssrf.ts
  assert.throws(
    () => fedMod.validateUploadEndpointUrl("https://metadata.goog", { label: "S3_ENDPOINT" }),
    /SSRF|元数据|禁止/i,
    "federated-upload must block metadata.goog matching Worker ssrf.ts"
  );

  // 2. Secret redaction masks API token and account ID in error text / log labels
  const redacted = fedMod.redactSecrets(
    "HTTP 401 on /accounts/acc_123456/r2 with token=tok_secret_999 (short=abc)",
    ["tok_secret_999", "acc_123456", "abc"]
  );
  assert.ok(!redacted.includes("tok_secret_999"), "API token must be redacted");
  assert.ok(!redacted.includes("acc_123456"), "Account ID must be redacted");
  assert.ok(redacted.includes("short=abc"), "Short strings <4 chars must not over-redact");

  // 3. Target fingerprint binds DB/database_id/bucket independently of auth mode (Wrangler vs API),
  //    while accountFingerprint separates distinct Cloudflare accounts when provided
  const fpDb1 = fedMod.computeCloudTargetFingerprint({
    dbName: "zhihu-backup",
    dbId: "db-uuid-1",
    bucketName: "zhihu-backup-storage"
  });
  const fpDb2 = fedMod.computeCloudTargetFingerprint({
    dbName: "zhihu-backup",
    dbId: "db-uuid-2",
    bucketName: "zhihu-backup-storage"
  });
  const accFpA = fedMod.computeCloudAccountFingerprint("acc-alpha");
  const accFpB = fedMod.computeCloudAccountFingerprint("acc-beta");
  assert.ok(fpDb1 && fpDb2 && fpDb1 !== fpDb2, "Distinct wrangler database_ids must produce distinct target fingerprints");
  assert.ok(accFpA && accFpB && accFpA !== accFpB, "Distinct account IDs must produce distinct account fingerprints");
  assert.equal(fedMod.computeCloudAccountFingerprint(""), "");

  // 4. loadCloudUploadProgress fail-closed behavior & --force-wipe recovery + wrangler.toml parser
  const progDir = mkdtempSync(path.join(tempDir, "cloud-prog-"));
  const progPath = path.join(progDir, "upload-progress.json");
  try {
    const sampleToml = path.join(progDir, "wrangler.toml");
    writeFileSync(
      sampleToml,
      [
        '[[d1_databases]]',
        'binding = "OTHER"',
        'database_name = "other-db"',
        'database_id = "0000-other"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_name = "zhihu-backup"',
        'database_id = "1111-target-uuid"',
        '',
        '[vars]',
        'database_id = "should-ignore"'
      ].join("\n"),
      "utf8"
    );
    assert.equal(fedMod.readWranglerD1DatabaseId(sampleToml, "zhihu-backup"), "1111-target-uuid");
    assert.equal(fedMod.readWranglerD1DatabaseId(sampleToml, "missing-db"), "");

    // 4a. Corrupt JSON fails closed without --force-wipe
    writeFileSync(progPath, "{broken-json", "utf8");
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /--force-wipe/,
      "Corrupt progress JSON must fail closed"
    );

    // 4b. Corrupt JSON recovers cleanly when --force-wipe is passed
    const resetProg = fedMod.loadCloudUploadProgress({
      progressPath: progPath,
      forceWipe: true,
      targetFingerprint: fpDb1,
      accountId: "acc-alpha"
    });
    assert.equal(resetProg.wipe.d1Done, false);
    assert.equal(resetProg.targetFingerprint, fpDb1);
    assert.equal(resetProg.accountFingerprint, accFpA);

    // 4c. Valid JSON missing boolean wipe.d1Done fails closed (never defaults to silent wipe/skip)
    writeFileSync(progPath, JSON.stringify({ version: 1 }), "utf8");
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /wipe\.d1Done/,
      "Progress file missing boolean wipe.d1Done must fail closed"
    );

    writeFileSync(progPath, JSON.stringify({ version: 1, wipe: { d1Done: "yes" } }), "utf8");
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /wipe\.d1Done/,
      "Progress file with non-boolean wipe.d1Done must fail closed"
    );

    writeFileSync(progPath, JSON.stringify({ version: 1, wipe: { d1Done: true, r2Done: "false" } }), "utf8");
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /wipe\.r2Done/,
      "Progress file with non-boolean wipe.r2Done must fail closed instead of coercing 'false' to true"
    );

    writeFileSync(progPath, JSON.stringify({ version: 1, wipe: { d1Done: true, r2Skipped: 1 } }), "utf8");
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /wipe\.r2Skipped/,
      "Progress file with non-boolean wipe.r2Skipped must fail closed"
    );

    writeFileSync(progPath, JSON.stringify({ version: 1, wipe: { d1Done: true }, r2: { doneKeys: "bad" } }), "utf8");
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /r2\.doneKeys/,
      "Progress file with non-array r2.doneKeys must fail closed"
    );

    // 4d. Cross-account and cross-database_id resume both fail closed even when d1Done=true
    writeFileSync(
      progPath,
      JSON.stringify({
        version: 1,
        targetFingerprint: fpDb1,
        accountFingerprint: accFpA,
        wipe: { r2Done: true, d1Done: true, r2Skipped: false, at: "2027-01-01T00:00:00.000Z" },
        d1: { chunks: { "chunk-0001.sql": { sha256: "abc" } } },
        r2: { doneKeys: [], uploadedCount: 0, uploadedBytes: 0 }
      }),
      "utf8"
    );
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-beta" }),
      /不同的 Cloudflare 账号|--force-wipe/,
      "Resuming progress bound to account A against account B must fail closed"
    );
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb2, accountId: "acc-alpha" }),
      /不同的 Cloudflare 目标|--force-wipe/,
      "Resuming progress bound to db-uuid-1 against db-uuid-2 must fail closed"
    );

    // 4e. Switching auth mode (Wrangler <-> API) for the SAME target resumes cleanly without forcing wipe
    const apiToWrangler = fedMod.loadCloudUploadProgress({
      progressPath: progPath,
      forceWipe: false,
      targetFingerprint: fpDb1,
      accountId: ""
    });
    assert.equal(apiToWrangler.wipe.d1Done, true);
    assert.equal(apiToWrangler.accountFingerprint, accFpA, "Switching API -> Wrangler must retain recorded account fingerprint");

    writeFileSync(
      progPath,
      JSON.stringify({
        version: 1,
        targetFingerprint: fpDb1,
        accountFingerprint: "",
        wipe: { r2Done: false, d1Done: true, r2Skipped: true, at: "2027-01-01T00:00:00.000Z" },
        d1: { chunks: { "chunk-0001.sql": { sha256: "abc" } } },
        r2: { doneKeys: [], uploadedCount: 0, uploadedBytes: 0 }
      }),
      "utf8"
    );
    const wranglerToApi = fedMod.loadCloudUploadProgress({
      progressPath: progPath,
      forceWipe: false,
      targetFingerprint: fpDb1,
      accountId: "acc-alpha"
    });
    assert.equal(wranglerToApi.wipe.d1Done, true);
    assert.equal(wranglerToApi.accountFingerprint, accFpA, "Upgrading Wrangler -> API mode must resume cleanly and backfill account fingerprint");

    // 4f. Unbound legacy progress with d1Done=true and zero chunks fails closed when targetFingerprint is active
    writeFileSync(
      progPath,
      JSON.stringify({
        version: 1,
        wipe: { r2Done: true, d1Done: true, r2Skipped: false, at: "2027-01-01T00:00:00.000Z" },
        d1: { chunks: {} },
        r2: { doneKeys: [], uploadedCount: 0, uploadedBytes: 0 }
      }),
      "utf8"
    );
    assert.throws(
      () => fedMod.loadCloudUploadProgress({ progressPath: progPath, forceWipe: false, targetFingerprint: fpDb1, accountId: "acc-alpha" }),
      /未绑定目标账号|--force-wipe/,
      "Unbound d1Done=true progress with no imported chunks must fail closed"
    );

    // 4g. Matching targetFingerprint + account resumes cleanly
    writeFileSync(
      progPath,
      JSON.stringify({
        version: 1,
        targetFingerprint: fpDb1,
        accountFingerprint: accFpA,
        wipe: { r2Done: true, d1Done: true, r2Skipped: false, at: "2027-01-01T00:00:00.000Z" },
        d1: { chunks: { "chunk-0001.sql": { sha256: "abc" } } },
        r2: { doneKeys: [], uploadedCount: 0, uploadedBytes: 0 }
      }),
      "utf8"
    );
    const resumed = fedMod.loadCloudUploadProgress({
      progressPath: progPath,
      forceWipe: false,
      targetFingerprint: fpDb1,
      accountId: "acc-alpha"
    });
    assert.equal(resumed.wipe.d1Done, true);
    assert.equal(resumed.d1.chunks["chunk-0001.sql"]?.sha256, "abc");
    assert.equal(resumed.targetFingerprint, fpDb1);
    assert.equal(resumed.accountFingerprint, accFpA);
  } finally {
    rmSync(progDir, { recursive: true, force: true });
  }
});

test("Worker cache, lock & delete audit fixes: stats ?fresh=1 CAS, questions tombstone, withKeyLock lease, deleteContentByPk Phase-1 & memory eviction", async () => {
  // 1) /api/stats?fresh=1 CAS conflict must NOT discard fresh D1 stats for >5m-old R2 snapshot
  {
    const envStats = makeEnv();
    await callWorker(
      envStats,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "88101",
        title: "Stats CAS Fresh",
        sourceUrl: "https://www.zhihu.com/question/1/answer/88101",
        contentHtml: "<p>s1</p>"
      })
    );
    const s1 = await (await callWorker(envStats, "/api/stats?fresh=1")).json();
    assert.equal(s1.total_contents, 1);

    await envStats.BUCKET.put(
      "meta/stats_cache.json",
      JSON.stringify({
        at: Date.now() - 10 * 60_000,
        data: { ...s1, total_contents: 1 }
      })
    );
    envStats.DB.sqlite
      .prepare(
        `INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, excerpt, content_html, content_md, content_hash, first_seen_at, last_seen_at)
         VALUES ('answer:88102', 'answer', '88102', 'T2', 'https://www.zhihu.com/question/1/answer/88102', 'A', '', '', 's2', 'h2', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`
      )
      .run();
    const sFresh = await (
      await callWorker(envStats, "/api/stats?fresh=1", { headers: { authorization: "Bearer test-secret" } })
    ).json();
    assert.equal(sFresh.total_contents, 2, "P1: ?fresh=1 CAS conflict must retry/return fresh D1 count, not 10m-old R2 snapshot");
  }

  // 2) /api/questions CAS tombstone carries unique rev to prevent ETag ABA
  {
    const questionsMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "questions.ts"), workerOverrides));
    const envQCas = makeEnv();
    await envQCas.BUCKET.put(
      "meta/questions_page1.json",
      JSON.stringify({ at: Date.now() - 10 * 60_000, data: [{ question_id: "q-old" }], total: 1 })
    );
    await questionsMod.invalidateQuestionsPage1Cache(envQCas);
    const tombObj = await envQCas.BUCKET.get("meta/questions_page1.json");
    assert.ok(tombObj, "invalidateQuestionsPage1Cache must write at=0 tombstone to R2");
    const tombParsed = JSON.parse(await tombObj.text());
    assert.equal(tombParsed.at, 0);
    assert.ok(typeof tombParsed.rev === "string" && tombParsed.rev.length > 0, "Tombstone must carry unique rev to prevent ETag ABA");
    await questionsMod.invalidateQuestionsPage1Cache(envQCas);
    const tombObj2 = await envQCas.BUCKET.get("meta/questions_page1.json");
    const tombParsed2 = JSON.parse(await tombObj2.text());
    assert.equal(tombParsed2.at, 0);
    assert.notEqual(tombParsed2.rev, tombParsed.rev, "Repeated invalidation must mint a distinct rev to prevent ETag ABA");
  }

  // 3) withKeyLock recovers after lease expiration when previous holder hangs
  {
    const lockMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "lock.ts"), workerOverrides));
    let releaseHung;
    const hungPromise = lockMod.withKeyLock(
      "lease-test-key",
      () => new Promise(resolve => { releaseHung = resolve; }),
      { leaseMs: 35 }
    );
    const started = Date.now();
    const secondResult = await lockMod.withKeyLock(
      "lease-test-key",
      async () => "recovered",
      { leaseMs: 500 }
    );
    assert.equal(secondResult, "recovered");
    assert.ok(Date.now() - started >= 20, "Second waiter must wait until first holder's lease expires");
    releaseHung?.("late");
    await hungPromise;
  }

  // 4) deleteContentByPk Phase-1 resets comment_threads hashes on D1 batch failure + evicts memory cache even when cacheOrigins=[]
  {
    const r2CacheMod = await import(await moduleUrlFor(path.join(workerSrc, "utils", "r2-cache.ts"), workerOverrides));
    const envDel = makeEnv();
    const ing = await (
      await callWorker(
        envDel,
        "/ingest/content",
        authJson("test-secret", {
          sourceType: "answer",
          sourceId: "88201",
          title: "删帖 Phase-1 与内存缓存驱逐测试",
          sourceUrl: "https://www.zhihu.com/question/1/answer/88201",
          contentHtml: "<p>delete cache test body</p>"
        })
      )
    ).json();
    const cmDelRes = await callWorker(
      envDel,
      "/ingest/comments-by-root",
      authJson("test-secret", {
        contentPk: "answer:88201",
        partial: false,
        allRootIds: ["r-del-1"],
        roots: [
          {
            id: "r-del-1",
            author: "A",
            content: "root",
            likes: 1,
            childCount: 1,
            isChildrenComplete: true,
            children: [{ id: "c-del-1", parentId: "r-del-1", author: "B", content: "reply", likes: 0 }]
          }
        ]
      })
    );
    assert.equal(cmDelRes.status, 200);
    const htmlKey = `html/answer:88201/${ing.hash}`;
    assert.ok(await r2CacheMod.getR2TextWithEdgeCache(envDel.BUCKET, htmlKey, { skipEdge: true }));
    assert.ok(await r2CacheMod.getR2TextWithEdgeCache(envDel.BUCKET, "childcomments/r-del-1.json", { skipEdge: true }));

    const origBatch = envDel.DB.batch.bind(envDel.DB);
    let batchCount = 0;
    envDel.DB.batch = async stmts => {
      batchCount += 1;
      if (batchCount === 2) throw new Error("injected phase-2 delete failure");
      return origBatch(stmts);
    };
    const failDel = await callWorker(envDel, "/api/contents/answer%3A88201/delete", authJson("test-secret", {}));
    assert.ok(failDel.status >= 500);
    const threadRow = envDel.DB.sqlite
      .prepare(`SELECT r2_key, thread_hash, incoming_hash, preview_json, is_complete FROM comment_threads WHERE root_id = 'r-del-1'`)
      .get();
    assert.equal(threadRow.r2_key, "childcomments/r-del-1.json");
    assert.equal(threadRow.thread_hash, "");
    assert.equal(threadRow.incoming_hash, "");
    assert.equal(threadRow.preview_json, "[]");
    assert.equal(threadRow.is_complete, 0);
    assert.equal(
      await r2CacheMod.getR2TextWithEdgeCache(envDel.BUCKET, htmlKey, { skipEdge: true }),
      null,
      "Deleted HTML must be evicted from process memory cache immediately after bucket.delete"
    );
    assert.equal(
      await r2CacheMod.getR2TextWithEdgeCache(envDel.BUCKET, "childcomments/r-del-1.json", { skipEdge: true }),
      null,
      "Deleted childcomments must be evicted from process memory cache immediately after bucket.delete"
    );
  }

  // 5) CodeRabbit PR #31 regressions:
  //    5a) Remote comment count failure keeps main comments_counted_at (6h throttle) and only retries remote via remote_comments_retry_at
  //    5b) R2 put failure preserves fresher local comments_counted_at when refreshing ETag from older R2 snapshot
  {
    const envMeta = makeEnv();
    envMeta.DB.sqlite
      .prepare(
        `INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, excerpt, content_html, content_md, content_hash, first_seen_at, last_seen_at)
         VALUES ('answer:88301', 'answer', '88301', 'Stats Throttle', 'https://www.zhihu.com/question/1/answer/88301', 'A', '', '', 'b', 'h', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`
      )
      .run();
    envMeta.DB.sqlite
      .prepare(
        `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
         VALUES ('c-st-1', 'answer:88301', NULL, 'U', 'hi', 1, 'hc1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 0, 0)`
      )
      .run();
    let mainCommentCountScans = 0;
    const origPrepMeta = envMeta.DB.prepare.bind(envMeta.DB);
    envMeta.DB.prepare = sql => {
      if (/SELECT\s+count\(\*\)\s+as\s+c\s+FROM\s+comments\b/i.test(String(sql || ""))) {
        mainCommentCountScans += 1;
      }
      return origPrepMeta(sql);
    };
    // Seed an old (7h) R2 snapshot and fail R2 put so local cache stores etag: undefined
    await envMeta.BUCKET.put(
      "meta/stats_cache.json",
      JSON.stringify({
        at: Date.now() - 7 * 60 * 60_000,
        data: { total_comments: 1, main_total_comments: 1, comments_counted_at: Date.now() - 7 * 60 * 60_000 }
      })
    );
    const origPutMeta = envMeta.BUCKET.put.bind(envMeta.BUCKET);
    envMeta.BUCKET.put = async (key, value, opts) => {
      if (key === "meta/stats_cache.json") throw new Error("injected R2 put outage");
      return origPutMeta(key, value, opts);
    };
    const r1 = await (
      await callWorker(envMeta, "/api/stats?fresh=1", { headers: { authorization: "Bearer test-secret" } })
    ).json();
    const r2 = await (
      await callWorker(envMeta, "/api/stats?fresh=1", { headers: { authorization: "Bearer test-secret" } })
    ).json();
    assert.equal(r1.total_comments, 1);
    assert.equal(r2.total_comments, 1);
    assert.equal(
      mainCommentCountScans,
      1,
      "Re-reading ETag from 7h-old R2 snapshot after put failure must preserve fresher local comments_counted_at (1 scan, not 2)"
    );
  }

  //    5c) invalidateQuestionsPage1Cache writes unconditional tombstone fallback even when R2 get fails twice
  {
    const questionsMod = await import(await moduleUrlFor(path.join(workerSrc, "routes", "questions.ts"), workerOverrides));
    const envQGetFail = makeEnv();
    await envQGetFail.BUCKET.put(
      "meta/questions_page1.json",
      JSON.stringify({ at: Date.now(), startedAt: Date.now(), data: [{ question_id: "q-stale-getfail" }], total: 1 })
    );
    const origGet = envQGetFail.BUCKET.get.bind(envQGetFail.BUCKET);
    let failGet = true;
    envQGetFail.BUCKET.get = async key => {
      if (key === "meta/questions_page1.json" && failGet) throw new Error("injected R2 get outage");
      return origGet(key);
    };
    await questionsMod.invalidateQuestionsPage1Cache(envQGetFail);
    failGet = false;
    const afterObj = await envQGetFail.BUCKET.get("meta/questions_page1.json");
    assert.ok(afterObj);
    const afterParsed = JSON.parse(await afterObj.text());
    assert.equal(afterParsed.at, 0, "Fallback tombstone must still overwrite stale R2 snapshot when R2 get fails twice");
    assert.equal(afterParsed.total, 0);
  }
});

test("Comments & external-storage audit fixes: sort=hot live_only probe, cursor lower-sort-key move, jumpOffset tombstone guard, archive vs Main R2 child comments", async () => {
  const commentsMod = await import(await moduleUrlFor(path.join(workerSrc, "services", "comments.ts"), workerOverrides));
  authMod.invalidateExternalTargetsCache();
  authMod.invalidateMainCommentCountCache();
  authMod.resetRemoteSchemaCache();
  const env = makeEnv();
  await callWorker(
    env,
    "/ingest/content",
    authJson("test-secret", {
      sourceType: "answer",
      sourceId: "88001",
      title: "多源评论审核回归测试",
      sourceUrl: "https://www.zhihu.com/question/1/answer/88001",
      contentHtml: "<p>Body 88001</p>"
    })
  );

  const remoteDb = new Database(":memory:");
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0, is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, is_deleted INTEGER NOT NULL DEFAULT 0, is_collapsed INTEGER NOT NULL DEFAULT 0, is_reviewing INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, child_count INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS comment_threads (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL, child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0, thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '', preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS child_comment_blobs (root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, payload_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`
  ]) {
    remoteDb.exec(sql);
  }

  const insMain = env.DB.sqlite.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES (?, 'answer:88001', NULL, 'MainUser', ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, 0)`
  );
  insMain.run("main-top-1000", "Main top root", 1000, "h-top");
  insMain.run("moved-x", "Old high-like copy", 950, "h-moved-old");

  const insRem = remoteDb.prepare(
    `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
     VALUES (?, 'answer:88001', NULL, 'TursoUser', ?, ?, ?, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 0, 0)`
  );
  for (let i = 0; i < 25; i++) {
    insRem.run(`turso-r-${String(i).padStart(2, "0")}`, `Turso root ${i}`, 900 - i * 10, `h-tr-${i}`);
  }
  insRem.run("moved-x", "New lower-like authoritative copy", 700, "h-moved-new");

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://audit-comments.turso.io/v2/pipeline") || url.startsWith("https://audit-archive.turso.io/v2/pipeline")) {
      const body = JSON.parse(String(init.body));
      const results = (body.requests || []).map(r => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const args = (r.stmt.args || []).map(a =>
          a.type === "null" ? null : a.type === "integer" || a.type === "float" ? Number(a.value) : a.value
        );
        const stmt = remoteDb.prepare(r.stmt.sql);
        if (stmt.reader) {
          const cols = stmt.columns().map(c => ({ name: c.name }));
          const rows = stmt.raw().all(...args).map(row =>
            row.map(v =>
              v === null || v === undefined
                ? { type: "null" }
                : typeof v === "number"
                ? { type: Number.isInteger(v) ? "integer" : "float", value: String(v) }
                : { type: "text", value: String(v) }
            )
          );
          return { type: "ok", response: { type: "execute", result: { cols, rows } } };
        }
        const info = stmt.run(...args);
        return { type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes } } };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return origFetch(input, init);
  };

  try {
    assert.equal(
      (await callWorker(
        env,
        "/api/auth/external-targets",
        authJson("test-secret", {
          name: "Audit-Comments-Offload",
          provider: "turso",
          endpointUrl: "https://audit-comments.turso.io",
          authToken: "tok-audit",
          storageRole: "offload",
          syncScopes: ["comments"]
        })
      )).status,
      200
    );

    const page1 = await (await callWorker(env, "/api/contents/answer%3A88001/root-comments?limit=20&offset=0&live_only=1")).json();
    assert.equal(page1.data.length, 20, "P0: sort=hot live_only=1 must return full 20 rows, not empty page");
    assert.equal(page1.data[0].id, "main-top-1000", "P0: leading inactive-source root must be probed and emitted first");
    assert.equal(page1.hasMore, true);

    const seenMoved = [];
    const firstPage = await (await callWorker(env, "/api/contents/answer%3A88001/root-comments?limit=1&offset=0&live_only=1")).json();
    assert.equal(firstPage.data[0].id, "main-top-1000");
    assert.ok(firstPage.nextCursor, "Expected cursor for continuation");
    let cur = firstPage.nextCursor;
    for (let step = 0; step < 5 && cur; step++) {
      const pg = await (
        await callWorker(env, `/api/contents/answer%3A88001/root-comments?limit=15&cursor=${encodeURIComponent(cur)}&live_only=1`)
      ).json();
      for (const r of pg.data || []) {
        if (r.id === "moved-x") seenMoved.push({ likes: r.likes, content: r.content_md });
      }
      cur = pg.nextCursor;
    }
    assert.deepEqual(
      seenMoved,
      [{ likes: 700, content: "New lower-like authoritative copy" }],
      "P1: cursor pagination must preserve moved comment at its newer lower sort key"
    );

    // P1 jumpOffset: seed 1060 Main D1 live roots (> MAX_MULTI_SOURCE_MERGE_ROWS=1000 so batchRows=1000)
    // and Active Turso with 0 live roots + tombstones at jmp-1, jmp-2 (Round 1) and jmp-1010 (inside Round 2's
    // skipRemaining=52 jump window). Without the tombstone guard, Round 2 would jumpOffset=52 straight past jmp-1010
    // and return [jmp-1053, jmp-1054] instead of [jmp-1054, jmp-1055].
    await callWorker(
      env,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "88002",
        title: "jumpOffset 墓碑测试",
        sourceUrl: "https://www.zhihu.com/question/1/answer/88002",
        contentHtml: "<p>Body 88002</p>"
      })
    );
    const insJumpMain = env.DB.sqlite.prepare(
      `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
       VALUES (?, 'answer:88002', NULL, 'U', ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, 0)`
    );
    env.DB.sqlite.exec("BEGIN");
    for (let i = 1; i <= 1060; i++) {
      insJumpMain.run(`jmp-${String(i).padStart(4, "0")}`, `Body ${i}`, 5000 - i, `h-jmp-${i}`);
    }
    env.DB.sqlite.exec("COMMIT");
    for (const deadId of ["jmp-0001", "jmp-0002", "jmp-1010"]) {
      remoteDb
        .prepare(
          `INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, deleted_at, child_count)
           VALUES (?, 'answer:88002', NULL, 'U', 'tomb', 4999, 'h-tomb', '2026-01-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 1, '2026-01-03T00:00:00.000Z', 0)`
        )
        .run(deadId);
    }
    const jmpRes = await (
      await callWorker(env, "/api/contents/answer%3A88002/root-comments?limit=2&offset=1050&live_only=1")
    ).json();
    assert.deepEqual(
      (jmpRes.data || []).map(r => r.id),
      ["jmp-1054", "jmp-1055"],
      "P1: jumpOffset must not skip Round-2 active-source tombstones (jmp-1010) under live_only=1"
    );

    const envArch = makeEnv();
    await callWorker(
      envArch,
      "/ingest/content",
      authJson("test-secret", {
        sourceType: "answer",
        sourceId: "88001",
        title: "归档与主 R2 新鲜度测试",
        sourceUrl: "https://www.zhihu.com/question/1/answer/88001",
        contentHtml: "<p>Arch Body</p>"
      })
    );
    assert.equal(
      (await callWorker(
        envArch,
        "/api/auth/external-targets",
        authJson("test-secret", {
          name: "Audit-Archive",
          provider: "turso",
          endpointUrl: "https://audit-archive.turso.io",
          authToken: "tok-arch",
          storageRole: "archive",
          syncScopes: ["comments"]
        })
      )).status,
      200
    );
    remoteDb
      .prepare(
        `INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
         VALUES ('r-arch-1', 'answer:88001', ?, 1, '2026-01-15T00:00:00.000Z')`
      )
      .run(
        JSON.stringify({
          complete: true,
          updatedAt: "2026-01-15T00:00:00.000Z",
          children: [{ id: "c-old", parent_comment_id: "r-arch-1", author_name: "Old", content_md: "Old archive reply", likes: 1, is_author: 0, is_deleted: 0 }]
        })
      );
    // Main R2 payload omits updatedAt, while Main D1 comment_threads.synced_at is newer (2026-02-01) -> Main R2 must still win!
    envArch.DB.sqlite
      .prepare(
        `INSERT OR REPLACE INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
         VALUES ('r-arch-1', 'answer:88001', 'childcomments/r-arch-1.json', 2, 1, 'th-arch-1', 'ih-arch-1', '[]', '2026-02-01T00:00:00.000Z')`
      )
      .run();
    await envArch.BUCKET.put(
      "childcomments/r-arch-1.json",
      JSON.stringify({
        complete: true,
        children: [
          { id: "c-old", parent_comment_id: "r-arch-1", author_name: "Old", content_md: "Old archive reply", likes: 1, is_author: 0, is_deleted: 0 },
          { id: "c-new", parent_comment_id: "r-arch-1", author_name: "New", content_md: "New main R2 reply", likes: 2, is_author: 0, is_deleted: 0 }
        ]
      })
    );
    const childDetailed = await dbMod.dbContext.run(envArch.DB, () =>
      commentsMod.getChildCommentsDetailed(envArch.BUCKET, "r-arch-1", envArch.DB)
    );
    assert.equal(childDetailed.data.length, 2, "Newer Main D1 synced_at + Main R2 child snapshot must beat older archive shard even without payload updatedAt");
    assert.equal(childDetailed.data[1].id, "c-new");

    // When Main R2 has its own valid older updatedAt (2026-01-01) while comment_threads.synced_at advanced to 2026-03-01
    // (e.g., count-only metadata sync or failed R2 PUT), the newer external blob (2026-02-01) MUST still win!
    remoteDb
      .prepare(
        `INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
         VALUES ('r-arch-2', 'answer:88001', ?, 1, '2026-02-01T00:00:00.000Z')`
      )
      .run(
        JSON.stringify({
          complete: true,
          updatedAt: "2026-02-01T00:00:00.000Z",
          children: [{ id: "c-ext-newer", parent_comment_id: "r-arch-2", author_name: "Ext", content_md: "Newer external reply", likes: 5, is_author: 0, is_deleted: 0 }]
        })
      );
    envArch.DB.sqlite
      .prepare(
        `INSERT OR REPLACE INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
         VALUES ('r-arch-2', 'answer:88001', 'childcomments/r-arch-2.json', 1, 1, 'th-arch-2', 'ih-arch-2', '[]', '2026-03-01T00:00:00.000Z')`
      )
      .run();
    await envArch.BUCKET.put(
      "childcomments/r-arch-2.json",
      JSON.stringify({
        complete: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
        children: [{ id: "c-main-stale", parent_comment_id: "r-arch-2", author_name: "Main", content_md: "Stale main R2 reply", likes: 1, is_author: 0, is_deleted: 0 }]
      })
    );
    const childDetailed2 = await dbMod.dbContext.run(envArch.DB, () =>
      commentsMod.getChildCommentsDetailed(envArch.BUCKET, "r-arch-2", envArch.DB)
    );
    assert.equal(childDetailed2.data.length, 1);
    assert.equal(
      childDetailed2.data[0].id,
      "c-ext-newer",
      "Valid older Main R2 updatedAt must NOT be overridden by newer comment_threads.synced_at"
    );

    // Malformed Turso Hrana frame (type="ok" missing response/result, or type echoing authToken) must throw & redact authToken
    const remoteSqlMod = await import(
      await moduleUrlFor(path.join(workerSrc, "services", "external-storage", "remote-sql.ts"), workerOverrides)
    );
    const prevFetchMal = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ results: [{ type: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    try {
      await assert.rejects(
        () =>
          remoteSqlMod.executeRemoteSql(
            {
              id: "mal-1",
              name: "Malformed",
              provider: "turso",
              endpointUrl: "https://malformed.turso.io",
              authToken: "secret-tok-xyz",
              syncScopes: ["comments"],
              storageRole: "offload",
              enabled: true
            },
            "SELECT 1"
          ),
        /格式异常/,
        "Hrana ok frame without response.result must throw"
      );
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ results: [{ type: "bad-secret-tok-xyz" }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      await assert.rejects(
        () =>
          remoteSqlMod.executeRemoteSql(
            {
              id: "mal-2",
              name: "MalformedSecret",
              provider: "turso",
              endpointUrl: "https://malformed.turso.io",
              authToken: "secret-tok-xyz",
              syncScopes: ["comments"],
              storageRole: "offload",
              enabled: true
            },
            "SELECT 1"
          ),
        err => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /格式异常/);
          assert.ok(!msg.includes("secret-tok-xyz"), `Error message leaked authToken: ${msg}`);
          return true;
        },
        "Malformed Hrana frame error must redact authToken even when echoed in frame.type"
      );
    } finally {
      globalThis.fetch = prevFetchMal;
    }
  } finally {
    globalThis.fetch = origFetch;
    remoteDb.close();
  }
});
