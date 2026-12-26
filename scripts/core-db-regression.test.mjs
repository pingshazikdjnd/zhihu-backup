import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
      store.delete(key);
    }
  };
}

function makeEnv(extra = {}) {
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

function callWorker(env, pathname, init = {}) {
  const req = new Request(`https://zhihu-backup.pages.dev${pathname}`, init);
  return workerEntry.default.fetch(req, env, { waitUntil() {} });
}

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

  const res1 = await callWorker(env, "/ingest/content", authJson("test-secret", payload));
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.created, true);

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

  const detailRes = await callWorker(env, "/api/contents/answer%3A10001");
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.match(detail.content.content_html, /\/api\/images\/[a-f0-9]{64}\.jpg/);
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
  const badPath = await callWorker(env, "/api/images/../../etc/passwd");
  assert.equal(badPath.status, 404);

  const svgKey = `${"a".repeat(64)}.svg`;
  await env.BUCKET.put(`images/${svgKey}`, "<svg></svg>", {
    httpMetadata: { contentType: "image/svg+xml" }
  });
  const svgRes = await callWorker(env, `/api/images/${svgKey}`);
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(svgRes.headers.get("content-disposition"), "attachment");
});
