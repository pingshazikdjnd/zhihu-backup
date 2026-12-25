import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import Database from "better-sqlite3";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// typescript 是各 app 的 devDependency，根目录没有提升链接，按 workspace 包解析
const tsRequire = createRequire(path.join(repoRoot, "apps", "apify-crawler", "package.json"));
const tsModule = await import(pathToFileURL(tsRequire.resolve("typescript")).href);
const ts = tsModule.default ?? tsModule;
const workerSrc = path.join(repoRoot, "apps", "worker", "src");
const sharedSchemasPath = path.join(repoRoot, "packages", "shared", "src", "schemas.ts");
const sharedIndexPath = path.join(repoRoot, "packages", "shared", "src", "index.ts");
const crawlerMainPath = path.join(repoRoot, "apps", "apify-crawler", "src", "main.ts");

const moduleUrlCache = new Map();

const tempModuleDir = mkdtempSync(path.join(os.tmpdir(), "zhihu-db-test-mods-"));
process.on("exit", () => {
  try {
    rmSync(tempModuleDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

function toDataUrl(source, hint = "mod") {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const safeHint = String(hint).replace(/[^a-zA-Z0-9._-]/g, "_").slice(-40);
  const filePath = path.join(tempModuleDir, `${hash}-${safeHint}.mjs`);
  if (!existsSync(filePath)) {
    writeFileSync(filePath, source, "utf8");
  }
  return pathToFileURL(filePath).href;
}

function resolveRelativeTs(spec, fromFile) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidate = base.endsWith(".js") ? `${base.slice(0, -3)}.ts` : base;
  return existsSync(candidate) ? candidate : null;
}

const zodRequire = createRequire(path.join(repoRoot, "packages", "shared", "package.json"));
let zodUrl;
function resolveZod() {
  if (zodUrl) return zodUrl;
  const pkgPath = zodRequire.resolve("zod/package.json");
  const esmPath = path.join(path.dirname(pkgPath), "index.js");
  zodUrl = pathToFileURL(existsSync(esmPath) ? esmPath : zodRequire.resolve("zod")).href;
  return zodUrl;
}

/**
 * 用生产 TS 源码（transpileModule）生成 data: URL；
 * 相对依赖递归生成 URL，bare import 只允许显式注入的本地 mock 或 zod。
 */
async function moduleUrlFor(file, overrides = new Map(), cache = moduleUrlCache) {
  const abs = path.resolve(file);
  if (cache.has(abs)) return cache.get(abs);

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
    const specs = new Set([...transpiled.matchAll(specRe)].map(match => match[3]));
    const replacements = new Map();

    for (const spec of specs) {
      if (spec.startsWith(".")) {
        const target = resolveRelativeTs(spec, abs);
        if (!target) throw new Error(`cannot resolve ${spec} from ${abs}`);
        replacements.set(spec, await moduleUrlFor(target, overrides, cache));
      } else if (overrides.has(spec)) {
        replacements.set(spec, overrides.get(spec));
      } else if (spec === "zod") {
        replacements.set(spec, resolveZod());
      } else if (spec.startsWith("node:")) {
        replacements.set(spec, spec);
      } else {
        throw new Error(`unexpected bare import "${spec}" in ${abs}`);
      }
    }

    const rewritten = transpiled.replace(
      specRe,
      (_match, prefix, quote, spec) => `${prefix}${quote}${replacements.get(spec)}${quote}`
    );
    return toDataUrl(rewritten, path.basename(abs));
  })();

  cache.set(abs, promise);
  return promise;
}

async function loadTs(file, overrides = new Map(), cache = moduleUrlCache) {
  return await import(await moduleUrlFor(file, overrides, cache));
}

const workerRequire = createRequire(path.join(repoRoot, "apps", "worker", "package.json"));
const realHonoUrl = pathToFileURL(workerRequire.resolve("hono")).href;
const realHonoCorsUrl = pathToFileURL(workerRequire.resolve("hono/cors")).href;
const realHonoCache = new Map();
async function loadWorkerWithRealHono(file) {
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath, new Map(), realHonoCache);
  return loadTs(
    file,
    new Map([["hono", realHonoUrl], ["hono/cors", realHonoCorsUrl], ["shared", sharedIndexUrl]]),
    realHonoCache
  );
}

// ---------- 内存 D1（better-sqlite3，本地内存库，无网络/凭据） ----------

class MemoryD1Statement {
  constructor(owner, sql, params = []) {
    this.owner = owner;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new MemoryD1Statement(this.owner, this.sql, params);
  }

  async first() {
    return this.owner.sqlite.prepare(this.sql).get(...this.params) ?? null;
  }

  async all() {
    return { results: this.owner.sqlite.prepare(this.sql).all(...this.params) };
  }

  async run() {
    this.owner.record(this.sql, this.params);
    return this.execute();
  }

  execute() {
    return this.owner.sqlite.prepare(this.sql).run(...this.params);
  }
}

class MemoryD1 {
  constructor(sqlite) {
    this.sqlite = sqlite;
    this.writes = [];
    // 每个 batch 的语句清单：原子性回归用例据此刻画「几条语句同批提交」
    this.batches = [];
  }

  prepare(sql) {
    return new MemoryD1Statement(this, sql);
  }

  record(sql, params) {
    this.writes.push({ sql: sql.replace(/\s+/g, " ").trim(), params: [...params] });
  }

  batch(statements) {
    this.batches.push(statements.map(statement => ({
      sql: statement.sql.replace(/\s+/g, " ").trim(),
      params: [...statement.params]
    })));
    const runAll = this.sqlite.transaction(() => statements.map(statement => {
      this.record(statement.sql, statement.params);
      const info = statement.execute();
      return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
    }));
    return Promise.resolve(runAll());
  }
}

// 按顺序加载 migrations 目录全部 0000~0006+（node:fs 同步只读，绝不访问 .wrangler）
const migrationsDir = path.join(repoRoot, "apps", "worker", "migrations");
const migrationSql = readdirSync(migrationsDir)
  .filter(name => /^\d{4}_.*\.sql$/.test(name))
  .sort()
  .map(name => readFileSync(path.join(migrationsDir, name), "utf8"));

function createMemoryDb() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const sql of migrationSql) sqlite.exec(sql);
  return { sqlite, d1: new MemoryD1(sqlite) };
}

// 路由模块在加载时只注册 handler，用最小 Hono mock 阻断真实框架依赖。
// __call 让单测可以直接驱动某个 handler（auth.ts 经由 services/apify.ts 也会复用此 mock）。
// 注意：services/comments.ts 需要 import routes/auth.ts 的分流执行器，因此必须在加载
// comments 之前准备好 hono mock（否则会解析到真实框架依赖）。
const honoMockUrl = toDataUrl(`
class Hono {
  constructor() { this.handlers = new Map(); }
  use() { return this }
  get(path, handler) { this.handlers.set("GET " + path, handler); return this }
  post(path, handler) { this.handlers.set("POST " + path, handler); return this }
  route() { return this }
  async __call(method, path, { body, headers, url, executionCtx, params } = {}, env = {}) {
    const handler = this.handlers.get(method + " " + path);
    if (!handler) throw new Error("no handler for " + method + " " + path);
    let status = 200;
    let payload;
    const headerStore = new Map();
    const lower = {};
    for (const [k, v] of Object.entries(headers || {})) lower[String(k).toLowerCase()] = v;
    const c = {
      env,
      ...(executionCtx ? { executionCtx } : {}),
      req: {
        url: url || ("http://127.0.0.1/api/auth" + path),
        header: name => lower[String(name).toLowerCase()],
        param: name => (params || {})[name],
        query: name => new URL(url || ("http://127.0.0.1/api/auth" + path)).searchParams.get(name) ?? undefined,
        json: async () => body
      },
      header: (name, value) => { headerStore.set(String(name).toLowerCase(), value); },
      json: (obj, code = 200) => { status = code; payload = obj; return { status, body: obj }; }
    };
    await handler(c);
    return { status, body: payload, headers: Object.fromEntries(headerStore) };
  }
}
export { Hono };
export default Hono;
`);

const workerModules = await (async () => {
  const honoOverrides = new Map([["hono", honoMockUrl]]);
  const db = await loadTs(path.join(workerSrc, "db.ts"));
  const hash = await loadTs(path.join(workerSrc, "utils", "hash.ts"));
  const changes = await loadTs(path.join(workerSrc, "services", "changes.ts"));
  const comments = await loadTs(path.join(workerSrc, "services", "comments.ts"), honoOverrides);
  const imageTasks = await loadTs(path.join(workerSrc, "services", "image-tasks.ts"), honoOverrides);
  const auth = await loadTs(path.join(workerSrc, "routes", "auth.ts"), honoOverrides);
  const statsRoute = await loadTs(path.join(workerSrc, "routes", "stats.ts"), honoOverrides);
  const collections = await loadTs(path.join(workerSrc, "services", "collections.ts"));
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const contents = await loadTs(
    path.join(workerSrc, "services", "contents.ts"),
    new Map([["shared", sharedIndexUrl]])
  );
  const contentsRoute = await loadTs(
    path.join(workerSrc, "routes", "contents.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const schemas = await loadTs(sharedSchemasPath);
  return { db, hash, changes, comments, imageTasks, auth, statsRoute, collections, contents, contentsRoute, schemas };
})();

const { db: dbModule, hash: hashModule, changes: changesModule, comments: commentsModule, imageTasks: imageTasksModule, collections: collectionsModule, contents: contentsModule, contentsRoute: contentsRouteModule, statsRoute: statsRouteModule } = workerModules;

const CONTENT_PK = "answer:1";
const NOW_ISO = "2024-01-01T00:00:00.000Z";

function seedContent(sqlite, pk = CONTENT_PK) {
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, content_hash, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, 'h', ?, ?)
  `).run(pk, "answer", pk.split(":")[1], NOW_ISO, NOW_ISO);
}

function makeComment(overrides = {}) {
  return {
    id: "c1",
    parentId: null,
    author: "Author",
    authorAvatar: "",
    beReplied: null,
    content: "hello",
    img: "",
    imageUrl: "",
    time: "",
    location: "",
    likes: 1,
    isAuthor: false,
    isTop: false,
    isFeatured: false,
    ...overrides
  };
}

async function hashFor(content, img, likes) {
  return hashModule.sha256(hashModule.normalizeForHash(`${content}|${img}|${likes}`));
}

function seedComment(sqlite, { id, content, img = "", likes, hash, timeText = null, location = null }) {
  sqlite.prepare(`
    INSERT INTO comments (
      id, content_pk, author_name, content_md, img_url, time_text, location, likes,
      comment_hash, first_seen_at, last_seen_at, is_deleted
    ) VALUES (?, ?, 'Author', ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(id, CONTENT_PK, content, img, timeText, location, likes, hash, NOW_ISO, NOW_ISO);
}

function runWithDb(d1, fn) {
  return dbModule.dbContext.run(d1, fn);
}

/** 迁移前写在 D1 comments 里的旧扁平子评论行（parent_comment_id 指向根） */
function insertLegacyChild(sqlite, { id, rootId = "r1", content, likes = 1, isDeleted = 0 }) {
  sqlite.prepare(`
    INSERT INTO comments (
      id, content_pk, parent_comment_id, author_name, content_md, img_url,
      time_text, location, likes, comment_hash, first_seen_at, last_seen_at, is_deleted
    ) VALUES (?, ?, ?, 'Legacy', ?, '', '', '', ?, 'legacy-hash', ?, ?, ?)
  `).run(id, CONTENT_PK, rootId, content, likes, NOW_ISO, NOW_ISO, isDeleted);
}

/** 带读写计数的内存 R2，store 用 Map<string,string> */
function makeTrackedBucket(initialEntries = []) {
  const store = new Map(initialEntries);
  const stats = { gets: 0, puts: 0, deletes: 0 };
  const bucket = {
    async get(key) {
      stats.gets++;
      const value = store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) {
      stats.puts++;
      store.set(key, String(value));
    },
    async delete(key) {
      stats.deletes++;
      store.delete(key);
    }
  };
  return { bucket, store, stats };
}

/** replaceCommentsByRoot 的完整根评论 payload */
function rootPayload({ children = [], childCount = children.length, isChildrenComplete = true, partial = false, allRootIds = ["r1"] } = {}) {
  return {
    contentPk: CONTENT_PK,
    partial,
    allRootIds,
    roots: [{
      id: "r1",
      author: "RootUser",
      authorAvatar: "",
      content: "root body",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount,
      isChildrenComplete,
      children
    }]
  };
}

function childComment(id, content = `reply ${id}`) {
  return { id, parentId: "r1", author: "A", content, likes: 1, isAuthor: false };
}

// ---------- 评论写入 ----------

test("重复发送 NULL 时间/位置的评论产生 0 条 UPDATE", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const hash = await hashFor("hello", "", 1);
  seedComment(sqlite, { id: "c1", content: "hello", likes: 1, hash, timeText: null, location: null });

  const input = {
    contentPk: CONTENT_PK,
    comments: [makeComment({ time: "", location: "" })],
    partial: false
  };

  const first = await runWithDb(d1, () => commentsModule.replaceComments(input));
  assert.deepEqual(first, { added: 0, updated: 0, deleted: 0 });
  assert.equal(d1.writes.length, 0, "首次重复同步不应写库");

  const second = await runWithDb(d1, () => commentsModule.replaceComments(input));
  assert.deepEqual(second, { added: 0, updated: 0, deleted: 0 });
  assert.equal(
    d1.writes.filter(write => /^UPDATE comments/i.test(write.sql)).length,
    0,
    "NULL 与空串相同，不应反复 UPDATE"
  );
  assert.equal(d1.writes.length, 0);
});

test("点赞显式变化只写 2 条语句（主评论+事件，不再写 comment_versions），事件不含正文", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const oldHash = await hashFor("hello", "", 1);
  seedComment(sqlite, { id: "c1", content: "hello", likes: 1, hash: oldHash });

  const result = await runWithDb(d1, () => commentsModule.replaceComments({
    contentPk: CONTENT_PK,
    comments: [makeComment({ likes: 2 })],
    partial: false
  }));

  assert.deepEqual(result, { added: 0, updated: 1, deleted: 0 });
  assert.equal(d1.writes.length, 2, `期望 2 条语句，实际 ${d1.writes.map(w => w.sql).join(" | ")}`);
  assert.equal(d1.writes.filter(write => /^UPDATE comments/i.test(write.sql)).length, 1);
  assert.equal(d1.writes.filter(write => /^INSERT INTO comment_versions/i.test(write.sql)).length, 0);
  assert.equal(d1.writes.filter(write => /^INSERT INTO change_events/i.test(write.sql)).length, 1);

  const row = sqlite.prepare(`SELECT payload_json FROM change_events ORDER BY id DESC LIMIT 1`).get();
  assert.deepEqual(JSON.parse(row.payload_json), { commentId: "c1", contentPk: CONTENT_PK });
  assert.equal(row.payload_json.includes("hello"), false, "事件 payload 不应复制评论正文");
  assert.equal(sqlite.prepare(`SELECT likes FROM comments WHERE id = 'c1'`).get().likes, 2);
});

test("两层评论 replaceCommentsByRoot：子评论落 R2、带预览，完全重复同步 0 次 R2 读写与 0 条 D1 写", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const r2Store = new Map();
  let r2Gets = 0;
  let r2Puts = 0;
  const bucket = {
    async get(key) {
      r2Gets++;
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, value) {
      r2Puts++;
      r2Store.set(key, String(value));
    }
  };

  const payload = {
    contentPk: CONTENT_PK,
    partial: true,
    roots: [{
      id: "r1",
      author: "RootUser",
      authorAvatar: "",
      content: "root body",
      img: "",
      time: "2026-10-18T00:00:00.000Z",
      location: "上海",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 2,
      isChildrenComplete: false,
      children: [
        { id: "ch1", parentId: "r1", author: "A", content: "reply 1", likes: 3, isAuthor: true },
        { id: "ch2", parentId: "r1", author: "B", beReplied: "A", content: "reply 2", likes: 1 }
      ]
    }]
  };

  // 必须提供 D1 上下文：外部目标配置读取要求 D1 与 R2 双源都成功才写缓存，
  // 缺上下文时 D1 读取恒失败 → 不写缓存 → 每次调用都会多一次 R2 配置读，
  // 这里的「重复同步 0 次 R2 读取」断言就会被配置读污染。
  const first = await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket })
  );
  assert.deepEqual(first, { added: 1, updated: 0, deleted: 0, r2Puts: 1, threadUpserts: 1 });
  assert.equal(d1.writes.filter(w => /comment_versions/i.test(w.sql)).length, 0);

  const roots = await commentsModule.listRootComments(d1, CONTENT_PK, { limit: 20, offset: 0 });
  assert.equal(roots.length, 1);
  assert.equal(roots[0].child_count, 2);
  assert.equal(roots[0].preview_replies.length, 2);

  d1.writes.length = 0;
  r2Gets = 0;
  r2Puts = 0;

  const second = await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket })
  );
  assert.deepEqual(second, { added: 0, updated: 0, deleted: 0, r2Puts: 0, threadUpserts: 0 });
  assert.equal(d1.writes.length, 0, "重复同步不得产生任何 D1 写入");
  assert.equal(r2Gets, 0, "重复同步不得产生任何 R2 读取");
  assert.equal(r2Puts, 0, "重复同步不得产生任何 R2 写入");
});

test("R2 旧楼中楼读取失败时绝不 PUT 覆盖，恢复后正确合并旧数据与新数据", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const key = "childcomments/r1.json";
  const storedChildren = [
    { id: "old1", parentId: "r1", author: "Old", content: "old reply", likes: 5, isAuthor: false }
  ];
  const originalPayload = JSON.stringify({ children: storedChildren, complete: false, updatedAt: NOW_ISO });

  const r2Store = new Map([[key, originalPayload]]);
  let failGet = true;
  let r2Puts = 0;
  const bucket = {
    async get(k) {
      if (failGet) throw new Error("r2 read boom");
      const val = r2Store.get(k);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(k, value) {
      r2Puts++;
      r2Store.set(k, String(value));
    }
  };

  const payload = {
    contentPk: CONTENT_PK,
    partial: true,
    roots: [{
      id: "r1",
      author: "RootUser",
      authorAvatar: "",
      content: "root body",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 2,
      isChildrenComplete: false,
      children: [{ id: "ch1", parentId: "r1", author: "A", content: "reply 1", likes: 3, isAuthor: false }]
    }]
  };

  const first = await quietly(() => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
  assert.equal(first.r2Puts, 0, "读取失败时不得写 R2");
  assert.equal(r2Puts, 0, "读取失败时绝不能 PUT 覆盖既有楼中楼");
  assert.equal(r2Store.get(key), originalPayload, "R2 原对象必须保持原样");

  // 线程被标记为不完整，确保下一轮不会误命中快路径
  const thread = sqlite.prepare(`SELECT is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(thread.is_complete, 0);
  assert.equal(thread.incoming_hash, "");

  // R2 恢复可读：同输入重试应合并旧对象 + 新子评论，而不是丢掉旧数据
  failGet = false;
  r2Puts = 0;
  const second = await quietly(() => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
  assert.equal(second.r2Puts, 1);
  assert.equal(r2Puts, 1);

  const stored = JSON.parse(r2Store.get(key));
  assert.deepEqual(stored.children.map(child => child.id), ["old1", "ch1"]);
  assert.equal(stored.children.find(child => child.id === "old1").content, "old reply");
  assert.equal(stored.children.find(child => child.id === "ch1").content, "reply 1");
});

test("全量评论清零：roots 为空时 contents.comment_count 归零并删除残余线程索引与 R2 子评论", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  sqlite.prepare(`UPDATE contents SET comment_count = 3 WHERE pk = ?`).run(CONTENT_PK);

  const r2Store = new Map();
  let r2Deletes = 0;
  const bucket = {
    async get(key) {
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, value) {
      r2Store.set(key, String(value));
    },
    async delete(key) {
      r2Deletes++;
      r2Store.delete(key);
    }
  };

  // 先写入一条带楼中楼的根评论，建立 comment_threads 索引与预览
  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot({
    contentPk: CONTENT_PK,
    partial: false,
    allRootIds: ["r1"],
    roots: [{
      id: "r1",
      author: "RootUser",
      authorAvatar: "",
      content: "root body",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 1,
      isChildrenComplete: true,
      children: [{ id: "ch1", parentId: "r1", author: "A", content: "reply", likes: 1, isAuthor: false }]
    }]
  }, { DB: d1, BUCKET: bucket }));

  const threadBefore = sqlite.prepare(`SELECT child_count FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(threadBefore.child_count, 1);

  // 原站评论被整体删光：非 partial 且本次 0 条根评论
  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot({
    contentPk: CONTENT_PK,
    partial: false,
    allRootIds: [],
    roots: []
  }, { DB: d1, BUCKET: bucket }));

  assert.equal(
    sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count,
    0,
    "全量对账后 contents.comment_count 必须归零以驱动爬虫增量检测"
  );
  assert.ok(
    sqlite.prepare(`SELECT archived_comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).archived_comment_count >= 1,
    "全量清零后 contents.archived_comment_count 必须保留已归档总数"
  );
  // 评论防删归档：全量清零只将根评论标为 is_deleted = 1，绝不删除 comment_threads 索引或 R2 楼中楼对象。
  assert.ok(
    sqlite.prepare(`SELECT * FROM comment_threads WHERE root_id = 'r1'`).get(),
    "全量清零后 comment_threads 线程索引必须保留"
  );
  assert.equal(r2Deletes, 0, "全量清零不得删除旧 R2 子评论对象");
  assert.equal(r2Store.has("childcomments/r1.json"), true, "旧 R2 子评论对象必须保留");
  assert.equal(sqlite.prepare(`SELECT is_deleted FROM comments WHERE id = 'r1'`).get().is_deleted, 1);
  const archivedRoots = await runWithDb(d1, () => commentsModule.listRootComments(d1, CONTENT_PK, {}, bucket));
  assert.equal(archivedRoots.length, 1);
  assert.equal(archivedRoots[0].id, "r1");
  assert.equal(archivedRoots[0].is_deleted, 1);
});

test("单根楼中楼删光：R2 与 comment_threads 同步清空，不再显示旧预览", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const key = "childcomments/r1.json";
  const r2Store = new Map();
  const bucket = {
    async get(k) {
      const val = r2Store.get(k);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(k, value) {
      r2Store.set(k, String(value));
    }
  };

  const rootPayload = (children, childCount, isChildrenComplete) => ({
    contentPk: CONTENT_PK,
    partial: false,
    allRootIds: ["r1"],
    roots: [{
      id: "r1",
      author: "RootUser",
      authorAvatar: "",
      content: "root body",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount,
      isChildrenComplete,
      children
    }]
  });

  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload([{ id: "ch1", parentId: "r1", author: "A", content: "reply", likes: 1, isAuthor: false }], 1, true),
    { DB: d1, BUCKET: bucket }
  ));
  assert.equal(JSON.parse(r2Store.get(key)).children.length, 1);

  // 原站楼中楼被删光：抓全 + childCount = 0 -> 防删归档保留旧回复并打上 isDeleted: true 标记
  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload([], 0, true),
    { DB: d1, BUCKET: bucket }
  ));

  const stored = JSON.parse(r2Store.get(key));
  assert.equal(stored.children.length, 1);
  assert.equal(stored.children[0].id, "ch1");
  assert.equal(stored.children[0].isDeleted, true);
  assert.equal(stored.complete, true);
  const thread = sqlite.prepare(`SELECT child_count, is_complete, preview_json FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(thread.is_complete, 1);
  const preview = JSON.parse(thread.preview_json);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].id, "ch1");
  assert.equal(preview[0].isDeleted, true);
});

test("complete-empty：旧扁平 D1 子评论 + 无线程索引时防删归档迁移至 R2 并标记已删除", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  insertLegacyChild(sqlite, { id: "legacy-child", content: "legacy reply" });
  const { bucket, store, stats } = makeTrackedBucket();

  const result = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload({ children: [], childCount: 0, isChildrenComplete: true }),
    { DB: d1, BUCKET: bucket }
  ));

  assert.equal(result.r2Puts, 1, "旧 D1 子评论必须防删归档到 R2 并建立完整快照");
  assert.equal(stats.puts, 1);
  const stored = JSON.parse(store.get("childcomments/r1.json"));
  assert.equal(stored.complete, true);
  assert.equal(stored.children.length, 1);
  assert.equal(stored.children[0].id, "legacy-child");
  assert.equal(stored.children[0].isDeleted, true);

  const thread = sqlite.prepare(`SELECT child_count, is_complete, preview_json FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(thread.is_complete, 1);

  const children = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r1", d1));
  assert.equal(children.length, 1);
  assert.equal(children[0].id, "legacy-child");
  assert.equal(children[0].isDeleted, true);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM comments WHERE id = 'legacy-child'`).get().n,
    1,
    "防删归档不得删除 D1 旧子评论行"
  );
});

test("complete-empty：R2 有旧子评论但线程计数被人为置 0 时仍清除旧对象与索引", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const { bucket, store, stats } = makeTrackedBucket();

  // 先正常同步一条子评论，再把线程计数人为改成 0（模拟旧迁移/人工修复留下的不一致）
  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload({ children: [childComment("ch1")], childCount: 1, isChildrenComplete: true }),
    { DB: d1, BUCKET: bucket }
  ));
  sqlite.prepare(`UPDATE comment_threads SET child_count = 0 WHERE root_id = 'r1'`).run();
  const putsBefore = stats.puts;

  const result = await quietly(() => runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload({ children: [], childCount: 0, isChildrenComplete: true }),
    { DB: d1, BUCKET: bucket }
  )));

  assert.equal(result.r2Puts, 1, "不能因为 child_count 已经是 0 就跳过防删归档标记");
  assert.equal(stats.puts, putsBefore + 1);
  const stored = JSON.parse(store.get("childcomments/r1.json"));
  assert.equal(stored.children.length, 1);
  assert.equal(stored.children[0].id, "ch1");
  assert.equal(stored.children[0].isDeleted, true);
  assert.equal(stored.complete, true);
  const thread = sqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(thread.is_complete, 1);
});

test("complete-empty：第二遍同输入命中快路径，0 次 R2 PUT / 0 条线程写入", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const { bucket, stats } = makeTrackedBucket();

  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload({ children: [], childCount: 0, isChildrenComplete: true }),
    { DB: d1, BUCKET: bucket }
  ));

  const statsAfterFirst = { ...stats };
  d1.writes.length = 0;
  const second = await quietly(() => runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload({ children: [], childCount: 0, isChildrenComplete: true }),
    { DB: d1, BUCKET: bucket }
  )));

  assert.equal(second.r2Puts, 0, "重复 complete-empty 不得再次 PUT R2");
  assert.equal(second.threadUpserts, 0, "重复 complete-empty 不得写 comment_threads");
  assert.equal(stats.puts, statsAfterFirst.puts);
  assert.equal(stats.gets, statsAfterFirst.gets, "快路径不得读取 R2");
  assert.equal(d1.writes.length, 0, "快路径不得产生任何 D1 写入");
});

test("partial 合并：R2 missing 时把旧扁平 D1 子评论与新子评论合并，且保持 incomplete 计数语义", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  insertLegacyChild(sqlite, { id: "legacy-child", content: "legacy reply", likes: 7 });
  const { bucket, store } = makeTrackedBucket();

  const payload = rootPayload({
    children: [childComment("new-child", "new reply")],
    childCount: 1,
    isChildrenComplete: false,
    partial: true,
    allRootIds: undefined
  });
  const first = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
  assert.equal(first.r2Puts, 1);

  const stored = JSON.parse(store.get("childcomments/r1.json"));
  assert.deepEqual(stored.children.map(child => child.id), ["legacy-child", "new-child"]);
  assert.equal(stored.complete, false, "partial 结果必须保持 incomplete");
  const rootRow = sqlite.prepare(`SELECT child_count FROM comments WHERE id = 'r1'`).get();
  assert.equal(rootRow.child_count, 1, "comments.child_count 保持只表示现网回复数 1");
  const thread = sqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(thread.child_count, 2, "comment_threads.child_count 纳入合并后的归档子评论数 2");
  assert.equal(thread.is_complete, 0);

  const children = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r1", d1));
  assert.deepEqual(children.map(child => child.id).sort(), ["legacy-child", "new-child"]);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM comments WHERE id = 'legacy-child'`).get().n,
    1,
    "合并不得删除 D1 旧子评论"
  );

  // 同输入重复 partial 按设计可直接命中快路径跳过写入
  const second = await quietly(() => runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket })));
  assert.equal(second.r2Puts, 0);
  assert.equal(second.threadUpserts, 0);
});

test("partial 合并：R2 读取失败时即使 D1 有旧子评论也绝不 PUT 覆盖", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  insertLegacyChild(sqlite, { id: "legacy-child", content: "legacy reply" });
  const key = "childcomments/r1.json";
  const original = JSON.stringify({ children: [childComment("r2-old")], complete: false });
  const r2Store = new Map([[key, original]]);
  let r2Puts = 0;
  const bucket = {
    async get() {
      throw new Error("r2 read boom");
    },
    async put(k, value) {
      r2Puts++;
      r2Store.set(k, String(value));
    }
  };

  const result = await quietly(() => runWithDb(d1, () => commentsModule.replaceCommentsByRoot(
    rootPayload({
      children: [childComment("new-child")],
      childCount: 1,
      isChildrenComplete: false,
      partial: true,
      allRootIds: undefined
    }),
    { DB: d1, BUCKET: bucket }
  )));

  assert.equal(result.r2Puts, 0, "R2 读失败时不得写 R2");
  assert.equal(r2Puts, 0, "不得用 D1 旧数据 + 新数据覆盖不可读的 R2 对象");
  assert.equal(r2Store.get(key), original, "R2 原对象必须保持原样");
  const thread = sqlite.prepare(`SELECT is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r1'`).get();
  assert.equal(thread.is_complete, 0);
  assert.equal(thread.incoming_hash, "", "失败后必须清空 incoming_hash 以便下轮重试");
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM comments WHERE id = 'legacy-child'`).get().n,
    1
  );
});

test("R2 楼中楼 complete=true 且 children 为空时返回 []，不回退 D1 历史子评论", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  sqlite.prepare(`
    INSERT INTO comments (
      id, content_pk, parent_comment_id, author_name, content_md, img_url,
      time_text, location, likes, comment_hash, first_seen_at, last_seen_at, is_deleted
    ) VALUES ('legacy-child', ?, 'r1', 'Old', 'legacy reply', '', '', '', 1, 'h', ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

  workerModules.auth.invalidateExternalTargetsCache();
  const bucket = {
    async get(key) {
      if (key !== "childcomments/r1.json") return null;
      return { async text() { return JSON.stringify({ children: [], complete: true }); } };
    }
  };

  const children = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r1", d1));
  assert.deepEqual(children, [], "complete 快照为空时必须以 R2 为准，不得回退 D1 旧子评论");
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM comments WHERE id = 'legacy-child'`).get().n,
    1,
    "读取路径不得删除任何 D1 历史子评论"
  );
});

test("R2 楼中楼读取失败时 getChildComments 仍回退 D1 历史子评论", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  sqlite.prepare(`
    INSERT INTO comments (
      id, content_pk, parent_comment_id, author_name, content_md, img_url,
      time_text, location, likes, comment_hash, first_seen_at, last_seen_at, is_deleted
    ) VALUES ('legacy-child', ?, 'r1', 'Old', 'legacy reply', '', '', '', 1, 'h', ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

  workerModules.auth.invalidateExternalTargetsCache();
  const bucket = {
    async get() {
      throw new Error("r2 read boom");
    }
  };

  const children = await quietly(() =>
    runWithDb(d1, () => commentsModule.getChildComments(bucket, "r1", d1))
  );
  assert.deepEqual(children.map(child => child.id), ["legacy-child"]);
  assert.equal(children[0].content, "legacy reply");
});

test("完整载荷的评论数 0 如实落库，弱载荷（无正文）仍保护旧值", async () => {
  const { sqlite, d1 } = createMemoryDb();

  await runWithDb(d1, () => contentsModule.upsertContent(contentInput({ commentCount: 3 })));
  assert.equal(sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 3);

  // 弱数据源（无正文）的 0 视为未提供，保留旧值
  await runWithDb(d1, () => contentsModule.upsertContent(
    contentInput({ commentCount: 0, contentMd: "", contentHtml: "" })
  ));
  assert.equal(sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 3);

  // 完整载荷（带正文）的 0 是真实观测：必须落库，否则原站删光后计数永远停在 3
  const result = await runWithDb(d1, () => contentsModule.upsertContent(contentInput({ commentCount: 0 })));
  assert.equal(result.changed, false);
  assert.equal(sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 0);
});

function contentInput(overrides = {}) {
  return {
    sourceType: "answer",
    sourceId: "1",
    title: "T",
    sourceUrl: "https://www.zhihu.com/answer/1",
    author: { name: "Ann", urlToken: "ann", avatarUrl: "", headline: "" },
    question: { id: "456", title: "Q" },
    contentHtml: "",
    contentMd: "body text",
    excerpt: "",
    voteupCount: 5,
    commentCount: 0,
    favoriteCount: 3,
    visitCount: 7,
    isCollapsed: true,
    isLabeled: true,
    labelInfo: "",
    createdTime: NOW_ISO,
    updatedTime: NOW_ISO,
    ...overrides
  };
}

test("弱数据源未传 isCollapsed/isLabeled 时保留原值，不产生伪变更版本与事件", async () => {
  const { sqlite, d1 } = createMemoryDb();

  await runWithDb(d1, () => contentsModule.upsertContent(contentInput()));
  const inserted = sqlite.prepare(`SELECT is_collapsed, is_labeled FROM contents WHERE pk = ?`).get(CONTENT_PK);
  assert.equal(inserted.is_collapsed, 1);
  assert.equal(inserted.is_labeled, 1);
  const versionsBefore = sqlite.prepare(`SELECT COUNT(*) AS n FROM content_versions WHERE content_pk = ?`).get(CONTENT_PK).n;

  d1.writes.length = 0;

  const result = await runWithDb(d1, () =>
    contentsModule.upsertContent(contentInput({ isCollapsed: undefined, isLabeled: undefined }))
  );

  assert.equal(result.changed, false);
  const updated = sqlite.prepare(`SELECT is_collapsed, is_labeled FROM contents WHERE pk = ?`).get(CONTENT_PK);
  assert.equal(updated.is_collapsed, 1, "未传 isCollapsed 不得把既有折叠状态冲成 0");
  assert.equal(updated.is_labeled, 1, "未传 isLabeled 不得把既有黄标状态冲成 0");
  assert.equal(
    d1.writes.filter(write => /^UPDATE contents/i.test(write.sql)).length,
    0,
    `未传字段不应产生伪 bodyChanges UPDATE：${d1.writes.map(w => w.sql).join(" | ")}`
  );
  assert.equal(d1.writes.filter(write => /INSERT INTO change_events/i.test(write.sql)).length, 0);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM content_versions WHERE content_pk = ?`).get(CONTENT_PK).n,
    versionsBefore,
    "未传字段不应追加快照版本"
  );
});

test("新建正文：contents、版本快照与 content.created 事件在同一个 batch 原子提交", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const result = await runWithDb(d1, () => contentsModule.upsertContent(contentInput()));

  assert.equal(result.created, true);
  assert.equal(d1.batches.length, 1, `新建正文必须只提交 1 个 batch，实际 ${d1.batches.length} 个`);
  const sqls = d1.batches[0].map(item => item.sql);
  assert.equal(sqls.length, 3, `期望 3 条语句同批，实际：${sqls.join(" | ")}`);
  assert.match(sqls[0], /^INSERT INTO contents/i);
  assert.match(sqls[1], /^INSERT INTO content_versions/i);
  assert.match(sqls[2], /^INSERT INTO change_events/i);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM content_versions WHERE content_pk = ?`).get(CONTENT_PK).n,
    1
  );
  assert.equal(
    sqlite.prepare(`SELECT event_type FROM change_events`).get().event_type,
    "content.created"
  );
});

test("无正文新建：只提交 contents + content.created 两条语句，仍为单 batch", async () => {
  const { sqlite, d1 } = createMemoryDb();
  await runWithDb(d1, () =>
    contentsModule.upsertContent(contentInput({ contentHtml: "", contentMd: "" }))
  );

  assert.equal(d1.batches.length, 1);
  assert.equal(d1.batches[0].length, 2, `期望 2 条语句同批，实际：${d1.batches[0].map(s => s.sql).join(" | ")}`);
  assert.match(d1.batches[0][0].sql, /^INSERT INTO contents/i);
  assert.match(d1.batches[0][1].sql, /^INSERT INTO change_events/i);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM content_versions WHERE content_pk = ?`).get(CONTENT_PK).n,
    0
  );
});

test("正文更新：content.updated 事件与正文、版本快照同批提交，无 batch 外事件写入", async () => {
  const { sqlite, d1 } = createMemoryDb();
  await runWithDb(d1, () => contentsModule.upsertContent(contentInput()));
  d1.writes.length = 0;
  d1.batches.length = 0;

  const result = await runWithDb(d1, () =>
    contentsModule.upsertContent(contentInput({ contentMd: "body changed", voteupCount: 6 }))
  );

  assert.equal(result.changed, true);
  assert.equal(d1.batches.length, 1, "更新必须只提交 1 个 batch");
  const sqls = d1.batches[0].map(item => item.sql);
  assert.equal(sqls.length, 3, `期望 UPDATE + 版本 + 事件同批，实际：${sqls.join(" | ")}`);
  assert.match(sqls[0], /^UPDATE contents/i);
  assert.match(sqls[1], /^INSERT INTO content_versions/i);
  assert.match(sqls[2], /^INSERT INTO change_events/i);
  assert.equal(d1.writes.length, 3, "所有写入都必须来自批次，不得在 batch 外单独 emitChange");
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM change_events WHERE event_type = 'content.updated'`).get().n,
    1
  );
});

test("HttpUrl：拒绝路径段恰为 undefined/null 的占位 URL，nullable 等普通单词照常通过", () => {
  const { schemas } = workerModules;
  const base = { sourceType: "answer", sourceId: "1" };

  assert.doesNotThrow(() => schemas.IngestContentSchema.parse({
    ...base,
    sourceUrl: "https://www.zhihu.com/question/123/answer/456"
  }));
  assert.doesNotThrow(() => schemas.IngestContentSchema.parse({
    ...base,
    sourceUrl: "https://www.zhihu.com/answer/nullable"
  }));
  assert.throws(() => schemas.IngestContentSchema.parse({
    ...base,
    sourceUrl: "https://www.zhihu.com/question/undefined/answer/1"
  }), "路径段 undefined 必须拒绝");
  assert.throws(() => schemas.IngestContentSchema.parse({
    ...base,
    sourceUrl: "https://www.zhihu.com/question/null/answer/1"
  }), "路径段 null 必须拒绝");
});

test("更新载荷带 undefined/null 占位 URL 时保留库里已有的正确 source_url", async () => {
  const { sqlite, d1 } = createMemoryDb();
  await runWithDb(d1, () => contentsModule.upsertContent(contentInput()));
  const original = sqlite.prepare(`SELECT source_url FROM contents WHERE pk = ?`).get(CONTENT_PK).source_url;
  assert.equal(original, "https://www.zhihu.com/answer/1");

  await runWithDb(d1, () => contentsModule.upsertContent(contentInput({
    sourceUrl: "https://www.zhihu.com/question/undefined/answer/1",
    voteupCount: 6
  })));
  assert.equal(
    sqlite.prepare(`SELECT source_url FROM contents WHERE pk = ?`).get(CONTENT_PK).source_url,
    original,
    "undefined 占位 URL 不得覆盖已有正确 URL"
  );

  await runWithDb(d1, () => contentsModule.upsertContent(contentInput({
    sourceUrl: "https://www.zhihu.com/question/null/answer/1",
    voteupCount: 7
  })));
  assert.equal(
    sqlite.prepare(`SELECT source_url FROM contents WHERE pk = ?`).get(CONTENT_PK).source_url,
    original,
    "null 占位 URL 不得覆盖已有正确 URL"
  );
});

function seedImageTask(sqlite, { imageUrl, objectKey, status, attempts, updatedAt }) {
  const info = sqlite.prepare(`
    INSERT INTO image_tasks (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(CONTENT_PK, imageUrl, objectKey, status, attempts, updatedAt, updatedAt);
  return Number(info.lastInsertRowid);
}

const HOUR_MS = 60 * 60 * 1000;

test("图片任务：failed 冷却 6 小时后才重排，attempts 归零并刷新签名 URL，其他状态不动", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const old = new Date(Date.now() - 7 * HOUR_MS).toISOString();
  const recent = new Date(Date.now() - 1 * HOUR_MS).toISOString();
  const keys = {
    old: `images/${"a".repeat(64)}.jpg`,
    recent: `images/${"b".repeat(64)}.jpg`,
    done: `images/${"c".repeat(64)}.jpg`,
    pending: `images/${"d".repeat(64)}.jpg`,
    processing: `images/${"e".repeat(64)}.jpg`
  };
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/old.jpg?sign=1", objectKey: keys.old, status: "failed", attempts: 3, updatedAt: old });
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/recent.jpg?sign=1", objectKey: keys.recent, status: "failed", attempts: 3, updatedAt: recent });
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/done.jpg?sign=1", objectKey: keys.done, status: "done", attempts: 1, updatedAt: old });
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/pending.jpg?sign=1", objectKey: keys.pending, status: "pending", attempts: 0, updatedAt: old });
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/proc.jpg?sign=1", objectKey: keys.processing, status: "processing", attempts: 1, updatedAt: recent });

  const tasks = Object.entries(keys).map(([name, objectKey]) => ({
    objectKey,
    imageUrl: `https://picx.zhimg.com/${name}.jpg?sign=2`
  }));
  const queued = await runWithDb(d1, () => imageTasksModule.enqueueImageTasks(CONTENT_PK, tasks));
  assert.equal(queued, 1, "仅 1 条过冷却期的 failed 行实际重排（冷却期内与 done/pending/processing 均不计入）");

  const getRow = objectKey =>
    sqlite.prepare(`SELECT status, attempts, image_url FROM image_tasks WHERE object_key = ?`).get(objectKey);

  const oldRow = getRow(keys.old);
  assert.equal(oldRow.status, "pending", "冷却期满的 failed 行必须重排");
  assert.equal(oldRow.attempts, 0, "重排必须重置 attempts");
  assert.equal(oldRow.image_url, "https://picx.zhimg.com/old.jpg?sign=2", "重排必须刷新为本次签名 URL");

  const recentRow = getRow(keys.recent);
  assert.equal(recentRow.status, "failed", "冷却期内的 failed 行不得重排");
  assert.equal(recentRow.attempts, 3);
  assert.equal(recentRow.image_url, "https://picx.zhimg.com/recent.jpg?sign=1");

  assert.deepEqual(
    { status: getRow(keys.done).status, attempts: getRow(keys.done).attempts, image_url: getRow(keys.done).image_url },
    { status: "done", attempts: 1, image_url: "https://picx.zhimg.com/done.jpg?sign=1" }
  );
  assert.deepEqual(
    { status: getRow(keys.pending).status, attempts: getRow(keys.pending).attempts, image_url: getRow(keys.pending).image_url },
    { status: "pending", attempts: 0, image_url: "https://picx.zhimg.com/pending.jpg?sign=1" }
  );
  assert.deepEqual(
    { status: getRow(keys.processing).status, attempts: getRow(keys.processing).attempts, image_url: getRow(keys.processing).image_url },
    { status: "processing", attempts: 1, image_url: "https://picx.zhimg.com/proc.jpg?sign=1" }
  );
});

test("图片任务重排按数据库当前 status='failed' 做 CAS，过期预读不会复活 done 行", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const key = `images/${"f".repeat(64)}.jpg`;
  const old = new Date(Date.now() - 7 * HOUR_MS).toISOString();
  const storedUrl = "https://picx.zhimg.com/done.jpg?sign=old";
  seedImageTask(sqlite, { imageUrl: storedUrl, objectKey: key, status: "done", attempts: 1, updatedAt: old });

  // 模拟「SELECT 之后、UPDATE 之前」该行被其他消费者改成 done：预读结果仍声称 failed
  const staleD1 = {
    prepare(sql) {
      if (/^SELECT object_key, status, attempts, updated_at FROM image_tasks/i.test(sql.trim())) {
        const stale = {
          bind: () => stale,
          all: async () => ({ results: [{ object_key: key, status: "failed", attempts: 3, updated_at: old }] })
        };
        return stale;
      }
      return d1.prepare(sql);
    },
    batch: statements => d1.batch(statements)
  };

  const queued = await runWithDb(staleD1, () => imageTasksModule.enqueueImageTasks(
    CONTENT_PK,
    [{ objectKey: key, imageUrl: "https://picx.zhimg.com/done.jpg?sign=new" }]
  ));
  assert.equal(queued, 0, "CAS 拦截后未实际重排任何行，返回值必须为 0");

  const row = sqlite.prepare(
    `SELECT status, attempts, image_url FROM image_tasks WHERE object_key = ?`
  ).get(key);
  assert.equal(row.status, "done", "CAS 必须挡住已经变成 done 的行");
  assert.equal(row.attempts, 1);
  assert.equal(row.image_url, storedUrl);
  assert.ok(
    d1.batches.some(batch => batch.some(statement =>
      /AND status = 'failed' AND updated_at </i.test(statement.sql)
    )),
    "重排队 SQL 必须带 status='failed' 与冷却阈值的 CAS 条件"
  );
});

test("图片任务领取：候选条件 UPDATE 合并为单个 batch，按各自 meta.changes 只取成功者", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const stale = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const fresh = new Date().toISOString();
  const imageUrl = "https://not-zhihu.example/image.jpg";
  const ids = [
    seedImageTask(sqlite, { imageUrl, objectKey: `images/${"1".repeat(64)}.jpg`, status: "pending", attempts: 0, updatedAt: stale }),
    seedImageTask(sqlite, { imageUrl, objectKey: `images/${"2".repeat(64)}.jpg`, status: "pending", attempts: 0, updatedAt: stale }),
    seedImageTask(sqlite, { imageUrl, objectKey: `images/${"3".repeat(64)}.jpg`, status: "processing", attempts: 1, updatedAt: stale }),
    seedImageTask(sqlite, { imageUrl, objectKey: `images/${"4".repeat(64)}.jpg`, status: "processing", attempts: 1, updatedAt: fresh })
  ];

  let batchCalls = 0;
  const batchSizes = [];
  const countingD1 = {
    prepare: sql => d1.prepare(sql),
    batch: statements => {
      batchCalls++;
      batchSizes.push(statements.length);
      if (batchCalls === 1) {
        // 模拟并发消费者在 batch 提交前抢先领走第 2 条候选
        sqlite.prepare(`
          UPDATE image_tasks
          SET status = 'processing', attempts = attempts + 1, updated_at = ?
          WHERE id = ?
        `).run(new Date(Date.now() - 5 * 60 * 1000).toISOString(), ids[1]);
      }
      return d1.batch(statements);
    }
  };

  const bucket = {
    async get() { return null; },
    async head() { return null; },
    async put() {},
    async delete() {}
  };

  const result = await runWithDb(countingD1, () =>
    imageTasksModule.processImageBatch(bucket, 10)
  );

  assert.equal(batchCalls, 2, "领取与状态落库各发 1 个 D1 batch（共 2 个）");
  assert.equal(batchSizes[0], 3, "候选只能包含 2 条 pending + 1 条超时 processing");
  assert.equal(batchSizes[1], 2, "已领取任务的最终状态更新必须合并为单个 batch");
  assert.equal(result.claimed, 2, "被并发抢走的任务必须按各自 meta.changes 剔除");
});

test("评论事件即使调用方传入完整评论对象也只保留引用字段", async () => {
  const { sqlite, d1 } = createMemoryDb();
  await runWithDb(d1, async () => {
    const statement = changesModule.buildChangeStatement({
      eventType: "comment.updated",
      entityType: "comment",
      entityPk: "c9",
      contentPk: CONTENT_PK,
      summary: "s",
      payload: makeComment({ id: "c9", content: "SECRET COMMENT BODY" })
    });
    await dbModule.db.batch([statement]);
  });

  const row = sqlite.prepare(`SELECT payload_json FROM change_events`).get();
  assert.deepEqual(JSON.parse(row.payload_json), { commentId: "c9", contentPk: CONTENT_PK });
  assert.equal(row.payload_json.includes("SECRET COMMENT BODY"), false);
});

// ---------- 收藏夹快照 ----------

function seedCollection(sqlite, items, snapshotCount) {
  sqlite.prepare(`
    INSERT INTO collections (id, title, owner_token, first_seen_at, last_seen_at, updated_time)
    VALUES ('col1', 'Fav', 'owner', ?, ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO);

  const insertItem = sqlite.prepare(`
    INSERT INTO collection_items (
      collection_id, content_pk, source_type, source_id, title, author_name, source_url,
      first_seen_at, last_seen_at, is_removed
    ) VALUES ('col1', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const item of items) {
    insertItem.run(
      `${item.sourceType}:${item.sourceId}`,
      item.sourceType,
      item.sourceId,
      item.title,
      item.authorName,
      item.sourceUrl,
      NOW_ISO,
      NOW_ISO,
      item.isRemoved ?? 0
    );
  }

  if (snapshotCount !== undefined) {
    sqlite.prepare(`
      INSERT INTO collection_snapshots (collection_id, snapshot_at, item_count, added_count, removed_count)
      VALUES ('col1', ?, ?, 0, 0)
    `).run(NOW_ISO, snapshotCount);
  }
}

function collectionInput(items, { incremental = false, title = "Fav", updatedTime = NOW_ISO } = {}) {
  return {
    collection: { id: "col1", title, ownerToken: "owner", updatedTime },
    incremental,
    items
  };
}

const itemA = {
  sourceType: "answer",
  sourceId: "a",
  title: "A",
  authorName: "Ann",
  sourceUrl: "https://example.com/a"
};
const itemB = {
  sourceType: "answer",
  sourceId: "b",
  title: "B",
  authorName: "Bob",
  sourceUrl: "https://example.com/b"
};
const itemC = {
  sourceType: "answer",
  sourceId: "c",
  title: "C",
  authorName: "Cat",
  sourceUrl: "https://example.com/c"
};

test("条目、标题、owner、updatedTime 完全重复的收藏夹快照 0 写", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, itemB], 2);

  const result = await runWithDb(d1, () => collectionsModule.upsertCollectionSnapshot(collectionInput([itemA, itemB])));

  assert.deepEqual(result, { added: 0, removed: 0, count: 2, unchanged: true });
  assert.equal(d1.writes.length, 0, `不应产生 collections UPDATE 或 snapshot INSERT：${d1.writes.map(w => w.sql).join(" | ")}`);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM collection_snapshots WHERE collection_id = 'col1'`).get().n, 1);
});

test("输入 updatedTime 为空时历史 updated_time 不得阻止零写入", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, itemB], 2);
  const storedUpdatedTime = sqlite.prepare(`SELECT updated_time FROM collections WHERE id = 'col1'`).get().updated_time;

  const result = await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot(collectionInput([itemA, itemB], { updatedTime: "" }))
  );

  assert.deepEqual(result, { added: 0, removed: 0, count: 2, unchanged: true });
  assert.equal(d1.writes.length, 0);
  assert.equal(
    sqlite.prepare(`SELECT updated_time FROM collections WHERE id = 'col1'`).get().updated_time,
    storedUpdatedTime
  );
});

test("存在与本次输入无关的历史已移除条目时仍可零写入", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, itemB, { ...itemC, isRemoved: 1 }], 2);

  const result = await runWithDb(d1, () => collectionsModule.upsertCollectionSnapshot(collectionInput([itemA, itemB])));

  assert.deepEqual(result, { added: 0, removed: 0, count: 2, unchanged: true });
  assert.equal(d1.writes.length, 0, `历史已移除行不应触发写入：${d1.writes.map(w => w.sql).join(" | ")}`);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM collection_snapshots WHERE collection_id = 'col1'`).get().n, 1);
});

test("全量快照遗漏有效条目时不得因存在历史已移除行而零写入", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, itemB, { ...itemC, isRemoved: 1 }], 2);

  const result = await runWithDb(d1, () => collectionsModule.upsertCollectionSnapshot(collectionInput([itemA])));

  assert.equal(result.removed, 1);
  assert.notEqual(result.unchanged, true);
  assert.ok(d1.writes.length > 0);
  assert.equal(sqlite.prepare(`SELECT is_removed FROM collection_items WHERE source_id = 'b'`).get().is_removed, 1);
  assert.equal(sqlite.prepare(`SELECT is_removed FROM collection_items WHERE source_id = 'c'`).get().is_removed, 1);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM change_events WHERE event_type = 'collection.item_removed'`).get().n,
    1
  );
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM collection_snapshots WHERE collection_id = 'col1'`).get().n, 2);
});

test("收藏夹有效条目删除时仍按全量快照对账", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, itemB], 2);

  const result = await runWithDb(d1, () => collectionsModule.upsertCollectionSnapshot(collectionInput([itemA])));

  assert.equal(result.added, 0);
  assert.equal(result.removed, 1);
  assert.equal(result.count, 1);
  assert.notEqual(result.unchanged, true);
  assert.equal(sqlite.prepare(`SELECT is_removed FROM collection_items WHERE source_id = 'b'`).get().is_removed, 1);
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM change_events WHERE event_type = 'collection.item_removed'`).get().n,
    1
  );
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM collection_snapshots WHERE collection_id = 'col1'`).get().n, 2);
});

test("incremental 分片即使条目数相同，字段变化也不能跳过修复", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, itemB], 2);

  const changedA = { ...itemA, title: "A changed" };
  const result = await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot(collectionInput([changedA, itemB], { incremental: true }))
  );

  assert.equal(result.added, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.count, 2);
  assert.equal(sqlite.prepare(`SELECT title FROM collection_items WHERE source_id = 'a'`).get().title, "A changed");
  assert.equal(sqlite.prepare(`SELECT is_removed FROM collection_items WHERE source_id = 'b'`).get().is_removed, 0);
  assert.ok(d1.writes.some(write => /^UPDATE collection_items/i.test(write.sql)));
});

test("之前移除后重新出现的条目照常复活并记事件", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, { ...itemB, isRemoved: 1 }], 2);

  const result = await runWithDb(d1, () => collectionsModule.upsertCollectionSnapshot(collectionInput([itemA, itemB])));

  assert.equal(result.removed, 0);
  assert.equal(sqlite.prepare(`SELECT is_removed FROM collection_items WHERE source_id = 'b'`).get().is_removed, 0);
  const event = sqlite.prepare(`
    SELECT summary FROM change_events WHERE event_type = 'collection.item_added' ORDER BY id DESC LIMIT 1
  `).get();
  assert.ok(event && event.summary.includes("重新加入"));
});

// ---------- 爬虫两条评论链路的图片归一化 ----------

let sentRequests = [];
const standardImage = "https://picx.zhimg.com/v2-standard.jpg";
const fallbackImage = "https://picx.zhimg.com/v2-fallback.jpg";
const commentFixtures = [
  {
    id: "9001",
    content: `<a href="${standardImage}" target="_blank">查看图片</a><p>hi</p>`,
    created_time: 1700000000,
    vote_count: 3,
    author: { member: { name: "Bob", avatar_url: "" } },
    address_text: "",
    image_url: standardImage,
    child_comment_count: 0
  },
  {
    id: "9002",
    content: "<p>text only</p>",
    created_time: 1700000001,
    vote_count: 1,
    author: { member: { name: "Eve", avatar_url: "" } },
    address_text: "",
    imageUrl: fallbackImage,
    child_comment_count: 0
  }
];
const answerFixture = {
  id: 123,
  type: "answer",
  question: { id: 456, title: "Question" },
  content: "<p>answer body</p>",
  excerpt: "excerpt",
  author: { name: "Ann", url_token: "ann", avatar_url: "", headline: "" },
  comment_count: 2,
  voteup_count: 10,
  favorite_count: 1,
  visit_count: 5,
  created_time: 1700000000,
  updated_time: 1700000000
};

function okJson(json) {
  return { ok: () => true, status: () => 200, json: async () => json, text: async () => "" };
}

globalThis.__crawlerContext = {
  addCookies: async () => {},
  addInitScript: async () => {},
  request: {
    get: async url => {
      const target = String(url);
      if (target.includes("/followees")) {
        return okJson({
          data: [{
            url_token: "ann",
            name: "Ann",
            id: "1",
            avatar_url: "",
            headline: "",
            answer_count: 1,
            articles_count: 0,
            follower_count: 0
          }],
          paging: { is_end: true }
        });
      }
      // 回答详情真实统计：members/answers 列表不返回顶层 voteup_count/visit_count，
      // crawler 会在入库前逐篇请求 /api/v4/answers/{id} 补真实赞同数与真实浏览量
      if (target.includes("/api/v4/answers/123?")) {
        return okJson({ id: 123, voteup_count: 10, visit_count: 5, comment_count: 2 });
      }
      if (target.includes("/answers?")) return okJson({ data: [answerFixture], paging: { is_end: true } });
      if (target.includes("/root_comments")) return okJson({ data: commentFixtures, paging: { is_end: true } });
      // 回答评论已改走 comment_v5：/api/v4/comment_v5/answers/{id}/root_comment?order_by=ts|score
      // 与 /root_comments 一样返回根评论夹具 + is_end，保证主链路与 syncHotCommentsForContent 输出一致
      if (target.includes("/root_comment?") || target.includes("/root_comment&")) {
        return okJson({ data: commentFixtures, paging: { is_end: true } });
      }
      if (target.includes("/child_comments")) return okJson({ data: [], paging: { is_end: true } });
      throw new Error(`unexpected crawler URL: ${target}`);
    }
  }
};
globalThis.__crawlerInput = {
  runType: "following-list",
  isFast: true,
  apiUrl: "https://worker.invalid/",
  zhihuUsername: "ann",
  cookieString: "z_c0=test"
};
globalThis.fetch = async (url, init) => {
  const pathname = new URL(String(url)).pathname;
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  sentRequests.push({ path: pathname, body });
  if (pathname === "/ingest/content") {
    return okJson({ created: true, changed: false, prevCommentCount: 0, pk: CONTENT_PK });
  }
  return okJson({ added: 0, updated: 0, deleted: 0 });
};

const actorMockUrl = toDataUrl(`
const noop = () => {};
export const Actor = {
  init: async () => {},
  getInput: async () => globalThis.__crawlerInput,
  exit: async () => {},
  fail: async message => { throw new Error(String(message)); },
  on: noop,
  off: noop
};
export const log = { error: noop, warning: noop, info: noop, debug: noop };
`);
const playwrightMockUrl = toDataUrl(`
export const chromium = {
  launch: async () => ({
    newContext: async () => globalThis.__crawlerContext,
    close: async () => {}
  })
};
`);

async function quietly(fn) {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = saved.log;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

const crawlerModule = await quietly(() => loadTs(crawlerMainPath, new Map([
  ["apify", actorMockUrl],
  ["playwright", playwrightMockUrl]
])));

test("主回答链路与 syncHotCommentsForContent 输出一致的图片归一化", async () => {
  const before = sentRequests.length;

  await quietly(() => crawlerModule.runScraper());
  await quietly(() => crawlerModule.syncHotCommentsForContent(globalThis.__crawlerContext, "answer", "123", "hot"));

  const payloads = sentRequests
    .slice(before)
    .filter(request => request.path === "/ingest/comments-by-root");
  assert.equal(payloads.length, 2, "两条链路各应提交一次按根分组评论 payload");

  const [mainPayload, hotPayload] = payloads;
  assert.deepEqual(mainPayload.body.roots, hotPayload.body.roots, "两条链路必须产出相同根评论分组对象");

  const imageComment = mainPayload.body.roots.find(comment => comment.id === "9001");
  assert.equal(imageComment.img, standardImage);
  assert.equal(imageComment.imageUrl, standardImage);
  assert.equal(imageComment.content, "<p>hi</p>");
  assert.equal(imageComment.content.includes(standardImage), false, "图片 URL 不得写进正文");

  const fallbackComment = mainPayload.body.roots.find(comment => comment.id === "9002");
  assert.equal(fallbackComment.img, fallbackImage);
  assert.equal(fallbackComment.imageUrl, fallbackImage);
  assert.equal(fallbackComment.content, "<p>text only</p>");

  const parsed = workerModules.schemas.IngestCommentsByRootSchema.parse(mainPayload.body);
  assert.equal(parsed.roots[0].imageUrl, standardImage);
  assert.equal(parsed.roots[1].imageUrl, fallbackImage);
});

// ---------- 分布式同步锁（app_settings.sync_lock CAS 租约） ----------

test("分布式同步锁：CAS 互斥、非持有者无法释放、持有者续租与释放", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const sync = await loadTs(
    path.join(workerSrc, "routes", "sync.ts"),
    new Map([["hono", honoMockUrl]])
  );

  const first = await runWithDb(d1, () => sync.acquireSyncLock("owner-a", "manual"));
  assert.equal(first.ok, true);
  assert.equal(first.ownerId, "owner-a");

  // 租约未过期：第二个任务（cron / 本地同步）抢锁必须失败并拿到当前持有者
  const blocked = await runWithDb(d1, () => sync.acquireSyncLock("owner-b", "cron"));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.holder.ownerId, "owner-a");

  // 非持有者：既不能续租也不能释放，锁必须原样保留
  assert.equal(await runWithDb(d1, () => sync.renewSyncLock("owner-b")), false);
  assert.equal(await runWithDb(d1, () => sync.releaseSyncLock("owner-b")), false);
  assert.ok(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get());

  // 持有者续租：expiresAt 按 leaseMs 重算，ownerId 不变
  const renewTime = Date.now();
  assert.equal(await runWithDb(d1, () => sync.renewSyncLock("owner-a", 5_000)), true);
  const renewed = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get().value);
  assert.equal(renewed.ownerId, "owner-a");
  assert.ok(Date.parse(renewed.expiresAt) >= renewTime);
  assert.ok(Date.parse(renewed.expiresAt) <= Date.now() + 5_000 + 1_000);

  // 默认租约（15 分钟）续租应把过期时间进一步顺延
  assert.equal(await runWithDb(d1, () => sync.renewSyncLock("owner-a")), true);
  const extended = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get().value);
  assert.ok(Date.parse(extended.expiresAt) > Date.parse(renewed.expiresAt));
  assert.ok(Date.parse(extended.expiresAt) >= Date.now() + sync.SYNC_LOCK_LEASE_MS - 5_000);

  // 模拟爬虫崩溃：租约过期后其他任务可自动抢到锁（无需人工清锁）
  sqlite.prepare(`UPDATE app_settings SET value = ? WHERE key = 'sync_lock'`).run(
    JSON.stringify({
      ownerId: "owner-a",
      source: "manual",
      acquiredAt: NOW_ISO,
      expiresAt: "2000-01-01T00:00:00.000Z"
    })
  );
  const takeover = await runWithDb(d1, () => sync.acquireSyncLock("owner-b", "local"));
  assert.equal(takeover.ok, true);
  assert.equal(takeover.ownerId, "owner-b");

  // 新持有者能释放；旧持有者的释放请求不得误删新锁
  assert.equal(await runWithDb(d1, () => sync.releaseSyncLock("owner-a")), false);
  assert.equal(await runWithDb(d1, () => sync.releaseSyncLock("owner-b")), true);
  assert.equal(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get(), undefined);

  // 不传 ownerId 时自动生成（本地脚本场景），且生成的 id 可正常续租/释放
  const auto = await runWithDb(d1, () => sync.acquireSyncLock());
  assert.equal(auto.ok, true);
  assert.match(auto.ownerId, /^sync-\d+-[a-z0-9]+$/);
  assert.equal(await runWithDb(d1, () => sync.renewSyncLock(auto.ownerId)), true);
  assert.equal(await runWithDb(d1, () => sync.releaseSyncLock(auto.ownerId)), true);

  // 旧版 Worker 在 sync_lock 里存的是裸 ISO 时间戳（不是合法 JSON）。
  // json_extract/json_set 遇到非法 JSON 会抛 "malformed JSON"，必须靠 json_valid 短路接管，
  // 否则 acquire 永远 fail-closed、renew/release 也永远删不掉这行，同步被永久锁死。
  sqlite.prepare(`DELETE FROM app_settings WHERE key = 'sync_lock'`).run();
  sqlite
    .prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`)
    .run("2026-10-28T00:00:00.000Z", "2026-10-28T00:00:00.000Z");
  const legacyTakeover = await runWithDb(d1, () => sync.acquireSyncLock("owner-legacy", "manual"));
  assert.equal(legacyTakeover.ok, true, "非 JSON 的旧版锁必须能被直接接管，而不是抛 malformed JSON 永久锁死");
  assert.equal(legacyTakeover.ownerId, "owner-legacy");
  const legacyValue = JSON.parse(
    sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get().value
  );
  assert.equal(legacyValue.ownerId, "owner-legacy", "接管后必须升级为合法 JSON 租约");
  assert.equal(
    await runWithDb(d1, () => sync.renewSyncLock("owner-other")),
    false,
    "非持有者不能续租升级后的合法 JSON 锁"
  );
  assert.equal(await runWithDb(d1, () => sync.releaseSyncLock("owner-legacy")), true);

  // 遗留的畸形锁即使没有 ownerId 也必须能被清除（否则旧行永远删不掉）
  sqlite
    .prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`)
    .run("2026-10-28T00:00:00.000Z", "2026-10-28T00:00:00.000Z");
  assert.equal(await runWithDb(d1, () => sync.releaseSyncLock("any-owner")), true);
  assert.equal(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get(), undefined);
});
// ---------- 外部存储目标（Turso / D1 / Supabase / S3 / Webhook） ----------

test("外部存储目标：保存脱敏、编辑保留 token、isolate 缓存命中 0 读放大、删除即时生效", async () => {
  const auth = await loadTs(
    path.join(workerSrc, "routes", "auth.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const { sqlite, d1 } = createMemoryDb();

  let d1Selects = 0;
  let r2Gets = 0;
  const countingD1 = {
    prepare(sql) {
      if (/^\s*SELECT\b/i.test(sql)) d1Selects++;
      return d1.prepare(sql);
    },
    batch: statements => d1.batch(statements)
  };
  const r2Store = new Map();
  const bucket = {
    async get(key) {
      r2Gets++;
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) {
      r2Store.set(key, String(value));
    }
  };
  const env = { API_SECRET: "unit-secret", BUCKET: bucket };
  const authHeaders = { authorization: "Bearer unit-secret" };
  const call = (method, path, init) =>
    runWithDb(countingD1, () => auth.authRoutes.__call(method, path, init, env));

  auth.invalidateExternalTargetsCache();

  // 1) 冷启动：D1 为空 → 回退一次 R2
  assert.deepEqual(await runWithDb(countingD1, () => auth.getExternalTargetsRaw(bucket)), []);
  assert.equal(d1Selects, 1);
  assert.equal(r2Gets, 1);

  // 2) 60 秒内存缓存命中：重复读取 0 次 D1 / 0 次 R2
  assert.deepEqual(await runWithDb(countingD1, () => auth.getExternalTargetsRaw(bucket)), []);
  assert.equal(d1Selects, 1, "缓存期内不得重复查 D1");
  assert.equal(r2Gets, 1, "缓存期内不得重复查 R2");

  // 3) 保存目标：响应必须脱敏，且缓存立即刷新（不产生新的 D1 读）
  const saveRes = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: {
      name: "备用 Turso",
      provider: "turso",
      endpointUrl: "https://demo.turso.io",
      authToken: "secret-turso-token-1234",
      syncScopes: ["contents"],
      enabled: true
    }
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.target.hasToken, true);
  assert.equal(saveRes.body.target.maskedToken, "••••••••1234");
  assert.equal(JSON.stringify(saveRes.body).includes("secret-turso-token-1234"), false, "响应不得泄漏 token 明文");
  const savedId = saveRes.body.target.id;

  const afterSave = await runWithDb(countingD1, () => auth.getExternalTargetsRaw(bucket));
  assert.equal(afterSave.length, 1);
  assert.equal(afterSave[0].authToken, "secret-turso-token-1234", "服务端内部仍需保留 token 用于转发");
  assert.equal(d1Selects, 2, "保存锁内重读 1 次 D1 后，读取应直接命中内存缓存（不再多查 D1）");

  // 4) GET 列表同样只返回脱敏字段
  const listRes = await call("GET", "/external-targets");
  assert.equal(listRes.status, 200);
  assert.equal(JSON.stringify(listRes.body).includes("secret-turso-token-1234"), false);
  assert.equal(listRes.body.targets[0].maskedToken, "••••••••1234");

  // 5) 编辑已有目标且密码框留空：必须保留原 token
  const editRes = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: {
      id: savedId,
      name: "改名 Turso",
      provider: "turso",
      endpointUrl: "https://demo.turso.io",
      syncScopes: ["contents"],
      enabled: true
    }
  });
  assert.equal(editRes.status, 200);
  const afterEdit = await runWithDb(countingD1, () => auth.getExternalTargetsRaw(bucket));
  assert.equal(afterEdit[0].name, "改名 Turso");
  assert.equal(afterEdit[0].authToken, "secret-turso-token-1234", "编辑时留空 token 不得清空旧值");
  assert.equal(JSON.stringify(editRes.body).includes("secret-turso-token-1234"), false);

  // 6) SSRF：云元数据地址即使来自本地也必须拦截
  const ssrfRes = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: {
      name: "bad",
      provider: "webhook",
      endpointUrl: "http://169.254.169.254/latest/meta-data",
      syncScopes: ["contents"]
    }
  });
  assert.equal(ssrfRes.status, 400);

  // 6b) URL 内嵌账号密码会通过 endpointUrl 原样回显给前端，必须拒绝
  const credentialRes = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: {
      name: "embedded credentials",
      provider: "turso",
      endpointUrl: "https://user:pass@demo.turso.io",
      syncScopes: ["contents"]
    }
  });
  assert.equal(credentialRes.status, 400);

  // 7) 未鉴权写请求必须 401
  const denied = await call("POST", "/external-targets/delete", { body: { id: savedId } });
  assert.equal(denied.status, 401);

  // 8) 删除：锁内失效缓存重读一次 D1 并写回最新状态，随后读取命中缓存不再查 D1
  // 上面的 401 分支会查一次写口令（app_settings SELECT），从这里重新计数
  d1Selects = 0;
  const delRes = await call("POST", "/external-targets/delete", {
    headers: authHeaders,
    body: { id: savedId }
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(delRes.body.targets, []);
  const selectsAfterDelete = d1Selects;
  assert.equal(selectsAfterDelete, 1, "delete 锁内失效缓存后应精确重读 1 次 D1");
  assert.deepEqual(await runWithDb(countingD1, () => auth.getExternalTargetsRaw(bucket)), []);
  assert.equal(d1Selects, selectsAfterDelete, "删除刷新缓存后读取应直接命中缓存，不再产生 D1 SELECT");
  assert.equal(
    JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(auth.EXTERNAL_TARGETS_KEY).value).length,
    0
  );
  assert.deepEqual(JSON.parse(r2Store.get(auth.R2_EXTERNAL_TARGETS_KEY)), []);
});

// ---------- 外部扩容库：offload 真分流 + 透明联邦回读 ----------

/** JS 值 → Turso v2 pipeline 单元格（真实 Turso 的 integer 也是字符串） */
function tursoCell(value) {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  if (typeof value === "bigint") return { type: "integer", value: String(value) };
  return { type: "text", value: String(value) };
}

test("外部数据库 offload 真扩容模式：评论写入外部库时主 D1/R2 零写入，且 listRootComments 与 getChildComments 透明从外部库读回", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  // 真实内存 SQLite 充当远程 Turso：Worker 发过去的每条 SQL 都在这里真实执行
  const remoteSqlite = new Database(":memory:");

  const targetConfig = {
    id: "ext-turso-offload",
    name: "Turso 扩容库",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-turso.example.com",
    authToken: "turso-unit-token",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };

  // 主 R2 只放外部目标配置：childcomments/* 必须保持为空（证明主 R2 没被写）
  const r2Store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([targetConfig])]]);
  let mainR2Puts = 0;
  const bucket = {
    async get(key) {
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) {
      mainR2Puts++;
      r2Store.set(key, String(value));
    },
    async head() {
      return null;
    },
    async delete(key) {
      r2Store.delete(key);
    }
  };

  const remoteCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target !== "https://ext-turso.example.com/v2/pipeline") {
      throw new Error(`unexpected fetch in offload test: ${target}`);
    }
    assert.equal(String(init.method || "").toUpperCase(), "POST");
    assert.equal(init.headers?.Authorization, "Bearer turso-unit-token");
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const request of body.requests) {
      if (request.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = request.stmt.sql;
      // 参数必须按 Turso v2 协议编码：integer 是字符串、null 是 {type:"null"}
      const args = (request.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      remoteCalls.push({ sql: sql.replace(/\s+/g, " ").trim(), args });
      const statement = remoteSqlite.prepare(sql);
      if (statement.reader) {
        const cols = statement.columns().map(column => ({ name: column.name }));
        const rows = statement.all(...args).map(row => cols.map(column => tursoCell(row[column.name])));
        results.push({
          type: "ok",
          response: {
            type: "execute",
            result: { cols, rows, affected_row_count: 0, last_insert_rowid: null }
          }
        });
      } else {
        const info = statement.run(...args);
        results.push({
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null }
          }
        });
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ results }),
      text: async () => ""
    };
  };

  try {
    const payload = {
      contentPk: CONTENT_PK,
      partial: true,
      roots: [{
        id: "r1",
        author: "RootUser",
        authorAvatar: "",
        content: "root body",
        img: "",
        time: NOW_ISO,
        location: "上海",
        likes: 10,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 2,
        isChildrenComplete: true,
        children: [
          { id: "ch1", parentId: "r1", author: "A", content: "reply 1", likes: 3, isAuthor: true },
          { id: "ch2", parentId: "r1", author: "B", beReplied: "A", content: "reply 2", likes: 1 }
        ]
      }]
    };

    const result = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket })
    );

    assert.equal(result.added, 0, "added 表示主 D1 写入行数，offload 模式必须是 0（爬虫写入预算才不会误耗）");
    assert.equal(result.updated, 0);
    assert.equal(result.deleted, 0);
    assert.equal(result.offloadedCounts.added, 1, "真正写进外部库的条数在 offloadedCounts 里");
    assert.equal(result.r2Puts, 0, "offload 模式不得写主 R2");
    assert.equal(result.threadUpserts, 0, "offload 模式的线程索引写外部库，不能计入主 D1 写预算");
    assert.equal(result.offloadedTo, "Turso 扩容库", "必须明确告知调用方数据已分流到外部库");

    // 主 D1：0 行写入（comments / comment_threads / change_events 全空）
    assert.equal(d1.writes.length, 0, `主 D1 不得有任何写入：${d1.writes.map(w => w.sql).join(" | ")}`);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM comments`).get().n, 0);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads`).get().n, 0);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM change_events`).get().n, 0);

    // 主 R2：0 次 PUT，childcomments/* 不存在
    assert.equal(mainR2Puts, 0, "offload 模式不得写主 R2");
    assert.equal(r2Store.has("childcomments/r1.json"), false);

    // 外部库：数据真的落在内存 SQLite 里
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM comments`).get().n, 1);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads`).get().n, 1);
    const blob = remoteSqlite.prepare(
      `SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r1'`
    ).get();
    assert.ok(blob, "楼中楼 JSON 必须写进外部库 child_comment_blobs");
    assert.equal(blob.complete, 1);
    assert.deepEqual(JSON.parse(blob.payload_json).children.map(child => child.id), ["ch1", "ch2"]);
    assert.ok(remoteCalls.length > 0);

    // 读接口透明回源：主 D1 / 主 R2 都空空如也，页面依然能拿到评论
    const roots = await runWithDb(d1, () =>
      commentsModule.listRootComments(d1, CONTENT_PK, { limit: 20, offset: 0 }, bucket)
    );
    assert.equal(roots.length, 1, "listRootComments 必须透明从外部库读出根评论");
    assert.equal(roots[0].id, "r1");
    assert.equal(roots[0].child_count, 2);
    assert.equal(roots[0].preview_replies.length, 2, "必须从外部库 comment_threads.preview_json 还原 2 条预览");
    assert.equal(roots[0].preview_replies[0].content, "reply 1");
    assert.equal(roots[0].preview_replies[1].content, "reply 2");

    const children = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r1", d1));
    assert.deepEqual(
      children.map(child => child.id),
      ["ch1", "ch2"],
      "getChildComments 必须透明从外部库读出完整楼中楼"
    );
    assert.equal(children[0].content, "reply 1");
    assert.equal(children[1].beReplied, "A");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------- R2 边缘缓存 ----------

test("R2 边缘缓存：命中 0 次 R2 读取，楼中楼写入/清空后 purge 立即失效，children 响应带 CDN 缓存头", async () => {
  const r2Cache = await loadTs(path.join(workerSrc, "utils", "r2-cache.ts"));

  // 内存版 caches.default：与 Workers Cache API 相同的 match/put/delete 形状
  const edgeStore = new Map();
  const cacheApi = {
    async match(url) {
      const hit = edgeStore.get(String(url));
      return hit === undefined ? undefined : new Response(hit.body);
    },
    async put(url, response) {
      edgeStore.set(String(url), {
        body: await response.text(),
        cacheControl: response.headers.get("cache-control")
      });
    },
    async delete(url) {
      edgeStore.delete(String(url));
    }
  };
  const originalCaches = globalThis.caches;
  globalThis.caches = { default: cacheApi };

  // 上一个用例可能把 external_storage_targets 缓存在 isolate 里；
  // 本用例的 bucket 没有外部目标配置，必须清掉缓存再回源，避免误打外部库
  workerModules.auth.invalidateExternalTargetsCache();
  workerModules.auth.invalidateMainCommentCountCache();
  workerModules.auth.resetRemoteSchemaCache();

  try {
    // 1) 首次读取回源 R2，并写入边缘缓存
    const htmlKey = "html/answer:edge/hash1";
    const cacheUrl = `https://r2-edge-cache.internal/${encodeURIComponent(htmlKey)}`;
    const r2Store = new Map([[htmlKey, "<p>edge cached</p>"]]);
    function makeBucket() {
      const stats = { gets: 0 };
      const bucket = {
        async get(key) {
          stats.gets++;
          const value = r2Store.get(key);
          return value === undefined ? null : { async text() { return value; } };
        },
        async put(key, value) {
          r2Store.set(key, String(value));
        },
        async delete(key) {
          r2Store.delete(key);
        }
      };
      return { bucket, stats };
    }

    const first = makeBucket();
    const text1 = await r2Cache.getR2TextWithEdgeCache(first.bucket, htmlKey, { immutable: true });
    assert.equal(text1, "<p>edge cached</p>");
    assert.equal(first.stats.gets, 1, "首次读取必须回源 R2");
    assert.equal(edgeStore.get(cacheUrl).cacheControl, "public, max-age=31536000, immutable");

    // 2) 同一 bucket 再读：进程内 Map 命中，0 次 R2
    const text2 = await r2Cache.getR2TextWithEdgeCache(first.bucket, htmlKey, { immutable: true });
    assert.equal(text2, "<p>edge cached</p>");
    assert.equal(first.stats.gets, 1, "内存缓存命中不得再读 R2");

    // 3) 换一个 bucket 实例（模拟另一个 isolate）：caches.default 命中，仍是 0 次 R2
    const second = makeBucket();
    const text3 = await r2Cache.getR2TextWithEdgeCache(second.bucket, htmlKey, { immutable: true });
    assert.equal(text3, "<p>edge cached</p>");
    assert.equal(second.stats.gets, 0, "CDN 边缘缓存命中必须 0 次 R2 Class B 调用");

    // 4) purge 后两层缓存同时失效，下一次读取重新回源
    await r2Cache.purgeR2EdgeCache(htmlKey);
    assert.equal(edgeStore.has(cacheUrl), false, "purge 必须删除 caches.default 条目");
    const text4 = await r2Cache.getR2TextWithEdgeCache(second.bucket, htmlKey, { immutable: true });
    assert.equal(text4, "<p>edge cached</p>");
    assert.equal(second.stats.gets, 1, "purge 后必须重新回源 R2");

    // 5) 可变内容按 ttlSeconds 生成 Cache-Control
    const legacyKey = "html/answer:edge";
    r2Store.set(legacyKey, "<p>legacy</p>");
    await r2Cache.getR2TextWithEdgeCache(second.bucket, legacyKey, { ttlSeconds: 3600 });
    assert.equal(
      edgeStore.get(`https://r2-edge-cache.internal/${encodeURIComponent(legacyKey)}`).cacheControl,
      "public, max-age=3600"
    );

    // 6) 楼中楼读路径命中边缘缓存；replaceCommentsByRoot 更新后自动 purge，读到新数据
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    const commentBucket = makeBucket();
    const threadKey = "childcomments/r1.json";
    const threadUrl = `https://r2-edge-cache.internal/v2/${encodeURIComponent(threadKey)}`;
    await r2Cache.purgeR2EdgeCache(threadKey);

    const payload = (children) => ({
      contentPk: CONTENT_PK,
      partial: false,
      roots: [{
        id: "r1",
        author: "RootUser",
        authorAvatar: "",
        content: "root body",
        img: "",
        time: NOW_ISO,
        location: "上海",
        likes: 10,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: children.length,
        isChildrenComplete: true,
        children
      }]
    });
    const child = (id, content) => ({ id, parentId: "r1", author: "A", content, likes: 1 });

    const firstWrite = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(payload([child("ch1", "reply 1")]), { DB: d1, BUCKET: commentBucket.bucket })
    );
    assert.equal(firstWrite.r2Puts, 1);
    assert.equal(edgeStore.has(threadUrl), false, "写入后边缘缓存必须已被 purge");

    const readBefore = commentBucket.stats.gets;
    const read1 = await runWithDb(d1, () => commentsModule.getChildComments(commentBucket.bucket, "r1", d1));
    assert.deepEqual(read1.map(item => item.id), ["ch1"]);
    assert.equal(commentBucket.stats.gets - readBefore, 1);
    const v1Hash = sqlite.prepare(`SELECT thread_hash FROM comment_threads WHERE root_id = 'r1'`).get().thread_hash;
    const threadUrlV1 = `${threadUrl}?v=${encodeURIComponent(v1Hash)}`;
    assert.equal(edgeStore.has(threadUrlV1), true, "读取后应写入带 thread_hash 版本号的边缘缓存");
    assert.equal(edgeStore.get(threadUrlV1).cacheControl, "public, max-age=31536000, immutable");

    const readAgainBefore = commentBucket.stats.gets;
    const read2 = await runWithDb(d1, () => commentsModule.getChildComments(commentBucket.bucket, "r1", d1));
    assert.deepEqual(read2.map(item => item.id), ["ch1"]);
    assert.equal(commentBucket.stats.gets - readAgainBefore, 0, "楼中楼二次展开必须命中缓存，0 次 R2 读取");

    // 更新楼中楼：R2 PUT 后 thread_hash 变更且旧 key 被 purge，读路径拿到最新数据并写入新版本键
    const secondWrite = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        payload([child("ch1", "reply 1"), child("ch2", "reply 2")]),
        { DB: d1, BUCKET: commentBucket.bucket }
      )
    );
    assert.equal(secondWrite.r2Puts, 1);
    assert.equal(edgeStore.has(threadUrl), false, "更新后边缘缓存必须被 purge");

    const read3Before = commentBucket.stats.gets;
    const read3 = await runWithDb(d1, () => commentsModule.getChildComments(commentBucket.bucket, "r1", d1));
    assert.deepEqual(read3.map(item => item.id), ["ch1", "ch2"], "purge 后必须读到最新楼中楼");
    assert.equal(commentBucket.stats.gets - read3Before, 1, "更新后必须重新回源 R2，而不是返回旧缓存");
    const v2Hash = sqlite.prepare(`SELECT thread_hash FROM comment_threads WHERE root_id = 'r1'`).get().thread_hash;
    assert.notEqual(v2Hash, v1Hash);
    assert.equal(edgeStore.has(`${threadUrl}?v=${encodeURIComponent(v2Hash)}`), true);

    // 7) 全量清零时防删归档保留 R2 楼中楼对象，读路径仍可查看已归档回复
    const emptyWrite = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        { contentPk: CONTENT_PK, partial: false, roots: [], allRootIds: [] },
        { DB: d1, BUCKET: commentBucket.bucket }
      )
    );
    assert.equal(emptyWrite.r2Puts, 0);
    const readAfterClear = await runWithDb(d1, () =>
      commentsModule.getChildComments(commentBucket.bucket, "r1", d1)
    );
    assert.deepEqual(readAfterClear.map(item => item.id), ["ch1", "ch2"], "防删归档模式下全量清零仍保留已归档楼中楼");

    // 8) GET /api/contents/:pk 正文走边缘缓存；children 路由带短时 CDN 缓存头
    const contentsRoutePath = path.join(workerSrc, "routes", "contents.ts");
    const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
    const contentsRoutes = await loadTs(
      contentsRoutePath,
      new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
    );

    const htmlStore = makeBucket();
    const hash = "h";
    r2Store.set(`html/${CONTENT_PK}/${hash}`, "<p>full body</p>");
    const env = { BUCKET: htmlStore.bucket, DB: d1 };

    const res1 = await runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call("GET", "/:pk", { params: { pk: CONTENT_PK } }, env)
    );
    assert.equal(res1.body.content.content_html, "<p>full body</p>");
    assert.equal(htmlStore.stats.gets, 1);

    const res2 = await runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call("GET", "/:pk", { params: { pk: CONTENT_PK } }, env)
    );
    assert.equal(res2.body.content.content_html, "<p>full body</p>");
    assert.equal(htmlStore.stats.gets, 1, "详情页二次打开必须命中边缘缓存，0 次 R2 读取");

    const childrenRes = await runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call(
        "GET",
        "/:pk/comments/:rootId/children",
        { params: { pk: CONTENT_PK, rootId: "r1" } },
        env
      )
    );
    assert.equal(childrenRes.headers["cache-control"], "public, max-age=30, stale-while-revalidate=300");
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test("processImageBatch：catch 异常分支受 MAX_IMAGE_TASK_ATTEMPTS 上限约束，第 3 次标 failed 不无限重试", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const key = `images/${"9".repeat(64)}.jpg`;
  const id = seedImageTask(sqlite, {
    imageUrl: "https://picx.zhimg.com/throw-err.jpg",
    objectKey: key,
    status: "pending",
    attempts: 2,
    updatedAt: NOW_ISO
  });

  const throwingBucket = {
    async head() { throw new Error("simulated R2 head outage"); },
    async get() { return null; },
    async put() {},
    async delete() {}
  };

  const result = await runWithDb(d1, () =>
    imageTasksModule.processImageBatch(throwingBucket, 5)
  );
  assert.equal(result.claimed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.retry, 0);

  const row = sqlite.prepare(`SELECT status, last_error FROM image_tasks WHERE id = ?`).get(id);
  assert.equal(row.status, "failed");
  assert.match(row.last_error || "", /simulated R2 head outage/);
});

test("offload：getChildComments 优先外部库、empty complete 不复活旧回复，且 upsertContent 保留 prevCommentCount", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  sqlite.prepare(`UPDATE contents SET comment_count = 15, title = 'Old Title' WHERE pk = ?`).run(CONTENT_PK);

  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const remoteSqlite = new Database(":memory:");
  const targetConfig = {
    id: "ext-turso-offload-consistency",
    name: "Turso 扩容库",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-turso-check.example.com",
    authToken: "turso-unit-token",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };

  const r2Store = new Map([
    [auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([targetConfig])]
  ]);

  const bucket = {
    async get(key) {
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) { r2Store.set(key, String(value)); },
    async head() { return null; },
    async delete(key) { r2Store.delete(key); }
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target !== "https://ext-turso-check.example.com/v2/pipeline") {
      throw new Error(`unexpected fetch: ${target}`);
    }
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const request of body.requests) {
      if (request.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = request.stmt.sql;
      const args = (request.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteSqlite.prepare(sql);
      if (statement.reader) {
        const cols = statement.columns().map(column => ({ name: column.name }));
        const rows = statement.all(...args).map(row => cols.map(column => tursoCell(row[column.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    // 1) 先写入有子评论的数据，再模拟在原站把楼中楼删光（complete=true, children=[]）
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        roots: [{
          id: "r1",
          author: "RootUser",
          authorAvatar: "",
          content: "root body",
          img: "",
          time: NOW_ISO,
          location: "上海",
          likes: 10,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 1,
          isChildrenComplete: true,
          children: [{ id: "ch1", parentId: "r1", author: "A", content: "reply 1", likes: 1 }]
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    // 外部库已建立 complete=1 归档后，主 R2 / 主 D1 / 外部库残留旧扁平子行均不得污染已收敛归档
    r2Store.set("childcomments/r1.json", JSON.stringify({ children: [{ id: "stale_r2", content: "stale r2" }], complete: true }));
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES ('stale_d1_child', ?, 'r1', 'Old', 'stale d1', 0, 'h', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    remoteSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES ('stale_remote_child', ?, 'r1', 'Old', 'stale remote', 0, 'h', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        roots: [{
          id: "r1",
          author: "RootUser",
          authorAvatar: "",
          content: "root body",
          img: "",
          time: NOW_ISO,
          location: "上海",
          likes: 10,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 0,
          isChildrenComplete: true,
          children: []
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    const children = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r1", d1));
    assert.deepEqual(children.map(c => c.id), ["ch1"], "外部库防删归档必须保留 ch1，不得被主 R2 旧快照或旧扁平行污染");
    assert.equal(children[0].isDeleted, true);

    // 2) 主 D1 0 行评论时，upsertContent 通过外部库感知已有评论，保持 prevCommentCount = 15
    const existingRow = sqlite.prepare(`SELECT * FROM contents WHERE pk = ?`).get(CONTENT_PK);
    const up = await runWithDb(d1, () =>
      contentsModule.upsertContent({
        sourceType: "answer",
        sourceId: existingRow.source_id,
        title: existingRow.title,
        sourceUrl: existingRow.source_url,
        contentHtml: "",
        contentMd: existingRow.content_md,
        excerpt: existingRow.excerpt,
        voteupCount: existingRow.voteup_count,
        commentCount: 15,
        favoriteCount: existingRow.favorite_count,
        visitCount: existingRow.visit_count
      }, bucket)
    );
    assert.equal(up.prevCommentCount, 15, "评论已 offload 时 prevCommentCount 不得误退回 0");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("upsertContent：历史空串元数据与 null 比较不产生伪写入，真实修复元数据走单条轻量 UPDATE 且二次 0 写", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const initialHash = "legacy-empty-meta-hash";
  sqlite.prepare(`
    INSERT INTO contents (
      pk, source_type, source_id, source_url, title,
      author_name, author_url_token, author_avatar, author_headline,
      question_id, question_title, content_html, content_md, excerpt,
      voteup_count, comment_count, favorite_count, visit_count,
      is_collapsed, is_labeled, label_info,
      created_time, updated_time, content_hash, first_seen_at, last_seen_at, is_deleted
    ) VALUES (?, 'answer', '1', 'https://www.zhihu.com/answer/1', 'Existing Title',
              'OldAuthor', '', '', '', '', '', '', 'existing md', 'existing excerpt',
              5, 0, 1, 2, 0, 0, '', ?, ?, ?, ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO, initialHash, NOW_ISO, NOW_ISO);

  d1.writes.length = 0;

  // 1) 传入默认/空字段，不得把数据库里的 "" 与 null 判为不同而触发伪写入
  const noopRes = await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "Existing Title",
      sourceUrl: "https://www.zhihu.com/answer/1",
      author: { name: "OldAuthor", urlToken: null, avatarUrl: "", headline: "" },
      question: { id: "", title: "" },
      contentHtml: "",
      contentMd: "",
      excerpt: "existing excerpt",
      voteupCount: 5,
      commentCount: 0,
      favoriteCount: 1,
      visitCount: 2,
      labelInfo: "",
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  assert.equal(noopRes.changed, false);
  assert.equal(d1.writes.length, 0, "空串与 null 等价，弱载荷同步不得触发任何 UPDATE");

  // 2) 传入修复后的作者名/question/sourceUrl（title 与正文不变）：走 1 次轻量 UPDATE 且 changed=false
  const repairedRes = await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "Existing Title",
      sourceUrl: "https://www.zhihu.com/question/999/answer/1",
      author: { name: "FixedAuthor", urlToken: "fixed-token", avatarUrl: "", headline: "" },
      question: { id: "999", title: "Fixed Question Title" },
      contentHtml: "",
      contentMd: "",
      excerpt: "existing excerpt",
      voteupCount: 5,
      commentCount: 0,
      favoriteCount: 1,
      visitCount: 2,
      labelInfo: "",
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  assert.equal(repairedRes.changed, false);
  assert.equal(d1.writes.length, 1, "修复元数据应执行 1 次轻量 UPDATE");

  const updatedRow = sqlite.prepare(
    `SELECT author_name, author_url_token, source_url, question_id, question_title FROM contents WHERE pk = ?`
  ).get(CONTENT_PK);
  assert.equal(updatedRow.author_name, "FixedAuthor");
  assert.equal(updatedRow.author_url_token, "fixed-token");
  assert.equal(updatedRow.source_url, "https://www.zhihu.com/question/999/answer/1");
  assert.equal(updatedRow.question_id, "999");
  assert.equal(updatedRow.question_title, "Fixed Question Title");

  // 3) 再次同输入 0 写
  d1.writes.length = 0;
  const thirdRes = await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "Existing Title",
      sourceUrl: "https://www.zhihu.com/question/999/answer/1",
      author: { name: "FixedAuthor", urlToken: "fixed-token", avatarUrl: "", headline: "" },
      question: { id: "999", title: "Fixed Question Title" },
      contentHtml: "",
      contentMd: "",
      excerpt: "existing excerpt",
      voteupCount: 5,
      commentCount: 0,
      favoriteCount: 1,
      visitCount: 2,
      labelInfo: "",
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  assert.equal(thirdRes.changed, false);
  assert.equal(d1.writes.length, 0, "修复后同输入再次写入必须 0 写");

  // 4) 弱载荷带回退链接/匿名作者/占位问题标题时，不得降级覆盖既有规范元数据且应 0 写
  d1.writes.length = 0;
  const downgradeRes = await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "未知问题",
      sourceUrl: "https://www.zhihu.com/answer/1",
      author: { name: "匿名", urlToken: null, avatarUrl: "", headline: "" },
      question: { id: "999", title: "未知问题" },
      contentHtml: "",
      contentMd: "",
      excerpt: "existing excerpt",
      voteupCount: 5,
      commentCount: 0,
      favoriteCount: 1,
      visitCount: 2,
      labelInfo: "",
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  assert.equal(downgradeRes.changed, false);
  assert.equal(d1.writes.length, 0, "回退/占位元数据不得降级覆盖或触发伪 UPDATE");
  const preservedRow = sqlite.prepare(
    `SELECT author_name, source_url, question_title FROM contents WHERE pk = ?`
  ).get(CONTENT_PK);
  assert.equal(preservedRow.author_name, "FixedAuthor");
  assert.equal(preservedRow.source_url, "https://www.zhihu.com/question/999/answer/1");
  assert.equal(preservedRow.question_title, "Fixed Question Title");
});

test("saveExternalTargetsRaw：D1 与 R2 全失败时不残留错误内存缓存", async () => {
  const { d1 } = createMemoryDb();
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();

  const failingD1 = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error("D1 write outage"); },
        async first() { return null; },
        async all() { return { results: [] }; }
      };
    },
    async batch() { throw new Error("D1 write outage"); }
  };
  const failingBucket = {
    async put() { throw new Error("R2 write outage"); },
    async get() { return null; }
  };

  await assert.rejects(
    () =>
      runWithDb(failingD1, () =>
        auth.saveExternalTargetsRaw(failingBucket, [{
          id: "ext-fail",
          name: "Bad",
          provider: "turso",
          enabled: true,
          syncScopes: ["comments"],
          storageRole: "offload",
          overflowThresholdRows: 1500000,
          endpointUrl: "https://fail.example.com",
          authToken: "tok",
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO
        }])
      ),
    /D1 write outage/
  );

  // D1 为空但缓存必须已失效，不得返回刚才失败写入的 ext-fail
  const after = await runWithDb(d1, () => auth.getExternalTargetsRaw(null));
  assert.deepEqual(after, []);
  auth.invalidateExternalTargetsCache();
});

test("offload：listRootComments 混合分页跨页去重、getChildComments 不完整空快照与 partial=false 不完整楼中楼合并旧扁平行", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const remoteSqlite = new Database(":memory:");
  const targetConfig = {
    id: "ext-turso-hybrid-pagination",
    name: "Turso 混合分页测试库",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-turso-hybrid.example.com",
    authToken: "turso-hybrid-token",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };

  const r2Store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([targetConfig])]]);
  const bucket = {
    async get(key) {
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) { r2Store.set(key, String(value)); },
    async head() { return null; },
    async delete(key) { r2Store.delete(key); }
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target !== "https://ext-turso-hybrid.example.com/v2/pipeline") {
      throw new Error(`unexpected fetch: ${target}`);
    }
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const request of body.requests) {
      if (request.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = request.stmt.sql;
      const args = (request.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteSqlite.prepare(sql);
      if (statement.reader) {
        const cols = statement.columns().map(column => ({ name: column.name }));
        const rows = statement.all(...args).map(row => cols.map(column => tursoCell(row[column.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    // 1) 主 D1 有 3 条旧根评论 (A:100, B:50, Z:10)
    const insertMainRoot = sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES (?, ?, NULL, 'User', 'text', ?, 'h', ?, ?, 0)
    `);
    insertMainRoot.run("root_A", CONTENT_PK, 100, NOW_ISO, NOW_ISO);
    insertMainRoot.run("root_B", CONTENT_PK, 50, NOW_ISO, NOW_ISO);
    insertMainRoot.run("root_Z", CONTENT_PK, 10, NOW_ISO, NOW_ISO);

    // 2) 外部库写入 3 条根评论 (root_B 重叠:50, root_C:30, root_D:5)，且 root_C 带 1 条不完整子评论；
    // 先插入一条外部库旧扁平子行给 root_C，验证 partial=false + isChildrenComplete=false 也能合并保留它
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        roots: [{
          id: "root_B",
          author: "UserB",
          authorAvatar: "",
          content: "B",
          img: "",
          time: NOW_ISO,
          location: "上海",
          likes: 50,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 0,
          isChildrenComplete: true,
          children: []
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    remoteSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES ('legacy_child_1', ?, 'root_C', 'Legacy', 'legacy reply', 1, 'h1', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        roots: [
          {
            id: "root_B",
            author: "UserB",
            authorAvatar: "",
            content: "B",
            img: "",
            time: NOW_ISO,
            location: "上海",
            likes: 50,
            isAuthor: false,
            isTop: false,
            isFeatured: false,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          },
          {
            id: "root_C",
            author: "UserC",
            authorAvatar: "",
            content: "C",
            img: "",
            time: NOW_ISO,
            location: "上海",
            likes: 30,
            isAuthor: false,
            isTop: false,
            isFeatured: false,
            childCount: 2,
            isChildrenComplete: false,
            children: [{ id: "new_child_2", parentId: "root_C", author: "New", content: "new reply", likes: 2 }]
          },
          {
            id: "root_D",
            author: "UserD",
            authorAvatar: "",
            content: "D",
            img: "",
            time: NOW_ISO,
            location: "上海",
            likes: 5,
            isAuthor: false,
            isTop: false,
            isFeatured: false,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          }
        ]
      }, { DB: d1, BUCKET: bucket })
    );

    // 验证 partial=false + isChildrenComplete=false 合并保留了外部库旧扁平子评论
    const mergedChildren = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "root_C", d1));
    assert.deepEqual(
      mergedChildren.map(c => c.id),
      ["legacy_child_1", "new_child_2"],
      "partial=false 时若单根 isChildrenComplete=false 也必须合并外部库旧扁平子评论"
    );

    // 验证 getChildComments 在外部库 blob 为不完整空快照 (complete=0, children=[]) 时回查外部扁平子评论行
    remoteSqlite.prepare(`
      INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
      VALUES ('root_C', ?, ?, 0, ?)
    `).run(CONTENT_PK, JSON.stringify({ children: [], complete: false, updatedAt: NOW_ISO }), NOW_ISO);
    const recoveredChildren = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "root_C", d1));
    assert.deepEqual(
      recoveredChildren.map(c => c.id),
      ["legacy_child_1"],
      "不完整空 blob 不得屏蔽外部库既有扁平子评论"
    );

    // 验证 listRootComments 混合分页按全局热度排序（limit=2: page1=[A:100,B:50], page2=[C:30,Z:10], page3=[D:5]）不重复不跳过
    const p1 = await runWithDb(d1, () => commentsModule.listRootComments(d1, CONTENT_PK, { limit: 2, offset: 0 }, bucket));
    const p2 = await runWithDb(d1, () => commentsModule.listRootComments(d1, CONTENT_PK, { limit: 2, offset: 2 }, bucket));
    const p3 = await runWithDb(d1, () => commentsModule.listRootComments(d1, CONTENT_PK, { limit: 2, offset: 4 }, bucket));
    assert.deepEqual(p1.map(r => r.id), ["root_A", "root_B"]);
    assert.deepEqual(p2.map(r => r.id), ["root_C", "root_Z"]);
    assert.deepEqual(p3.map(r => r.id), ["root_D"]);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("main comments：partial=false + isChildrenComplete=false 保留旧扁平 D1 子评论，且外部库失败时降级回写主库", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();

  // 插入迁移前旧扁平 D1 子评论
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
    VALUES ('legacy_d1_child', ?, 'r_incomplete', 'OldUser', 'old flat reply', 1, 'h', ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

  // 配置一个启用 offload 但端点不可达的外部库，触发降级回写主 D1/R2
  const r2Store = new Map([
    [auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([{
      id: "ext-down",
      name: "Down Turso",
      provider: "turso",
      enabled: true,
      syncScopes: ["comments"],
      storageRole: "offload",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://down-turso.example.com",
      authToken: "tok",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    }])]
  ]);
  const bucket = {
    async get(key) {
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) { r2Store.set(key, String(value)); },
    async delete(key) { r2Store.delete(key); }
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("network outage"); };
  try {
    const res = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r_incomplete"],
        roots: [{
          id: "r_incomplete",
          author: "Root",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 5,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 2,
          isChildrenComplete: false,
          children: [{ id: "preview_child", parentId: "r_incomplete", author: "Preview", content: "new preview", likes: 2 }]
        }]
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(res.added, 1, "外部库写入失败时必须降级写入主 D1/R2 而不抛 500");
    const stored = JSON.parse(r2Store.get("childcomments/r_incomplete.json"));
    assert.deepEqual(
      stored.children.map(c => c.id),
      ["legacy_d1_child", "preview_child"],
      "partial=false 时单根 isChildrenComplete=false 必须合并保留旧扁平 D1 子评论"
    );
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("collections：incremental 快照保留真实 item_count、支持无变更 0 写，且 getCollectionDetail 不覆盖 ci.author_name", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const baseCollection = { id: "col_inc", title: "测试收藏", ownerToken: "me", updatedTime: NOW_ISO };
  const twoItems = [
    { sourceType: "answer", sourceId: "1", title: "Q1", authorName: "Author1", sourceUrl: "https://www.zhihu.com/question/10/answer/1" },
    { sourceType: "article", sourceId: "2", title: "A2", authorName: "Author2", sourceUrl: "https://zhuanlan.zhihu.com/p/2" }
  ];

  // 先全量写入 2 条，contents 表中故意不放 article:2（模拟内容尚未抓全）
  await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot({ collection: baseCollection, incremental: false, items: twoItems })
  );

  // 1) incremental 只传第 1 条且无新增删除：item_count 仍保持 2 且 0 写快路径生效
  d1.writes.length = 0;
  const incSame = await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot({ collection: baseCollection, incremental: true, items: [twoItems[0]] })
  );
  assert.equal(incSame.unchanged, true);
  assert.equal(d1.writes.length, 0, "incremental 分片完全无变化时应命中 0 写快路径");

  // 2) incremental 新增第 3 条：快照 item_count 应为总有效数 3（而非本次传入数 2）
  const newItem = { sourceType: "answer", sourceId: "3", title: "Q3", authorName: "Author3", sourceUrl: "https://www.zhihu.com/question/30/answer/3" };
  const incAdd = await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot({ collection: baseCollection, incremental: true, items: [twoItems[0], newItem] })
  );
  assert.equal(incAdd.added, 1);
  assert.equal(incAdd.count, 3);
  const latestSnap = sqlite.prepare(`SELECT item_count FROM collection_snapshots WHERE collection_id = 'col_inc' ORDER BY id DESC LIMIT 1`).get();
  assert.equal(latestSnap.item_count, 3, "incremental 快照记录的 item_count 必须反映全量有效条目数");

  // 3) getCollectionDetail 在 contents 无对应行时不得用 null 覆盖 ci.author_name
  const detail = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col_inc"));
  const articleRow = detail.items.find(i => i.source_id === "2");
  assert.equal(articleRow.author_name, "Author2");
});

test("contents / following / auth / schema：1970 时间戳过滤、last_synced_at 保留、空 [] 不复活及 null 载荷校验", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const auth = workerModules.auth;
  const followingModule = await loadTs(path.join(workerSrc, "services", "following.ts"));
  auth.invalidateExternalTargetsCache();

  // 1) IngestContentSchema 接受 author/question/time/boolean 为 null
  const parsedNulls = workerModules.schemas.IngestContentSchema.parse({
    sourceType: "answer",
    sourceId: "88",
    sourceUrl: "https://www.zhihu.com/answer/88",
    title: null,
    author: { name: null, urlToken: null, avatarUrl: null, headline: null },
    question: null,
    isCollapsed: null,
    isLabeled: null,
    createdTime: null,
    updatedTime: null
  });
  assert.equal(parsedNulls.author.name, "");
  assert.equal(parsedNulls.isCollapsed, undefined);

  const parsedNullAuthor = workerModules.schemas.IngestContentSchema.parse({
    sourceType: "answer",
    sourceId: "88",
    sourceUrl: "https://www.zhihu.com/answer/88",
    title: null,
    author: null
  });
  assert.deepEqual(parsedNullAuthor.author, { name: "", urlToken: null, avatarUrl: "", headline: "" });

  // 2) upsertContent 首次 INSERT 不写入 1970-01-01 哨兵，后续真实时间与摘要可通过轻量 UPDATE 修复
  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "88",
      title: "Title",
      sourceUrl: "https://www.zhihu.com/answer/88",
      contentHtml: "",
      contentMd: "",
      excerpt: "",
      voteupCount: 1,
      commentCount: 0,
      createdTime: "1970-01-01T00:00:00.000Z",
      updatedTime: "1970-01-01T00:00:00.000Z"
    })
  );
  const inserted = sqlite.prepare(`SELECT created_time, updated_time FROM contents WHERE pk = 'answer:88'`).get();
  assert.equal(inserted.created_time, null);
  assert.equal(inserted.updated_time, null);

  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "88",
      title: "Title",
      sourceUrl: "https://www.zhihu.com/answer/88",
      contentHtml: "",
      contentMd: "",
      excerpt: "Real excerpt",
      voteupCount: 1,
      commentCount: 0,
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  const repaired = sqlite.prepare(`SELECT excerpt, created_time, updated_time FROM contents WHERE pk = 'answer:88'`).get();
  assert.equal(repaired.excerpt, "Real excerpt");
  assert.equal(repaired.created_time, NOW_ISO);
  assert.equal(repaired.updated_time, NOW_ISO);

  // 2b) 未改动正文/标题时，另一通道发来的不同摘要与更早时间戳不得触发无效 UPDATE 或回退
  let updateContentsCount = 0;
  const countingD1 = {
    prepare(sql) {
      if (/^\s*UPDATE\s+contents\b/i.test(sql)) {
        updateContentsCount++;
      }
      return d1.prepare(sql);
    },
    batch: d1.batch.bind(d1)
  };
  await runWithDb(countingD1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "88",
      title: "Title",
      sourceUrl: "https://www.zhihu.com/answer/88",
      contentHtml: "",
      contentMd: "",
      excerpt: "Different channel excerpt",
      voteupCount: 1,
      commentCount: 0,
      createdTime: "2020-01-01T00:00:00.000Z",
      updatedTime: "2020-01-01T00:00:00.000Z"
    })
  );
  assert.equal(updateContentsCount, 0);
  const afterStaleSync = sqlite.prepare(`SELECT excerpt, created_time, updated_time FROM contents WHERE pk = 'answer:88'`).get();
  assert.equal(afterStaleSync.excerpt, "Real excerpt");
  assert.equal(afterStaleSync.created_time, NOW_ISO);
  assert.equal(afterStaleSync.updated_time, NOW_ISO);

  // 更晚的 updatedTime 允许向前推进，同时 created_time 保持锁定
  const LATER_ISO = "2099-01-01T00:00:00.000Z";
  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "88",
      title: "Title",
      sourceUrl: "https://www.zhihu.com/answer/88",
      contentHtml: "",
      contentMd: "",
      excerpt: "Real excerpt",
      voteupCount: 1,
      commentCount: 0,
      createdTime: LATER_ISO,
      updatedTime: LATER_ISO
    })
  );
  const afterLaterUpdate = sqlite.prepare(`SELECT created_time, updated_time FROM contents WHERE pk = 'answer:88'`).get();
  assert.equal(afterLaterUpdate.created_time, NOW_ISO);
  assert.equal(afterLaterUpdate.updated_time, LATER_ISO);

  // 3) getExternalTargetsRaw：D1 明确存 "[]" 时不得从 R2 复活已删目标
  sqlite.prepare(
    `INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, '[]', ?)`
  ).run("external_storage_targets", NOW_ISO);
  const staleR2Bucket = {
    async get(key) {
      if (key === auth.R2_EXTERNAL_TARGETS_KEY) {
        return { async text() { return JSON.stringify([{ id: "ghost", name: "Ghost", provider: "webhook", enabled: true, endpointUrl: "https://example.com" }]); } };
      }
      return null;
    }
  };
  const targetsAfterClear = await runWithDb(d1, () => auth.getExternalTargetsRaw(staleR2Bucket));
  assert.deepEqual(targetsAfterClear, []);
  auth.invalidateExternalTargetsCache();

  // 4) following：setFollowedUserSyncMode 后不得因 D1 last_seen_at 更晚而丢掉 last_synced_at
  const followBucket = (() => {
    const store = new Map();
    return {
      async get(key) {
        const val = store.get(key);
        return val === undefined ? null : { async text() { return val; } };
      },
      async put(key, value) { store.set(key, String(value)); }
    };
  })();
  await runWithDb(d1, () =>
    followingModule.upsertFollowedUsersSnapshot(followBucket, [{ urlToken: "u1", name: "User 1", answerCount: 10, articlesCount: 1 }], true)
  );
  await runWithDb(d1, () =>
    followingModule.updateFollowedUserProgress(followBucket, "u1", { resumeOffset: 20, historyDone: true, lastCheckedAnswerId: "a1" })
  );
  const beforeSwitch = await runWithDb(d1, () => followingModule.getFollowedUsersMap(followBucket));
  const savedSyncedAt = beforeSwitch.u1.last_synced_at;
  assert.ok(savedSyncedAt);
  await runWithDb(d1, () => followingModule.setFollowedUserSyncMode(followBucket, "u1", "full"));
  const afterSwitch = await runWithDb(d1, () => followingModule.getFollowedUsersMap(followBucket));
  assert.equal(afterSwitch.u1.last_synced_at, savedSyncedAt);
  assert.equal(afterSwitch.u1.sync_mode, "full");
});

test("[P0-2][P1-8] crawler runScraper 与 syncHotCommentsForContent：子评论闭评不标记完整 + 首页 ts 空页回退 score", async () => {
  const prevGet = globalThis.__crawlerContext.request.get;
  const prevFetch = globalThis.fetch;
  const prevInput = globalThis.__crawlerInput;
  const recorded = [];

  const rootCommentOrders = [];
  try {
    globalThis.__crawlerInput = {
      ...prevInput,
      runType: "answers",
      syncConfig: { commentsMyAnswers: "full" }
    };
    globalThis.__crawlerContext.request.get = async url => {
      const target = String(url);
      if (target.includes("/answers?")) {
        return okJson({ data: [answerFixture], paging: { is_end: true } });
      }
      if (target.includes("/api/v4/answers/123?")) {
        return okJson({ id: 123, voteup_count: 10, visit_count: 5, comment_count: 2 });
      }
      if (target.includes("/root_comment?") && target.includes("order_by=ts")) {
        rootCommentOrders.push("ts");
        // 模拟 order_by=ts 首页假空页（is_end=false）
        return okJson({ data: [], paging: { is_end: false } });
      }
      if (target.includes("/root_comment?") && target.includes("order_by=score")) {
        rootCommentOrders.push("score");
        return okJson({
          data: [
            {
              id: "r-closed-1",
              author: { name: "Ann", avatar_url: "" },
              content: "<p>root</p>",
              created_time: 1700000000,
              vote_count: 1,
              child_comment_count: 5,
              child_comments: [
                { id: "c-inline-1", author: { name: "B", avatar_url: "" }, content: "<p>inline</p>", created_time: 1700000001, vote_count: 0 }
              ]
            }
          ],
          paging: { is_end: true }
        });
      }
      if (target.includes("/comments/r-closed-1/child_comments")) {
        return {
          ok: () => false,
          status: () => 403,
          json: async () => ({ error: { code: 106, message: "评论已关闭" } }),
          text: async () => JSON.stringify({ error: { code: 106, message: "评论已关闭" } })
        };
      }
      throw new Error(`unexpected URL in P0-2/P1-8 test: ${target}`);
    };
    globalThis.fetch = async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      recorded.push({ pathname, body });
      if (pathname === "/ingest/content") {
        return okJson({ created: true, changed: false, prevCommentCount: 0, pk: CONTENT_PK });
      }
      return okJson({ added: 0, updated: 0, deleted: 0 });
    };

    rootCommentOrders.length = 0;
    await quietly(() => crawlerModule.runScraper());
    assert.deepEqual(rootCommentOrders, ["ts", "score"], "runScraper 必须先请求 order_by=ts 再回退 order_by=score");

    rootCommentOrders.length = 0;
    await quietly(() => crawlerModule.syncHotCommentsForContent(globalThis.__crawlerContext, "answer", "123", "full"));
    assert.deepEqual(rootCommentOrders, ["ts", "score"], "syncHotCommentsForContent 必须先请求 order_by=ts 再回退 order_by=score");

    const commentReqs = recorded.filter(r => r.pathname === "/ingest/comments-by-root");
    assert.equal(commentReqs.length, 2, "两条链路均应通过 order_by=score 回退提交评论");
    for (const req of commentReqs) {
      assert.equal(req.body.roots.length, 1);
      assert.equal(req.body.roots[0].id, "r-closed-1");
      assert.equal(
        req.body.roots[0].isChildrenComplete,
        false,
        "子评论遇已关闭评论必须发送 isChildrenComplete=false，防止覆盖 R2 历史楼中楼"
      );
    }
  } finally {
    globalThis.__crawlerContext.request.get = prevGet;
    globalThis.fetch = prevFetch;
    globalThis.__crawlerInput = prevInput;
  }
});

// ---------- P1-1 / P1-4 / P1-5 / P1-9 / P2-1 / P2-2 / P2-5 / P2-7 Worker 隔离回归测试 ----------

test("[P1-1] 楼中楼写路径跳过跨 isolate 旧缓存，读路径缩短为 30 秒 TTL", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  workerModules.auth.invalidateExternalTargetsCache();

  const edgeStore = new Map();
  const cacheApi = {
    async match(url) {
      const hit = edgeStore.get(String(url));
      return hit === undefined ? undefined : new Response(hit.body);
    },
    async put(url, response) {
      edgeStore.set(String(url), {
        body: await response.text(),
        cacheControl: response.headers.get("cache-control")
      });
    },
    async delete(url) {
      edgeStore.delete(String(url));
    }
  };
  const originalCaches = globalThis.caches;
  globalThis.caches = { default: cacheApi };

  const r2Store = new Map();
  const bucket = {
    async get(key) {
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, val) { r2Store.set(key, String(val)); },
    async delete(key) { r2Store.delete(key); }
  };

  try {
    const threadKey = "childcomments/r-p11.json";
    const threadCacheUrl = `https://r2-edge-cache.internal/v2/${encodeURIComponent(threadKey)}`;

    // 1) 初始写入 1 条不完整子评论，并由读路径预热 30 秒边缘缓存 + 进程内缓存
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-p11"],
        roots: [{
          id: "r-p11",
          author: "Root",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 1,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 1,
          isChildrenComplete: false,
          children: [{ id: "ch1", parentId: "r-p11", author: "A", content: "first", likes: 1 }]
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    // 无 thread_hash（未传 d1）时保持 30 秒短 TTL 边缘缓存；有 thread_hash（传入 d1）时使用版本化不可变缓存键
    const readNoHash = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r-p11"));
    assert.deepEqual(readNoHash.map(c => c.id), ["ch1"]);
    assert.equal(edgeStore.get(threadCacheUrl).cacheControl, "public, max-age=30");

    const read1 = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r-p11", d1));
    assert.deepEqual(read1.map(c => c.id), ["ch1"]);
    const p11Hash = sqlite.prepare(`SELECT thread_hash FROM comment_threads WHERE root_id = 'r-p11'`).get().thread_hash;
    assert.equal(
      edgeStore.get(`${threadCacheUrl}?v=${encodeURIComponent(p11Hash)}`).cacheControl,
      "public, max-age=31536000, immutable"
    );

    // 2) 模拟另一 isolate 直接把 R2 更新为含 ch2 的新对象，但当前 isolate 的内存/边缘缓存仍是旧 [ch1]
    r2Store.set(threadKey, JSON.stringify({
      children: [
        { id: "ch1", parentId: "r-p11", author: "A", content: "first", likes: 1 },
        { id: "ch2", parentId: "r-p11", author: "B", content: "from-other-isolate", likes: 2 }
      ],
      complete: false
    }));

    // partial 合并写路径必须 bypassCache 直读最新 R2，绝不能拿旧缓存把 ch2 覆盖丢掉
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-p11"],
        roots: [{
          id: "r-p11",
          author: "Root",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 1,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 3,
          isChildrenComplete: false,
          children: [{ id: "ch3", parentId: "r-p11", author: "C", content: "third", likes: 3 }]
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    const merged = JSON.parse(r2Store.get(threadKey));
    assert.deepEqual(
      merged.children.map(c => c.id),
      ["ch1", "ch2", "ch3"],
      "写路径必须绕过旧缓存直读 R2，保留另一 isolate 刚写入的 ch2"
    );

    // 3) 空线程校验同样绕过旧缓存：边缘缓存残留非空旧数据时，只要 R2 已是 complete-empty 就不重复 PUT
    const emptyKey = "childcomments/r-p11-empty.json";
    const emptyUrl = `https://r2-edge-cache.internal/v2/${encodeURIComponent(emptyKey)}`;
    r2Store.set(emptyKey, JSON.stringify({ children: [], complete: true }));
    edgeStore.set(emptyUrl, {
      body: JSON.stringify({ children: [{ id: "stale", content: "old" }], complete: false }),
      cacheControl: "public, max-age=30"
    });
    const emptyRes = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-p11-empty"],
        roots: [{
          id: "r-p11-empty",
          author: "Root2",
          authorAvatar: "",
          content: "root2",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 1,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 0,
          isChildrenComplete: true,
          children: []
        }]
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(emptyRes.r2Puts, 0, "空线程校验直读 R2 确认已是 complete-empty 时不应重复 PUT");
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test("[P1-4] 评论全量清零：60 根主库单次批量 delete 且跳过高频 edge purge；外部 cloudflare_d1 单条 content_pk 删除", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  workerModules.auth.invalidateExternalTargetsCache();
  workerModules.auth.resetRemoteSchemaCache();

  // 1) 主库 60 个楼中楼清零
  const r2Store = new Map();
  const deleteCalls = [];
  let r2Gets = 0;
  const bucket = {
    async get(key) {
      r2Gets++;
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, val) { r2Store.set(key, String(val)); },
    async delete(keyOrKeys) {
      deleteCalls.push(keyOrKeys);
      if (Array.isArray(keyOrKeys)) {
        for (const k of keyOrKeys) r2Store.delete(k);
      } else {
        r2Store.delete(keyOrKeys);
      }
    }
  };

  const edgeStore = new Map();
  let edgeDeleteCalls = 0;
  const cacheApi = {
    async match(url) {
      const hit = edgeStore.get(String(url));
      return hit === undefined ? undefined : new Response(hit);
    },
    async put(url, response) { edgeStore.set(String(url), await response.text()); },
    async delete(url) { edgeDeleteCalls++; edgeStore.delete(String(url)); }
  };
  const originalCaches = globalThis.caches;
  const originalFetch = globalThis.fetch;
  globalThis.caches = { default: cacheApi };

  try {
    const roots60 = [];
    for (let i = 1; i <= 60; i++) {
      const rootId = `r60-${i}`;
      roots60.push({
        id: rootId,
        author: `U${i}`,
        authorAvatar: "",
        content: `body-${i}`,
        img: "",
        time: NOW_ISO,
        location: "",
        likes: i,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 1,
        isChildrenComplete: true,
        children: [{ id: `${rootId}-c1`, parentId: rootId, author: "C", content: "reply", likes: 0 }]
      });
    }
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: roots60.map(r => r.id),
        roots: roots60
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(r2Store.size, 60);

    // 预热第 1 条的进程内与边缘缓存，验证清零后至少进程内缓存被驱逐
    await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r60-1", d1));
    assert.equal(edgeStore.size, 1);

    edgeDeleteCalls = 0;
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: [],
        roots: []
      }, { DB: d1, BUCKET: bucket })
    );

    assert.equal(deleteCalls.length, 0, "防删归档全量清零不得调用 bucket.delete");
    assert.equal(r2Store.size, 60, "60 个 R2 对象必须全部保留");
    assert.equal(edgeDeleteCalls, 0, "未删改 R2 时不应无效调用 caches.default.delete");
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n, 60);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM comments WHERE content_pk = ? AND parent_comment_id IS NULL AND is_deleted = 0`).get(CONTENT_PK).n, 0);
    assert.equal(sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 0);

    // 关闭 caches.default 后仍可读取已归档楼中楼
    delete globalThis.caches;
    const afterClear = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r60-1", d1));
    assert.ok(afterClear.length > 0, "全量清零后仍应可读取已归档子评论");

    // 2) 外部 cloudflare_d1 扩容路径：60 个线程全量清零只发单条 DELETE FROM child_comment_blobs WHERE content_pk = ?
    const remoteSqlite = new Database(":memory:");
    const d1Config = {
      id: "ext-cf-d1-clear",
      name: "CF D1 扩容",
      provider: "cloudflare_d1",
      enabled: true,
      syncScopes: ["comments"],
      storageRole: "offload",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://api.cloudflare.com",
      databaseId: "aabbcc11/ddeeff22",
      authToken: "cf-tok",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    };
    const extBucketStore = new Map([[workerModules.auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([d1Config])]]);
    const extBucket = {
      async get(key) {
        const val = extBucketStore.get(key);
        return val === undefined ? null : { async text() { return val; } };
      },
      async put(key, val) { extBucketStore.set(key, String(val)); },
      async delete(key) { extBucketStore.delete(key); }
    };

    const executedRemoteSqls = [];
    globalThis.fetch = async (url, init = {}) => {
      assert.equal(
        String(url),
        "https://api.cloudflare.com/client/v4/accounts/aabbcc11/d1/database/ddeeff22/query"
      );
      const body = JSON.parse(String(init.body));
      const sql = body.sql;
      const params = body.params || [];
      executedRemoteSqls.push(sql.replace(/\s+/g, " ").trim());
      const stmt = remoteSqlite.prepare(sql);
      if (stmt.reader) {
        const rows = stmt.all(...params);
        return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows, meta: { changes: 0 } }] }), text: async () => "" };
      }
      const info = stmt.run(...params);
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [], meta: { changes: info.changes } }] }), text: async () => "" };
    };

    workerModules.auth.invalidateExternalTargetsCache();
    workerModules.auth.resetRemoteSchemaCache();
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: roots60.map(r => r.id),
        roots: roots60
      }, { DB: d1, BUCKET: extBucket })
    );
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM child_comment_blobs WHERE content_pk = ?`).get(CONTENT_PK).n, 60);

    executedRemoteSqls.length = 0;
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: [],
        roots: []
      }, { DB: d1, BUCKET: extBucket })
    );

    const blobDeletes = executedRemoteSqls.filter(s => /DELETE FROM child_comment_blobs/i.test(s));
    assert.equal(blobDeletes.length, 0, "防删归档模式下 cloudflare_d1 全量清零不得删除 child_comment_blobs");
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM child_comment_blobs WHERE content_pk = ?`).get(CONTENT_PK).n, 60);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n, 60);
    assert.equal(sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
    workerModules.auth.invalidateExternalTargetsCache();
    workerModules.auth.resetRemoteSchemaCache();
  }
});

test("[P1-5] localizeImage 全局并发槽位 <= 4 且异常归还；processImageBatch 默认批量落库子请求 < 50", async () => {
  const imagesModule = await loadTs(
    path.join(workerSrc, "services", "images.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  assert.ok(
    imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT >= 6 &&
      imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT <= 8,
    `IMAGE_TASK_BATCH_DEFAULT_LIMIT 应在 6..8 之间，实际=${imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT}`
  );
  assert.equal(imageTasksModule.IMAGE_TASK_BATCH_MAX_LIMIT, 100);

  const originalFetch = globalThis.fetch;
  try {
    // 1) 10 路并发调用 localizeImage：峰值并发 <= IMAGE_FETCH_CONCURRENCY (4)，且抛错不泄漏槽位
    let inFlight = 0;
    let maxInFlight = 0;
    const r2 = new Map();
    const slotBucket = {
      async head() { return null; },
      async get() { return null; },
      async put(k, body) { r2.set(k, body); },
      async delete() {}
    };

    globalThis.fetch = async (url) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await new Promise(resolve => setTimeout(resolve, 15));
        if (String(url).includes("fail-slot")) {
          throw new Error("boom");
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/jpeg", "content-length": "3" }
        });
      } finally {
        inFlight--;
      }
    };

    const urls = Array.from({ length: 10 }, (_, idx) =>
      idx < 2 ? `https://picx.zhimg.com/fail-slot-${idx}.jpg` : `https://picx.zhimg.com/ok-slot-${idx}.jpg`
    );
    const results = await Promise.all(
      urls.map(url => imagesModule.localizeImage(url, slotBucket, "original"))
    );
    assert.ok(
      maxInFlight <= imagesModule.IMAGE_FETCH_CONCURRENCY,
      `并发峰值(${maxInFlight})不得超过 IMAGE_FETCH_CONCURRENCY(${imagesModule.IMAGE_FETCH_CONCURRENCY})`
    );
    assert.ok(maxInFlight >= 2, "应允许受限并发下载");
    assert.equal(results.slice(0, 2).every(v => v === null), true);
    assert.equal(results.slice(2).every(v => typeof v === "string" && v.startsWith("/api/images/")), true);

    // 2) processImageBatch 默认批大小：10 条待处理任务下只领取默认批大小、总操作 < 50、单次 db.batch 落库
    for (let i = 0; i < 10; i++) {
      seedImageTask(sqlite, {
        imageUrl: `https://picx.zhimg.com/batch-item-${i}.jpg`,
        objectKey: `images/${String(i).padStart(64, "a")}.jpg`,
        status: "pending",
        attempts: 0,
        updatedAt: NOW_ISO
      });
    }

    let selectOps = 0;
    let nonBatchRunOps = 0;
    let batchOps = 0;
    let bucketOps = 0;
    let fetchOps = 0;

    const countedD1 = {
      prepare(sql) {
        const stmt = d1.prepare(sql);
        return {
          bind(...params) {
            const bound = stmt.bind(...params);
            return {
              first: () => { selectOps++; return bound.first(); },
              all: () => { selectOps++; return bound.all(); },
              run: () => { nonBatchRunOps++; return bound.run(); },
              execute: () => bound.execute(),
              sql: bound.sql,
              params: bound.params
            };
          },
          first: () => { selectOps++; return stmt.first(); },
          all: () => { selectOps++; return stmt.all(); },
          run: () => { nonBatchRunOps++; return stmt.run(); },
          execute: () => stmt.execute(),
          sql: stmt.sql,
          params: stmt.params
        };
      },
      batch(stmts) {
        batchOps++;
        return d1.batch(stmts);
      }
    };

    const countedBucket = {
      async head() { bucketOps++; return null; },
      async get() { bucketOps++; return null; },
      async put() { bucketOps++; },
      async delete() { bucketOps++; }
    };

    globalThis.fetch = async () => {
      fetchOps++;
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "3" }
      });
    };

    const batchRes = await runWithDb(countedD1, () =>
      imageTasksModule.processImageBatch(countedBucket)
    );
    const totalOps = selectOps + nonBatchRunOps + batchOps + bucketOps + fetchOps;
    assert.equal(batchRes.claimed, imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT);
    assert.equal(batchRes.done, imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT);
    assert.equal(
      batchOps,
      1 + Math.ceil(imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT / 4),
      "领取走 1 次 db.batch，随后按并发分组（<=4）每组完成后立刻各提交 1 次 db.batch"
    );
    assert.equal(nonBatchRunOps, 0, "状态更新不得逐条调用 db.prepare().run()");
    assert.ok(totalOps < 50, `默认批总子请求/操作次数必须 < 50，实际=${totalOps}`);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE status = 'done'`).get().n, imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE status = 'pending'`).get().n, 10 - imageTasksModule.IMAGE_TASK_BATCH_DEFAULT_LIMIT);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[P1-9] 作者头像图床子域轮换与 query 变更不触发 D1 UPDATE；空值补齐或换图触发更新", async () => {
  const { sqlite, d1 } = createMemoryDb();
  workerModules.auth.invalidateExternalTargetsCache();
  workerModules.auth.resetRemoteSchemaCache();

  // 0) 共享归一化函数纯逻辑验证
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "https://pic1.zhimg.com/v2-abc_l.jpg?source=1940ef5c",
      "https://picx.zhimg.com/v2-abc_l.jpg?source=other"
    ),
    false
  );
  assert.equal(
    hashModule.isAvatarUrlChanged(null, "https://pic1.zhimg.com/v2-abc_l.jpg"),
    true
  );
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "https://pic1.zhimg.com/v2-abc_l.jpg",
      "https://pica.zhimg.com/v2-def_l.jpg"
    ),
    true
  );

  // 1) contents.ts (upsertContent)
  const pk = "answer:p19";
  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "p19",
      title: "P1-9 Title",
      sourceUrl: "https://www.zhihu.com/question/1/answer/p19",
      author: { name: "Bob", urlToken: "bob", avatarUrl: "https://pic1.zhimg.com/v2-c1_l.jpg?source=a" },
      contentHtml: "<p>same body</p>",
      contentMd: "",
      excerpt: "same body",
      voteupCount: 1,
      commentCount: 0,
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  d1.writes.length = 0;
  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "p19",
      title: "P1-9 Title",
      sourceUrl: "https://www.zhihu.com/question/1/answer/p19",
      author: { name: "Bob", urlToken: "bob", avatarUrl: "https://picx.zhimg.com/v2-c1_l.jpg?source=b" },
      contentHtml: "<p>same body</p>",
      contentMd: "",
      excerpt: "same body",
      voteupCount: 1,
      commentCount: 0,
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  assert.equal(d1.writes.length, 0, "upsertContent 头像仅子域/query 轮换不得写入 D1");

  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "p19",
      title: "P1-9 Title",
      sourceUrl: "https://www.zhihu.com/question/1/answer/p19",
      author: { name: "Bob", urlToken: "bob", avatarUrl: "https://pica.zhimg.com/v2-c2_l.jpg?source=b" },
      contentHtml: "<p>same body</p>",
      contentMd: "",
      excerpt: "same body",
      voteupCount: 1,
      commentCount: 0,
      createdTime: NOW_ISO,
      updatedTime: NOW_ISO
    })
  );
  assert.equal(d1.writes.length, 1, "upsertContent 头像路径实质变化应触发轻量 UPDATE");
  assert.equal(sqlite.prepare(`SELECT author_avatar FROM contents WHERE pk = ?`).get(pk).author_avatar, "https://pica.zhimg.com/v2-c2_l.jpg?source=b");

  // 2) comments.ts (replaceComments)
  await runWithDb(d1, () =>
    commentsModule.replaceComments({
      contentPk: pk,
      partial: false,
      comments: [makeComment({ id: "c-p19", authorAvatar: "https://pic1.zhimg.com/v2-cm1.jpg?t=1" })]
    })
  );
  d1.writes.length = 0;
  await runWithDb(d1, () =>
    commentsModule.replaceComments({
      contentPk: pk,
      partial: false,
      comments: [makeComment({ id: "c-p19", authorAvatar: "https://picx.zhimg.com/v2-cm1.jpg?t=2" })]
    })
  );
  assert.equal(d1.writes.length, 0, "replaceComments 头像仅子域/query 轮换不得 UPDATE");
  await runWithDb(d1, () =>
    commentsModule.replaceComments({
      contentPk: pk,
      partial: false,
      comments: [makeComment({ id: "c-p19", authorAvatar: "https://pic2.zhimg.com/v2-cm2.jpg?t=2" })]
    })
  );
  assert.equal(d1.writes.length, 1, "replaceComments 头像路径变化应触发 UPDATE");

  // 3) comments.ts (replaceCommentsByRoot main)
  const r2Bucket = makeTrackedBucket().bucket;
  const makeRootP19 = (id, avatar) => ({
    id,
    author: "Root",
    authorAvatar: avatar,
    content: "root body",
    img: "",
    time: NOW_ISO,
    location: "上海",
    likes: 5,
    isAuthor: false,
    isTop: false,
    isFeatured: false,
    childCount: 0,
    isChildrenComplete: true,
    children: []
  });
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({
      contentPk: pk,
      partial: false,
      allRootIds: ["r-p19"],
      roots: [makeRootP19("r-p19", "https://pic1.zhimg.com/v2-rt1.jpg?x=1")]
    }, { DB: d1, BUCKET: r2Bucket })
  );
  d1.writes.length = 0;
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({
      contentPk: pk,
      partial: false,
      allRootIds: ["r-p19"],
      roots: [makeRootP19("r-p19", "https://pica.zhimg.com/v2-rt1.jpg?x=2")]
    }, { DB: d1, BUCKET: r2Bucket })
  );
  assert.equal(d1.writes.length, 0, "replaceCommentsByRoot 主库头像子域/query 轮换不得 UPDATE");

  // 4) comments.ts (replaceCommentsByRoot offload)
  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-p19",
    name: "Turso P19",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-p19.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const offloadBucket = {
    async get(key) {
      if (key === workerModules.auth.R2_EXTERNAL_TARGETS_KEY) {
        return { async text() { return JSON.stringify([offloadTarget]); } };
      }
      return null;
    },
    async put() {},
    async delete() {}
  };
  let remoteWriteSqls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = req.stmt.sql;
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        if (!/^\s*CREATE\b/i.test(sql)) remoteWriteSqls.push(sql.replace(/\s+/g, " ").trim());
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    workerModules.auth.invalidateExternalTargetsCache();
    workerModules.auth.resetRemoteSchemaCache();
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: pk,
        partial: false,
        allRootIds: ["r-off-p19"],
        roots: [makeRootP19("r-off-p19", "https://pic1.zhimg.com/v2-off1.jpg?s=1")]
      }, { DB: d1, BUCKET: offloadBucket })
    );
    remoteWriteSqls = [];
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: pk,
        partial: false,
        allRootIds: ["r-off-p19"],
        roots: [makeRootP19("r-off-p19", "https://picx.zhimg.com/v2-off1.jpg?s=2")]
      }, { DB: d1, BUCKET: offloadBucket })
    );
    assert.equal(remoteWriteSqls.length, 0, "replaceCommentsByRootOffloaded 头像子域/query 轮换不得写入外部库");

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: pk,
        partial: false,
        allRootIds: ["r-off-p19"],
        roots: [makeRootP19("r-off-p19", "https://pic2.zhimg.com/v2-off2.jpg?s=2")]
      }, { DB: d1, BUCKET: offloadBucket })
    );
    assert.equal(remoteWriteSqls.length, 1, "replaceCommentsByRootOffloaded 头像实质变化应触发 1 次外部 UPDATE");
  } finally {
    globalThis.fetch = originalFetch;
    workerModules.auth.invalidateExternalTargetsCache();
    workerModules.auth.resetRemoteSchemaCache();
  }
});

test("[P2-1] POST /ai-assess 拆分 403 Forbidden origin 与 401 needToken:true", async () => {
  const { d1 } = createMemoryDb();
  const recommend = await loadTs(
    path.join(workerSrc, "routes", "recommend.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const env = {
    API_SECRET: "assess-secret",
    ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev"
  };

  // 1) 非法 Origin 即使带正确 Bearer 也返回 403 Forbidden origin
  const badOrigin = await runWithDb(d1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://evil.example.com", authorization: "Bearer assess-secret" },
      body: { pk: "answer:1" }
    }, env)
  );
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(badOrigin.body, { error: "Forbidden origin" });

  // 2) 合法 Origin 缺 Bearer -> 401 { error: "Unauthorized", needToken: true }
  const missingToken = await runWithDb(d1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev" },
      body: { pk: "answer:1" }
    }, env)
  );
  assert.equal(missingToken.status, 401);
  assert.deepEqual(missingToken.body, { error: "Unauthorized", needToken: true });

  // 3) 合法 Origin 错 Bearer -> 401 { error: "Unauthorized", needToken: true }
  const wrongToken = await runWithDb(d1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev", authorization: "Bearer wrong" },
      body: { pk: "answer:1" }
    }, env)
  );
  assert.equal(wrongToken.status, 401);
  assert.deepEqual(wrongToken.body, { error: "Unauthorized", needToken: true });

  // 4) 无 Origin 缺 Bearer -> 401 { error: "Unauthorized", needToken: true }
  const noOrigin = await runWithDb(d1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      body: { pk: "answer:1" }
    }, env)
  );
  assert.equal(noOrigin.status, 401);
  assert.deepEqual(noOrigin.body, { error: "Unauthorized", needToken: true });

  // 5) 合法 Origin + 合法 Bearer 通过鉴权进入业务校验 (400 pk is required)
  const passedAuth = await runWithDb(d1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev", authorization: "Bearer assess-secret" },
      body: { pk: "" }
    }, env)
  );
  assert.equal(passedAuth.status, 400);
  assert.deepEqual(passedAuth.body, { error: "pk is required" });

  // 6) 无任何口令的空环境：无 Origin 仍返回 401 needToken:true，非法 Origin 返回 403
  const emptyEnv = { ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev" };
  const emptyNoOrigin = await runWithDb(d1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", { body: { pk: "answer:1" } }, emptyEnv)
  );
  assert.equal(emptyNoOrigin.status, 401);
  assert.deepEqual(emptyNoOrigin.body, { error: "Unauthorized", needToken: true });
});

test("[P2-2] 外部存储 SSRF 防护：拦截 ::ffff: IPv4-mapped IPv6 与所有外部 fetch 强制 redirect: manual", async () => {
  const auth = workerModules.auth;
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const { d1 } = createMemoryDb();
  auth.invalidateExternalTargetsCache();

  // 1) isPrivateOrLoopbackHost 拦截 ::ffff: IPv4-mapped IPv6，不误伤正常域名
  assert.equal(auth.isPrivateOrLoopbackHost("::ffff:127.0.0.1"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("[::ffff:7f00:1]"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("::ffff:10.0.0.1"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("::ffff:a9fe:a9fe"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("demo.turso.io"), false);
  assert.equal(auth.isPrivateOrLoopbackHost("fc-demo.turso.io"), false);

  const r2Store = new Map();
  const bucket = {
    async get(key) {
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, val) { r2Store.set(key, String(val)); }
  };
  const env = { API_SECRET: "ssrf-secret", BUCKET: bucket };
  const headers = { authorization: "Bearer ssrf-secret" };

  // 2) 非本地请求保存/测试 ::ffff:127.0.0.1 与 ::ffff:169.254.169.254 必须 400
  for (const badUrl of ["http://[::ffff:127.0.0.1]/hook", "http://[::ffff:169.254.169.254]/latest"]) {
    const saveBad = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets",
        headers,
        body: { name: "bad", provider: "webhook", endpointUrl: badUrl, syncScopes: ["contents"] }
      }, env)
    );
    assert.equal(saveBad.status, 400, `保存 ${badUrl} 必须被拒`);

    const testBad = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { provider: "webhook", endpointUrl: badUrl }
      }, env)
    );
    assert.equal(testBad.status, 400, `探测 ${badUrl} 必须被拒`);
  }

  // 3) POST /external-targets/test 与 forwardToExternalTargets 必须传 redirect: "manual" 且 302 不跟随
  const recordedFetches = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    recordedFetches.push({ url: String(url), redirect: init.redirect });
    return {
      ok: false,
      status: 302,
      headers: new Headers({ location: "http://127.0.0.1:8080/internal" }),
      json: async () => ({}),
      text: async () => ""
    };
  };

  try {
    const testRedirect = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { provider: "webhook", endpointUrl: "https://public.example.com/hook" }
      }, env)
    );
    assert.equal(testRedirect.status, 200);
    assert.equal(testRedirect.body.ok, false, "302 重定向不得被跟随判为连通成功");
    assert.ok(recordedFetches.length >= 1);
    assert.equal(recordedFetches.every(f => f.redirect === "manual"), true);

    recordedFetches.length = 0;
    auth.invalidateExternalTargetsCache();
    r2Store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([{
      id: "ext-mirror-webhook",
      name: "Mirror Webhook",
      provider: "webhook",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://public.example.com",
      authToken: "tok",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    }]));

    await runWithDb(d1, () =>
      ingest.forwardToExternalTargets({ env: { BUCKET: bucket } }, "contents", "/ingest/content", { ok: true }, "answer:1")
    );
    assert.equal(recordedFetches.length, 1);
    assert.equal(recordedFetches[0].redirect, "manual", "forwardToExternalTargets 必须带 redirect: manual");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[P2-5] 外部存储降级写 R2 按 updatedAt 择新不回滚；offload 单根清空不因无旧计数跳过", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  // 1) D1 满额写失败降级只写入 R2 后，缓存失效再读取不得回滚到旧 D1 值
  sqlite.prepare(
    `INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`
  ).run(
    auth.EXTERNAL_TARGETS_KEY,
    JSON.stringify([{
      id: "old-id",
      name: "Old Target",
      provider: "webhook",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://old.example.com",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z"
    }]),
    "2024-01-01T00:00:00.000Z"
  );

  const r2Objects = new Map();
  const metaBucket = {
    async get(key) {
      const entry = r2Objects.get(key);
      if (!entry) return null;
      return {
        customMetadata: entry.customMetadata,
        async text() { return entry.body; }
      };
    },
    async put(key, val, opts = {}) {
      r2Objects.set(key, {
        body: String(val),
        customMetadata: opts.customMetadata || {}
      });
    }
  };

  const quotaFullD1 = {
    prepare(sql) {
      const bound = d1.prepare(sql);
      if (/INSERT INTO app_settings/i.test(sql)) {
        return {
          bind: () => ({
            run: async () => { throw new Error("D1 quota exceeded"); }
          })
        };
      }
      return bound;
    },
    batch: stmts => d1.batch(stmts)
  };

  await runWithDb(quotaFullD1, () =>
    auth.saveExternalTargetsRaw(metaBucket, [{
      id: "new-id",
      name: "New Target",
      provider: "turso",
      enabled: true,
      syncScopes: ["comments"],
      storageRole: "offload",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://new.example.com",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    }])
  );
  auth.invalidateExternalTargetsCache();
  const afterR2OnlySave = await runWithDb(quotaFullD1, () => auth.getExternalTargetsRaw(metaBucket));
  assert.equal(afterR2OnlySave.length, 1);
  assert.equal(afterR2OnlySave[0].id, "new-id", "缓存失效后必须择新返回 R2 里的 new-id，不能回滚到旧 D1");

  // 清空配置但 D1 仍写失败：依赖 R2 customMetadata.updatedAt 仍应赢过 2024 年的 D1 旧行
  await runWithDb(quotaFullD1, () => auth.saveExternalTargetsRaw(metaBucket, []));
  auth.invalidateExternalTargetsCache();
  const afterR2OnlyClear = await runWithDb(quotaFullD1, () => auth.getExternalTargetsRaw(metaBucket));
  assert.deepEqual(afterR2OnlyClear, [], "R2 清空时间更新时不得回滚复活 D1 旧配置");

  // 2) replaceCommentsByRootOffloaded：无既有外部线程与计数时提交完整空楼中楼也必须落空快照，且二次命中快路径
  sqlite.prepare(`DELETE FROM app_settings WHERE key = ?`).run(auth.EXTERNAL_TARGETS_KEY);
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-p25",
    name: "Turso P25",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-p25.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const r2Store = new Map([
    [auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([offloadTarget])],
    ["childcomments/r-p25.json", JSON.stringify({ children: [{ id: "stale_main_r2", content: "old" }], complete: true })]
  ]);
  const offloadBucket = {
    async get(key) {
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, val) { r2Store.set(key, String(val)); },
    async delete(key) { r2Store.delete(key); }
  };

  let remoteBlobOrThreadWrites = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = req.stmt.sql;
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        if (/(child_comment_blobs|comment_threads)/i.test(sql) && !/^\s*CREATE\b/i.test(sql)) {
          remoteBlobOrThreadWrites++;
        }
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    // 迁移前主 D1 / 主 R2 已有 r-p25 的旧线程索引，切 offload 后空快照必须落墓碑防止回退复活
    sqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r-p25', ?, 'childcomments/r-p25.json', 1, 1, 'old-h', 'old-in', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);

    const emptyRootPayload = {
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["r-p25"],
      roots: [{
        id: "r-p25",
        author: "Root",
        authorAvatar: "",
        content: "root",
        img: "",
        time: NOW_ISO,
        location: "",
        likes: 1,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 0,
        isChildrenComplete: true,
        children: []
      }]
    };

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(emptyRootPayload, { DB: d1, BUCKET: offloadBucket })
    );
    const blob = remoteSqlite.prepare(`SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-p25'`).get();
    assert.ok(blob, "迁移期存在主 R2 旧对象时，切 offload 后必须抢救归档到外部库并落 complete=1");
    assert.equal(blob.complete, 1);
    const parsedBlob = JSON.parse(blob.payload_json);
    assert.deepEqual(parsedBlob.children.map(c => c.id), ["stale_main_r2"]);
    assert.equal(parsedBlob.children[0].isDeleted, true);

    const children = await runWithDb(d1, () => commentsModule.getChildComments(offloadBucket, "r-p25", d1));
    assert.deepEqual(children.map(c => c.id), ["stale_main_r2"], "主 R2 旧子评论必须被抢救归档并标记已删除");
    assert.equal(children[0].isDeleted, true);

    // 第二次同输入必须命中快路径，0 次 blob/thread 写入
    remoteBlobOrThreadWrites = 0;
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(emptyRootPayload, { DB: d1, BUCKET: offloadBucket })
    );
    assert.equal(remoteBlobOrThreadWrites, 0, "外部库完整归档第二遍同输入应命中快路径");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[P2-7] runAndRecord 写入 sync_runs 异常时必须立即释放 sync_lock", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const sync = await loadTs(
    path.join(workerSrc, "routes", "sync.ts"),
    new Map([["hono", honoMockUrl]])
  );

  const throwingD1 = {
    prepare(sql) {
      if (/INSERT INTO sync_runs/i.test(sql)) {
        return {
          bind: () => ({
            run: async () => { throw new Error("D1 sync_runs write failed"); }
          })
        };
      }
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };

  let apifyCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    apifyCalls++;
    return new Response("{}", { status: 200 });
  };

  try {
    const env = {
      DB: throwingD1,
      API_SECRET: "s",
      APIFY_TOKEN: "t",
      APIFY_ACTOR_ID: "a",
      WORKER_URL: "https://w.example.com",
      ZHIHU_USERNAME: "u",
      ZHIHU_COOKIE_STRING: "z_c0=abc"
    };
    const res = await runWithDb(throwingD1, () =>
      sync.runAndRecord(env, "manual", "all", false)
    );
    assert.equal(res.ok, false);
    assert.match(res.error || "", /sync_runs/);
    assert.equal(apifyCalls, 0, "sync_runs 写入失败不应继续触发 Apify");
    assert.equal(
      sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get(),
      undefined,
      "INSERT INTO sync_runs 抛错后必须释放云端锁，防止泄漏 15 分钟"
    );

    const nextLock = await runWithDb(d1, () => sync.acquireSyncLock("next-owner", "manual"));
    assert.equal(nextLock.ok, true);
    await runWithDb(d1, () => sync.releaseSyncLock("next-owner"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[P1-5] D1 读取 write_token 异常时必须 fail-closed：recommend /ai-assess 返回 503（有 env 时 401）且绝不调 AI", async () => {
  const recommend = await loadTs(
    path.join(workerSrc, "routes", "recommend.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const auth = workerModules.auth;
  const brokenD1 = {
    prepare() {
      return {
        bind: () => ({
          first: async () => { throw new Error("D1 unavailable"); },
          all: async () => { throw new Error("D1 unavailable"); },
          run: async () => { throw new Error("D1 unavailable"); }
        }),
        first: async () => { throw new Error("D1 unavailable"); },
        all: async () => { throw new Error("D1 unavailable"); },
        run: async () => { throw new Error("D1 unavailable"); }
      };
    },
    batch: async () => { throw new Error("D1 unavailable"); }
  };

  let aiCalls = 0;
  const envNoSecret = {
    ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev",
    AI: { async run() { aiCalls++; return { response: "bad" }; } }
  };

  // 1) 无 Bearer 且 D1 抛错：请求根本没走到任何存储读取，authorizeWrite 直接判定未认证。
  //    修复前路由会再读一次 getActiveWriteToken 并把第二次读取的异常当成存储故障返回 503；
  //    去掉二次读取后这里是纯粹的 401（未认证），但绝不能退化为免密调用 AI。
  const res503 = await runWithDb(brokenD1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev" },
      body: { pk: "answer:1" }
    }, envNoSecret)
  );
  assert.equal(res503.status, 401);
  assert.equal(res503.body.needToken, true);
  assert.equal(aiCalls, 0);

  // 1b) 带了 Bearer 且首次 D1 读取就抛错：必须 503（存储故障），而不是靠第二次读取推断出 401
  const resStorage503 = await runWithDb(brokenD1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev", authorization: "Bearer whatever" },
      body: { pk: "answer:1" }
    }, envNoSecret)
  );
  assert.equal(resStorage503.status, 503);
  assert.equal(resStorage503.body.error, "Auth storage unavailable");
  assert.equal(aiCalls, 0);

  // 2) 有 COOKIE_WRITE_TOKEN 但 D1 抛错：必须 fail-closed，绝不回退旧 env 口令、绝不调 AI。
  //    无 Bearer 时请求在 authorizeWrite 的第一道检查就被拒（不触发任何存储读取）→ 401；
  //    带了 Bearer 才会在首次读取 D1 时抛错 → 503（见 2b）。
  const envWithToken = {
    ...envNoSecret,
    COOKIE_WRITE_TOKEN: "fallback-token"
  };
  const res503WithEnvToken = await runWithDb(brokenD1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev" },
      body: { pk: "answer:1" }
    }, envWithToken)
  );
  assert.equal(res503WithEnvToken.status, 401);
  assert.equal(aiCalls, 0);

  // 2b) 带 Bearer 且 D1 抛错：必须 503，绝不能因为 env 里有 COOKIE_WRITE_TOKEN 就放行
  const resEnvToken503 = await runWithDb(brokenD1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev", authorization: "Bearer fallback-token" },
      body: { pk: "answer:1" }
    }, envWithToken)
  );
  assert.equal(resEnvToken503.status, 503);
  assert.equal(resEnvToken503.body.error, "Auth storage unavailable");
  assert.equal(aiCalls, 0);

  // 3) auth.ts getActiveWriteTokenInfo 在 D1 抛错且无 env 密钥时显式抛错；POST /write-token 与 denyWrite 返回 503
  await assert.rejects(
    () => runWithDb(brokenD1, () => auth.getActiveWriteTokenInfo({ env: {} })),
    /Auth storage unavailable/
  );
  const resetToken503 = await runWithDb(brokenD1, () =>
    auth.authRoutes.__call("POST", "/write-token", {
      url: "https://zhihu-backup.pages.dev/api/auth/write-token",
      headers: { origin: "https://zhihu-backup.pages.dev" },
      body: { newToken: "hacked-pass" }
    }, { ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev" })
  );
  assert.equal(resetToken503.status, 503);

  const denyWrite503 = await runWithDb(brokenD1, () =>
    auth.authRoutes.__call("POST", "/zhihu-cookie", {
      url: "https://zhihu-backup.pages.dev/api/auth/zhihu-cookie",
      headers: { origin: "https://zhihu-backup.pages.dev" },
      body: { cookieString: "z_c0=abc" }
    }, { ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev" })
  );
  assert.equal(denyWrite503.status, 503);
});

test("[P2-7][P2-8] SSRF 尾点/IPv6/NAT64 与 3xx 重定向文案；非知乎头像保留 query", async () => {
  const auth = workerModules.auth;
  const { d1 } = createMemoryDb();

  // P2-7: 域名尾点、RFC4291 fe80::/10 (fe81~febf)、NAT64 64:ff9b::/96
  assert.equal(auth.isPrivateOrLoopbackHost("localhost."), true);
  assert.equal(auth.isPrivateOrLoopbackHost("sub.localhost."), true);
  assert.equal(auth.isPrivateOrLoopbackHost("169.254.169.254."), true);
  assert.equal(auth.isPrivateOrLoopbackHost("fe81::1"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("[febf::1]"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("64:ff9b::127.0.0.1"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("[64:ff9b::7f00:1]"), true);
  assert.equal(auth.isPrivateOrLoopbackHost("db.example.com."), false);

  const env = { API_SECRET: "ssrf-2-secret" };
  const headers = { authorization: "Bearer ssrf-2-secret" };
  for (const badUrl of [
    "http://169.254.169.254./latest/meta-data/",
    "http://localhost./hook",
    "http://[fe81::1]/hook",
    "http://[64:ff9b::127.0.0.1]/hook"
  ]) {
    const res = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { provider: "webhook", endpointUrl: badUrl }
      }, env)
    );
    assert.equal(res.status, 400, `必须拦截 ${badUrl}`);
  }

  // 3xx 明确重定向拒绝文案（不得误报客户端错误）
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 302,
    headers: new Headers({ location: "http://127.0.0.1/" }),
    json: async () => ({}),
    text: async () => ""
  });
  try {
    const testRes = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { provider: "webhook", endpointUrl: "https://public.example.com/hook" }
      }, env)
    );
    assert.equal(testRes.status, 200);
    assert.equal(testRes.body.ok, false);
    assert.match(testRes.body.message, /重定向.*302/);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // P2-8: 非知乎图床保留 query 参数，知乎图床仍剥离 query
  assert.equal(
    hashModule.normalizeAvatarUrlForCompare("https://cdn.example.com/avatar.png?v=1"),
    "https://cdn.example.com/avatar.png?v=1"
  );
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "https://cdn.example.com/avatar.png?v=1",
      "https://cdn.example.com/avatar.png?v=2"
    ),
    true
  );
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "https://pic1.zhimg.com/v2-abc.jpg?source=1",
      "https://picx.zhimg.com/v2-abc.jpg?source=2"
    ),
    false
  );
  // M14: 非知乎头像必须保留非默认端口并省略默认 80/443 端口
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "https://avatars.example.com:8443/a.png",
      "https://avatars.example.com/a.png"
    ),
    true
  );
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "https://avatars.example.com:443/a.png",
      "https://avatars.example.com/a.png"
    ),
    false
  );
  assert.equal(
    hashModule.isAvatarUrlChanged(
      "http://avatars.example.com:80/a.png",
      "http://avatars.example.com/a.png"
    ),
    false
  );
});

test("[P1-8][P2-3] image-tasks 落库失败清零并重抛、路由 limit 钳制 <= 8、waitUntil 记日志不外抛、以及租约 Fencing", async () => {
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  workerModules.auth.invalidateExternalTargetsCache();
  const originalFetch = globalThis.fetch;

  try {
    // 1) 末尾 db.batch 抛错时 processImageBatch 清零 summary 并重抛，POST /ingest/image-batch 透出异常
    const { sqlite: s1, d1: d1_1 } = createMemoryDb();
    seedContent(s1);
    seedImageTask(s1, {
      imageUrl: "https://picx.zhimg.com/p18-ok.jpg",
      objectKey: `images/${"a".repeat(64)}.jpg`,
      status: "pending",
      attempts: 0,
      updatedAt: NOW_ISO
    });
    const failStatusBatchD1 = {
      prepare: sql => d1_1.prepare(sql),
      batch: async stmts => {
        if (stmts.some(st => /UPDATE image_tasks SET status = 'done'/i.test(st.sql))) {
          throw new Error("simulated D1 write error");
        }
        return d1_1.batch(stmts);
      }
    };
    const okBucket = {
      async head() { return null; },
      async get() { return null; },
      async put() {},
      async delete() {}
    };
    globalThis.fetch = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "3" }
      });

    await assert.rejects(
      () => runWithDb(failStatusBatchD1, () => imageTasksModule.processImageBatch(okBucket, 5)),
      /simulated D1 write error/
    );

    // 路由 POST /ingest/image-batch 不吞异常（交由 app.onError 返回 500）
    s1.prepare(`UPDATE image_tasks SET status = 'pending', updated_at = ?`).run(NOW_ISO);
    await assert.rejects(
      () => runWithDb(failStatusBatchD1, () =>
        ingest.ingestRoutes.__call("POST", "/image-batch", {
          headers: { authorization: "Bearer img-secret" },
          body: { limit: 5 }
        }, { DB: failStatusBatchD1, BUCKET: okBucket, API_SECRET: "img-secret" })
      ),
      /simulated D1 write error/
    );

    // 2) waitUntil 后台 drain：db.batch 失败时被 try/catch 记日志，不产生未捕获拒绝
    const { d1: d1_2 } = createMemoryDb();
    let drainHitError = false;
    const failDrainD1 = {
      prepare: sql => d1_2.prepare(sql),
      batch: async stmts => {
        if (stmts.some(st => /UPDATE image_tasks SET status = 'done'/i.test(st.sql))) {
          drainHitError = true;
          throw new Error("drain batch failed");
        }
        return d1_2.batch(stmts);
      }
    };
    const waitUntilPromises = [];
    const contentRes = await runWithDb(failDrainD1, () =>
      ingest.ingestRoutes.__call("POST", "/content", {
        headers: { authorization: "Bearer img-secret" },
        executionCtx: { waitUntil: p => waitUntilPromises.push(p) },
        body: {
          sourceType: "answer",
          sourceId: "drain-1",
          title: "T",
          sourceUrl: "https://www.zhihu.com/question/1/answer/drain-1",
          contentHtml: `<p><img src="https://picx.zhimg.com/v2-drain1.jpg" /></p>`
        }
      }, { DB: failDrainD1, BUCKET: okBucket, API_SECRET: "img-secret" })
    );
    assert.equal(contentRes.status, 200);
    assert.ok(waitUntilPromises.length >= 1, "必须触发 waitUntil 图片 drain");
    await assert.doesNotReject(() => Promise.all(waitUntilPromises));
    assert.equal(drainHitError, true, "后台 drain 确实触发并捕获了 db.batch 失败");

    // 3) POST /ingest/image-batch 对超大 limit 使用 Math.min 钳制 <= 8，不返回 400
    const { sqlite: s3, d1: d1_3 } = createMemoryDb();
    seedContent(s3);
    for (let i = 0; i < 15; i++) {
      seedImageTask(s3, {
        imageUrl: `https://picx.zhimg.com/clamp-${i}.jpg`,
        objectKey: `images/${String(i).padStart(64, "b")}.jpg`,
        status: "pending",
        attempts: 0,
        updatedAt: NOW_ISO
      });
    }
    const clampRes = await runWithDb(d1_3, () =>
      ingest.ingestRoutes.__call("POST", "/image-batch", {
        headers: { authorization: "Bearer img-secret" },
        body: { limit: 100 }
      }, { DB: d1_3, BUCKET: okBucket, API_SECRET: "img-secret" })
    );
    assert.equal(clampRes.status, 200);
    assert.equal(clampRes.body.claimed, 8, "路由 limit=100 必须被钳制到 <= 8");
    assert.equal(clampRes.body.limit, 8, "路由必须暴露服务端有效上限 limit <= 8");

    // 4) [P2-3] 租约 Fencing：慢 Worker 回写时任务已被新 Worker 接管并置 done（updated_at 已变），
    //    慢 Worker 的 markTaskFailed 绝不可覆盖 done 状态，且统计不得计入该行
    const { sqlite: s4, d1: d1_4 } = createMemoryDb();
    seedContent(s4);
    const taskId = seedImageTask(s4, {
      imageUrl: "https://picx.zhimg.com/fence.jpg",
      objectKey: `images/${"c".repeat(64)}.jpg`,
      status: "pending",
      attempts: 2,
      updatedAt: "2025-01-01T00:00:00.000Z"
    });
    const slowBucket = {
      async head() { return null; },
      async get() { return null; },
      async put() {},
      async delete() {}
    };
    globalThis.fetch = async () => {
      // 模拟慢请求期间，新 Worker 已接管任务并标记为 done（刷新了 updated_at）
      s4.prepare(`UPDATE image_tasks SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?`).run(
        "2099-01-01T00:00:00.000Z",
        taskId
      );
      return new Response("fail", { status: 500 });
    };
    const fenceRes = await runWithDb(d1_4, () => imageTasksModule.processImageBatch(slowBucket, 1));
    assert.equal(fenceRes.done, 0);
    assert.equal(fenceRes.failed, 0, "被租约 Fence 拦截的行不得计入 failed");
    assert.equal(fenceRes.retry, 0, "被租约 Fence 拦截的行不得计入 retry");
    const fencedRow = s4.prepare(`SELECT status, updated_at FROM image_tasks WHERE id = ?`).get(taskId);
    assert.equal(fencedRow.status, "done", "旧 Worker 不得用 failed 覆盖新 Worker 已落库的 done");
    assert.equal(fencedRow.updated_at, "2099-01-01T00:00:00.000Z");
  } finally {
    globalThis.fetch = originalFetch;
    workerModules.auth.invalidateExternalTargetsCache();
  }
});

test("[P1-2][P2-2] cloudflare_d1 20 根批控制子请求 << 50 且单句绑定参数 <= 90；0 回复跳过墓碑；DDL 含 child_comment_blobs 索引", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  const remoteSqlite = new Database(":memory:");
  const d1Target = {
    id: "ext-d1-batch",
    name: "Cloudflare D1 Ext",
    provider: "cloudflare_d1",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://api.cloudflare.com",
    databaseId: "11223344/55667788",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const bucket = {
    async get(key) {
      if (key === auth.R2_EXTERNAL_TARGETS_KEY) {
        return { async text() { return JSON.stringify([d1Target]); } };
      }
      return null;
    },
    async put() {},
    async delete() {}
  };

  let fetchCount = 0;
  let maxParamsInSql = 0;
  const recordedSqls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    fetchCount++;
    const body = JSON.parse(String(init.body));
    const sql = body.sql;
    const params = Array.isArray(body.params) ? body.params : [];
    assert.ok(params.length <= 90, `单条远端 SQL 绑定参数 (${params.length}) 不得超过 90: ${sql.slice(0, 80)}`);
    if (params.length > maxParamsInSql) maxParamsInSql = params.length;
    recordedSqls.push({ sql, paramCount: params.length });

    const st = remoteSqlite.prepare(sql);
    if (st.reader) {
      const results = st.all(...params);
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results, meta: { changes: 0 } }] }), text: async () => "" };
    }
    const info = st.run(...params);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [], meta: { changes: info.changes } }] }), text: async () => "" };
  };

  try {
    // 预热远端建表 DDL（验证 P2-2 索引已创建）
    await auth.ensureRemoteCommentSchema(d1Target);
    const indexes = remoteSqlite.prepare(`PRAGMA index_list('child_comment_blobs')`).all().map(r => r.name);
    assert.ok(indexes.includes("idx_ext_child_comment_blobs_content"), "外部库必须建 idx_ext_child_comment_blobs_content 索引");

    // 1) 20 条全新 0 回复根：跳过墓碑 + 多行合并写入，fetch << 50，不降级写主库
    fetchCount = 0;
    d1.writes.length = 0;
    const zeroReplyRoots = Array.from({ length: 20 }, (_, i) => ({
      id: `rz-${i}`,
      author: `U${i}`,
      authorAvatar: "",
      content: `c${i}`,
      img: "",
      time: NOW_ISO,
      location: "",
      likes: i,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 0,
      isChildrenComplete: true,
      children: []
    }));
    const resZero = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: zeroReplyRoots.map(r => r.id),
        roots: zeroReplyRoots
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(resZero.offloadedTo, "Cloudflare D1 Ext");
    assert.equal(resZero.offloadedCounts.added, 20);
    assert.ok(fetchCount < 15, `20 条全新 0 回复根 fetch 次数应远低于 50，实际=${fetchCount}`);
    assert.equal(d1.writes.length, 0, "不得降级回写主 D1");
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM child_comment_blobs`).get().n, 0);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads`).get().n, 0);

    // 2) 20 条带子评论根（合并写入 blobs 与 threads）：fetch << 50 且所有 SQL 参数 <= 90
    fetchCount = 0;
    const childRoots = Array.from({ length: 20 }, (_, i) => ({
      id: `rc-${i}`,
      author: `U${i}`,
      authorAvatar: "",
      content: `c${i}`,
      img: "",
      time: NOW_ISO,
      location: "",
      likes: i,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 1,
      isChildrenComplete: true,
      children: [{ id: `ch-${i}`, parentId: `rc-${i}`, author: "A", content: `reply-${i}`, likes: 1 }]
    }));
    const resChild = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: [...zeroReplyRoots, ...childRoots].map(r => r.id),
        roots: childRoots
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(resChild.offloadedCounts.added, 20);
    assert.ok(fetchCount < 20, `20 条带子评论根 fetch 次数应远低于 50，实际=${fetchCount}`);
    assert.ok(maxParamsInSql <= 90);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM child_comment_blobs`).get().n, 20);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads`).get().n, 20);

    // 3) 20 条不完整子评论根：mergeRootIds 使用 IN (...) 批量查询，fetch << 50
    fetchCount = 0;
    const incompleteRoots = Array.from({ length: 20 }, (_, i) => ({
      id: `rc-${i}`,
      author: `U${i}`,
      authorAvatar: "",
      content: `c${i}`,
      img: "",
      time: NOW_ISO,
      location: "",
      likes: i,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 2,
      isChildrenComplete: false,
      children: [{ id: `ch2-${i}`, parentId: `rc-${i}`, author: "B", content: `reply2-${i}`, likes: 2 }]
    }));
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: true,
        roots: incompleteRoots
      }, { DB: d1, BUCKET: bucket })
    );
    assert.ok(fetchCount < 35, `20 条含计数更新的不完整合并 fetch 次数应远低于 50，实际=${fetchCount}`);
    const sampleBlob = JSON.parse(
      remoteSqlite.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'rc-0'`).get().payload_json
    );
    assert.deepEqual(sampleBlob.children.map(c => c.id), ["ch-0", "ch2-0"]);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[P1-6] offload 全量清零同步清理主 D1 残留评论/线程与主 R2 旧对象，杜绝回退复活", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  // 1) 迁移前：主 D1 与主 R2 已有旧根评论、旧扁平子评论与 comment_threads/R2 对象
  const mainThreadKey = "childcomments/r-main-legacy.json";
  const r2Store = new Map([
    [mainThreadKey, JSON.stringify({ children: [{ id: "old_r2_child", content: "from main R2" }], complete: true })]
  ]);
  const bucket = {
    async get(key) {
      const val = r2Store.get(key);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(key, val) { r2Store.set(key, String(val)); },
    async delete(key) {
      if (Array.isArray(key)) {
        for (const k of key) r2Store.delete(k);
      } else {
        r2Store.delete(key);
      }
    }
  };
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
    VALUES ('r-main-legacy', ?, NULL, 'OldRoot', 'root', 1, 'h1', ?, ?, 0),
           ('ch-main-legacy', ?, 'r-main-legacy', 'OldChild', 'child', 1, 'h2', ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO, CONTENT_PK, NOW_ISO, NOW_ISO);
  sqlite.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES ('r-main-legacy', ?, ?, 1, 1, 'th', 'ih', '[]', ?)
  `).run(CONTENT_PK, mainThreadKey, NOW_ISO);

  // 2) 启用 offload 后先写入远端一条新根，再提交全量清零
  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-p16",
    name: "Turso P16",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-p16.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  r2Store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([offloadTarget]));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = req.stmt.sql;
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-ext"],
        roots: [{
          id: "r-ext",
          author: "Ext",
          authorAvatar: "",
          content: "ext",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 2,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 1,
          isChildrenComplete: true,
          children: [{ id: "ch-ext", parentId: "r-ext", author: "C", content: "ext child", likes: 1 }]
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    // 提交全量清零
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: [],
        roots: []
      }, { DB: d1, BUCKET: bucket })
    );

    assert.equal(r2Store.has(mainThreadKey), true, "防删归档模式下主 R2 旧楼中楼对象必须保留");
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n, 1);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM comments WHERE content_pk = ? AND is_deleted = 0`).get(CONTENT_PK).n, 0);
    assert.equal(sqlite.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 0);
    assert.ok(sqlite.prepare(`SELECT archived_comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).archived_comment_count >= 2);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM child_comment_blobs WHERE content_pk = ?`).get(CONTENT_PK).n, 1);
    assert.equal(remoteSqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n, 1);
    assert.equal((await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r-main-legacy", d1))).length, 1);
    const archivedRoots = await runWithDb(d1, () => commentsModule.listRootComments(d1, CONTENT_PK, {}, bucket));
    assert.ok(archivedRoots.length >= 2);
    assert.ok(archivedRoots.every(r => r.is_deleted === 1));
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[P1-3][P2-1] R2 批量删失败保留 comment_threads 行、部分成功按 <=90 参数分块删，以及 childcomments /v2/ 边缘缓存升版", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  workerModules.auth.invalidateExternalTargetsCache();

  // 1) 20 个线程清零时 bucket.delete(batch) 抛错 -> 必须保留全部 20 行 comment_threads 供重试
  const r2Store = new Map();
  for (let i = 0; i < 20; i++) {
    const rid = `r-fail-${i}`;
    r2Store.set(`childcomments/${rid}.json`, JSON.stringify({ children: [{ id: `c-${i}` }], complete: true }));
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES (?, ?, NULL, 'U', 'text', 1, 'h', ?, ?, 0)
    `).run(rid, CONTENT_PK, NOW_ISO, NOW_ISO);
    sqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES (?, ?, ?, 1, 1, 'th', 'ih', '[]', ?)
    `).run(rid, CONTENT_PK, `childcomments/${rid}.json`, NOW_ISO);
  }
  const failingBucket = {
    async get(k) { const v = r2Store.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { r2Store.set(k, String(v)); },
    async delete() { throw new Error("R2 bulk delete error"); }
  };
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({ contentPk: CONTENT_PK, partial: false, allRootIds: [], roots: [] }, { DB: d1, BUCKET: failingBucket })
  );
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n,
    20,
    "防删归档全量清零不触发 bucket.delete 并保留全部 20 行 comment_threads"
  );

  // 2) 1015 个线程全量清零：防删归档模式下既不触发 R2 批量删除也不删 comment_threads（无子请求风险）
  const { sqlite: s2, d1: d1_2 } = createMemoryDb();
  seedContent(s2);
  const insertRootStmt = s2.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
    VALUES (?, ?, NULL, 'U', 'text', 1, 'h', ?, ?, 0)
  `);
  const insertThreadStmt = s2.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES (?, ?, ?, 1, 1, 'th', 'ih', '[]', ?)
  `);
  s2.transaction(() => {
    for (let i = 0; i < 1015; i++) {
      const rid = `r-chunk-${i}`;
      insertRootStmt.run(rid, CONTENT_PK, NOW_ISO, NOW_ISO);
      insertThreadStmt.run(rid, CONTENT_PK, `childcomments/${rid}.json`, NOW_ISO);
    }
  })();

  let bucketDeleteCount = 0;
  const noDeleteBucket = {
    async get() { return null; },
    async put() {},
    async delete() {
      bucketDeleteCount++;
      throw new Error("should not call bucket.delete during archival full-clear");
    }
  };
  const threadDeleteParamCounts = [];
  const wrappedD1 = {
    prepare(sql) {
      const stmt = d1_2.prepare(sql);
      if (/DELETE FROM comment_threads/i.test(sql)) {
        return {
          bind(...params) {
            threadDeleteParamCounts.push(params.length);
            return stmt.bind(...params);
          }
        };
      }
      return stmt;
    },
    batch: stmts => d1_2.batch(stmts)
  };
  await runWithDb(wrappedD1, () =>
    commentsModule.replaceCommentsByRoot({ contentPk: CONTENT_PK, partial: false, allRootIds: [], roots: [] }, { DB: wrappedD1, BUCKET: noDeleteBucket })
  );
  assert.equal(bucketDeleteCount, 0);
  assert.equal(threadDeleteParamCounts.length, 0);
  assert.equal(
    s2.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n,
    1015,
    "1015 个线程索引在全量清零时均应保留"
  );

  // 3) P2-1: childcomments/* 边缘缓存 URL 必须带 /v2/ 前缀（自然淘汰旧 86400s 缓存）
  const edgeStore = new Map();
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) { const hit = edgeStore.get(String(url)); return hit ? new Response(hit) : undefined; },
      async put(url, res) { edgeStore.set(String(url), await res.text()); },
      async delete(url) { edgeStore.delete(String(url)); }
    }
  };
  try {
    const v2Key = "childcomments/r-v2-check.json";
    const v2Bucket = {
      async get(k) {
        if (k === v2Key) return { async text() { return JSON.stringify({ children: [{ id: "cv2", content: "hi" }], complete: true }); } };
        return null;
      }
    };
    await runWithDb(d1, () => commentsModule.getChildComments(v2Bucket, "r-v2-check", d1));
    assert.equal(edgeStore.has(`https://r2-edge-cache.internal/v2/${encodeURIComponent(v2Key)}`), true);
    assert.equal(edgeStore.has(`https://r2-edge-cache.internal/${encodeURIComponent(v2Key)}`), false);
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test("[P2-4] 闭评三态 is_complete=2：主库与外部库保留历史楼中楼、不被后续增量同步降级回 0、可正常恢复为 1", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  // 1) 主 D1 + R2 路径：既有历史楼中楼 ch_old，随后遇闭评上报 ch_new + isChildrenClosed: true
  const r2Store = new Map([
    ["childcomments/r-closed.json", JSON.stringify({ children: [{ id: "ch_old", parentId: "r-closed", author: "Old", content: "old", likes: 1 }], complete: false })]
  ]);
  const mainBucket = {
    async get(k) { const v = r2Store.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { r2Store.set(k, String(v)); },
    async delete(k) { r2Store.delete(k); }
  };
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["r-closed", "r-closed-noinline"],
      roots: [
        {
          id: "r-closed",
          author: "Root",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 5,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 3,
          isChildrenComplete: false,
          isChildrenClosed: true,
          children: [{ id: "ch_new", parentId: "r-closed", author: "New", content: "new", likes: 2 }]
        },
        {
          id: "r-closed-noinline",
          author: "Root2",
          authorAvatar: "",
          content: "root2",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 3,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 4,
          isChildrenComplete: false,
          isChildrenClosed: true,
          children: []
        }
      ]
    }, { DB: d1, BUCKET: mainBucket })
  );

  const mergedR2 = JSON.parse(r2Store.get("childcomments/r-closed.json"));
  assert.deepEqual(mergedR2.children.map(c => c.id), ["ch_old", "ch_new"], "闭评必须保留并合并历史楼中楼");
  assert.equal(sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-closed'`).get().is_complete, 2);
  assert.equal(sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-closed-noinline'`).get().is_complete, 2);

  // 后续 hot / 增量同步（跳过子评论：isChildrenComplete=false 且不带 isChildrenClosed）绝不可把 2 降级回 0
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({
      contentPk: CONTENT_PK,
      partial: true,
      roots: [
        {
          id: "r-closed",
          author: "Root",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 6,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 3,
          isChildrenComplete: false,
          children: [{ id: "ch_new", parentId: "r-closed", author: "New", content: "new", likes: 2 }]
        },
        {
          id: "r-closed-noinline",
          author: "Root2",
          authorAvatar: "",
          content: "root2",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 3,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 5,
          isChildrenComplete: false,
          children: []
        }
      ]
    }, { DB: d1, BUCKET: mainBucket })
  );
  assert.equal(sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-closed'`).get().is_complete, 2, "有内联子评的后续增量同步不得降级 is_complete=2");
  assert.equal(sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-closed-noinline'`).get().is_complete, 2, "无内联子评的后续增量同步不得降级 is_complete=2");

  // 后续评论区重开并抓全时，可正常升回 1
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["r-closed", "r-closed-noinline"],
      roots: [{
        id: "r-closed",
        author: "Root",
        authorAvatar: "",
        content: "root",
        img: "",
        time: NOW_ISO,
        location: "",
        likes: 6,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 2,
        isChildrenComplete: true,
        children: [
          { id: "ch_old", parentId: "r-closed", author: "Old", content: "old", likes: 1 },
          { id: "ch_new", parentId: "r-closed", author: "New", content: "new", likes: 2 }
        ]
      }]
    }, { DB: d1, BUCKET: mainBucket })
  );
  assert.equal(sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-closed'`).get().is_complete, 1);

  // 2) 外部 offload 库对称支持 is_complete = 2 且不被后续增量同步降级回 0
  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-p24",
    name: "Turso P24",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-p24.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  r2Store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([offloadTarget]));
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      const sql = req.stmt.sql;
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    await auth.ensureRemoteCommentSchema(offloadTarget);
    remoteSqlite.prepare(`
      INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
      VALUES ('r-ext-closed', ?, ?, 0, ?)
    `).run(CONTENT_PK, JSON.stringify({ children: [{ id: "ch_ext_old", parentId: "r-ext-closed", author: "A", content: "old", likes: 1 }], complete: false }), NOW_ISO);

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-ext-closed"],
        roots: [{
          id: "r-ext-closed",
          author: "ExtRoot",
          authorAvatar: "",
          content: "ext",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 1,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 3,
          isChildrenComplete: false,
          isChildrenClosed: true,
          children: [{ id: "ch_ext_new", parentId: "r-ext-closed", author: "B", content: "new", likes: 1 }]
        }]
      }, { DB: d1, BUCKET: mainBucket })
    );
    const extBlob = JSON.parse(remoteSqlite.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-ext-closed'`).get().payload_json);
    assert.deepEqual(extBlob.children.map(c => c.id), ["ch_ext_old", "ch_ext_new"]);
    assert.equal(remoteSqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-ext-closed'`).get().is_complete, 2);

    // 外部库后续增量同步（无 isChildrenClosed）绝不降级回 0
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: true,
        roots: [{
          id: "r-ext-closed",
          author: "ExtRoot",
          authorAvatar: "",
          content: "ext",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 2,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 3,
          isChildrenComplete: false,
          children: [{ id: "ch_ext_new", parentId: "r-ext-closed", author: "B", content: "new", likes: 1 }]
        }]
      }, { DB: d1, BUCKET: mainBucket })
    );
    assert.equal(remoteSqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-ext-closed'`).get().is_complete, 2);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

// ---------- M5 / M6 / M7 / M11 回归测试 ----------

test("[M6] 闭评重开抓全（complete=true）且 R2 PUT 失败时 is_complete 必须置 0 可重试", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  workerModules.auth.invalidateExternalTargetsCache();

  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
    VALUES ('r-reopen', ?, NULL, 'U', 'root', 1, 'h-r', ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
  sqlite.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES ('r-reopen', ?, 'childcomments/r-reopen.json', 2, 2, 'old-th', 'old-in', '[]', ?)
  `).run(CONTENT_PK, NOW_ISO);

  const r2Store = new Map([
    ["childcomments/r-reopen.json", JSON.stringify({ children: [{ id: "ch_1", parentId: "r-reopen", author: "A", content: "old", likes: 1 }], complete: false })]
  ]);
  let failPut = true;
  const bucket = {
    async get(k) { const v = r2Store.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) {
      if (failPut) throw new Error("R2 put failure");
      r2Store.set(k, String(v));
    },
    async delete(k) { r2Store.delete(k); }
  };

  const payload = {
    contentPk: CONTENT_PK,
    partial: false,
    allRootIds: ["r-reopen"],
    roots: [{
      id: "r-reopen",
      author: "U",
      authorAvatar: "",
      content: "root",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 1,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 2,
      isChildrenComplete: true,
      children: [
        { id: "ch_1", parentId: "r-reopen", author: "A", content: "old", likes: 1 },
        { id: "ch_2", parentId: "r-reopen", author: "B", content: "new", likes: 2 }
      ]
    }]
  };

  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
  const rowFailed = sqlite.prepare(`SELECT is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r-reopen'`).get();
  assert.equal(rowFailed.is_complete, 0, "重开抓全 R2 PUT 失败必须把 is_complete 置 0 以便下轮重试");
  assert.equal(rowFailed.incoming_hash, "");

  failPut = false;
  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
  const rowRecovered = sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r-reopen'`).get();
  assert.equal(rowRecovered.is_complete, 1, "下轮重试成功后应恢复为 is_complete=1");
});

test("[M5][M7][防删归档] 全量清零保留全部已归档楼中楼并将 comment_count 置 0 + offload 0回复历史探测抢救归档", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  // 1) 主库路径：20 条根全量清零时即使 bucket.delete 会抛错也不调用它，保留全部 20 个 R2 对象与 19 行线程索引，comment_count=0 且 archived_comment_count>=20
  const { sqlite: s1, d1: d1_1 } = createMemoryDb();
  seedContent(s1);
  s1.prepare(`UPDATE contents SET comment_count = 0, archived_comment_count = 0 WHERE pk = ?`).run(CONTENT_PK);
  const mainR2 = new Map();
  for (let i = 0; i < 20; i++) {
    const rid = `r-m5-${i}`;
    mainR2.set(`childcomments/${rid}.json`, JSON.stringify({ children: [{ id: `c-${i}` }], complete: true }));
    s1.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES (?, ?, NULL, 'U', 'text', 1, 'h', ?, ?, 0)
    `).run(rid, CONTENT_PK, NOW_ISO, NOW_ISO);
    if (i > 0) {
      s1.prepare(`
        INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
        VALUES (?, ?, ?, 1, 1, 'th', 'ih', '[]', ?)
      `).run(rid, CONTENT_PK, `childcomments/${rid}.json`, NOW_ISO);
    }
  }

  let deleteCalls = 0;
  const mainBucket = {
    async get(k) { const v = mainR2.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { mainR2.set(k, String(v)); },
    async delete() {
      deleteCalls++;
      throw new Error("R2 delete outage");
    }
  };

  await runWithDb(d1_1, () =>
    commentsModule.replaceCommentsByRoot({ contentPk: CONTENT_PK, partial: false, allRootIds: [], roots: [] }, { DB: d1_1, BUCKET: mainBucket })
  );
  assert.equal(deleteCalls, 0);
  assert.equal(s1.prepare(`SELECT COUNT(*) AS n FROM comment_threads WHERE content_pk = ?`).get(CONTENT_PK).n, 19);
  assert.equal(s1.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 0);
  assert.ok(s1.prepare(`SELECT archived_comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).archived_comment_count >= 20);
  assert.equal(mainR2.size, 20, "包括无索引旧根在内的全部 R2 楼中楼对象必须保留");
  const listAfterMainClear = await runWithDb(d1_1, () => commentsModule.listRootComments(d1_1, CONTENT_PK, {}, mainBucket));
  assert.equal(listAfterMainClear.length, 20);
  assert.ok(listAfterMainClear.every(r => r.is_deleted === 1));

  // 2) offload 路径：探测远端旧 blobs / 未删扁平子评论并将缺失子评论标记 isDeleted 归档；全量清零保留全部对象
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  const { sqlite: s2, d1: d1_2 } = createMemoryDb();
  seedContent(s2);
  s2.prepare(`UPDATE contents SET comment_count = 0, archived_comment_count = 0 WHERE pk = ?`).run(CONTENT_PK);
  s2.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
    VALUES ('r-legacy-main', ?, NULL, 'U', 'legacy', 1, 'h', ?, ?, 0)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-m5-m7",
    name: "Turso M5M7",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-m5m7.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const offloadR2 = new Map([
    [auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([offloadTarget])],
    ["childcomments/r-legacy-main.json", JSON.stringify({ children: [{ id: "old-c" }], complete: true })]
  ]);
  const offloadBucket = {
    async get(k) { const v = offloadR2.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { offloadR2.set(k, String(v)); },
    async delete() { throw new Error("offload full-clear must not delete R2"); }
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      const sql = req.stmt.sql;
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    await auth.ensureRemoteCommentSchema(offloadTarget);

    // 2a) offload 0 回复根：外部库仅有旧 child_comment_blobs（r-blob-only）或未删扁平子评论行（r-flat-only）→ 保留历史子评论并标记 isDeleted: true
    remoteSqlite.prepare(`
      INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
      VALUES ('r-blob-only', ?, '{"children":[{"id":"old-b","author":"B","content":"old reply","likes":2}],"complete":true}', 1, ?)
    `).run(CONTENT_PK, NOW_ISO);
    remoteSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES ('c-flat-legacy', ?, 'r-flat-only', 'U', 'flat child', 1, 'hf', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

    const makeZeroRoot = id => ({
      id,
      author: "Root",
      authorAvatar: "",
      content: "root",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 1,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 0,
      isChildrenComplete: true,
      children: []
    });
    await runWithDb(d1_2, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-blob-only", "r-flat-only", "r-brand-new"],
        roots: [makeZeroRoot("r-blob-only"), makeZeroRoot("r-flat-only"), makeZeroRoot("r-brand-new")]
      }, { DB: d1_2, BUCKET: offloadBucket })
    );
    const blobLegacy1 = remoteSqlite.prepare(`SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-blob-only'`).get();
    const blobLegacy2 = remoteSqlite.prepare(`SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-flat-only'`).get();
    const blobBrandNew = remoteSqlite.prepare(`SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-brand-new'`).get();
    const parsed1 = JSON.parse(blobLegacy1.payload_json);
    assert.deepEqual(parsed1.children.map(c => c.id), ["old-b"]);
    assert.equal(parsed1.children[0].isDeleted, true, "外部库旧 blob 子评论被删后必须标为已删除归档");
    assert.equal(blobLegacy1.complete, 1);
    const parsed2 = JSON.parse(blobLegacy2.payload_json);
    assert.deepEqual(parsed2.children.map(c => c.id), ["c-flat-legacy"]);
    assert.equal(parsed2.children[0].isDeleted, true, "外部库扁平子评论行必须迁移归档并标为已删除");
    assert.equal(blobLegacy2.complete, 1);
    assert.equal(blobBrandNew, undefined, "全新 0 回复根仍应跳过写入");

    // 2b) offload 全量清零：保留主 R2 无索引旧根与远端 blob，comment_count 归 0 且 archived_comment_count 保留
    await runWithDb(d1_2, () =>
      commentsModule.replaceCommentsByRoot({ contentPk: CONTENT_PK, partial: false, allRootIds: [], roots: [] }, { DB: d1_2, BUCKET: offloadBucket })
    );
    assert.equal(offloadR2.has("childcomments/r-legacy-main.json"), true);
    assert.equal(s2.prepare(`SELECT comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).comment_count, 0);
    assert.ok(s2.prepare(`SELECT archived_comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK).archived_comment_count >= 1);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[防删归档] 楼中楼部分删除标记/恢复复活/快路径，以及列表详情与统计接口返回已归档计数", async () => {
  workerModules.auth.invalidateExternalTargetsCache();
  const { sqlite, d1 } = createMemoryDb();
  const { bucket, store } = makeTrackedBucket();

  // 1) 创建内容并写入 1 条根评论 + 2 条子评论
  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "T",
      sourceUrl: "https://www.zhihu.com/question/1/answer/1",
      authorName: "A",
      contentHtml: "<p>hello</p>",
      contentMd: "hello",
      excerpt: "hello",
      voteupCount: 1,
      commentCount: 3,
      favoriteCount: 0,
      visitCount: 0
    }, bucket)
  );

  const rootWith = children => ({
    contentPk: CONTENT_PK,
    partial: false,
    allRootIds: ["r1"],
    roots: [{
      id: "r1",
      author: "Root",
      authorAvatar: "",
      content: "root body",
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: children.length,
      isChildrenComplete: true,
      children
    }]
  });

  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      rootWith([childComment("ch1", "first"), childComment("ch2", "second")]),
      { DB: d1, BUCKET: bucket }
    )
  );

  // 2) 原站删除 ch1，仅剩 ch2（complete=true）-> ch1 标记 isDeleted=true，preview 优先存活评论，二次同步命中快路径
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      rootWith([childComment("ch2", "second")]),
      { DB: d1, BUCKET: bucket }
    )
  );
  const afterPartialDel = JSON.parse(store.get("childcomments/r1.json"));
  assert.deepEqual(afterPartialDel.children.map(c => c.id).sort(), ["ch1", "ch2"]);
  const ch1Del = afterPartialDel.children.find(c => c.id === "ch1");
  const ch2Live = afterPartialDel.children.find(c => c.id === "ch2");
  assert.ok(ch1Del && ch2Live);
  assert.equal(ch1Del.isDeleted, true);
  assert.ok(!ch2Live.isDeleted);

  const secondSame = await quietly(() => runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      rootWith([childComment("ch2", "second")]),
      { DB: d1, BUCKET: bucket }
    )
  ));
  assert.equal(secondSame.r2Puts, 0, "带 isDeleted 归档集合重复同输入必须命中快路径");
  assert.equal(secondSame.threadUpserts, 0);

  // 3) 若 ch1 后续恢复可见 -> 清除 isDeleted 标记
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      rootWith([childComment("ch1", "first"), childComment("ch2", "second")]),
      { DB: d1, BUCKET: bucket }
    )
  );
  const afterRevive = JSON.parse(store.get("childcomments/r1.json"));
  assert.deepEqual(afterRevive.children.map(c => c.id).sort(), ["ch1", "ch2"]);
  const ch1Restored = afterRevive.children.find(c => c.id === "ch1");
  assert.ok(ch1Restored);
  assert.ok(!ch1Restored.isDeleted);

  // 4) 原站全量清空 -> upsertContent(commentCount: 0) 保留 archived_comment_count，爬虫读回 prevCommentCount=0，列表/详情/统计接口仍返回已归档总数
  const upAfterZero = await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "T",
      sourceUrl: "https://www.zhihu.com/question/1/answer/1",
      authorName: "A",
      contentHtml: "<p>hello</p>",
      contentMd: "hello",
      excerpt: "hello",
      voteupCount: 1,
      commentCount: 0,
      favoriteCount: 0,
      visitCount: 0
    }, bucket)
  );
  assert.equal(upAfterZero.prevCommentCount, 3);
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      { contentPk: CONTENT_PK, partial: false, allRootIds: [], roots: [] },
      { DB: d1, BUCKET: bucket }
    )
  );

  const dbRow = sqlite.prepare(`SELECT comment_count, archived_comment_count FROM contents WHERE pk = ?`).get(CONTENT_PK);
  assert.equal(dbRow.comment_count, 0);
  assert.equal(dbRow.archived_comment_count, 3);

  const listRes = await runWithDb(d1, () => contentsModule.listContents({ page: 1 }));
  assert.equal(listRes.rows[0].comment_count, 3);
  assert.equal(listRes.rows[0].archived_comment_count, 3);

  const detailRes = await runWithDb(d1, () => contentsModule.getContentDetail(CONTENT_PK));
  assert.equal(detailRes.content.live_comment_count, 0);
  assert.equal(detailRes.content.archived_comment_count, 3);
  assert.equal(detailRes.content.comment_count, 3);

  const statsRes = await runWithDb(d1, () =>
    statsRouteModule.statsRoutes.__call("GET", "/", { url: "http://127.0.0.1/api/stats?fresh=1" })
  );
  assert.equal(statsRes.body.total_comments, 1, "total_comments 应计入已软删归档的根评论");

  const nextSync = await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "1",
      title: "T",
      sourceUrl: "https://www.zhihu.com/question/1/answer/1",
      authorName: "A",
      contentHtml: "<p>hello</p>",
      contentMd: "hello",
      excerpt: "hello",
      voteupCount: 1,
      commentCount: 0,
      favoriteCount: 0,
      visitCount: 0
    }, bucket)
  );
  assert.equal(nextSync.prevCommentCount, 0, "live comment_count 保持 0，下轮增量同步才不会误以为站内仍有 3 条");
});

test("[M11] GET /zhihu-status 在 D1 故障且无 env 写口令兜底时返回 503", async () => {
  const { d1 } = createMemoryDb();
  const brokenD1 = {
    prepare(sql) {
      if (/app_settings/i.test(sql)) {
        return {
          bind: () => ({
            first: async () => { throw new Error("D1 unavailable"); },
            get: async () => { throw new Error("D1 unavailable"); },
            all: async () => { throw new Error("D1 unavailable"); },
            run: async () => { throw new Error("D1 unavailable"); }
          }),
          first: async () => { throw new Error("D1 unavailable"); },
          get: async () => { throw new Error("D1 unavailable"); },
          all: async () => { throw new Error("D1 unavailable"); },
          run: async () => { throw new Error("D1 unavailable"); }
        };
      }
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };
  const emptyBucket = { async get() { return null; }, async put() {}, async delete() {} };
  const res = await runWithDb(brokenD1, () =>
    workerModules.auth.authRoutes.__call("GET", "/zhihu-status", {
      url: "https://zhihu-backup.pages.dev/api/auth/zhihu-status"
    }, { DB: brokenD1, BUCKET: emptyBucket })
  );
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "Auth storage unavailable" });
});

test("[PR2-1][PR2-7] offload 0 回复归档：主 R2 报错保留可重试、主 D1 独有旧子评论迁移归档、查询失败不写死空快照，且保留旧 child_count", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-pr2-p0",
    name: "Turso PR2 P0",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-pr2-p0.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };

  const originalFetch = globalThis.fetch;
  let failRemoteLegacyQuery = false;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      const sql = req.stmt.sql;
      if (failRemoteLegacyQuery && /SELECT root_id FROM child_comment_blobs WHERE content_pk = \?/i.test(sql)) {
        throw new Error("remote legacy query failed");
      }
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  const makeZeroRoot = id => ({
    id,
    author: "Root",
    authorAvatar: "",
    content: "root",
    img: "",
    time: NOW_ISO,
    location: "",
    likes: 1,
    isAuthor: false,
    isTop: false,
    isFeatured: false,
    childCount: 0,
    isChildrenComplete: true,
    children: []
  });

  try {
    await auth.ensureRemoteCommentSchema(offloadTarget);

    // 1) 主库路径 [PR2-7]：0 回复根无 comment_threads 但 comments.child_count = 4 → archivedCount 必须保留 4
    {
      const { sqlite: sMain, d1: d1Main } = createMemoryDb();
      seedContent(sMain);
      sMain.prepare(`
        INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
        VALUES ('r-main-cnt', ?, NULL, 'U', 'root', 1, 'h', 4, ?, ?, 0)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      const mainR2 = new Map();
      const mainBucket = {
        async get(k) { const v = mainR2.get(k); return v === undefined ? null : { async text() { return v; } }; },
        async put(k, v) { mainR2.set(k, String(v)); },
        async delete() {}
      };
      await runWithDb(d1Main, () =>
        commentsModule.replaceCommentsByRoot({
          contentPk: CONTENT_PK,
          partial: false,
          allRootIds: ["r-main-cnt"],
          roots: [makeZeroRoot("r-main-cnt")]
        }, { DB: d1Main, BUCKET: mainBucket })
      );
      const th = sMain.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r-main-cnt'`).get();
      assert.equal(th.child_count, 4, "主路径 0 回复归档必须保留根表旧 child_count");
      assert.equal(th.is_complete, 1);
    }

    // 2) offload 场景：准备主 D1 与主 R2 各类迁移前状态（清除前面主库用例留下的空目标缓存）
    auth.invalidateExternalTargetsCache();
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    // 2a) 主 R2 存在旧回复，但首轮主 R2 读取抛错（r-r2-err）
    sqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r-r2-err', ?, 'childcomments/r-r2-err.json', 3, 0, 'th-old', 'in-old', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);
    // 2b) 主 D1 独有旧扁平子评论（主 R2 missing），且主根有历史 child_count = 5（r-d1-only）
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
      VALUES ('r-d1-only', ?, NULL, 'U', 'root d1', 1, 'h1', 5, ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES ('c-main-flat-1', ?, 'r-d1-only', 'Child', 'from main d1 only', 2, 'hc1', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    // 2c) 主 comment_threads 有 child_count = 6 但 R2/D1 无子行（r-main-th-cnt）
    sqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r-main-th-cnt', ?, 'childcomments/r-main-th-cnt.json', 6, 0, 'th6', 'in6', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);

    const r2Store = new Map([
      [auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([offloadTarget])],
      ["childcomments/r-r2-err.json", JSON.stringify({ children: [{ id: "rescued-r2-1", author: "A", content: "old r2 reply", likes: 9 }], complete: true })]
    ]);
    let failR2Key = "childcomments/r-r2-err.json";
    const bucket = {
      async get(k) {
        if (failR2Key && k === failR2Key) throw new Error("R2 transient read error");
        const v = r2Store.get(k);
        return v === undefined ? null : { async text() { return v; } };
      },
      async put(k, v) { r2Store.set(k, String(v)); },
      async delete() {}
    };

    // 预置远端 existingThread（使 r-r2-err 在报错时可观测到被置为可重试 is_complete=0, incoming_hash=""）
    remoteSqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r-r2-err', ?, 'childcomments/r-r2-err.json', 3, 0, 'th-rem', 'stale-in', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);
    // 2c-bis) 外部库根表已有 child_count=7，但尚无 comment_threads 行且无主库历史（r-remote-cnt）
    remoteSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
      VALUES ('r-remote-cnt', ?, NULL, 'U', 'remote root', 1, 'h-rc', 7, ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

    // 2d) 先模拟远端 legacy 查询失败：不得写死 complete=1 空快照
    failRemoteLegacyQuery = true;
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-r2-err", "r-d1-only", "r-main-th-cnt"],
        roots: [makeZeroRoot("r-r2-err"), makeZeroRoot("r-d1-only"), makeZeroRoot("r-main-th-cnt")]
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(
      remoteSqlite.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-d1-only'`).get(),
      undefined,
      "远端 legacy 查询失败时绝不能写死 complete=1 空快照"
    );
    const r2ErrThAfterQueryFail = remoteSqlite.prepare(`SELECT is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r-r2-err'`).get();
    assert.equal(r2ErrThAfterQueryFail.is_complete, 0);
    assert.equal(r2ErrThAfterQueryFail.incoming_hash, "");
    failRemoteLegacyQuery = false;

    // 2e) 模拟主 D1 legacy 查询失败：同样不得写死 complete=1 空快照
    const failMainLegacyD1 = {
      prepare(sql) {
        if (/SELECT root_id, child_count FROM comment_threads/i.test(sql)) {
          return {
            bind: () => ({ all: async () => { throw new Error("main D1 read outage"); } }),
            all: async () => { throw new Error("main D1 read outage"); }
          };
        }
        return d1.prepare(sql);
      },
      batch: stmts => d1.batch(stmts)
    };
    await runWithDb(failMainLegacyD1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-d1-only"],
        roots: [makeZeroRoot("r-d1-only")]
      }, { DB: failMainLegacyD1, BUCKET: bucket })
    );
    assert.equal(
      remoteSqlite.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-d1-only'`).get(),
      undefined,
      "主 D1 legacy 查询失败时绝不能写死 complete=1 空快照"
    );
    // 但必须留下待重试索引行（is_complete=0, thread_hash="", incoming_hash=""），否则爬虫不会再补抓
    const d1OnlyRetryAfterMainQueryFail = remoteSqlite.prepare(
      `SELECT child_count, is_complete, thread_hash, incoming_hash FROM comment_threads WHERE root_id = 'r-d1-only'`
    ).get();
    assert.equal(d1OnlyRetryAfterMainQueryFail?.is_complete, 0);
    assert.equal(d1OnlyRetryAfterMainQueryFail?.thread_hash, "");
    assert.equal(d1OnlyRetryAfterMainQueryFail?.incoming_hash, "");
    assert.equal(d1OnlyRetryAfterMainQueryFail?.child_count, 5, "待重试行必须保留主 D1 根表历史 child_count");

    // 2f) 正常 D1 + 主 R2 r-r2-err 仍报错：r-r2-err 保持可重试、r-d1-only 捞出主 D1 独有扁平子评论、r-main-th-cnt 保留 child_count=6、r-remote-cnt 保留 child_count=7
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-r2-err", "r-d1-only", "r-main-th-cnt", "r-remote-cnt"],
        roots: [makeZeroRoot("r-r2-err"), makeZeroRoot("r-d1-only"), makeZeroRoot("r-main-th-cnt"), makeZeroRoot("r-remote-cnt")]
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(
      remoteSqlite.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-r2-err'`).get(),
      undefined,
      "主 R2 读取报错时绝不能往外部库落 complete=1 空快照"
    );
    const thErr = remoteSqlite.prepare(`SELECT is_complete, incoming_hash FROM comment_threads WHERE root_id = 'r-r2-err'`).get();
    assert.equal(thErr.is_complete, 0);
    assert.equal(thErr.incoming_hash, "");

    const blobD1Only = remoteSqlite.prepare(`SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-d1-only'`).get();
    const parsedD1Only = JSON.parse(blobD1Only.payload_json);
    assert.deepEqual(parsedD1Only.children.map(c => c.id), ["c-main-flat-1"]);
    assert.equal(parsedD1Only.children[0].isDeleted, true);
    assert.equal(blobD1Only.complete, 1);
    const thD1Only = remoteSqlite.prepare(`SELECT child_count FROM comment_threads WHERE root_id = 'r-d1-only'`).get();
    assert.equal(thD1Only.child_count, 5, "offload 0 回复归档必须保留主 D1 根表旧 child_count");

    const thMainCnt = remoteSqlite.prepare(`SELECT child_count FROM comment_threads WHERE root_id = 'r-main-th-cnt'`).get();
    assert.equal(thMainCnt.child_count, 6, "offload 0 回复归档必须保留 mainLegacyThreadChildCountByRoot");

    const thRemoteCnt = remoteSqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r-remote-cnt'`).get();
    assert.equal(thRemoteCnt?.child_count, 7, "外部库无 comment_threads 且无主库历史时仍必须保留 existingRootChildCount");
    assert.equal(thRemoteCnt?.is_complete, 1);

    // 2g) 主 R2 恢复后重跑同步：r-r2-err 成功抢救出旧 R2 回复并标 isDeleted=true 落盘外部库
    failR2Key = null;
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-r2-err", "r-d1-only", "r-main-th-cnt"],
        roots: [makeZeroRoot("r-r2-err"), makeZeroRoot("r-d1-only"), makeZeroRoot("r-main-th-cnt")]
      }, { DB: d1, BUCKET: bucket })
    );
    const blobRecovered = remoteSqlite.prepare(`SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-r2-err'`).get();
    const parsedRecovered = JSON.parse(blobRecovered.payload_json);
    assert.deepEqual(parsedRecovered.children.map(c => c.id), ["rescued-r2-1"]);
    assert.equal(parsedRecovered.children[0].isDeleted, true);
    assert.equal(blobRecovered.complete, 1);
    const childrenAfterRecover = await runWithDb(d1, () =>
      commentsModule.getChildComments(bucket, "r-r2-err", d1)
    );
    assert.deepEqual(childrenAfterRecover.map(c => c.id), ["rescued-r2-1"]);
    assert.equal(childrenAfterRecover[0].isDeleted, true);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-2][PR2-8] listRootComments 与 /root-comments 的 live_only=1 过滤（含 offload），且 D1 预览优先展示存活回复", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const contentsRoute = await loadTs(
    path.join(workerSrc, "routes", "contents.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );

  // 1) 主 D1：50 条高赞已删归档根 + 3 条低赞存活根，外加 D1 扁平子评论（前 2 条已删、第 3 条存活）
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  for (let i = 0; i < 50; i++) {
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES (?, ?, NULL, 'Del', 'deleted root', ?, ?, ?, ?, 1)
    `).run(`del-${i}`, CONTENT_PK, 1000 + i, `hd-${i}`, NOW_ISO, NOW_ISO);
  }
  for (let i = 0; i < 3; i++) {
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
      VALUES (?, ?, NULL, 'Live', 'live root', ?, ?, ?, ?, ?, 0)
    `).run(`live-${i}`, CONTENT_PK, 10 + i, `hl-${i}`, i === 0 ? 3 : 0, NOW_ISO, NOW_ISO);
  }
  // live-0 下无 comment_threads：最早 2 条子评论已删，第 3 条存活 → 预览必须优先展示存活回复
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
    VALUES
      ('ch-del-1', ?, 'live-0', 'C1', 'deleted reply 1', 1, 'hc1', '2024-01-01T00:00:01.000Z', ?, 1),
      ('ch-del-2', ?, 'live-0', 'C2', 'deleted reply 2', 1, 'hc2', '2024-01-01T00:00:02.000Z', ?, 1),
      ('ch-live-3', ?, 'live-0', 'C3', 'surviving reply 3', 1, 'hc3', '2024-01-01T00:00:03.000Z', ?, 0)
  `).run(CONTENT_PK, NOW_ISO, CONTENT_PK, NOW_ISO, CONTENT_PK, NOW_ISO);

  // 前端不传 live_only：仍看到高赞已删归档根
  const frontendRes = await runWithDb(d1, () =>
    contentsRoute.contentRoutes.__call("GET", "/:pk/root-comments", {
      params: { pk: CONTENT_PK },
      url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=50`
    }, { DB: d1 })
  );
  assert.equal(frontendRes.status, 200);
  assert.equal(frontendRes.body.data.length, 50);
  assert.ok(frontendRes.body.data.every(r => r.is_deleted === 1));

  // 爬虫传 live_only=1：直接跳过 50 条已删归档，返回全部 3 条存活根
  const crawlerRes = await runWithDb(d1, () =>
    contentsRoute.contentRoutes.__call("GET", "/:pk/root-comments", {
      params: { pk: CONTENT_PK },
      url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=50&live_only=1`
    }, { DB: d1 })
  );
  assert.equal(crawlerRes.status, 200);
  assert.deepEqual(crawlerRes.body.data.map(r => r.id), ["live-2", "live-1", "live-0"]);
  const live0 = crawlerRes.body.data.find(r => r.id === "live-0");
  assert.equal(live0.preview_replies[0].id, "ch-live-3", "D1 兜底预览必须优先展示存活回复");

  // 1b) 主库 live_only=1 返回现网 child_count，而前端不传 live_only 仍保留已删归档水位
  {
    const { sqlite: sMainCnt, d1: d1MainCnt } = createMemoryDb();
    seedContent(sMainCnt);
    const mainR2 = new Map();
    const mainBucket = {
      async get(k) { const v = mainR2.get(k); return v === undefined ? null : { async text() { return v; } }; },
      async put(k, v) { mainR2.set(k, String(v)); },
      async delete() {}
    };
    const archived100 = Array.from({ length: 100 }, (_, i) => childComment(`arch-${i}`, `archived ${i}`));
    const liveOne = childComment("live-only-1", "live reply");
    const buildPayload = (children, childCount = children.length) => ({
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["r-arch-cnt"],
      roots: [{
        id: "r-arch-cnt",
        author: "Root",
        authorAvatar: "",
        content: "root",
        img: "",
        time: NOW_ISO,
        location: "",
        likes: 10,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount,
        isChildrenComplete: true,
        children
      }]
    });
    await runWithDb(d1MainCnt, () =>
      commentsModule.replaceCommentsByRoot(buildPayload([...archived100, liveOne]), { DB: d1MainCnt, BUCKET: mainBucket })
    );
    await runWithDb(d1MainCnt, () =>
      commentsModule.replaceCommentsByRoot(buildPayload([liveOne]), { DB: d1MainCnt, BUCKET: mainBucket })
    );
    const mainFrontend = await runWithDb(d1MainCnt, () =>
      commentsModule.listRootComments(d1MainCnt, CONTENT_PK, { limit: 10, offset: 0 }, mainBucket)
    );
    const mainCrawler = await runWithDb(d1MainCnt, () =>
      commentsModule.listRootComments(d1MainCnt, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, mainBucket)
    );
    assert.equal(mainFrontend[0].child_count, 101, "主库前端展示 child_count 必须保持 101");
    assert.equal(mainCrawler[0].child_count, 1, "主库爬虫 live_only=1 必须返回现网 child_count=1");

    // 现网最后 1 条回复也被删光 → comments.child_count 如实归 0，comment_threads 保留 101
    await runWithDb(d1MainCnt, () =>
      commentsModule.replaceCommentsByRoot(buildPayload([], 0), { DB: d1MainCnt, BUCKET: mainBucket })
    );
    const mainFrontendZero = await runWithDb(d1MainCnt, () =>
      commentsModule.listRootComments(d1MainCnt, CONTENT_PK, { limit: 10, offset: 0 }, mainBucket)
    );
    const mainCrawlerZero = await runWithDb(d1MainCnt, () =>
      commentsModule.listRootComments(d1MainCnt, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, mainBucket)
    );
    assert.equal(mainFrontendZero[0].child_count, 101);
    assert.equal(mainCrawlerZero[0].child_count, 0);
  }

  // 2) offload 混合/远端路径：live_only=1 同样过滤已删根评论
  auth.invalidateExternalTargetsCache();
  const remoteSqlite = new Database(":memory:");
  const offloadTarget = {
    id: "ext-live-only",
    name: "Turso LiveOnly",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-live-only.example.com",
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const offloadBucket = {
    async get(k) {
      if (k === auth.R2_EXTERNAL_TARGETS_KEY) {
        return { async text() { return JSON.stringify([offloadTarget]); } };
      }
      return null;
    },
    async put() {},
    async delete() {}
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
      const st = remoteSqlite.prepare(req.stmt.sql);
      if (st.reader) {
        const cols = st.columns().map(c => ({ name: c.name }));
        const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = st.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };
  try {
    await auth.ensureRemoteCommentSchema(offloadTarget);
    const { sqlite: sOff, d1: d1Off } = createMemoryDb();
    seedContent(sOff);
    // 主 D1 放 1 条已删 + 1 条存活（验证 offset=1 混合过渡态 mainIds 也只计存活根）
    sOff.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES
        ('m-del', ?, NULL, 'U', 'md', 999, 'hmd', ?, ?, 1),
        ('m-live', ?, NULL, 'U', 'ml', 50, 'hml', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO, CONTENT_PK, NOW_ISO, NOW_ISO);
    remoteSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted)
      VALUES
        ('r-del', ?, NULL, 'U', 'rd', 888, 'hrd', ?, ?, 1),
        ('r-live', ?, NULL, 'U', 'rl', 20, 'hrl', ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO, CONTENT_PK, NOW_ISO, NOW_ISO);

    const offLive = await runWithDb(d1Off, () =>
      commentsModule.listRootComments(d1Off, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, offloadBucket)
    );
    assert.deepEqual(offLive.map(r => r.id), ["m-live", "r-live"]);

    const offPage2 = await runWithDb(d1Off, () =>
      commentsModule.listRootComments(d1Off, CONTENT_PK, { limit: 10, offset: 1, liveOnly: true }, offloadBucket)
    );
    assert.deepEqual(offPage2.map(r => r.id), ["r-live"], "offset=1 混合过渡态按 live_only=1 精准切到 r-live");

    // 2b) offload 路径 live_only=1 返回现网 child_count（t.child_count=101, c.child_count=1）
    const remoteRootSql = `
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
      VALUES ('r-off-arch', ?, NULL, 'U', 'off root', 9999, 'h-oa', 1, ?, ?, 0)
    `;
    remoteSqlite.prepare(remoteRootSql).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    remoteSqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r-off-arch', ?, 'childcomments/r-off-arch.json', 101, 1, 'th-oa', 'in-oa', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);
    const { d1: d1OffOnly } = createMemoryDb();
    const offFrontend = await runWithDb(d1OffOnly, () =>
      commentsModule.listRootComments(d1OffOnly, CONTENT_PK, { limit: 10, offset: 0 }, offloadBucket)
    );
    const offCrawler = await runWithDb(d1OffOnly, () =>
      commentsModule.listRootComments(d1OffOnly, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, offloadBucket)
    );
    const frontRow = offFrontend.find(r => r.id === "r-off-arch");
    const crawlRow = offCrawler.find(r => r.id === "r-off-arch");
    assert.equal(frontRow?.child_count, 101, "offload 前端不传 live_only 必须展示 101");
    assert.equal(crawlRow?.child_count, 1, "offload 爬虫 live_only=1 必须返回现网 child_count=1");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-3] recommend 与 following 使用 live_comment_count 触发零评风控预警，同时保留归档展示计数", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { sqlite, d1 } = createMemoryDb();

  const recommendModule = await loadTs(path.join(workerSrc, "services", "recommend.ts"));
  const followingModule = await loadTs(path.join(workerSrc, "services", "following.ts"));

  // 种子：高赞 (1500)、现网 comment_count = 0、归档 archived_comment_count = 200 的答主内容
  sqlite.prepare(`
    INSERT INTO contents (
      pk, source_type, source_id, title, question_id, question_title, source_url,
      author_name, author_url_token, excerpt, content_hash,
      voteup_count, comment_count, archived_comment_count, favorite_count, visit_count,
      is_deleted, is_collapsed, is_labeled, first_seen_at, last_seen_at
    ) VALUES (
      'answer:risk-zero', 'answer', 'risk-zero', '高赞被清评回答', 'q1', '高赞被清评问题', 'https://www.zhihu.com/question/q1/answer/risk-zero',
      '答主A', 'author-a', '普通文本不含敏感词', 'hash-rz',
      1500, 0, 200, 10, 1000,
      0, 0, 0, ?, ?
    ), (
      'answer:sim-peer', 'answer', 'sim-peer', '同答主另一篇', 'q1', '高赞被清评问题', 'https://www.zhihu.com/question/q1/answer/sim-peer',
      '答主A', 'author-a', '相似内容', 'hash-sp',
      2000, 0, 80, 10, 1000,
      0, 0, 0, ?, ?
    )
  `).run(NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO);

  const r2Map = new Map([
    ["meta/followed_users.json", JSON.stringify({
      "author-a": {
        url_token: "author-a",
        name: "答主A",
        answer_count: 10,
        articles_count: 0,
        sync_mode: "default"
      }
    })]
  ]);
  const bucket = {
    async get(k) { const v = r2Map.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { r2Map.set(k, String(v)); },
    async delete() {}
  };

  // 1) recommend.getRecommendFeed（内部调 buildScoredPool）
  const recFeed = await runWithDb(d1, () =>
    recommendModule.getRecommendFeed({ DB: d1, BUCKET: bucket, ZHIHU_USERNAME: "me" }, { channel: "risk", limit: 20, seed: 1 })
  );
  const recItem = recFeed.data.find(x => x.pk === "answer:risk-zero");
  assert.ok(recItem);
  assert.equal(recItem.comment_count, 200, "前端展示 comment_count 必须保留归档水位 200");
  assert.equal(recItem.live_comment_count, 0);
  assert.ok(recItem.risk_tags.some(t => t.includes("千赞零评")), `recommend 必须命中千赞零评预警，实际=${JSON.stringify(recItem.risk_tags)}`);

  // 2) recommend.getSimilarContents
  const simRes = await runWithDb(d1, () => recommendModule.getSimilarContents("answer:sim-peer"));
  const simItem = simRes.data.find(x => x.pk === "answer:risk-zero");
  assert.ok(simItem);
  assert.equal(simItem.comment_count, 200);
  assert.ok(simItem.risk_tags.some(t => t.includes("千赞零评")));

  // 3) recommend.assessContentWithWorkersAI prompt 体现现网 0 评论 / 归档 200 评论，且缓存键按 v2 + wiped 区分
  let aiCallCount = 0;
  let capturedPrompt = "";
  r2Map.set(
    "meta/ai-risk/answer_risk-zero.hash-rz.json",
    JSON.stringify({ model: "old", analysis: "stale pre-v2 cache" })
  );
  const mockAiEnv = {
    DB: d1,
    BUCKET: bucket,
    AI: {
      run: async (_model, opts) => {
        aiCallCount++;
        capturedPrompt = String(opts?.messages?.[1]?.content || "");
        return { response: `run-${aiCallCount}: ${capturedPrompt.slice(0, 20)}` };
      }
    }
  };
  const aiRes = await runWithDb(d1, () => recommendModule.assessContentWithWorkersAI(mockAiEnv, "answer:risk-zero"));
  assert.equal(aiRes.ok, true);
  assert.equal(aiCallCount, 1, "旧版无 .v2 缓存不得命中，必须重新鉴定");
  assert.ok(aiRes.risk_tags.some(t => t.includes("千赞零评")));
  assert.match(capturedPrompt, /现网 0 评论 \/ 归档 200 评论/);
  assert.equal(
    r2Map.has("meta/ai-risk/answer_risk-zero.hash-rz.v2.wiped.json"),
    true,
    "清评态必须写入带 .v2.wiped.json 后缀的缓存键"
  );

  // 未清评（live=200, archived=200）时使用 .v2.json，不与清评态共用缓存
  sqlite.prepare(`UPDATE contents SET comment_count = 200 WHERE pk = 'answer:risk-zero'`).run();
  const aiResLive = await runWithDb(d1, () => recommendModule.assessContentWithWorkersAI(mockAiEnv, "answer:risk-zero"));
  assert.equal(aiResLive.ok, true);
  assert.equal(aiCallCount, 2, "清评状态变化后即使 content_hash 不变也必须重新鉴定");
  assert.equal(r2Map.has("meta/ai-risk/answer_risk-zero.hash-rz.v2.json"), true);

  // 切回清评态命中之前的 .v2.wiped.json 缓存（不再消耗 AI 调用）
  sqlite.prepare(`UPDATE contents SET comment_count = 0 WHERE pk = 'answer:risk-zero'`).run();
  const aiResCachedWiped = await runWithDb(d1, () => recommendModule.assessContentWithWorkersAI(mockAiEnv, "answer:risk-zero"));
  assert.equal(aiResCachedWiped.cached, true);
  assert.equal(aiCallCount, 2);

  // 4) following.getFollowedUserContents & listFollowingFeed
  const userContents = await runWithDb(d1, () =>
    followingModule.getFollowedUserContents(bucket, "author-a", { onlyRisk: true })
  );
  const userItem = userContents.data.find(x => x.pk === "answer:risk-zero");
  assert.ok(userItem);
  assert.equal(userItem.comment_count, 200);
  assert.ok(userItem.risk_tags.some(t => t.includes("千赞零评")));

  const followFeed = await runWithDb(d1, () =>
    followingModule.listFollowingFeed(bucket, { onlyRisk: true })
  );
  const feedItem = followFeed.data.find(x => x.pk === "answer:risk-zero");
  assert.ok(feedItem);
  assert.equal(feedItem.comment_count, 200);
  assert.ok(feedItem.risk_tags.some(t => t.includes("千赞零评")));
});

test("[PR2-4] contents.ts upsertContent 更新 archived_comment_count 并发交错写入不回滚", async () => {
  const { sqlite, d1 } = createMemoryDb();
  const bucket = { async get() { return null; }, async put() {}, async delete() {} };

  const baseInput = {
    sourceType: "answer",
    sourceId: "race-1",
    title: "T",
    sourceUrl: "https://www.zhihu.com/question/1/answer/race-1",
    authorName: "A",
    contentHtml: "<p>v1</p>",
    contentMd: "v1",
    excerpt: "v1",
    voteupCount: 10,
    commentCount: 5,
    favoriteCount: 1,
    visitCount: 20
  };
  await runWithDb(d1, () => contentsModule.upsertContent(baseInput, bucket));

  // 模拟在 upsertContent SELECT 读到 archived_comment_count=5 之后、UPDATE 执行之前，
  // 并发的 replaceCommentsByRoot 把库里 archived_comment_count 抬高到了 88
  let bumpedDuringRace = false;
  const raceD1 = {
    prepare(sql) {
      if (!bumpedDuringRace && /^\s*UPDATE contents\b/i.test(sql)) {
        bumpedDuringRace = true;
        sqlite.prepare(`UPDATE contents SET archived_comment_count = 88 WHERE pk = 'answer:race-1'`).run();
      }
      return d1.prepare(sql);
    },
    batch(stmts) {
      if (!bumpedDuringRace && stmts.some(s => /^\s*UPDATE contents\b/i.test(s.sql))) {
        bumpedDuringRace = true;
        sqlite.prepare(`UPDATE contents SET archived_comment_count = 88 WHERE pk = 'answer:race-1'`).run();
      }
      return d1.batch(stmts);
    }
  };

  // 1) counterChanges 分支并发交错：archived_comment_count 必须保持 88 不回滚
  await runWithDb(raceD1, () =>
    contentsModule.upsertContent({ ...baseInput, voteupCount: 11, commentCount: 0 }, bucket)
  );
  assert.equal(bumpedDuringRace, true);
  assert.equal(
    sqlite.prepare(`SELECT archived_comment_count FROM contents WHERE pk = 'answer:race-1'`).get().archived_comment_count,
    88,
    "counterChanges 分支不得把并发抬高的 archived_comment_count 回滚成 5"
  );

  // 2) bodyChanges 分支并发交错：同样抬高到 120 后，archived_comment_count 必须保持 120
  bumpedDuringRace = false;
  sqlite.prepare(`UPDATE contents SET archived_comment_count = 88 WHERE pk = 'answer:race-1'`).run();
  const raceBodyD1 = {
    prepare(sql) {
      return d1.prepare(sql);
    },
    batch(stmts) {
      if (!bumpedDuringRace && stmts.some(s => /^\s*UPDATE contents\b/i.test(s.sql))) {
        bumpedDuringRace = true;
        sqlite.prepare(`UPDATE contents SET archived_comment_count = 120 WHERE pk = 'answer:race-1'`).run();
      }
      return d1.batch(stmts);
    }
  };
  await runWithDb(raceBodyD1, () =>
    contentsModule.upsertContent({ ...baseInput, contentHtml: "<p>v2</p>", contentMd: "v2", commentCount: 0 }, bucket)
  );
  assert.equal(bumpedDuringRace, true);
  assert.equal(
    sqlite.prepare(`SELECT archived_comment_count FROM contents WHERE pk = 'answer:race-1'`).get().archived_comment_count,
    120,
    "bodyChanges 分支不得把并发抬高的 archived_comment_count 回滚成 88"
  );
});

test("[PR2-10] auth.ts 外部存储 /test 慢探测期间并发编辑/新增/删除不会覆盖或复活，且拒绝旧时间戳覆盖", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { sqlite, d1 } = createMemoryDb();
  const r2Store = new Map();
  const bucket = {
    async get(k) { const v = r2Store.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { r2Store.set(k, String(v)); }
  };
  const env = { API_SECRET: "unit-secret", BUCKET: bucket };
  const authHeaders = { authorization: "Bearer unit-secret" };
  const call = (method, p, init) => runWithDb(d1, () => auth.authRoutes.__call(method, p, init, env));

  // 创建目标 A
  const createA = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: { name: "Target A", provider: "turso", endpointUrl: "https://a.turso.io", authToken: "tokA", syncScopes: ["comments"] }
  });
  const idA = createA.body.target.id;

  const originalFetch = globalThis.fetch;
  let releaseProbe;
  let probeStartedResolve;
  const probeStarted = new Promise(r => { probeStartedResolve = r; });

  try {
    globalThis.fetch = async () => {
      probeStartedResolve();
      await new Promise(r => { releaseProbe = r; });
      return { ok: true, status: 200, json: async () => ({ results: [{ type: "ok" }] }), text: async () => "" };
    };

    // 1) 发起针对 A 的慢探测，在探测等待期间并发重命名 A 并新增 B
    const testPromise = call("POST", "/external-targets/test", {
      headers: authHeaders,
      body: { id: idA }
    });
    await probeStarted;

    await call("POST", "/external-targets", {
      headers: authHeaders,
      body: { id: idA, name: "Target A Renamed", provider: "turso", endpointUrl: "https://a.turso.io", syncScopes: ["comments"] }
    });
    await call("POST", "/external-targets", {
      headers: authHeaders,
      body: { name: "Target B", provider: "turso", endpointUrl: "https://b.turso.io", authToken: "tokB", syncScopes: ["contents"] }
    });

    releaseProbe();
    const testRes = await testPromise;
    assert.equal(testRes.status, 200);
    assert.equal(testRes.body.ok, true);

    auth.invalidateExternalTargetsCache();
    const afterConcurrentEdit = await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket));
    assert.equal(afterConcurrentEdit.length, 2, "新增的目标 B 不得被探测写回覆盖丢失");
    const targetA = afterConcurrentEdit.find(t => t.id === idA);
    assert.equal(targetA.name, "Target A Renamed", "并发重命名不得被探测前的旧快照覆盖");
    assert.equal(targetA.endpointUrl, "https://a.turso.io");
    assert.equal(targetA.lastTestOk, true, "并发只改非连接字段时必须正常写回本次探测结果");

    // 1b) 探测期间并发修改该目标的 endpointUrl / authToken：探测结果不得贴到新连接配置上
    const createE = await call("POST", "/external-targets", {
      headers: authHeaders,
      body: { name: "Target E", provider: "turso", endpointUrl: "https://e.turso.io", authToken: "tokE", syncScopes: ["comments"] }
    });
    const idE = createE.body.target.id;
    let probeStartedEResolve;
    const probeStartedE = new Promise(r => { probeStartedEResolve = r; });
    globalThis.fetch = async () => {
      probeStartedEResolve();
      await new Promise(r => { releaseProbe = r; });
      return { ok: true, status: 200, json: async () => ({ results: [{ type: "ok" }] }), text: async () => "" };
    };
    const testChangedPromise = call("POST", "/external-targets/test", {
      headers: authHeaders,
      body: { id: idE }
    });
    await probeStartedE;
    const editE = await call("POST", "/external-targets", {
      headers: authHeaders,
      body: { id: idE, name: "Target E Renamed", provider: "turso", endpointUrl: "https://e-changed.turso.io", authToken: "tokE2", syncScopes: ["comments"] }
    });
    assert.equal(editE.status, 200);
    releaseProbe();
    const testChangedRes = await testChangedPromise;
    assert.equal(testChangedRes.status, 200);
    assert.equal(testChangedRes.body.ok, true, "探测本身仍要正常返回结果");
    assert.equal(testChangedRes.body.target, undefined, "连接配置已被并发修改时必须跳过写回");

    auth.invalidateExternalTargetsCache();
    const afterConnEdit = await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket));
    const targetE = afterConnEdit.find(t => t.id === idE);
    assert.equal(targetE.endpointUrl, "https://e-changed.turso.io", "并发编辑后的新连接配置必须保留");
    assert.equal(targetE.authToken, "tokE2");
    assert.equal(targetE.lastTestAt, null, "旧配置的探测结果不得污染新配置 lastTestAt");
    assert.equal(targetE.lastTestOk, null, "旧配置的探测结果不得污染新配置 lastTestOk");
    assert.equal(targetE.lastTestMsg, null, "旧配置的探测结果不得污染新配置 lastTestMsg");

    // 1c) 前端编辑表单携带未保存的草稿配置点「先测试连接」：返回草稿探测结果，但不覆写已保存目标的 lastTest*
    auth.invalidateExternalTargetsCache();
    const beforeDraftTest = (await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket))).find(t => t.id === idA);
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ results: [{ type: "ok" }] }), text: async () => "" });
    const draftTestRes = await call("POST", "/external-targets/test", {
      headers: authHeaders,
      body: { id: idA, endpointUrl: "https://a-draft.turso.io", authToken: "tokDraft" }
    });
    assert.equal(draftTestRes.status, 200);
    assert.equal(draftTestRes.body.ok, true);
    assert.equal(draftTestRes.body.target, undefined, "草稿配置的探测结果不得写回已保存目标");
    auth.invalidateExternalTargetsCache();
    const afterDraftTest = (await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket))).find(t => t.id === idA);
    assert.equal(afterDraftTest.endpointUrl, "https://a.turso.io", "草稿配置不得被 /test 落库");
    assert.equal(afterDraftTest.authToken, "tokA", "草稿 token 不得被 /test 落库");
    assert.equal(afterDraftTest.lastTestAt, beforeDraftTest.lastTestAt, "草稿探测不得覆写已保存目标的 lastTestAt");
    assert.equal(afterDraftTest.lastTestOk, beforeDraftTest.lastTestOk, "草稿探测不得覆写已保存目标的 lastTestOk");
    assert.equal(afterDraftTest.lastTestMsg, beforeDraftTest.lastTestMsg, "草稿探测不得覆写已保存目标的 lastTestMsg");

    // 清理临时目标 E，保持后续并发删除/新增用例的原始目标数量假设
    const deleteE = await call("POST", "/external-targets/delete", {
      headers: authHeaders,
      body: { id: idE }
    });
    assert.equal(deleteE.status, 200);

    // 2) 探测期间并发删除目标 A：探测结束后跳过写回，绝不复活 A
    let probeStarted2Resolve;
    const probeStarted2 = new Promise(r => { probeStarted2Resolve = r; });
    globalThis.fetch = async () => {
      probeStarted2Resolve();
      await new Promise(r => { releaseProbe = r; });
      return { ok: true, status: 200, json: async () => ({ results: [{ type: "ok" }] }), text: async () => "" };
    };
    const testDeletePromise = call("POST", "/external-targets/test", {
      headers: authHeaders,
      body: { id: idA }
    });
    await probeStarted2;
    await call("POST", "/external-targets/delete", {
      headers: authHeaders,
      body: { id: idA }
    });
    releaseProbe();
    const testAfterDelRes = await testDeletePromise;
    assert.equal(testAfterDelRes.status, 200);
    assert.equal(testAfterDelRes.body.target, undefined);

    auth.invalidateExternalTargetsCache();
    const afterConcurrentDelete = await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket));
    assert.equal(afterConcurrentDelete.some(t => t.id === idA), false, "探测期间已删除的目标 A 绝不可复活");
    assert.equal(afterConcurrentDelete.length, 1);

    // 3) saveExternalTargetsRaw 显式 CAS：过期 expectedUpdatedAt 与较旧时间戳必抛 ExternalTargetsConflictError，不覆盖 R2 且失效缓存
    await assert.rejects(
      () => runWithDb(d1, () => auth.saveExternalTargetsRaw(bucket, [], { expectedUpdatedAt: "2020-01-01T00:00:00.000Z" })),
      err => err instanceof auth.ExternalTargetsConflictError && err.code === "CONFLICT"
    );
    await assert.rejects(
      () => runWithDb(d1, () => auth.saveExternalTargetsRaw(bucket, [], { expectedUpdatedAt: null })),
      err => err instanceof auth.ExternalTargetsConflictError && err.code === "CONFLICT"
    );

    const beforeConflictR2 = r2Store.get(auth.R2_EXTERNAL_TARGETS_KEY);
    sqlite.prepare(`UPDATE app_settings SET updated_at = '2099-01-01T00:00:00.000Z' WHERE key = ?`).run(auth.EXTERNAL_TARGETS_KEY);
    await assert.rejects(
      () => runWithDb(d1, () => auth.saveExternalTargetsRaw(bucket, [])),
      err => err instanceof auth.ExternalTargetsConflictError
    );
    assert.equal(r2Store.get(auth.R2_EXTERNAL_TARGETS_KEY), beforeConflictR2, "CAS 冲突时绝不可覆盖 R2");
    const stillKept = await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket));
    assert.equal(stillKept.length, 1, "CAS 冲突失效缓存后仍应读出原有目标");

    // 4) 跨 isolate 并发 CAS：单次瞬时冲突自动重试成功；持续冲突耗尽重试返回 HTTP 409（绝不假报 ok:true）
    let injectConflicts = 1;
    const casRaceD1 = {
      prepare(sql) {
        const stmt = d1.prepare(sql);
        if (/UPDATE app_settings\s+SET value = \?, updated_at = \?\s+WHERE key = \? AND updated_at = \?/i.test(sql)) {
          return {
            bind(...params) {
              const bound = stmt.bind(...params);
              return {
                first: () => bound.first(),
                all: () => bound.all(),
                execute: () => bound.execute(),
                run: async () => {
                  if (injectConflicts > 0) {
                    injectConflicts--;
                    // 模拟另一 isolate 抢先更新了 updated_at，导致本次 CAS changes=0
                    sqlite.prepare(`UPDATE app_settings SET updated_at = '2099-02-01T00:00:00.000Z' WHERE key = ?`).run(auth.EXTERNAL_TARGETS_KEY);
                    return { success: true, meta: { changes: 0 } };
                  }
                  return bound.run();
                }
              };
            }
          };
        }
        return stmt;
      },
      batch: stmts => d1.batch(stmts)
    };
    const retryOkRes = await runWithDb(casRaceD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: { name: "Target C", provider: "turso", endpointUrl: "https://c.turso.io", authToken: "tokC", syncScopes: ["contents"] }
      }, env)
    );
    assert.equal(retryOkRes.status, 200, "单次跨 isolate CAS 冲突必须自动重读重试并成功");
    assert.equal(retryOkRes.body.targets.length, 2);
    const idC = retryOkRes.body.target.id;

    // 持续冲突（超过 2 次重试）必须返回 409
    injectConflicts = 10;
    const conflict409Save = await runWithDb(casRaceD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: { name: "Target D", provider: "turso", endpointUrl: "https://d.turso.io", syncScopes: ["contents"] }
      }, env)
    );
    assert.equal(conflict409Save.status, 409);
    assert.equal(conflict409Save.body.conflict, true);

    injectConflicts = 10;
    const conflict409Del = await runWithDb(casRaceD1, () =>
      auth.authRoutes.__call("POST", "/external-targets/delete", {
        headers: authHeaders,
        body: { id: idC }
      }, env)
    );
    assert.equal(conflict409Del.status, 409);
    assert.equal(conflict409Del.body.conflict, true);

    injectConflicts = 10;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ results: [{ type: "ok" }] }), text: async () => "" });
    const conflict409Test = await runWithDb(casRaceD1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        headers: authHeaders,
        body: { id: idC }
      }, env)
    );
    assert.equal(conflict409Test.status, 409);
    assert.equal(conflict409Test.body.conflict, true);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[PR2-P2-1] /external-targets 编辑已并发删除的目标返回 409，不误新建也不触发无意义 CAS 重试", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1 } = createMemoryDb();
  const store = new Map();
  let metaGets = 0;
  const bucket = {
    async get(k) {
      if (k === auth.R2_EXTERNAL_TARGETS_KEY) metaGets++;
      const v = store.get(k);
      return v === undefined ? null : { async text() { return v; } };
    },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); }
  };
  const env = { API_SECRET: "unit-secret", BUCKET: bucket };
  const authHeaders = { authorization: "Bearer unit-secret" };
  const call = (method, p, init) => runWithDb(d1, () => auth.authRoutes.__call(method, p, init, env));

  const created = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: { name: "并发删除目标", provider: "turso", endpointUrl: "https://deleted.turso.io", syncScopes: ["comments"] }
  });
  assert.equal(created.status, 200);
  const id = created.body.target.id;

  const deleted = await call("POST", "/external-targets/delete", {
    headers: authHeaders,
    body: { id }
  });
  assert.equal(deleted.status, 200);

  auth.invalidateExternalTargetsCache();
  metaGets = 0;
  // 模拟并发删除后前端仍拿旧 id 提交未保存的编辑：必须 409，绝不能静默新建一条复活配置
  const staleEdit = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: {
      id,
      name: "复活尝试",
      provider: "turso",
      endpointUrl: "https://resurrect.turso.io",
      syncScopes: ["comments"]
    }
  });
  assert.equal(staleEdit.status, 409);
  assert.equal(staleEdit.body.conflict, true);
  assert.match(staleEdit.body.error, /不存在|已被删除/);
  assert.equal(metaGets, 1, "直接 return 409 不得 throw 冲突并空跑 2 次 CAS 重试");

  auth.invalidateExternalTargetsCache();
  const after = await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket));
  assert.deepEqual(after, [], "并发删除后旧 id 编辑绝不可新建/复活目标");
  assert.equal(store.get(auth.R2_EXTERNAL_TARGETS_KEY), "[]", "R2 镜像必须保持已删除状态");

  // 正常新建（不带 id）仍然可用，且不会误判为过期编辑
  const fresh = await call("POST", "/external-targets", {
    headers: authHeaders,
    body: { name: "正常新建", provider: "turso", endpointUrl: "https://fresh.turso.io", syncScopes: ["comments"] }
  });
  assert.equal(fresh.status, 200);
  auth.invalidateExternalTargetsCache();
});

test("[PR2-P2-2] D1 故障降级写 R2 使用原生 onlyIf CAS，读不到 R2 版本时拒绝盲写", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1 } = createMemoryDb();
  const env = { API_SECRET: "unit-secret" };
  const authHeaders = { authorization: "Bearer unit-secret" };
  const concurrentTarget = {
    id: "ext-concurrent",
    name: "Concurrent Writer",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://concurrent.turso.io",
    authToken: "tokC",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const makeTargetBody = name => ({
    name,
    provider: "turso",
    endpointUrl: `https://${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.turso.io`,
    authToken: "tok",
    syncScopes: ["comments"]
  });

  const failingD1 = {
    prepare() {
      const fail = async () => { throw new Error("D1 outage"); };
      return {
        bind() { return { first: fail, all: fail, run: fail }; },
        first: fail,
        all: fail,
        run: fail
      };
    },
    batch: async () => { throw new Error("D1 outage"); }
  };

  const createEtagBucket = () => {
    const objects = new Map();
    const puts = [];
    let seq = 0;
    let beforePut = null;
    const seed = (key, body) => {
      const etag = `etag-${++seq}`;
      objects.set(key, { body: String(body), etag, customMetadata: {} });
      return etag;
    };
    const bucket = {
      objects,
      puts,
      seed,
      setBeforePut(fn) { beforePut = fn; },
      async get(key) {
        const entry = objects.get(key);
        if (!entry) return null;
        return {
          etag: entry.etag,
          httpEtag: `"${entry.etag}"`,
          customMetadata: entry.customMetadata,
          async text() { return entry.body; }
        };
      },
      async put(key, body, opts = {}) {
        puts.push({ key, opts, body: String(body) });
        if (beforePut) await beforePut({ bucket, key, body, opts, count: puts.length });
        const current = objects.get(key) ?? null;
        const onlyIf = opts.onlyIf;
        if (onlyIf) {
          if ("etagMatches" in onlyIf && (!current || current.etag !== onlyIf.etagMatches)) return null;
          if ("etagDoesNotMatch" in onlyIf && current) return null;
        }
        const etag = `etag-${++seq}`;
        objects.set(key, { body: String(body), etag, customMetadata: opts.customMetadata || {} });
        return { etag, httpEtag: `"${etag}"` };
      },
      async delete(key) { objects.delete(key); }
    };
    return bucket;
  };

  // 1) R2 对象尚不存在（expectedR2Etag=null）：onlyIf etagDoesNotMatch "*" 允许首次创建
  {
    auth.invalidateExternalTargetsCache();
    const bucket = createEtagBucket();
    const res = await runWithDb(failingD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("Null Etag")
      }, { ...env, BUCKET: bucket })
    );
    assert.equal(res.status, 200);
    assert.deepEqual(bucket.puts[0]?.opts?.onlyIf, { etagDoesNotMatch: "*" });
    assert.equal(JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body).length, 1);
  }

  // 2) D1 失败 + R2 onlyIf 匹配（expectedR2Etag=当前 etag）：降级写成功
  {
    auth.invalidateExternalTargetsCache();
    const bucket = createEtagBucket();
    const seededEtag = bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, "[]");
    const res = await runWithDb(failingD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("Cas Match")
      }, { ...env, BUCKET: bucket })
    );
    assert.equal(res.status, 200, "D1 故障时 R2 版本校验通过必须降级写成功");
    assert.deepEqual(bucket.puts[0]?.opts?.onlyIf, { etagMatches: seededEtag });
    const stored = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, "Cas Match");
  }

  // 3) 首轮 onlyIf 返回 null（并发 R2 写入）→ 自动重读重试成功，且不覆盖并发写入
  {
    auth.invalidateExternalTargetsCache();
    const bucket = createEtagBucket();
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, "[]");
    let injected = 0;
    bucket.setBeforePut(({ bucket, key, count }) => {
      if (count === 1) {
        injected++;
        bucket.seed(key, JSON.stringify([concurrentTarget]));
      }
    });
    const res = await runWithDb(failingD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("Retry After Conflict")
      }, { ...env, BUCKET: bucket })
    );
    assert.equal(res.status, 200, "单次 R2 并发冲突必须自动重读重试并成功");
    assert.equal(injected, 1);
    assert.equal(bucket.puts.length, 2);
    assert.equal(typeof bucket.puts[1].opts.onlyIf.etagMatches, "string");
    assert.notEqual(bucket.puts[0].opts.onlyIf.etagMatches, bucket.puts[1].opts.onlyIf.etagMatches);
    const stored = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.equal(stored.length, 2, "重试必须基于并发写入后的最新配置合并");
    assert.ok(stored.some(t => t.id === "ext-concurrent"), "并发写入的目标不得被覆盖丢失");
    assert.ok(stored.some(t => t.name === "Retry After Conflict"));
  }

  // 4) 持续冲突耗尽重试：HTTP 409，绝不覆盖并发写入
  {
    auth.invalidateExternalTargetsCache();
    const bucket = createEtagBucket();
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([concurrentTarget]));
    bucket.setBeforePut(({ bucket, key }) => {
      // 每次 put 前都模拟另一个 isolate 抢先写入，版本始终变化
      bucket.seed(key, JSON.stringify([concurrentTarget]));
    });
    const res = await runWithDb(failingD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("Never Wins")
      }, { ...env, BUCKET: bucket })
    );
    assert.equal(res.status, 409);
    assert.equal(res.body.conflict, true);
    assert.equal(bucket.puts.length, 3, "首轮 + 最多 2 次重试");
    const stored = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.deepEqual(stored.map(t => t.id), ["ext-concurrent"], "持续冲突时绝不可覆盖并发写入");
  }

  // 5) R2 读取失败拿不到版本（expectedR2Etag=undefined）：拒绝盲写并抛错，绝不返回 ok:true
  {
    auth.invalidateExternalTargetsCache();
    const bucket = createEtagBucket();
    bucket.get = async key => {
      if (key === auth.R2_EXTERNAL_TARGETS_KEY) throw new Error("R2 read outage");
      return null;
    };
    await assert.rejects(
      () => runWithDb(failingD1, () =>
        auth.authRoutes.__call("POST", "/external-targets", {
          headers: authHeaders,
          body: makeTargetBody("Blind Write")
        }, { ...env, BUCKET: bucket })
      ),
      /D1 outage/
    );
    assert.equal(bucket.puts.length, 0, "无法校验 R2 版本时拒绝盲写，不得覆盖对象");
  }
});

test("[PR2-P2-4] 0 活回复归档失败留下 needs_thread_retry=1 待重试索引行（主 D1 / offload 双路径），爬虫据此重抓", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  const makeZeroRoot = id => ({
    id,
    author: "Root",
    authorAvatar: "",
    content: "root",
    img: "",
    time: NOW_ISO,
    location: "",
    likes: 1,
    isAuthor: false,
    isTop: false,
    isFeatured: false,
    childCount: 0,
    isChildrenComplete: true,
    children: []
  });

  // 1) 主 D1：活根原有回复在原站删光，本轮 R2 读取失败 → 不写空快照，但留下待重试索引行
  {
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
      VALUES ('r-main-live-empty', ?, NULL, 'Root', 'root', 1, 'h-main', 2, ?, ?, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    sqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r-main-live-empty', ?, 'childcomments/r-main-live-empty.json', 2, 1, 'th-main', 'in-main', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);
    const r2Store = new Map([
      ["childcomments/r-main-live-empty.json", JSON.stringify({
        children: [
          { id: "main-old-1", author: "A", content: "old 1", likes: 1 },
          { id: "main-old-2", author: "B", content: "old 2", likes: 2 }
        ],
        complete: true
      })]
    ]);
    let failKey = "childcomments/r-main-live-empty.json";
    const bucket = {
      async get(k) {
        if (failKey && k === failKey) throw new Error("R2 read outage");
        const v = r2Store.get(k);
        return v === undefined ? null : { async text() { return v; } };
      },
      async put(k, v) { r2Store.set(k, String(v)); },
      async delete() {}
    };

    const payload = {
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["r-main-live-empty", "r-main-brand-new"],
      roots: [makeZeroRoot("r-main-live-empty"), makeZeroRoot("r-main-brand-new")]
    };
    await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));

    const thread = sqlite.prepare(
      `SELECT child_count, is_complete, thread_hash, incoming_hash FROM comment_threads WHERE root_id = 'r-main-live-empty'`
    ).get();
    assert.equal(thread.is_complete, 0, "归档失败必须保持可重试 is_complete=0");
    assert.equal(thread.incoming_hash, "");
    assert.equal(thread.thread_hash, "th-main");
    assert.equal(thread.child_count, 2, "失败时 child_count 必须保留既有历史水位");
    const brandNewThread = sqlite.prepare(
      `SELECT root_id FROM comment_threads WHERE root_id = 'r-main-brand-new'`
    ).get();
    assert.equal(brandNewThread, undefined, "全新 0 回复根不得凭空写线程索引行");

    const rows = await runWithDb(d1, () =>
      commentsModule.listRootComments(d1, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, bucket)
    );
    const retryRow = rows.find(r => r.id === "r-main-live-empty");
    assert.equal(retryRow.child_count, 0, "live_only=1 必须返回现网 child_count=0");
    assert.equal(retryRow.is_complete, 0);
    assert.equal(retryRow.needs_thread_retry, 1, "归档失败必须暴露 needs_thread_retry=1");
    const brandNewRow = rows.find(r => r.id === "r-main-brand-new");
    assert.equal(brandNewRow.child_count, 0);
    assert.equal(brandNewRow.is_complete, 0);
    assert.equal(brandNewRow.needs_thread_retry, 0, "全新 0 回复根不得误触发重试");

    // 归档恢复成功后：旧回复标 isDeleted 归档，needs_thread_retry 归 0
    failKey = null;
    await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
    const threadAfter = sqlite.prepare(
      `SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r-main-live-empty'`
    ).get();
    assert.equal(threadAfter.is_complete, 1);
    assert.equal(threadAfter.child_count, 2);
    const archived = JSON.parse(r2Store.get("childcomments/r-main-live-empty.json"));
    assert.deepEqual(archived.children.map(c => c.id).sort(), ["main-old-1", "main-old-2"]);
    assert.ok(archived.children.every(c => c.isDeleted === true));
    const rowsAfter = await runWithDb(d1, () =>
      commentsModule.listRootComments(d1, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, bucket)
    );
    assert.equal(rowsAfter.find(r => r.id === "r-main-live-empty").needs_thread_retry, 0);
  }

  // 2) offload：活根原有回复在原站删光，本轮外部库 blob 读取失败 → 不用空快照覆盖，留下待重试行
  {
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
    const remoteSqlite = new Database(":memory:");
    const offloadTarget = {
      id: "ext-pr2-needs-retry",
      name: "Turso Needs Retry",
      provider: "turso",
      enabled: true,
      syncScopes: ["comments"],
      storageRole: "offload",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://ext-pr2-needs-retry.example.com",
      authToken: "tok",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    };
    const originalFetch = globalThis.fetch;
    let failBlobRead = false;
    globalThis.fetch = async (_url, init = {}) => {
      const body = JSON.parse(String(init.body));
      const results = [];
      for (const req of body.requests) {
        if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
        const sql = req.stmt.sql;
        if (failBlobRead && /SELECT root_id, payload_json FROM child_comment_blobs WHERE root_id IN/i.test(sql)) {
          throw new Error("remote blob read failed");
        }
        const args = (req.stmt.args || []).map(a => (!a || a.type === "null") ? null : (a.type === "integer" || a.type === "float") ? Number(a.value) : String(a.value));
        const st = remoteSqlite.prepare(sql);
        if (st.reader) {
          const cols = st.columns().map(c => ({ name: c.name }));
          const rows = st.all(...args).map(r => cols.map(c => tursoCell(r[c.name])));
          results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
        } else {
          const info = st.run(...args);
          results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
        }
      }
      return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
    };
    const offloadBucket = {
      async get(k) {
        if (k === auth.R2_EXTERNAL_TARGETS_KEY) {
          return { async text() { return JSON.stringify([offloadTarget]); } };
        }
        return null;
      },
      async put() {},
      async delete() {}
    };
    const { sqlite: mainSqlite, d1: mainD1 } = createMemoryDb();
    seedContent(mainSqlite);

    try {
      await auth.ensureRemoteCommentSchema(offloadTarget);
      remoteSqlite.prepare(`
        INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
        VALUES ('r-off-live-empty', ?, NULL, 'Root', 'off root', 1, 'h-off', 2, ?, ?, 0)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
        VALUES ('r-off-live-empty', ?, 'childcomments/r-off-live-empty.json', 2, 1, 'th-off', 'in-off', '[]', ?)
      `).run(CONTENT_PK, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
        VALUES ('r-off-live-empty', ?, ?, 1, ?)
      `).run(CONTENT_PK, JSON.stringify({
        children: [
          { id: "off-old-1", author: "A", content: "old off 1", likes: 1 },
          { id: "off-old-2", author: "B", content: "old off 2", likes: 2 }
        ],
        complete: true
      }), NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, child_count, first_seen_at, last_seen_at, is_deleted)
        VALUES ('r-off-brand-new', ?, NULL, 'Root', 'brand new', 1, 'h-new', 0, ?, ?, 0)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

      const payload = {
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r-off-live-empty", "r-off-brand-new"],
        roots: [makeZeroRoot("r-off-live-empty"), makeZeroRoot("r-off-brand-new")]
      };

      failBlobRead = true;
      await runWithDb(mainD1, () => commentsModule.replaceCommentsByRoot(payload, { DB: mainD1, BUCKET: offloadBucket }));

      const blobBefore = remoteSqlite.prepare(
        `SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r-off-live-empty'`
      ).get();
      const parsedBefore = JSON.parse(blobBefore.payload_json);
      assert.deepEqual(parsedBefore.children.map(c => c.id).sort(), ["off-old-1", "off-old-2"], "失败时绝不能用空快照覆盖既有楼中楼");
      assert.ok(parsedBefore.children.every(c => c.isDeleted !== true));
      const thread = remoteSqlite.prepare(
        `SELECT child_count, is_complete, thread_hash, incoming_hash FROM comment_threads WHERE root_id = 'r-off-live-empty'`
      ).get();
      assert.equal(thread.is_complete, 0);
      assert.equal(thread.incoming_hash, "");
      assert.equal(thread.thread_hash, "th-off");
      assert.equal(thread.child_count, 2, "失败时 child_count 必须保留既有历史水位");
      assert.equal(
        remoteSqlite.prepare(`SELECT root_id FROM comment_threads WHERE root_id = 'r-off-brand-new'`).get(),
        undefined,
        "全新 0 回复根不得凭空写线程索引行"
      );

      const rows = await runWithDb(mainD1, () =>
        commentsModule.listRootComments(mainD1, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, offloadBucket)
      );
      const retryRow = rows.find(r => r.id === "r-off-live-empty");
      assert.equal(retryRow.child_count, 0);
      assert.equal(retryRow.is_complete, 0);
      assert.equal(retryRow.needs_thread_retry, 1, "offload 归档失败必须暴露 needs_thread_retry=1");
      const brandNewRow = rows.find(r => r.id === "r-off-brand-new");
      assert.equal(brandNewRow.needs_thread_retry, 0, "offload 全新 0 回复根不得误触发重试");

      failBlobRead = false;
      await runWithDb(mainD1, () => commentsModule.replaceCommentsByRoot(payload, { DB: mainD1, BUCKET: offloadBucket }));
      const blobAfter = remoteSqlite.prepare(
        `SELECT payload_json, complete FROM child_comment_blobs WHERE root_id = 'r-off-live-empty'`
      ).get();
      const parsedAfter = JSON.parse(blobAfter.payload_json);
      assert.deepEqual(parsedAfter.children.map(c => c.id).sort(), ["off-old-1", "off-old-2"]);
      assert.ok(parsedAfter.children.every(c => c.isDeleted === true));
      assert.equal(blobAfter.complete, 1);
      const threadAfter = remoteSqlite.prepare(
        `SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r-off-live-empty'`
      ).get();
      assert.equal(threadAfter.is_complete, 1);
      assert.equal(threadAfter.child_count, 2);
      const rowsAfter = await runWithDb(mainD1, () =>
        commentsModule.listRootComments(mainD1, CONTENT_PK, { limit: 10, offset: 0, liveOnly: true }, offloadBucket)
      );
      assert.equal(rowsAfter.find(r => r.id === "r-off-live-empty").needs_thread_retry, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // 3) 爬虫消费 needs_thread_retry：即使 comment_count 未变化且 child_count=0 也要重抓；归档成功后不再重复
  {
    const crawlerSrc = readFileSync(crawlerMainPath, "utf8").replace(/\r\n/g, "\n");
    const crawlerJs = ts.transpileModule(crawlerSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
    }).outputText;
    const extractTopLevelFunction = (src, name) => {
      const start = src.indexOf(`function ${name}(`);
      assert.ok(start >= 0, `源码中缺少函数 ${name}`);
      const end = src.indexOf("\n}\n", start);
      assert.ok(end >= 0, `函数 ${name} 缺少顶层结束括号`);
      return src.slice(start, end + 3);
    };
    const fnBlock = [
      extractTopLevelFunction(crawlerJs, "shouldSyncComments"),
      extractTopLevelFunction(crawlerJs, "isStoredRootCommentRow"),
      "async " + extractTopLevelFunction(crawlerJs, "fetchStoredCommentState"),
      "async " + extractTopLevelFunction(crawlerJs, "shouldSyncCommentsDeep")
    ].join("\n");
    let returnedRows = [];
    const ctx = vm.createContext({
      apiUrl: "https://worker.example",
      apiSecret: "sec",
      commentSyncIncomplete: new Set(),
      fetch: async () => ({ ok: true, json: async () => ({ data: returnedRows }) })
    });
    vm.runInContext(
      `${fnBlock}\nglobalThis.__state = fetchStoredCommentState;\nglobalThis.__deep = shouldSyncCommentsDeep;`,
      ctx
    );

    // 归档失败：needs_thread_retry=1，child_count=0 且 comment_count 未变化也必须重抓
    returnedRows = [{ child_count: 0, is_complete: 0, needs_thread_retry: 1, thread_synced_at: NOW_ISO }];
    const retryState = await ctx.__state("answer:needs-retry");
    assert.equal(retryState.incompleteRoots, 1);
    assert.equal(await ctx.__deep("answer:needs-retry", 1, 1, "full"), true);

    // 归档成功：needs_thread_retry=0，不再重复抓取
    returnedRows = [{ child_count: 0, is_complete: 1, needs_thread_retry: 0, thread_synced_at: NOW_ISO }];
    const doneState = await ctx.__state("answer:needs-retry-done");
    assert.equal(doneState.incompleteRoots, 0);
    assert.equal(await ctx.__deep("answer:needs-retry-done", 1, 1, "full"), false);

    // 全新 0 回复根（无 comment_threads 行）与闭评冻结 is_complete=2 均不误触发
    returnedRows = [{ child_count: 0, is_complete: 0, needs_thread_retry: 0, thread_synced_at: null }];
    assert.equal((await ctx.__state("answer:brand-new-zero")).incompleteRoots, 0);
    returnedRows = [{ child_count: 0, is_complete: 2, needs_thread_retry: 0, thread_synced_at: NOW_ISO }];
    assert.equal((await ctx.__state("answer:closed-zero")).incompleteRoots, 0);

    // 兼容旧接口：无 needs_thread_retry 字段但已有线程同步时间且 is_complete=0 时仍触发重抓
    returnedRows = [{ child_count: 0, is_complete: 0, thread_synced_at: NOW_ISO }];
    assert.equal((await ctx.__state("answer:legacy-retry")).incompleteRoots, 1);
  }
});

test("[PR2-11][PR2-12.1] image-tasks 按并发分组及时落库；/ingest/image-batch 小数 limit=0.5 归一为 1", async () => {
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const originalFetch = globalThis.fetch;

  try {
    // 1) 8 条任务分 2 组（每组 4 条）：第 1 组 db.batch 立刻落库为 done，第 2 组 db.batch 抛错时第 1 组不受回滚影响
    const { sqlite: s1, d1: d1_1 } = createMemoryDb();
    seedContent(s1);
    for (let i = 0; i < 8; i++) {
      seedImageTask(s1, {
        imageUrl: `https://picx.zhimg.com/chunk-${i}.jpg`,
        objectKey: `images/${String(i).padStart(64, "d")}.jpg`,
        status: "pending",
        attempts: 0,
        updatedAt: NOW_ISO
      });
    }
    let doneBatchCalls = 0;
    const chunkFailD1 = {
      prepare: sql => d1_1.prepare(sql),
      batch: async stmts => {
        if (stmts.some(st => /UPDATE image_tasks SET status = 'done'/i.test(st.sql))) {
          doneBatchCalls++;
          if (doneBatchCalls === 2) {
            throw new Error("chunk 2 batch write failed");
          }
        }
        return d1_1.batch(stmts);
      }
    };
    const okBucket = { async head() { return null; }, async get() { return null; }, async put() {}, async delete() {} };
    globalThis.fetch = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "3" }
      });

    await assert.rejects(
      () => runWithDb(chunkFailD1, () => imageTasksModule.processImageBatch(okBucket, 8)),
      /chunk 2 batch write failed/
    );
    assert.equal(doneBatchCalls, 2);
    assert.equal(
      s1.prepare(`SELECT COUNT(*) AS n FROM image_tasks WHERE status = 'done'`).get().n,
      4,
      "第 1 并发分组的 4 条任务必须在第 2 组失败前已及时持久化为 done"
    );

    // 2) POST /ingest/image-batch 传入小数 limit: 0.5 → 实际执行 1 条且返回 limit: 1
    const { sqlite: s2, d1: d1_2 } = createMemoryDb();
    seedContent(s2);
    for (let i = 0; i < 3; i++) {
      seedImageTask(s2, {
        imageUrl: `https://picx.zhimg.com/frac-${i}.jpg`,
        objectKey: `images/${String(i).padStart(64, "e")}.jpg`,
        status: "pending",
        attempts: 0,
        updatedAt: NOW_ISO
      });
    }
    const fracRes = await runWithDb(d1_2, () =>
      ingest.ingestRoutes.__call("POST", "/image-batch", {
        headers: { authorization: "Bearer img-secret" },
        body: { limit: 0.5 }
      }, { DB: d1_2, BUCKET: okBucket, API_SECRET: "img-secret" })
    );
    assert.equal(fracRes.status, 200);
    assert.equal(fracRes.body.limit, 1, "limit: 0.5 必须统一钳制返回 limit: 1");
    assert.equal(fracRes.body.claimed, 1, "limit: 0.5 必须实际领取并处理 1 条");
    assert.equal(fracRes.body.done, 1);
  } finally {
    globalThis.fetch = originalFetch;
    workerModules.auth.invalidateExternalTargetsCache();
  }
});

// ---------- PR #2 剩余 3 条审查项 ----------

/** 通用 Turso /v2/pipeline mock：在真实内存 SQLite 上执行 Worker 发来的 SQL */
function installTursoPipelineMock(remoteSqlite, options = {}) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (!target.endsWith("/v2/pipeline")) {
      throw new Error(`unexpected fetch in turso mock: ${target}`);
    }
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const request of body.requests) {
      if (request.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = request.stmt.sql;
      calls.push(sql.replace(/\s+/g, " ").trim());
      if (options.failSql && options.failSql.test(sql)) {
        results.push({ type: "error", error: { message: "injected remote SQL failure" } });
        continue;
      }
      const args = (request.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteSqlite.prepare(sql);
      if (statement.reader) {
        const cols = statement.columns().map(column => ({ name: column.name }));
        const rows = statement.all(...args).map(row => cols.map(column => tursoCell(row[column.name])));
        results.push({
          type: "ok",
          response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
        });
      } else {
        const info = statement.run(...args);
        results.push({
          type: "ok",
          response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } }
        });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    }
  };
}

function makeTursoTarget(id, endpointUrl) {
  return {
    id,
    name: id,
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl,
    authToken: "tok",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
}

function makeTargetBucket(targetConfig) {
  const r2Store = new Map([[workerModules.auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([targetConfig])]]);
  return {
    async get(key) {
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) { r2Store.set(key, String(value)); },
    async head() { return null; },
    async delete(key) { r2Store.delete(key); }
  };
}

test("[PR2-3] offload 失败归档重试预览按子评论 ID 去重（主库与外部库同一回复只出现一次）", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  // 主 D1 迁移前旧扁平子评论：与外部库中的同一条回复 ID 相同，但内容较旧
  insertLegacyChild(sqlite, { id: "dup_child", rootId: "r1", content: "main version" });

  const remoteSqlite = new Database(":memory:");
  const target = makeTursoTarget("ext-pr2-preview-dedupe", "https://ext-pr2-preview.example.com");
  const bucket = makeTargetBucket(target);

  // 故意让「零回复归档候选」的前置 child_comment_blobs 探测失败，强制走失败归档重试行分支
  const mock = installTursoPipelineMock(remoteSqlite, {
    failSql: /SELECT root_id FROM child_comment_blobs WHERE content_pk = \?/
  });

  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
    // 外部库已有同一条子评论（内容更新），且现有根评论 child_count=0
    remoteSqlite.prepare(`
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, content_md, likes,
        comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
      ) VALUES ('r1', ?, NULL, 'Root', 'root', 10, 'hr', ?, ?, 0, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    remoteSqlite.prepare(`
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, content_md, likes,
        comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
      ) VALUES ('dup_child', ?, 'r1', 'A', 'remote version', 1, 'hc', ?, ?, 0, 0)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: false,
        allRootIds: ["r1"],
        roots: [{
          id: "r1",
          author: "Root",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 10,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 0,
          isChildrenComplete: true,
          children: []
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    const thread = remoteSqlite.prepare(
      `SELECT child_count, is_complete, incoming_hash, preview_json FROM comment_threads WHERE root_id = 'r1'`
    ).get();
    assert.ok(thread, "0 回复归档迁移失败必须写回待重试 comment_threads 行");
    assert.equal(thread.is_complete, 0);
    assert.equal(thread.incoming_hash, "");
    const preview = JSON.parse(thread.preview_json);
    assert.deepEqual(
      preview.map(item => item.id),
      ["dup_child"],
      "同一条子评论同时存在于主 D1 与外部库时，preview_json 中该 ID 只能出现一次"
    );
    assert.equal(preview[0].content, "remote version", "同 ID 冲突时外部库版本应覆盖主库旧版本");
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-3] offload 失败归档重试预览保留历史回复 isDeleted（仅外部库 / 主库存活与外部库已删同 ID）", async () => {
  const auth = workerModules.auth;

  const runScenario = async ({ id, mainChild, remoteContent }) => {
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    if (mainChild) insertLegacyChild(sqlite, mainChild);

    const remoteSqlite = new Database(":memory:");
    const target = makeTursoTarget(id, `https://${id}.example.com`);
    const bucket = makeTargetBucket(target);
    // 强制触发 0 活回复归档失败的重试分支：让前置 child_comment_blobs 探测报错
    const mock = installTursoPipelineMock(remoteSqlite, {
      failSql: /SELECT root_id FROM child_comment_blobs WHERE content_pk = \?/
    });
    try {
      await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
      remoteSqlite.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, content_md, likes,
          comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
        ) VALUES ('r1', ?, NULL, 'Root', 'root', 10, 'hr', ?, ?, 0, 0)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      // 外部库扁平子评论表中的历史回复已软删（isDeleted: true）
      remoteSqlite.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, content_md, likes,
          comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
        ) VALUES ('archived_child', ?, 'r1', 'A', ?, 1, 'hc', ?, ?, 1, 0)
      `).run(CONTENT_PK, remoteContent, NOW_ISO, NOW_ISO);

      await runWithDb(d1, () =>
        commentsModule.replaceCommentsByRoot({
          contentPk: CONTENT_PK,
          partial: false,
          allRootIds: ["r1"],
          roots: [{
            id: "r1",
            author: "Root",
            authorAvatar: "",
            content: "root",
            img: "",
            time: NOW_ISO,
            location: "",
            likes: 10,
            isAuthor: false,
            isTop: false,
            isFeatured: false,
            childCount: 0,
            isChildrenComplete: true,
            children: []
          }]
        }, { DB: d1, BUCKET: bucket })
      );

      const thread = remoteSqlite.prepare(
        `SELECT child_count, is_complete, incoming_hash, preview_json FROM comment_threads WHERE root_id = 'r1'`
      ).get();
      assert.ok(thread, "0 活回复归档失败必须写回待重试 comment_threads 行");
      assert.equal(thread.is_complete, 0);
      assert.equal(thread.incoming_hash, "");
      const preview = JSON.parse(thread.preview_json);
      assert.deepEqual(
        preview.map(item => item.id),
        ["archived_child"],
        "历史已删回复必须进入重试预览且只出现一次"
      );
      assert.equal(preview[0].isDeleted, true, "合并两份历史列表时必须保留外部库的 isDeleted 标记");
      assert.equal(preview[0].content, remoteContent.slice(0, 120), "同 ID 冲突时后出现的外部库记录覆盖主库记录");
    } finally {
      mock.restore();
      auth.invalidateExternalTargetsCache();
      auth.resetRemoteSchemaCache();
    }
  };

  // 场景 1：仅外部库存在该已删历史回复
  await runScenario({
    id: "ext-pr2-preview-flag-remote-only",
    mainChild: null,
    remoteContent: "remote archived version"
  });

  // 场景 2：主 D1 存活副本与外部库 isDeleted:true 同 ID 并存，预览必须保持已删
  await runScenario({
    id: "ext-pr2-preview-flag-both",
    mainChild: { id: "archived_child", rootId: "r1", content: "main live version", isDeleted: 0 },
    remoteContent: "remote archived version"
  });
});

test("[PR2-3] /root-comments?live_only=1 能发现第 50 根之后的待重试线程（主 D1 与 offload）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  const insertRoot = (sqlite, id, likes, childCount = 0) => {
    sqlite.prepare(`
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, content_md, likes,
        comment_hash, child_count, first_seen_at, last_seen_at, is_deleted
      ) VALUES (?, ?, NULL, 'U', 'root', ?, 'h', ?, ?, ?, 0)
    `).run(id, CONTENT_PK, likes, childCount, NOW_ISO, NOW_ISO);
  };
  const insertThread = (sqlite, rootId, childCount, isComplete) => {
    sqlite.prepare(`
      INSERT INTO comment_threads (
        root_id, content_pk, r2_key, child_count, is_complete,
        thread_hash, incoming_hash, preview_json, synced_at
      ) VALUES (?, ?, ?, ?, ?, '', '', '[]', ?)
    `).run(rootId, CONTENT_PK, `childcomments/${rootId}.json`, childCount, isComplete, NOW_ISO);
  };
  const countIncompleteProbes = d1 => {
    let count = 0;
    const wrapped = {
      prepare(sql) {
        if (/SELECT 1 AS has_any/.test(sql)) count++;
        return d1.prepare(sql);
      },
      batch(statements) { return d1.batch(statements); }
    };
    return { wrapped, get count() { return count; } };
  };
  const callRootComments = (db, bucket, extraQuery = "") =>
    runWithDb(db, () =>
      contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
        params: { pk: CONTENT_PK },
        url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=50${extraQuery}`
      }, { DB: db, ...(bucket ? { BUCKET: bucket } : {}) })
    );

  // 1) 主 D1：55 条存活根，前 50 条高赞根归档完成，第 55 条低赞根 0 活回复归档失败
  {
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    for (let i = 1; i <= 55; i++) insertRoot(sqlite, `root-${i}`, 1000 - i);
    for (let i = 1; i <= 50; i++) insertThread(sqlite, `root-${i}`, 0, 1);
    insertThread(sqlite, "root-55", 0, 0);

    const counter = countIncompleteProbes(d1);
    const liveRes = await callRootComments(counter.wrapped, null, "&live_only=1");
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.body.data.length, 50);
    assert.equal(liveRes.body.has_incomplete_roots, true, "第 50 根之后的待重试线程必须被探测到");
    assert.ok(counter.count >= 1, "当前页未命中时 live_only 探测必须额外查询一次");

    // 归档完成后 has_incomplete_roots 变为 false，不再触发重抓
    sqlite.prepare(`UPDATE comment_threads SET is_complete = 1 WHERE root_id = 'root-55'`).run();
    const doneRes = await callRootComments(counter.wrapped, null, "&live_only=1");
    assert.equal(doneRes.body.has_incomplete_roots, false);

    // 前端不传 live_only：响应字段保持原样，且不产生额外查询
    const before = counter.count;
    const frontendRes = await callRootComments(counter.wrapped, null);
    assert.equal(frontendRes.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(frontendRes.body, "has_incomplete_roots"), false);
    assert.equal(counter.count, before, "前端不传 live_only 时不得产生 has_incomplete_roots 探测查询");
  }

  // 2) offload：主 D1 无根评论，55 条根与线程都在外部库；路由必须回源外部库并探测到第 55 条
  {
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    const remoteSqlite = new Database(":memory:");
    const target = makeTursoTarget("ext-pr2-incomplete-probe", "https://ext-pr2-probe.example.com");
    const bucket = makeTargetBucket(target);
    const mock = installTursoPipelineMock(remoteSqlite);
    try {
      await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
      const insertRemoteRoot = remoteSqlite.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, content_md, likes,
          comment_hash, child_count, first_seen_at, last_seen_at, is_deleted
        ) VALUES (?, ?, NULL, 'U', 'root', ?, 'h', 0, ?, ?, 0)
      `);
      for (let i = 1; i <= 55; i++) insertRemoteRoot.run(`root-${i}`, CONTENT_PK, 1000 - i, NOW_ISO, NOW_ISO);
      const insertRemoteThread = remoteSqlite.prepare(`
        INSERT INTO comment_threads (
          root_id, content_pk, r2_key, child_count, is_complete,
          thread_hash, incoming_hash, preview_json, synced_at
        ) VALUES (?, ?, ?, ?, ?, '', '', '[]', ?)
      `);
      for (let i = 1; i <= 50; i++) {
        insertRemoteThread.run(`root-${i}`, CONTENT_PK, `childcomments/root-${i}.json`, 0, 1, NOW_ISO);
      }
      insertRemoteThread.run("root-55", CONTENT_PK, "childcomments/root-55.json", 0, 0, NOW_ISO);

      const probeCount = () => mock.calls.filter(sql => /SELECT 1 AS has_any/.test(sql)).length;
      const before = probeCount();
      const liveRes = await callRootComments(d1, bucket, "&live_only=1");
      assert.equal(liveRes.status, 200);
      assert.equal(liveRes.body.data.length, 50, "主 D1 为空时必须透明回源外部库根评论");
      assert.equal(liveRes.body.has_incomplete_roots, true, "外部库第 50 根之后的待重试线程也必须被探测到");
      assert.ok(probeCount() > before, "主库未命中后必须探测外部库");

      remoteSqlite.prepare(`UPDATE comment_threads SET is_complete = 1 WHERE root_id = 'root-55'`).run();
      const doneRes = await callRootComments(d1, bucket, "&live_only=1");
      assert.equal(doneRes.body.has_incomplete_roots, false);
    } finally {
      mock.restore();
      auth.invalidateExternalTargetsCache();
      auth.resetRemoteSchemaCache();
    }
  }
});

test("[PR2-3] live_only=1 外部分流下用外部库收敛状态过滤主库旧副本（4 场景）", async () => {
  const auth = workerModules.auth;

  const insertMainRoot = (sqlite, id, likes) => {
    sqlite.prepare(`
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, content_md, likes,
        comment_hash, child_count, first_seen_at, last_seen_at, is_deleted
      ) VALUES (?, ?, NULL, 'U', 'root', ?, 'h', 0, ?, ?, 0)
    `).run(id, CONTENT_PK, likes, NOW_ISO, NOW_ISO);
  };
  const insertMainThread = (sqlite, rootId, isComplete) => {
    sqlite.prepare(`
      INSERT INTO comment_threads (
        root_id, content_pk, r2_key, child_count, is_complete,
        thread_hash, incoming_hash, preview_json, synced_at
      ) VALUES (?, ?, ?, 0, ?, '', '', '[]', ?)
    `).run(rootId, CONTENT_PK, `childcomments/${rootId}.json`, isComplete, NOW_ISO);
  };
  const insertRemoteRoot = (sqlite, id, likes, isDeleted = 0) => {
    sqlite.prepare(`
      INSERT INTO comments (
        id, content_pk, parent_comment_id, author_name, content_md, likes,
        comment_hash, child_count, first_seen_at, last_seen_at, is_deleted
      ) VALUES (?, ?, NULL, 'U', 'root', ?, 'h', 0, ?, ?, ?)
    `).run(id, CONTENT_PK, likes, NOW_ISO, NOW_ISO, isDeleted);
  };
  const insertRemoteThread = (sqlite, rootId, isComplete) => {
    sqlite.prepare(`
      INSERT INTO comment_threads (
        root_id, content_pk, r2_key, child_count, is_complete,
        thread_hash, incoming_hash, preview_json, synced_at
      ) VALUES (?, ?, ?, 0, ?, '', '', '[]', ?)
    `).run(rootId, CONTENT_PK, `childcomments/${rootId}.json`, isComplete, NOW_ISO);
  };

  // 主 D1 固定形态：55 条存活根，前 50 条已完成，第 55 条（低赞、不在前 50 页）在主库未完成
  const seedMainDb = sqlite => {
    seedContent(sqlite);
    for (let i = 1; i <= 55; i++) insertMainRoot(sqlite, `root-${i}`, 1000 - i);
    for (let i = 1; i <= 50; i++) insertMainThread(sqlite, `root-${i}`, 1);
    insertMainThread(sqlite, "root-55", 0);
  };

  const runScenario = async ({ id, seedRemote }) => {
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
    const { sqlite, d1 } = createMemoryDb();
    seedMainDb(sqlite);
    const remoteSqlite = new Database(":memory:");
    const target = makeTursoTarget(id, `https://${id}.example.com`);
    const bucket = makeTargetBucket(target);
    const mock = installTursoPipelineMock(remoteSqlite);
    try {
      await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
      seedRemote(remoteSqlite);
      const res = await runWithDb(d1, () =>
        contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
          params: { pk: CONTENT_PK },
          url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=50&live_only=1`
        }, { DB: d1, BUCKET: bucket })
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 50, "主 D1 有 55 根时当前页固定为 50 条");
      return res.body.has_incomplete_roots;
    } finally {
      mock.restore();
      auth.invalidateExternalTargetsCache();
      auth.resetRemoteSchemaCache();
    }
  };

  const scenarios = [
    {
      id: "ext-pr2-settled-complete",
      label: "A 外部库第 55 条已完成：主库旧 is_complete=0 不得再触发重抓",
      expect: false,
      seedRemote: sqlite => {
        for (let i = 1; i <= 55; i++) insertRemoteRoot(sqlite, `root-${i}`, 1000 - i);
        for (let i = 1; i <= 55; i++) insertRemoteThread(sqlite, `root-${i}`, 1);
      }
    },
    {
      id: "ext-pr2-settled-softdeleted",
      label: "B 外部库第 55 条已软删：同样视为已收敛，屏蔽主库旧副本",
      expect: false,
      seedRemote: sqlite => {
        for (let i = 1; i <= 54; i++) insertRemoteRoot(sqlite, `root-${i}`, 1000 - i);
        insertRemoteRoot(sqlite, "root-55", 945, 1);
        for (let i = 1; i <= 50; i++) insertRemoteThread(sqlite, `root-${i}`, 1);
      }
    },
    {
      id: "ext-pr2-unmigrated",
      label: "C 第 55 条仅存在于主 D1：真正未迁移的未完成根仍触发重试",
      expect: true,
      seedRemote: sqlite => {
        for (let i = 1; i <= 54; i++) insertRemoteRoot(sqlite, `root-${i}`, 1000 - i);
        for (let i = 1; i <= 54; i++) insertRemoteThread(sqlite, `root-${i}`, 1);
      }
    },
    {
      id: "ext-pr2-remote-incomplete",
      label: "D 外部库第 55 条本身未完成：必须继续触发重试",
      expect: true,
      seedRemote: sqlite => {
        for (let i = 1; i <= 55; i++) insertRemoteRoot(sqlite, `root-${i}`, 1000 - i);
        for (let i = 1; i <= 54; i++) insertRemoteThread(sqlite, `root-${i}`, 1);
        insertRemoteThread(sqlite, "root-55", 0);
      }
    }
  ];

  for (const scenario of scenarios) {
    const actual = await runScenario(scenario);
    assert.equal(actual, scenario.expect, scenario.label);
  }
});

// ---------- PR #2 P1 审查项：hasIncompleteLiveRoot 收敛证据与当前写入目标 ----------

const PR24_T1 = "2024-01-01T00:00:00.000Z";
const PR24_T2 = "2024-02-01T00:00:00.000Z";
const PR24_T3 = "2024-03-01T00:00:00.000Z";

/** 只在内存 SQLite 的 comments 表插入根评论（显式时间戳便于验证收敛新鲜度） */
function seedPr24Root(sqlite, { id, likes, lastSeenAt = PR24_T1, childCount = 0, isDeleted = 0, deletedAt = null }) {
  sqlite.prepare(`
    INSERT INTO comments (
      id, content_pk, parent_comment_id, author_name, content_md, likes,
      comment_hash, child_count, first_seen_at, last_seen_at, is_deleted, deleted_at
    ) VALUES (?, ?, NULL, 'U', 'root', ?, 'h', ?, ?, ?, ?, ?)
  `).run(id, CONTENT_PK, likes, childCount, lastSeenAt, lastSeenAt, isDeleted, deletedAt);
}

function seedPr24Thread(sqlite, { rootId, isComplete, syncedAt = PR24_T1, childCount = 0 }) {
  sqlite.prepare(`
    INSERT INTO comment_threads (
      root_id, content_pk, r2_key, child_count, is_complete,
      thread_hash, incoming_hash, preview_json, synced_at
    ) VALUES (?, ?, ?, ?, ?, '', '', '[]', ?)
  `).run(rootId, CONTENT_PK, `childcomments/${rootId}.json`, childCount, isComplete, syncedAt);
}

function callPr24LiveRootComments(d1, bucket) {
  return runWithDb(d1, () =>
    contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
      params: { pk: CONTENT_PK },
      url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=50&live_only=1`
    }, { DB: d1, BUCKET: bucket })
  );
}

test("[PR2-5] 远端 partial 裸根行不得屏蔽主库第 50 根之后的待重试根（cubic P1）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  auth.invalidateMainCommentCountCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  for (let i = 1; i <= 55; i++) seedPr24Root(sqlite, { id: `root-${i}`, likes: 1000 - i });
  for (let i = 1; i <= 50; i++) seedPr24Thread(sqlite, { rootId: `root-${i}`, isComplete: 1 });
  // 第 55 根（不在前 50 页）在主库是待重试归档
  seedPr24Thread(sqlite, { rootId: "root-55", isComplete: 0 });

  const remoteSqlite = new Database(":memory:");
  const target = makeTursoTarget("ext-pr2-partial-bare-root", "https://ext-pr2-bare-root.example.com");
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));

    // 对 offload 外部库执行 partial 写入：远端只有根行，comment_threads 无行、blob 未落盘
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: CONTENT_PK,
        partial: true,
        allRootIds: ["root-55"],
        roots: [{
          id: "root-55",
          author: "U",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 945,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 0,
          isChildrenComplete: false,
          children: []
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    assert.ok(
      remoteSqlite.prepare(`SELECT 1 AS found FROM comments WHERE id = 'root-55' AND content_pk = ?`).get(CONTENT_PK),
      "partial 写入后外部库必须存在该裸根行"
    );
    assert.equal(
      remoteSqlite.prepare(`SELECT 1 AS found FROM comment_threads WHERE root_id = 'root-55'`).get(),
      undefined,
      "partial 线程未落盘时外部库不得有 comment_threads 行"
    );

    // 直接单测调用（不预先进入 dbContext.run）验证内部配置读取已绑定入参 database
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "远端裸根行不构成收敛证据，主库待重试根必须继续触发重试"
    );
    const liveRes = await callPr24LiveRootComments(d1, bucket);
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.body.has_incomplete_roots, true, "路由也必须探测到主库第 50 根之后的待重试根");

    // 外部库完成全量归档后才算收敛
    seedPr24Thread(remoteSqlite, { rootId: "root-55", isComplete: 1, syncedAt: PR24_T3 });
    assert.equal(await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket), false);
    const doneRes = await callPr24LiveRootComments(d1, bucket);
    assert.equal(doneRes.body.has_incomplete_roots, false);
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-5] 目标切为未达阈值 overflow 后远端旧完成副本不得吞掉主库新失败（greptile P1）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  auth.invalidateMainCommentCountCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const remoteSqlite = new Database(":memory:");
  const offloadTarget = makeTursoTarget("ext-pr2-overflow-switch", "https://ext-pr2-overflow-switch.example.com");
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(offloadTarget));

    // 外部库先在 offload 角色下留有第 55 根的完整副本
    seedPr24Root(remoteSqlite, { id: "root-55", likes: 945, lastSeenAt: PR24_T1 });
    seedPr24Thread(remoteSqlite, { rootId: "root-55", isComplete: 1, syncedAt: PR24_T1 });

    // 新同步写回主 D1：前 50 根完整，第 55 根 R2 保存失败留下 is_complete = 0
    for (let i = 1; i <= 55; i++) seedPr24Root(sqlite, { id: `root-${i}`, likes: 1000 - i, lastSeenAt: PR24_T2 });
    for (let i = 1; i <= 50; i++) seedPr24Thread(sqlite, { rootId: `root-${i}`, isComplete: 1, syncedAt: PR24_T2 });
    seedPr24Thread(sqlite, { rootId: "root-55", isComplete: 0, syncedAt: PR24_T2 });

    // 目标改为未达阈值的 overflow：实际写入库切回主 D1
    const overflowTarget = {
      ...offloadTarget,
      storageRole: "overflow",
      overflowThresholdRows: 1_500_000
    };
    const bucket = makeTargetBucket(overflowTarget);
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();

    assert.equal(
      await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments")),
      null,
      "阈值高于主库评论行数时该 overflow 目标不得成为实际写入库"
    );
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "非活跃外部库的旧 is_complete = 1 副本不得屏蔽主库新 is_complete = 0"
    );
    const liveRes = await callPr24LiveRootComments(d1, bucket);
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.body.has_incomplete_roots, true);
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-5] 实际写入 offload 的旧完成副本时间戳早于主库失败记录时不得判定收敛", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  auth.invalidateMainCommentCountCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  // 主库：第 55 根同步失败（T2）；外部库仍残留故障前 T1 的完成副本
  for (let i = 1; i <= 55; i++) seedPr24Root(sqlite, { id: `root-${i}`, likes: 1000 - i, lastSeenAt: PR24_T2 });
  for (let i = 1; i <= 50; i++) seedPr24Thread(sqlite, { rootId: `root-${i}`, isComplete: 1, syncedAt: PR24_T2 });
  seedPr24Thread(sqlite, { rootId: "root-55", isComplete: 0, syncedAt: PR24_T2 });

  const remoteSqlite = new Database(":memory:");
  const target = makeTursoTarget("ext-pr2-stale-settled", "https://ext-pr2-stale-settled.example.com");
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
    seedPr24Root(remoteSqlite, { id: "root-55", likes: 945, lastSeenAt: PR24_T1 });
    seedPr24Thread(remoteSqlite, { rootId: "root-55", isComplete: 1, syncedAt: PR24_T1 });

    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "T1 < T2 的旧完成副本不能证明主库 T2 失败记录已收敛"
    );

    // 外部库在实际写入目标上以不旧于 T2 的新时间完成归档
    remoteSqlite.prepare(`
      UPDATE comment_threads SET is_complete = 1, synced_at = ? WHERE root_id = 'root-55'
    `).run(PR24_T3);
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      false,
      "实际写入库在 T3 >= T2 完成归档后才允许收敛"
    );
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-5] 非活跃 overflow 旧 is_complete = 0 在新主库完成归档后不再反复重抓", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();
  auth.invalidateMainCommentCountCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const remoteSqlite = new Database(":memory:");
  const target = {
    ...makeTursoTarget("ext-pr2-reverse-overflow", "https://ext-pr2-reverse-overflow.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 1_500_000
  };
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
    seedPr24Root(remoteSqlite, { id: "root-55", likes: 945, lastSeenAt: PR24_T1 });
    seedPr24Thread(remoteSqlite, { rootId: "root-55", isComplete: 0, syncedAt: PR24_T1 });

    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "主库尚不包含该根时，非活跃 overflow 的待重试副本仍必须触发重试"
    );

    // 主库写入该根且 T2 >= T1 完成归档：不得再被非活跃库旧副本反复触发
    seedPr24Root(sqlite, { id: "root-55", likes: 945, lastSeenAt: PR24_T2 });
    seedPr24Thread(sqlite, { rootId: "root-55", isComplete: 1, syncedAt: PR24_T2 });
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      false,
      "主库不旧于旧副本的收敛状态必须剔除非活跃库历史待重试项"
    );
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

// ---------- PR #2 P2 审查项：配置版本绑定行数缓存 + 快路径收敛刷新 ----------

/** 可热更新配置的可变 R2 bucket（仍为纯内存 Map，不接触真实 R2） */
function makeMutableTargetBucket(initialConfig) {
  const store = new Map([[workerModules.auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify(initialConfig)]]);
  return {
    store,
    async get(key) {
      const value = store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) { store.set(key, String(value)); },
    async head() { return null; },
    async delete(key) { store.delete(key); }
  };
}

test("[PR2-6] 跨 isolate overflow 行数缓存必须绑定目标配置版本（cubic P2）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  // 主库 1 条评论（低于阈值 2），其中一条根在主动探测路径上处于未完成态
  seedPr24Root(sqlite, { id: "root-cache", likes: 10, lastSeenAt: PR24_T1 });
  seedPr24Thread(sqlite, { rootId: "root-cache", isComplete: 0, syncedAt: PR24_T2 });

  const remoteSqlite = new Database(":memory:");
  const target = {
    ...makeTursoTarget("ext-pr2-config-version", "https://ext-pr2-config-version.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 2
  };
  const bucket = makeMutableTargetBucket([target]);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
    // 外部库在 T3 已完成同一根的归档：一旦它成为实际写入库，主库 T2 的失败记录即可收敛
    seedPr24Root(remoteSqlite, { id: "root-cache", likes: 10, lastSeenAt: PR24_T1 });
    seedPr24Thread(remoteSqlite, { rootId: "root-cache", isComplete: 1, syncedAt: PR24_T3 });

    assert.equal(
      await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments")),
      null,
      "主库 1 行低于阈值 2，overflow 尚未激活（并填充 5 分钟行数缓存）"
    );
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "主库为实际写入库时，自身 is_complete = 0 必须触发重试"
    );

    // 模拟另一个 isolate：主库新增 2 条评论（总数 3），并更新 D1 + R2 中的目标配置
    seedPr24Root(sqlite, { id: "root-cache-2", likes: 5 });
    seedPr24Root(sqlite, { id: "root-cache-3", likes: 4 });
    const updatedTarget = { ...target, updatedAt: PR24_T2 };
    bucket.store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([updatedTarget]));
    sqlite.prepare(`
      INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
    `).run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([updatedTarget]), PR24_T2);

    // 只模拟本 isolate 的 60 秒目标缓存过期，绝不清 5 分钟行数缓存
    auth.invalidateExternalTargetsCache();

    let countQueries = 0;
    const originalPrepare = d1.prepare.bind(d1);
    d1.prepare = sql => {
      if (/COUNT\(\*\)\s+AS\s+n\s+FROM\s+comments/i.test(sql)) countQueries++;
      return originalPrepare(sql);
    };
    try {
      const active = await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments"));
      assert.equal(active?.id, target.id, "配置版本变化后必须刷新主库行数并选中该 overflow 目标");
      assert.equal(countQueries, 1, "版本变化后应恰好重查一次 COUNT(*)");

      assert.equal(
        await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
        false,
        "实际写入库切到外部后，外部 T3 完成副本必须证明主库 T2 失败记录已收敛"
      );
      assert.equal(countQueries, 1, "同一配置版本内必须复用行数缓存，不得重复 COUNT(*)");

      // 再次只清 60 秒目标缓存、配置完全没变：5 分钟行数缓存仍应命中
      countQueries = 0;
      auth.invalidateExternalTargetsCache();
      const activeAgain = await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments"));
      assert.equal(activeAgain?.id, target.id);
      assert.equal(countQueries, 0, "配置版本未变化时不得重查 COUNT(*)（无谓读放大回归）");
    } finally {
      d1.prepare = originalPrepare;
    }
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-6] offload 补抓内容未变命中快路径后刷新 synced_at 并收敛（greptile P2）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  // 主库前 50 根完整，第 51 根留在 is_complete = 0 / synced_at = T2
  for (let i = 1; i <= 50; i++) {
    seedPr24Root(sqlite, { id: `root-${i}`, likes: 1000 - i, lastSeenAt: PR24_T1 });
    seedPr24Thread(sqlite, { rootId: `root-${i}`, isComplete: 1, syncedAt: PR24_T2 });
  }
  seedPr24Root(sqlite, { id: "root-51", likes: 945, lastSeenAt: PR24_T2 });
  seedPr24Thread(sqlite, { rootId: "root-51", isComplete: 0, syncedAt: PR24_T2 });

  const remoteSqlite = new Database(":memory:");
  const target = makeTursoTarget("ext-pr2-fastpath-refresh", "https://ext-pr2-fastpath-refresh.example.com");
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));

    const fullPayload = {
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["root-51"],
      roots: [{
        id: "root-51",
        author: "U",
        authorAvatar: "",
        content: "root body",
        img: "",
        time: NOW_ISO,
        location: "",
        likes: 945,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 1,
        isChildrenComplete: true,
        children: [{ id: "ch-51", parentId: "root-51", author: "A", content: "reply 51", likes: 1, isAuthor: false }]
      }]
    };

    // 外部库先在 T1 落完整快照（真实走一遍写路径，保证哈希/预览完全一致）
    await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(fullPayload, { DB: d1, BUCKET: bucket }));
    remoteSqlite.prepare(`UPDATE comment_threads SET synced_at = ? WHERE root_id = 'root-51'`).run(PR24_T1);
    remoteSqlite.prepare(`UPDATE comments SET last_seen_at = ? WHERE id = 'root-51'`).run(PR24_T1);
    assert.equal(
      remoteSqlite.prepare(`SELECT synced_at FROM comment_threads WHERE root_id = 'root-51'`).get().synced_at,
      PR24_T1
    );

    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "主库 T2 的失败记录晚于外部库 T1 完整快照时必须继续触发补抓"
    );
    const liveBefore = await callPr24LiveRootComments(d1, bucket);
    assert.equal(liveBefore.status, 200);
    assert.equal(liveBefore.body.has_incomplete_roots, true);

    // 非完整 hot 同步（未抓到回复）：绝不能刷新 synced_at 洗白
    const hotPayload = {
      ...fullPayload,
      roots: [{ ...fullPayload.roots[0], isChildrenComplete: false, children: [] }]
    };
    const hotRes = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(hotPayload, { DB: d1, BUCKET: bucket }));
    assert.equal(hotRes.offloadedTo, target.name);
    assert.equal(
      remoteSqlite.prepare(`SELECT synced_at FROM comment_threads WHERE root_id = 'root-51'`).get().synced_at,
      PR24_T1,
      "未抓全的 hot 同步命中跳过分支时不得刷新 synced_at"
    );
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "hot 同步后仍必须保持待重试"
    );

    // 全量同步完全相同的回复：不重写 blob / 线程索引，但必须把 synced_at 推过 T2
    const callsBefore = mock.calls.length;
    const fullRes = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(fullPayload, { DB: d1, BUCKET: bucket }));
    assert.equal(fullRes.offloadedTo, target.name);
    const newCalls = mock.calls.slice(callsBefore);
    assert.equal(
      newCalls.filter(sql => /INSERT OR REPLACE INTO child_comment_blobs/i.test(sql)).length,
      0,
      "内容未变时不得重写 child_comment_blobs"
    );
    assert.equal(
      newCalls.filter(sql => /INSERT INTO comment_threads/i.test(sql)).length,
      0,
      "内容未变时不得重写线程索引"
    );
    const refreshedSyncedAt = remoteSqlite.prepare(`SELECT synced_at FROM comment_threads WHERE root_id = 'root-51'`).get().synced_at;
    assert.ok(
      Date.parse(refreshedSyncedAt) >= Date.parse(PR24_T2),
      `快路径收敛刷新必须把 synced_at 推过主库失败时间，实际 ${refreshedSyncedAt}`
    );
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      false,
      "刷新 synced_at 后必须立即收敛"
    );
    const liveAfter = await callPr24LiveRootComments(d1, bucket);
    assert.equal(liveAfter.status, 200);
    assert.equal(liveAfter.body.has_incomplete_roots, false);

    // 再次提交完全相同的全量同步：不再触发任何远端写入（0 写快路径保持完好）
    const callsBeforeRepeat = mock.calls.length;
    await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(fullPayload, { DB: d1, BUCKET: bucket }));
    const repeatWrites = mock.calls
      .slice(callsBeforeRepeat)
      .filter(sql => !/^\s*(SELECT|CREATE)\b/i.test(sql));
    assert.deepEqual(repeatWrites, [], `重复全量同步必须 0 远端写入，实际: ${repeatWrites.join(" | ")}`);
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-6] 主 D1 为实际写入目标时非活跃 overflow 的较新未完成根也能刷新收敛（greptile P2）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const remoteSqlite = new Database(":memory:");
  const target = {
    ...makeTursoTarget("ext-pr2-main-active-refresh", "https://ext-pr2-main-active-refresh.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 1_500_000
  };
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));

    // 非活跃 overflow 库残留较新的未完成根（T2 > T1）
    seedPr24Root(remoteSqlite, { id: "root-ov", likes: 7, lastSeenAt: PR24_T1 });
    seedPr24Thread(remoteSqlite, { rootId: "root-ov", isComplete: 0, syncedAt: PR24_T2 });

    const fullPayload = {
      contentPk: CONTENT_PK,
      partial: false,
      allRootIds: ["root-ov"],
      roots: [{
        id: "root-ov",
        author: "U",
        authorAvatar: "",
        content: "root ov",
        img: "",
        time: NOW_ISO,
        location: "",
        likes: 7,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 1,
        isChildrenComplete: true,
        children: [{ id: "ch-ov", parentId: "root-ov", author: "A", content: "reply ov", likes: 1, isAuthor: false }]
      }]
    };

    // 主 D1 首次写入完整快照，随后把 synced_at 回拨到更早的 T1
    const first = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(fullPayload, { DB: d1, BUCKET: bucket }));
    assert.equal(first.r2Puts, 1);
    sqlite.prepare(`UPDATE comment_threads SET synced_at = ? WHERE root_id = 'root-ov'`).run(PR24_T1);

    assert.equal(
      await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments")),
      null,
      "未达阈值的 overflow 不得成为实际写入库"
    );
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      true,
      "非活跃库 T2 的未完成记录晚于主库 T1 完整快照时必须继续触发重试"
    );

    // 向主 D1 提交相同回复的全量同步：0 R2 PUT，但必须刷新主库 synced_at 收敛
    const callsBefore = mock.calls.length;
    const second = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(fullPayload, { DB: d1, BUCKET: bucket }));
    assert.equal(second.r2Puts, 0, "内容未变时不得写主 R2");
    const mainSyncedAt = sqlite.prepare(`SELECT synced_at FROM comment_threads WHERE root_id = 'root-ov'`).get().synced_at;
    assert.ok(
      Date.parse(mainSyncedAt) >= Date.parse(PR24_T2),
      `主库 synced_at 必须推过非活跃库的未完成时间，实际 ${mainSyncedAt}`
    );
    const externalWrites = mock.calls
      .slice(callsBefore)
      .filter(sql => !/^\s*(SELECT|CREATE)\b/i.test(sql));
    assert.deepEqual(externalWrites, [], "主 D1 为实际写入目标时不得写外部库（探测只读）");
    assert.equal(
      await commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket),
      false,
      "主库 synced_at 刷新后必须立即收敛"
    );

    // 再重复一次：主库行数/线程写入都应为 0
    const third = await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(fullPayload, { DB: d1, BUCKET: bucket }));
    assert.equal(third.r2Puts, 0);
    assert.equal(third.threadUpserts, 0);
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

// ---------- PR #2 P1 审查项：外部库探测超时与并发隔离 ----------

/** 单根 payload（r1 + 一条子回复），用于快速路径/挂起隔离回归 */
function pr2RootPayload(id, childId) {
  return {
    contentPk: CONTENT_PK,
    partial: false,
    allRootIds: [id],
    roots: [{
      id,
      author: "U",
      authorAvatar: "",
      content: `root ${id}`,
      img: "",
      time: NOW_ISO,
      location: "",
      likes: 10,
      isAuthor: false,
      isTop: false,
      isFeatured: false,
      childCount: 1,
      isChildrenComplete: true,
      children: [{ id: childId, parentId: id, author: "A", content: `reply ${childId}`, likes: 1, isAuthor: false }]
    }]
  };
}

function pr2Root(id, childId) {
  return {
    id,
    author: "U",
    authorAvatar: "",
    content: `root ${id}`,
    img: "",
    time: NOW_ISO,
    location: "",
    likes: 10,
    isAuthor: false,
    isTop: false,
    isFeatured: false,
    childCount: 1,
    isChildrenComplete: true,
    children: [{ id: childId, parentId: id, author: "A", content: `reply ${childId}`, likes: 1, isAuthor: false }]
  };
}

test("[PR2-P1] 闲置 overflow 外库挂起不阻塞主库提交（greptile P1）", { timeout: 10_000 }, async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const { bucket, store } = makeTrackedBucket();
  // 先在无外库配置下写入 r1 的完整快照：后续同 payload 会命中已抓全快路径
  const first = await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(pr2RootPayload("r1", "ch1"), { DB: d1, BUCKET: bucket })
  );
  assert.equal(first.r2Puts, 1);

  // 配置未达阈值的 overflow：实际写入目标仍是主 D1
  const target = {
    ...makeTursoTarget("ext-pr2-idle-overflow", "https://ext-pr2-idle-overflow.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 1_500_000
  };
  store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target]));
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  assert.equal(
    await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments")),
    null,
    "阈值未达时 overflow 不得成为实际写入库"
  );

  // 闲置外库「建连后永不响应」，只在收到 AbortSignal abort 时 reject
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  let fetchCalls = 0;
  let receivedSignal = null;
  console.warn = (...args) => { warnings.push(args); };
  globalThis.fetch = (_url, init = {}) => {
    fetchCalls++;
    receivedSignal = init.signal ?? null;
    return new Promise((_resolve, reject) => {
      const signal = init.signal;
      if (!signal) return; // 没有超时信号的实现会永久挂起（本回归要抓的 P1）
      const fail = () => reject(new Error("idle external db aborted"));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  };
  try {
    const started = Date.now();
    const second = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        {
          ...pr2RootPayload("r1", "ch1"),
          allRootIds: ["r1", "r2"],
          roots: [pr2Root("r1", "ch1"), pr2Root("r2", "ch2")]
        },
        { DB: d1, BUCKET: bucket, inactiveProbeTimeoutMs: 50 }
      )
    );
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 2000, `主库提交不得被闲置外库拖住，实际耗时 ${elapsed}ms`);
    assert.equal(fetchCalls, 1, "同一批只应探测闲置外库一次");
    assert.ok(receivedSignal, "探测必须把 AbortSignal 传给 fetch");
    assert.equal(receivedSignal.aborted, true, "短超时后 fetch 的 AbortSignal 必须真正 abort");

    // r2 的根评论 / 线程索引 / R2 子评论必须已提交
    assert.ok(
      sqlite.prepare(`SELECT 1 AS found FROM comments WHERE id = 'r2' AND content_pk = ?`).get(CONTENT_PK),
      "主库 comments 必须落库 r2"
    );
    assert.ok(
      sqlite.prepare(`SELECT 1 AS found FROM comment_threads WHERE root_id = 'r2'`).get(),
      "主库 comment_threads 必须落库 r2"
    );
    assert.ok(store.has("childcomments/r2.json"), "主 R2 必须写入 r2 的子评论");
    assert.equal(second.r2Puts, 1, "只有新增 r2 需要写 R2");
    assert.equal(second.threadUpserts, 1, "r1 命中已抓全快路径，线程索引只写 r2");
    assert.ok(
      warnings.some(args => String(args[0]).includes("inactive incomplete probe failed")),
      "闲置外库超时只记 warn 并跳过，不得影响主库提交"
    );
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[PR2-P1] 响应头 200 后响应体卡死也必须被超时取消（executeRemoteSql）", { timeout: 10_000 }, async () => {
  const auth = workerModules.auth;
  const target = makeTursoTarget("ext-pr2-body-hang", "https://ext-pr2-body-hang.example.com");
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let fetchCalls = 0;
  let cancelCalls = 0;
  const pendingProbeTimers = new Set();

  globalThis.fetch = async () => {
    fetchCalls++;
    // 先回 200 头，再让 json()/text() 永远不 resolve：模拟响应体卡死
    return {
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
      text: () => new Promise(() => {}),
      body: {
        cancel: async () => {
          cancelCalls++;
        }
      }
    };
  };
  // 只追踪本次探测的 50ms 定时器，避免误伤测试框架内部计时器
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = originalSetTimeout(fn, ms, ...args);
    if (ms === 50) pendingProbeTimers.add(handle);
    return handle;
  };
  globalThis.clearTimeout = handle => {
    pendingProbeTimers.delete(handle);
    return originalClearTimeout(handle);
  };

  try {
    const started = Date.now();
    await assert.rejects(
      auth.executeRemoteSql(target, "SELECT 1 AS x", [], { timeoutMs: 50 }),
      /超时|中止/,
      "响应体卡死必须在超时后 reject，而不是永久挂起"
    );
    assert.ok(Date.now() - started < 2000, "必须在短超时附近返回");
    assert.equal(cancelCalls, 1, "超时中断等待后必须尽力 cancel 响应体");
    assert.equal(pendingProbeTimers.size, 0, "超时定时器必须在 finally 中清理，不得泄漏");

    // 外部 signal 已 aborted：立刻中止且绝不发起 fetch
    const callsBefore = fetchCalls;
    await assert.rejects(
      auth.executeRemoteSql(target, "SELECT 1 AS x", [], {
        signal: AbortSignal.abort(new Error("client cancelled"))
      }),
      /client cancelled|中止/
    );
    assert.equal(fetchCalls, callsBefore, "外部 signal 已 aborted 时不得再发起 fetch");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("[PR2-P1] 活跃 offload 写入失败降级回主库时不得二次探测故障外库", { timeout: 10_000 }, async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const { bucket, store } = makeTrackedBucket();
  // 先在无外库配置下写入 r1 的完整快照
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(pr2RootPayload("r1", "ch1"), { DB: d1, BUCKET: bucket })
  );

  // 配置直接分流的 offload 外库：所有远端请求立刻失败
  const target = makeTursoTarget("ext-pr2-offload-down", "https://ext-pr2-offload-down.example.com");
  store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target]));
  auth.invalidateExternalTargetsCache();
  assert.equal(
    (await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments")))?.id,
    target.id,
    "offload 角色必须成为实际写入库"
  );

  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  let fetchCalls = 0;
  console.warn = (...args) => { warnings.push(args); };
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("offload unavailable");
  };
  try {
    const res = await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        {
          ...pr2RootPayload("r1", "ch1"),
          allRootIds: ["r1", "r2"],
          roots: [pr2Root("r1", "ch1"), pr2Root("r2", "ch2")]
        },
        { DB: d1, BUCKET: bucket, inactiveProbeTimeoutMs: 50 }
      )
    );

    assert.equal(fetchCalls, 1, "只允许失败的分流写入尝试一次；降级后不得再探测故障外库");
    assert.equal(res.r2Puts, 1, "r1 快路径不写 R2，只有 r2 需要写入");
    assert.equal(res.threadUpserts, 1, "r1 命中快路径，主库线程索引只写 r2");
    assert.ok(
      sqlite.prepare(`SELECT 1 AS found FROM comments WHERE id = 'r2' AND content_pk = ?`).get(CONTENT_PK),
      "降级后主库必须成功提交 r2 根评论"
    );
    assert.ok(
      sqlite.prepare(`SELECT 1 AS found FROM comment_threads WHERE root_id = 'r2'`).get(),
      "降级后主库必须成功提交 r2 线程索引"
    );
    assert.ok(store.has("childcomments/r2.json"), "降级后主 R2 必须写入 r2 子评论");
    assert.ok(
      warnings.some(args => String(args[0]).includes("外部扩容库写入失败")),
      "必须记录分库失败降级 warn"
    );
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

// ---------- 审计复核修复回归测试 ----------

test("[AUDIT-1] hasIncompleteLiveRoot 在活跃外部库不可达时直接返回 true", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const target = makeTursoTarget("ext-audit-active-down", "https://ext-audit-active-down.example.com");
  const bucket = makeTargetBucket(target);

  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  let fetchCalls = 0;
  console.warn = (...args) => { warnings.push(args); };
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("active offload unreachable");
  };
  try {
    const incomplete = await runWithDb(d1, () =>
      commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket)
    );
    assert.equal(incomplete, true, "活跃外部库探测不可达时必须保守返回 true，不能被后续非活跃库空集合短路成 false");
    assert.equal(fetchCalls, 1, "B1 失败后直接返回 true，不应再无意义探测非活跃外库");
    assert.ok(
      warnings.some(args => String(args[0]).includes("hasIncompleteLiveRoot probe failed")),
      "必须记录活跃库探测失败 warn"
    );
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-2] 不完整快照已有回复 B 时归档合并保留旧扁平表回复 A（主库 + 外库）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  // 1) 主库：0 回复归档 + 常规部分同步合并
  {
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    insertLegacyChild(sqlite, { id: "chA", rootId: "r1", content: "legacy A" });
    const { bucket, store } = makeTrackedBucket([
      ["childcomments/r1.json", JSON.stringify({ children: [childComment("chB", "snap B")], complete: false })]
    ]);
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        rootPayload({ children: [], childCount: 0, isChildrenComplete: true }),
        { DB: d1, BUCKET: bucket }
      )
    );
    const archivedZero = JSON.parse(store.get("childcomments/r1.json"));
    assert.deepEqual(archivedZero.children.map(c => c.id).sort(), ["chA", "chB"]);
    assert.ok(archivedZero.children.every(c => c.isDeleted === true));

    // 常规部分同步合并：不完整快照已有 chB，旧扁平表另有 chA，本次抓到 chC
    const { sqlite: s2, d1: d2 } = createMemoryDb();
    seedContent(s2);
    insertLegacyChild(s2, { id: "chA", rootId: "r1", content: "legacy A" });
    const { bucket: b2, store: st2 } = makeTrackedBucket([
      ["childcomments/r1.json", JSON.stringify({ children: [childComment("chB", "snap B")], complete: false })]
    ]);
    await runWithDb(d2, () =>
      commentsModule.replaceCommentsByRoot(
        rootPayload({ children: [childComment("chC", "live C")], childCount: 1, isChildrenComplete: false }),
        { DB: d2, BUCKET: b2 }
      )
    );
    const mergedPartial = JSON.parse(st2.get("childcomments/r1.json"));
    assert.deepEqual(mergedPartial.children.map(c => c.id).sort(), ["chA", "chB", "chC"]);
  }

  // 2) 外库：0 回复归档 + 常规部分同步合并
  for (const mode of ["zero-reply", "partial-merge"]) {
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    const remoteSqlite = new Database(":memory:");
    const target = makeTursoTarget(`ext-audit-merge-${mode}`, `https://ext-audit-merge-${mode}.example.com`);
    const bucket = makeTargetBucket(target);
    const mock = installTursoPipelineMock(remoteSqlite);
    try {
      await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
      remoteSqlite.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, content_md, likes,
          comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
        ) VALUES ('r1', ?, NULL, 'Root', 'root', 10, 'hr', ?, ?, 0, 1)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, content_md, likes,
          comment_hash, first_seen_at, last_seen_at, is_deleted, child_count
        ) VALUES ('chA', ?, 'r1', 'Legacy', 'remote legacy A', 1, 'ha', ?, ?, 0, 0)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
        VALUES ('r1', ?, ?, 0, ?)
      `).run(CONTENT_PK, JSON.stringify({ children: [childComment("chB", "snap B")], complete: false }), NOW_ISO);

      const payload = mode === "zero-reply"
        ? rootPayload({ children: [], childCount: 0, isChildrenComplete: true })
        : rootPayload({ children: [childComment("chC", "live C")], childCount: 1, isChildrenComplete: false });
      await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(payload, { DB: d1, BUCKET: bucket }));
      const blobRow = remoteSqlite.prepare(`SELECT payload_json FROM child_comment_blobs WHERE root_id = 'r1'`).get();
      const parsed = JSON.parse(blobRow.payload_json);
      const expectedIds = mode === "zero-reply" ? ["chA", "chB"] : ["chA", "chB", "chC"];
      assert.deepEqual(parsed.children.map(c => c.id).sort(), expectedIds);
    } finally {
      mock.restore();
      auth.invalidateExternalTargetsCache();
      auth.invalidateMainCommentCountCache();
      auth.resetRemoteSchemaCache();
    }
  }
});

test("[AUDIT-3] 重开闭评线程抓全但 readFailed 时解除冻结状态 2（主库 + 外库）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  // 1) 主库：既有 is_complete=2，R2 读失败时重开抓全应解除为 0
  {
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES ('r1', ?, NULL, 'Root', 'root', 10, 'hr', ?, ?, 0, 1)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    sqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r1', ?, 'childcomments/r1.json', 1, 2, 'th-prev', 'in-prev', '[]', ?)
    `).run(CONTENT_PK, NOW_ISO);
    const brokenBucket = {
      async get(key) {
        if (key === "childcomments/r1.json") throw new Error("R2 read timeout");
        return null;
      },
      async put() { throw new Error("should not put on readFailed"); }
    };
    await quietly(() =>
      runWithDb(d1, () =>
        commentsModule.replaceCommentsByRoot(
          rootPayload({ children: [childComment("ch1", "live")], childCount: 1, isChildrenComplete: true }),
          { DB: d1, BUCKET: brokenBucket }
        )
      )
    );
    const thread = sqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r1'`).get();
    assert.equal(thread.is_complete, 0, "主库重开抓全但 readFailed 时必须把 is_complete 从 2 解冻为 0");
  }

  // 2) 外库：既有 is_complete=2，blob 为损坏 JSON 触发 readFailed 时重开抓全应解除为 0
  {
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    const remoteSqlite = new Database(":memory:");
    const target = makeTursoTarget("ext-audit-readfail-unfreeze", "https://ext-audit-readfail-unfreeze.example.com");
    const bucket = makeTargetBucket(target);
    const mock = installTursoPipelineMock(remoteSqlite);
    try {
      await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
      remoteSqlite.prepare(`
        INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
        VALUES ('r1', ?, NULL, 'Root', 'root', 10, 'hr', ?, ?, 0, 1)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
        VALUES ('r1', ?, 'childcomments/r1.json', 1, 2, 'th-prev', 'in-prev', '[]', ?)
      `).run(CONTENT_PK, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
        VALUES ('r1', ?, '{invalid-json', 0, ?)
      `).run(CONTENT_PK, NOW_ISO);

      await quietly(() =>
        runWithDb(d1, () =>
          commentsModule.replaceCommentsByRoot(
            rootPayload({ children: [childComment("ch1", "live")], childCount: 1, isChildrenComplete: true }),
            { DB: d1, BUCKET: bucket }
          )
        )
      );
      const thread = remoteSqlite.prepare(`SELECT is_complete FROM comment_threads WHERE root_id = 'r1'`).get();
      assert.equal(thread.is_complete, 0, "外库重开抓全但 readFailed 时必须把 is_complete 从 2 解冻为 0");
    } finally {
      mock.restore();
      auth.invalidateExternalTargetsCache();
      auth.invalidateMainCommentCountCache();
      auth.resetRemoteSchemaCache();
    }
  }
});

test("[AUDIT-4] 部分同步成功合并旧归档回复时将 childrenToStore.length 纳入线程归档计数（主库 + 外库）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  // 1) 主库：旧快照有 ch1, ch2（但 thread 行缺失或 child_count=1），部分同步传 1 条 ch3（childCount=1, isChildrenComplete=false）
  {
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    const { bucket } = makeTrackedBucket([
      ["childcomments/r1.json", JSON.stringify({ children: [childComment("ch1"), childComment("ch2")], complete: true })]
    ]);
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        rootPayload({ children: [childComment("ch3")], childCount: 1, isChildrenComplete: false }),
        { DB: d1, BUCKET: bucket }
      )
    );
    const rootRow = sqlite.prepare(`SELECT child_count FROM comments WHERE id = 'r1'`).get();
    const threadRow = sqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r1'`).get();
    assert.equal(rootRow.child_count, 1, "comments.child_count 必须仅表示现网回复数 1");
    assert.equal(threadRow.child_count, 3, "comment_threads.child_count 必须纳入合并后的 3 条归档回复");
    assert.equal(threadRow.is_complete, 0);
  }

  // 2) 外库：旧 blob 有 ch1, ch2，部分同步传 1 条 ch3
  {
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);
    const remoteSqlite = new Database(":memory:");
    const target = makeTursoTarget("ext-audit-partial-count", "https://ext-audit-partial-count.example.com");
    const bucket = makeTargetBucket(target);
    const mock = installTursoPipelineMock(remoteSqlite);
    try {
      await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
      remoteSqlite.prepare(`
        INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
        VALUES ('r1', ?, NULL, 'Root', 'root', 10, 'hr', ?, ?, 0, 1)
      `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
      remoteSqlite.prepare(`
        INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
        VALUES ('r1', ?, ?, 1, ?)
      `).run(CONTENT_PK, JSON.stringify({ children: [childComment("ch1"), childComment("ch2")], complete: true }), NOW_ISO);

      await runWithDb(d1, () =>
        commentsModule.replaceCommentsByRoot(
          rootPayload({ children: [childComment("ch3")], childCount: 1, isChildrenComplete: false }),
          { DB: d1, BUCKET: bucket }
        )
      );
      const rootRow = remoteSqlite.prepare(`SELECT child_count FROM comments WHERE id = 'r1'`).get();
      const threadRow = remoteSqlite.prepare(`SELECT child_count, is_complete FROM comment_threads WHERE root_id = 'r1'`).get();
      assert.equal(rootRow.child_count, 1, "外库 comments.child_count 必须仅表示现网回复数 1");
      assert.equal(threadRow.child_count, 3, "外库 comment_threads.child_count 必须纳入合并后的 3 条归档回复");
      assert.equal(threadRow.is_complete, 0);
    } finally {
      mock.restore();
      auth.invalidateExternalTargetsCache();
      auth.invalidateMainCommentCountCache();
      auth.resetRemoteSchemaCache();
    }
  }
});

test("[AUDIT-5] 外部分流下 GET /:pk/root-comments?live_only=1 不被主库旧分页行短路", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  // 主库残留一条未完成旧分页行（child_count=1, is_complete=0）
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES ('r1', ?, NULL, 'Root', 'old root', 10, 'hr', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', 0, 1)
  `).run(CONTENT_PK);
  sqlite.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES ('r1', ?, 'childcomments/r1.json', 1, 0, '', '', '[]', '2024-01-01T00:00:00.000Z')
  `).run(CONTENT_PK);

  const remoteSqlite = new Database(":memory:");
  const target = makeTursoTarget("ext-audit-route-noshort", "https://ext-audit-route-noshort.example.com");
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);
  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));
    remoteSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES ('r1', ?, NULL, 'Root', 'settled root', 10, 'hr', '2024-01-02T00:00:00.000Z', '2024-01-02T00:00:00.000Z', 0, 1)
    `).run(CONTENT_PK);
    remoteSqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r1', ?, 'childcomments/r1.json', 1, 1, 'th-ok', 'in-ok', '[]', '2024-01-02T00:00:00.000Z')
    `).run(CONTENT_PK);

    const res = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call(
        "GET",
        "/:pk/root-comments",
        { params: { pk: CONTENT_PK }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=20&live_only=1` },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.has_incomplete_roots, false, "存在外部可读评论库时不得因主库旧分页行短路成 true");
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-6] saveExternalTargetsRaw 清空最后一个目标时 D1 新版本严格晚于旧 R2 时间", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { sqlite, d1 } = createMemoryDb();

  // 模拟旧 R2 快照的 updatedAt 领先当前本机时钟（未来时间 +10 分钟）
  const futureMs = Date.now() + 600_000;
  const futureIso = new Date(futureMs).toISOString();
  const oldTarget = {
    id: "ext-future",
    name: "Future Target",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-future.example.com",
    createdAt: futureIso,
    updatedAt: futureIso
  };
  sqlite.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
  `).run("external_storage_targets", JSON.stringify([oldTarget]), futureIso);

  const r2Store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([oldTarget])]]);
  // 模拟一次删除操作时 R2 写入被延迟/不可用（仅 D1 成功），且随后 R2 仍保留旧快照
  let blockNextR2Put = false;
  const bucket = {
    async get(key) {
      const val = r2Store.get(key);
      return val === undefined ? null : { etag: "etag-1", customMetadata: { updatedAt: futureIso }, async text() { return val; } };
    },
    async put(key, val) {
      if (blockNextR2Put) throw new Error("R2 put transient error");
      r2Store.set(key, String(val));
    }
  };

  try {
    blockNextR2Put = true;
    const delRes = await runWithDb(d1, () =>
      auth.authRoutes.__call(
        "POST",
        "/external-targets/delete",
        {
          headers: { authorization: "Bearer sec-audit" },
          body: { id: "ext-future" }
        },
        { API_SECRET: "sec-audit", BUCKET: bucket }
      )
    );
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.body.targets, []);

    const row = sqlite.prepare(`SELECT value, updated_at FROM app_settings WHERE key = 'external_storage_targets'`).get();
    assert.equal(row.value, "[]");
    assert.ok(Date.parse(row.updated_at) > futureMs, "清空最后目标后的 D1 updated_at 必须严格晚于旧 R2 快照时间");

    // 即使缓存失效后再次读取，D1 新空列表也必须压过旧 R2 快照，绝不复活目标
    auth.invalidateExternalTargetsCache();
    const readBack = await runWithDb(d1, () => auth.getExternalTargetsRaw(bucket));
    assert.deepEqual(readBack, [], "缓存过期后重读绝不可复活已删除的最后一个目标");
  } finally {
    auth.invalidateExternalTargetsCache();
  }
});

test("[AUDIT-7] claimImageTasks 按 updated_at ASC, id ASC 优先领取旧任务；刚重试的退后、历史重试不饿死", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const baseTime = new Date("2026-01-01T00:00:00Z");
  const olderIso = new Date(baseTime.getTime() - 60000).toISOString();  // 1 分钟前
  const nowIso = baseTime.toISOString();
  const newerIso = new Date(baseTime.getTime() + 60000).toISOString();  // 1 分钟后

  // id=1: 刚失败重试 (attempts=2)，updated_at 刚刷新为 newerIso
  // id=2: 全新任务 (attempts=0)，updated_at = nowIso
  // id=3: 历史重试任务 (attempts=3)，updated_at 较早 = olderIso
  sqlite.prepare(`
    INSERT INTO image_tasks (content_pk, image_url, object_key, status, attempts, created_at, updated_at)
    VALUES
      (?, 'https://pic1.zhimg.com/retry-fresh.jpg', 'images/retry-fresh.jpg', 'pending', 2, ?, ?),
      (?, 'https://pic1.zhimg.com/brand-new.jpg', 'images/brand-new.jpg', 'pending', 0, ?, ?),
      (?, 'https://pic1.zhimg.com/retry-old.jpg', 'images/retry-old.jpg', 'pending', 3, ?, ?)
  `).run(CONTENT_PK, nowIso, newerIso, CONTENT_PK, nowIso, nowIso, CONTENT_PK, olderIso, olderIso);

  const claimedUrls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    claimedUrls.push(String(url));
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/jpeg", "content-length": "3" }
    });
  };
  const bucket = {
    async head() { return null; },
    async get() { return null; },
    async put() {}
  };
  try {
    // (1) limit=1 时，应优先领取 updated_at 最早的 id=3（历史重试不饿死）
    const res1 = await runWithDb(d1, () => imageTasksModule.processImageBatch(bucket, 1));
    assert.equal(res1.claimed, 1);
    assert.equal(res1.done, 1);
    assert.deepEqual(claimedUrls, ["https://pic1.zhimg.com/retry-old.jpg"],
      "limit=1 时必须优先领取 updated_at 最早的历史重试任务（不饿死）");

    // (2) 继续 limit=1，应按 updated_at 排序领取 id=2（新任务 nowIso）
    claimedUrls.length = 0;
    const res2 = await runWithDb(d1, () => imageTasksModule.processImageBatch(bucket, 1));
    assert.equal(res2.claimed, 1);
    assert.equal(res2.done, 1);
    assert.deepEqual(claimedUrls, ["https://pic1.zhimg.com/brand-new.jpg"],
      "新任务（nowIso）排在刚重试任务（newerIso）之前被领出");

    // (3) 继续 limit=1，领取最后一条 id=1（刚重试 newerIso）
    claimedUrls.length = 0;
    const res3 = await runWithDb(d1, () => imageTasksModule.processImageBatch(bucket, 1));
    assert.equal(res3.claimed, 1);
    assert.equal(res3.done, 1);
    assert.deepEqual(claimedUrls, ["https://pic1.zhimg.com/retry-fresh.jpg"],
      "刚失败刷新 updated_at 的重试任务最后被领出");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-P2-1] 主库活根探测抛错不伪装成 false，保障本页 needs_thread_retry 重试信号不被吞", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  // 配置未达阈值的 overflow 外库：实际写入仍为主 D1（activeOffloadTarget 为 null，但 offloadTargets.length > 0）
  const target = {
    ...makeTursoTarget("ext-overflow-unreached", "https://ext-overflow.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 1000000
  };
  const bucket = makeTargetBucket(target);

  // 主 D1 插入一条未完成活根：child_count=1, is_complete=0（needs_thread_retry=1）
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES ('r_retry_1', ?, NULL, 'Author', 'retry root', 5, 'hash1', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', 0, 1)
  `).run(CONTENT_PK);
  sqlite.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES ('r_retry_1', ?, 'childcomments/r_retry_1.json', 1, 0, '', '', '[]', '2024-01-01T00:00:00.000Z')
  `).run(CONTENT_PK);

  // 包装 d1.prepare：让 listRootComments 正常返回该行，但模拟 probeIncompleteLiveRoot 中 hasAnySql 抛错
  const originalPrepare = d1.prepare.bind(d1);
  let failHasAny = false;
  d1.prepare = (sql, ...rest) => {
    if (failHasAny && /SELECT 1 AS has_any/i.test(sql)) {
      return {
        bind() {
          return {
            async first() { throw new Error("simulated D1 has_any probe failure"); },
            async all() { throw new Error("simulated D1 has_any probe failure"); }
          };
        }
      };
    }
    return originalPrepare(sql, ...rest);
  };

  try {
    failHasAny = true;

    // (1) probeIncompleteLiveRoot 返回 "unknown"；hasIncompleteLiveRoot 兼容返回 false
    const probeRes = await runWithDb(d1, () =>
      commentsModule.probeIncompleteLiveRoot(d1, CONTENT_PK, bucket)
    );
    assert.equal(probeRes, "unknown", "主 D1 探测抛错必须返回 unknown，绝不返回 complete 伪装成收敛");

    const legacyRes = await runWithDb(d1, () =>
      commentsModule.hasIncompleteLiveRoot(d1, CONTENT_PK, bucket)
    );
    assert.equal(legacyRes, false, "hasIncompleteLiveRoot 必须兼容返回 false");

    // (2) GET /:pk/root-comments?limit=20&live_only=1：
    // 当前页命中 pageHasIncomplete，probeResult 为 unknown，body.has_incomplete_roots 必须为 true（绝不能为 false）
    const resWithIncomplete = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call(
        "GET",
        "/:pk/root-comments",
        { params: { pk: CONTENT_PK }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=20&live_only=1` },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.equal(resWithIncomplete.status, 200);
    assert.equal(resWithIncomplete.body.has_incomplete_roots, true,
      "主库探测抛错时当前页存在未完成根，必须设为 true，绝不能吞掉本页重试信号");

    // (3) 对照组：当前页无未完成行（将 r_retry_1 置为已完成 is_complete=1, child_count=0），主库探测仍抛错
    sqlite.prepare(`UPDATE comments SET child_count = 0 WHERE id = 'r_retry_1'`).run();
    sqlite.prepare(`UPDATE comment_threads SET is_complete = 1, child_count = 0 WHERE root_id = 'r_retry_1'`).run();

    const resClean = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call(
        "GET",
        "/:pk/root-comments",
        { params: { pk: CONTENT_PK }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=20&live_only=1` },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.equal(resClean.status, 200);
    assert.equal(resClean.body.has_incomplete_roots, undefined,
      "主库探测抛错且当前页无未完成根时，绝不可返回 false，必须保持 undefined 交由客户端逐行回退");
    assert.equal("has_incomplete_roots" in resClean.body, false);
  } finally {
    d1.prepare = originalPrepare;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-P2-2] /ingest/image-batch 路由上限钳制为 8 且冷实例子请求总预算严格 <= 50", async () => {
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const syncModule = await loadTs(
    path.join(workerSrc, "routes", "sync.ts"),
    new Map([["hono", honoMockUrl]])
  );

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "3" }
      });

    const { sqlite, d1 } = createMemoryDb();
    seedContent(sqlite);

    // 1) 钳制测试：向 POST /ingest/image-batch 传入超大 limit=50，响应 limit 必须被钳制到 8
    for (let i = 0; i < 15; i++) {
      seedImageTask(sqlite, {
        imageUrl: `https://picx.zhimg.com/clamp-test-${i}.jpg`,
        objectKey: `images/${String(i).padStart(64, "d")}.jpg`,
        status: "pending",
        attempts: 0,
        updatedAt: NOW_ISO
      });
    }

    const dummyBucket = {
      async head() { return null; },
      async get() { return null; },
      async put() {},
      async delete() {}
    };

    const clampRes = await runWithDb(d1, () =>
      ingest.ingestRoutes.__call(
        "POST",
        "/image-batch",
        {
          headers: { authorization: "Bearer secret-test" },
          body: { limit: 50 }
        },
        { DB: d1, BUCKET: dummyBucket, API_SECRET: "secret-test" }
      )
    );
    assert.equal(clampRes.status, 200);
    assert.equal(clampRes.body.limit, 8, "POST /image-batch limit=50 必须被钳制到 8");
    assert.equal(clampRes.body.claimed, 8, "最多只能领取 8 条任务");

    // 2) 子请求预算测试：构建全新冷隔离环境，精确追踪 D1 + R2 + fetch 子请求总数
    // 原图模式：1 (续租) + 2 (claim) + 2~3 (cold config) + 8*4 (新图 2 head + 1 fetch + 1 put) + 2 (db.batch) = 39~40 <= 50
    const runColdBudgetCheck = async (mode) => {
      imageTasksModule.resetImageQualityCache();

      const { sqlite: coldSqlite, d1: coldD1 } = createMemoryDb();
      seedContent(coldSqlite);
      coldSqlite.prepare(`
        INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)
      `).run(
        JSON.stringify({
          ownerId: "crawler-test-owner",
          source: "test",
          acquiredAt: NOW_ISO,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString()
        }),
        NOW_ISO
      );

      // 设置 imageQuality：mode === "fallback" 时为 high，触发 applySizeVariant 生成 _1440w 后缀变体
      if (mode === "fallback") {
        coldSqlite.prepare(`
          INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_config', ?, ?)
        `).run(JSON.stringify({ imageQuality: "high" }), NOW_ISO);
      }

      // 8 张全新知乎图片（不同 pathname，确保 legacyHash !== hash）
      for (let i = 0; i < 8; i++) {
        seedImageTask(coldSqlite, {
          imageUrl: `https://picx.zhimg.com/v2-cold-${mode}-${i}.jpg`,
          objectKey: `images/${String(i).padStart(64, "e")}.jpg`,
          status: "pending",
          attempts: 0,
          updatedAt: NOW_ISO
        });
      }

      let d1Subrequests = 0;
      let r2Subrequests = 0;
      let fetchSubrequests = 0;

      // 跟踪 D1：包装现有 MemoryD1Statement 实例上的方法，不破坏 statement.sql 和 statement.execute()
      const originalColdPrepare = coldD1.prepare.bind(coldD1);
      coldD1.prepare = (sql) => {
        const stmt = originalColdPrepare(sql);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...params) => {
          const bound = origBind(...params);
          const origFirst = bound.first.bind(bound);
          const origAll = bound.all.bind(bound);
          const origRun = bound.run.bind(bound);
          bound.first = async () => { d1Subrequests++; return origFirst(); };
          bound.all = async () => { d1Subrequests++; return origAll(); };
          bound.run = async () => { d1Subrequests++; return origRun(); };
          return bound;
        };
        const origFirst = stmt.first.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        const origRun = stmt.run.bind(stmt);
        stmt.first = async () => { d1Subrequests++; return origFirst(); };
        stmt.all = async () => { d1Subrequests++; return origAll(); };
        stmt.run = async () => { d1Subrequests++; return origRun(); };
        return stmt;
      };
      const originalColdBatch = coldD1.batch.bind(coldD1);
      coldD1.batch = async (statements) => {
        d1Subrequests++;
        return originalColdBatch(statements);
      };

      // 跟踪 R2
      const coldR2Store = new Map();
      let r2GetCalls = 0;
      let r2PutCalls = 0;
      const coldBucket = {
        async head(key) {
          r2Subrequests++;
          return coldR2Store.has(key) ? { size: 100 } : null;
        },
        async get(key) {
          r2Subrequests++;
          r2GetCalls++;
          const val = coldR2Store.get(key);
          return val ? { async text() { return val; } } : null;
        },
        async put(key, body, options) {
          r2Subrequests++;
          r2PutCalls++;
          coldR2Store.set(key, "data");
          return {};
        },
        async delete(key) {
          r2Subrequests++;
          coldR2Store.delete(key);
        }
      };

      // 跟踪 fetch
      globalThis.fetch = async (input, init) => {
        fetchSubrequests++;
        const urlStr = String(input);
        // 如果是变体 404 回退测试，_1440w 变体返回 404
        if (mode === "fallback" && urlStr.includes("_1440w")) {
          return new Response("Variant Not Found", { status: 404 });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/jpeg", "content-length": "3" }
        });
      };

      // 执行可选续租（1 次 D1）
      await runWithDb(coldD1, () => syncModule.renewSyncLock("crawler-test-owner"));

      // 模拟 /ingest/image-batch 执行
      const res = await runWithDb(coldD1, () =>
        ingest.ingestRoutes.__call(
          "POST",
          "/image-batch",
          {
            headers: { authorization: "Bearer secret-test", "x-sync-owner": "crawler-test-owner" },
            body: { limit: 8 }
          },
          { DB: coldD1, BUCKET: coldBucket, API_SECRET: "secret-test" }
        )
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.done, 8);

      const totalSubrequests = d1Subrequests + r2Subrequests + fetchSubrequests;
      return { totalSubrequests, d1Subrequests, r2Subrequests, fetchSubrequests, r2GetCalls, r2PutCalls };
    };

    // A. 原图模式（每图 4 次）：<= 50
    const originalBudget = await runColdBudgetCheck("original");
    assert.ok(
      originalBudget.totalSubrequests <= 50,
      `冷实例原图模式总子请求数必须 <= 50，实际=${originalBudget.totalSubrequests} (D1=${originalBudget.d1Subrequests}, R2=${originalBudget.r2Subrequests}, fetch=${originalBudget.fetchSubrequests})`
    );
    assert.equal(originalBudget.r2GetCalls, 1);
    assert.equal(originalBudget.r2PutCalls, 8);
    assert.equal(originalBudget.fetchSubrequests, 8);

    // B. 变体 404 回退原图最坏情况（每图 5 次）：<= 50
    const fallbackBudget = await runColdBudgetCheck("fallback");
    assert.ok(
      fallbackBudget.totalSubrequests <= 50,
      `冷实例变体 404 回退最坏情况总子请求数必须 <= 50，实际=${fallbackBudget.totalSubrequests} (D1=${fallbackBudget.d1Subrequests}, R2=${fallbackBudget.r2Subrequests}, fetch=${fallbackBudget.fetchSubrequests})`
    );
    assert.equal(fallbackBudget.fetchSubrequests, 16);
  } finally {
    globalThis.fetch = originalFetch;
    imageTasksModule.resetImageQualityCache();
  }
});

test("[AUDIT-OFFLOAD-STALE-RECONCILE] offload 非空全量同步对账主 D1 遗留旧根并在主库软删", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  // 1) 主 D1 存在 r_stale 和 r_keep 两条存活根
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES
      ('r_stale', ?, NULL, 'Stale Author', 'stale text', 1, 'h_stale', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', 0, 0),
      ('r_keep', ?, NULL, 'Keep Author', 'keep text', 2, 'h_keep', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', 0, 0)
  `).run(CONTENT_PK, CONTENT_PK);

  const remoteSqlite = new Database(":memory:");
  const target = makeTursoTarget("ext-audit-stale-reconcile", "https://ext-stale-reconcile.example.com");
  const bucket = makeTargetBucket(target);
  const mock = installTursoPipelineMock(remoteSqlite);

  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(target));

    // 执行非空全量同步：partial: false, allRootIds: ["r_keep"], roots: [r_keep]
    const keepRoot = {
      id: "r_keep",
      author: "Keep Author",
      content: "keep text",
      likes: 2,
      childCount: 0,
      children: [],
      isChildrenComplete: true
    };

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        {
          contentPk: CONTENT_PK,
          partial: false,
          allRootIds: ["r_keep"],
          roots: [keepRoot]
        },
        { DB: d1, BUCKET: bucket }
      )
    );

    // 断言主 D1 中 r_stale 被软删，r_keep 保持存活
    const staleRow = sqlite.prepare(`SELECT is_deleted, deleted_at FROM comments WHERE id = 'r_stale'`).get();
    assert.equal(staleRow.is_deleted, 1, "主 D1 遗留旧根 r_stale 必须被软删");
    assert.ok(staleRow.deleted_at, "r_stale 必须记录 deleted_at");

    const keepRow = sqlite.prepare(`SELECT is_deleted, deleted_at FROM comments WHERE id = 'r_keep'`).get();
    assert.equal(keepRow.is_deleted, 0, "主 D1 存活根 r_keep 必须保持存活");
    assert.equal(keepRow.deleted_at, null, "r_keep 的 deleted_at 必须为 null");

    // listRootComments(..., { liveOnly: true }) 不再返回 r_stale
    const listResult = await runWithDb(d1, () =>
      commentsModule.listRootComments(
        d1,
        CONTENT_PK,
        { limit: 20, liveOnly: true },
        bucket
      )
    );
    const listedIds = listResult.map(r => r.id);
    assert.ok(listedIds.includes("r_keep"), "listRootComments 应包含 r_keep");
    assert.ok(!listedIds.includes("r_stale"), "listRootComments 不得包含已软删的 r_stale");

    // 对照组：主 D1 无遗留旧根时（例如主 D1 已与 incoming 对齐），主 D1 写入数必须为 0
    let d1WriteCount = 0;
    const isWriteSql = (sql) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql.trim());
    const trackedD1 = {
      ...d1,
      prepare(sql, ...args) {
        if (isWriteSql(sql)) {
          d1WriteCount++;
        }
        return d1.prepare(sql, ...args);
      },
      batch(stmts) {
        for (const s of stmts) {
          d1WriteCount++;
        }
        return d1.batch(stmts);
      }
    };

    await runWithDb(trackedD1, () =>
      commentsModule.replaceCommentsByRoot(
        {
          contentPk: CONTENT_PK,
          partial: false,
          allRootIds: ["r_keep"],
          roots: [keepRoot]
        },
        { DB: trackedD1, BUCKET: bucket }
      )
    );
    assert.equal(d1WriteCount, 0, "对照组：主 D1 无遗留旧根时必须保持 0 次主库写入");
  } finally {
    mock.restore();
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-PROBE-B2-UNKNOWN] probeIncompleteLiveRoot 分支 B2 主 D1 探测失败返回 unknown 且路由保持重试信号", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  // 主库有未完成评论行（待重试）
  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES ('r_b2_1', ?, NULL, 'Author 1', 'retry root', 5, 'h_b2_1', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', 0, 1)
  `).run(CONTENT_PK);
  sqlite.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES ('r_b2_1', ?, 'childcomments/r_b2_1.json', 1, 0, '', '', '[]', '2024-01-01T00:00:00.000Z')
  `).run(CONTENT_PK);

  const remoteActiveSqlite = new Database(":memory:");
  const targetActive = makeTursoTarget("ext-b2-active", "https://ext-b2-active.example.com");
  const targetInactive = {
    ...makeTursoTarget("ext-b2-inactive", "https://ext-b2-inactive.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 99999999
  };

  const bucket = {
    async get(key) {
      if (key === auth.R2_EXTERNAL_TARGETS_KEY) {
        return { async text() { return JSON.stringify([targetActive, targetInactive]); } };
      }
      return null;
    },
    async put() {},
    async head() { return null; },
    async delete() {}
  };

  let failInactive = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const targetStr = String(url);
    if (targetStr.includes("ext-b2-inactive")) {
      if (failInactive) {
        throw new Error("simulated inactive remote probe timeout");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } }] }),
        text: async () => ""
      };
    }
    if (targetStr.includes("ext-b2-active")) {
      const body = JSON.parse(String(init.body));
      const results = [];
      for (const request of body.requests) {
        if (request.type === "close") {
          results.push({ type: "ok", response: { type: "close" } });
          continue;
        }
        const sql = request.stmt.sql;
        const args = (request.stmt.args || []).map(arg => {
          if (!arg || arg.type === "null") return null;
          if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
          return String(arg.value);
        });
        const statement = remoteActiveSqlite.prepare(sql);
        if (statement.reader) {
          const cols = statement.columns().map(column => ({ name: column.name }));
          const rows = statement.all(...args).map(row => cols.map(column => tursoCell(row[column.name])));
          results.push({
            type: "ok",
            response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
          });
        } else {
          const info = statement.run(...args);
          results.push({
            type: "ok",
            response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } }
          });
        }
      }
      return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
    }
    return originalFetch(url, init);
  };

  let failMainProbe = false;
  const originalPrepare = d1.prepare.bind(d1);
  d1.prepare = (sql, ...rest) => {
    if (failMainProbe && /root_last_seen_at/i.test(sql)) {
      return {
        bind() {
          return {
            async all() { throw new Error("simulated main D1 rootRowsSql probe failure"); },
            async first() { throw new Error("simulated main D1 rootRowsSql probe failure"); }
          };
        }
      };
    }
    return originalPrepare(sql, ...rest);
  };

  try {
    await runWithDb(d1, () => auth.ensureRemoteCommentSchema(targetActive));

    // 1) 活跃外库正常无未完成根，但主 D1 的 rootRowsSql 探测抛错：
    // probeIncompleteLiveRoot 必须返回 "unknown"
    failMainProbe = true;
    failInactive = false;

    const probeUnknown = await runWithDb(d1, () =>
      commentsModule.probeIncompleteLiveRoot(d1, CONTENT_PK, bucket)
    );
    assert.equal(probeUnknown, "unknown", "主 D1 探测失败时，probeIncompleteLiveRoot 必须返回 unknown 绝不可返回 complete");

    // 路由 GET /:pk/root-comments?live_only=1 在当前页存在未完成根（needs_thread_retry=1）时，
    // 探测返回 unknown，输出必须保持 has_incomplete_roots === true（绝不能吞掉本页重试信号变成 false）
    const resUnknown = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call(
        "GET",
        "/:pk/root-comments",
        { params: { pk: CONTENT_PK }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=20&live_only=1` },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.equal(resUnknown.status, 200);
    assert.equal(resUnknown.body.has_incomplete_roots, true,
      "主 D1 探测失败且本页有待重试根时，路由必须输出 has_incomplete_roots=true 绝不可为 false");

    // 2) 对照组：主 D1 探测成功且已收敛，仅有无关的第二个闲置外库超时/失败：
    // 在 active 外库写入 r_b2_1 的已完成收敛记录（is_complete=1）
    remoteActiveSqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES ('r_b2_1', ?, NULL, 'Author 1', 'settled root', 5, 'h_b2_1', '2024-01-02T00:00:00.000Z', '2024-01-02T00:00:00.000Z', 0, 1)
    `).run(CONTENT_PK);
    remoteActiveSqlite.prepare(`
      INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
      VALUES ('r_b2_1', ?, 'childcomments/r_b2_1.json', 1, 1, 'th-ok', 'in-ok', '[]', '2024-01-02T00:00:00.000Z')
    `).run(CONTENT_PK);

    failMainProbe = false;
    failInactive = true; // 闲置外库超时失败

    const probeInactiveUnknown = await runWithDb(d1, () =>
      commentsModule.probeIncompleteLiveRoot(d1, CONTENT_PK, bucket)
    );
    assert.equal(probeInactiveUnknown, "unknown", "闲置外部库探测失败时，probeIncompleteLiveRoot 分支 B2 必须对齐分支 A 返回 unknown");

    failInactive = false; // 所有非活跃库均可达且外部活跃库已收敛

    const probeComplete = await runWithDb(d1, () =>
      commentsModule.probeIncompleteLiveRoot(d1, CONTENT_PK, bucket)
    );
    assert.equal(probeComplete, "complete", "主 D1 与闲置外库均探测成功且活跃外库已收敛时必须返回 complete");

    const resComplete = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call(
        "GET",
        "/:pk/root-comments",
        { params: { pk: CONTENT_PK }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(CONTENT_PK)}/root-comments?limit=20&live_only=1` },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.equal(resComplete.status, 200);
    assert.equal(resComplete.body.has_incomplete_roots, false,
      "全部非活跃库正常且外部活跃库已收敛时，路由必须返回 has_incomplete_roots=false");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

// ---------------------------------------------------------------------------
// 全链路修复回归：SSRF 统一拦截、verify-token、stats 本人回答、根评论精确 hasMore、D1 索引计划
// ---------------------------------------------------------------------------

function makeE2eR2() {
  const store = new Map();
  return {
    store,
    async head(key) {
      return store.has(key) ? { key, httpEtag: `"${key}"` } : null;
    },
    async get(key) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      return { text: async () => val, httpEtag: `"${key}"` };
    },
    async put(key, val) {
      store.set(key, String(val));
      return { httpEtag: `"${key}"` };
    },
    async delete(key) {
      store.delete(key);
    }
  };
}

test("[E2E-FIX-1.1] 统一 SSRF 拦截：fallbackAiBaseUrl、[::1] 探测、resolveFallbackEndpoint 与 302 重定向阻断", async () => {
  const authMod = workerModules.auth;
  const recommendMod = await loadTs(
    path.join(workerSrc, "services", "recommend.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const { d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, COOKIE_WRITE_TOKEN: "e2e-secret" };
  const headers = { authorization: "Bearer e2e-secret" };

  // 1) POST /api/auth/settings 拒绝元数据 / 非 http(s) / [::1]，即使来自本地 127.0.0.1 请求
  for (const badUrl of [
    "http://169.254.169.254/latest/meta-data/",
    "file:///etc/passwd",
    "http://[::1]:8788/v1",
    "https://169.254.169.254/v1",
    "https://10.0.0.1/v1"
  ]) {
    const res = await runWithDb(d1, () =>
      authMod.authRoutes.__call("POST", "/settings", {
        url: "http://127.0.0.1/api/auth/settings",
        headers,
        body: { fallbackAiBaseUrl: badUrl }
      }, env)
    );
    assert.equal(res.status, 400, `POST /settings 传 fallbackAiBaseUrl=${badUrl} 必须返回 400`);
    assert.ok(res.body?.error, `400 响应必须返回明确 error 文案 (${badUrl})`);
  }

  // 空串允许清空配置
  const clearRes = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/settings", {
      url: "http://127.0.0.1/api/auth/settings",
      headers,
      body: { fallbackAiBaseUrl: "" }
    }, env)
  );
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.body.syncConfig.fallbackAiBaseUrl, "");

  // 2) POST /api/auth/external-targets/test 传 http://[::1]:8080 返回 400 且绝不发起 fetch
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async (...args) => {
    fetchCount++;
    return originalFetch(...args);
  };
  try {
    const testIpv6 = await runWithDb(d1, () =>
      authMod.authRoutes.__call("POST", "/external-targets/test", {
        url: "http://127.0.0.1/api/auth/external-targets/test",
        headers,
        body: { provider: "webhook", endpointUrl: "http://[::1]:8080" }
      }, env)
    );
    assert.equal(testIpv6.status, 400, "本地请求探测 [::1] 也必须返回 400");
    assert.equal(fetchCount, 0, "SSRF 被拦截时绝不能发起真实 fetch");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3) resolveFallbackEndpoint：拒绝 https 元数据/内网/[::1]，拒绝生产态回环，放行本地回环与公网 https
  assert.equal(recommendMod.resolveFallbackEndpoint("https://169.254.169.254/v1", false), "");
  assert.equal(recommendMod.resolveFallbackEndpoint("https://169.254.169.254/v1", true), "");
  assert.equal(recommendMod.resolveFallbackEndpoint("https://[::1]/v1", true), "");
  assert.equal(recommendMod.resolveFallbackEndpoint("https://10.0.0.1/v1", true), "");
  assert.equal(recommendMod.resolveFallbackEndpoint("http://127.0.0.1:8788/v1", false), "");
  assert.equal(recommendMod.resolveFallbackEndpoint("http://127.0.0.1:8788/v1", true), "http://127.0.0.1:8788/v1");
  assert.equal(recommendMod.resolveFallbackEndpoint("https://api.deepseek.com/v1", false), "https://api.deepseek.com/v1");

  // 4) runFallbackOpenAiChat 携带 redirect: "manual" 且 302 视为失败 fallback-redirect-blocked
  let capturedRedirect = null;
  globalThis.fetch = async (_url, init = {}) => {
    capturedRedirect = init.redirect;
    return {
      ok: false,
      status: 302,
      type: "default",
      headers: new Headers({ location: "http://169.254.169.254/latest/meta-data/" }),
      json: async () => ({}),
      text: async () => ""
    };
  };
  try {
    const fbRes = await runWithDb(d1, () =>
      recommendMod.runFallbackOpenAiChat(
        { ...env, FALLBACK_AI_BASE_URL: "https://proxy.example.com/v1" },
        [{ role: "user", content: "hi" }],
        64
      )
    );
    assert.equal(capturedRedirect, "manual", "替补 AI fetch 必须传 redirect: manual");
    assert.equal(fbRes.ok, false);
    assert.equal(fbRes.error, "fallback-redirect-blocked");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 5) assessContentWithWorkersAI：替补 AI 返回 429 时降级并透出 degraded/fallbackError/warning
  const { d1: d1Ai, sqlite: sqliteAi } = createMemoryDb();
  sqliteAi.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, favorite_count, is_deleted, first_seen_at, last_seen_at)
    VALUES ('answer:fb-429', 'answer', 'fb-429', 'T', 'Q', 'https://www.zhihu.com/question/1/answer/fb-429', 'Alice', '<p>hello</p>', 'hello', 'hello', 'hash-429', 10, 2, 3, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run();
  globalThis.fetch = async () => ({
    ok: false,
    status: 429,
    type: "default",
    headers: new Headers(),
    json: async () => ({ error: "rate limited" }),
    text: async () => "rate limited"
  });
  try {
    const assessRes = await runWithDb(d1Ai, () =>
      recommendMod.assessContentWithWorkersAI(
        { DB: d1Ai, BUCKET: makeE2eR2(), FALLBACK_AI_BASE_URL: "https://proxy.example.com/v1" },
        "answer:fb-429"
      )
    );
    assert.equal(assessRes.ok, true);
    assert.equal(assessRes.ai.degraded, true);
    assert.equal(assessRes.ai.fallbackError, "fallback-http-429");
    assert.match(assessRes.ai.warning, /429/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[E2E-FIX-1.2] POST /api/auth/verify-token 校验密码 & GET /api/stats 返回 my_answers_count", async () => {
  const authMod = workerModules.auth;
  const { d1, sqlite } = createMemoryDb();
  const env = { DB: d1, BUCKET: makeE2eR2(), COOKIE_WRITE_TOKEN: "right-secret" };

  const wrongRes = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/verify-token", {
      url: "http://127.0.0.1/api/auth/verify-token",
      headers: { authorization: "Bearer wrong-secret" }
    }, env)
  );
  assert.equal(wrongRes.status, 401);

  const okRes = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/verify-token", {
      url: "http://127.0.0.1/api/auth/verify-token",
      headers: { authorization: "Bearer right-secret" }
    }, env)
  );
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.body, { ok: true });
  assert.equal(JSON.stringify(okRes.body).includes("right-secret"), false);

  // /api/stats 未配置 ZHIHU_USERNAME 返回 my_answers_count: null；配置后仅统计 answer，不把 article/pin 算入回答数
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, author_url_token, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES
      ('answer:my-1', 'answer', 'my-1', 'A1', 'https://zhihu.com/1', 'MeAuthor', 'me-token', '<p>1</p>', '1', '1', 'h1', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('answer:my-2', 'answer', 'my-2', 'A2', 'https://zhihu.com/2', 'MeAuthor', 'me-token', '<p>2</p>', '2', '2', 'h2', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('article:my-art-1', 'article', 'my-art-1', 'Art1', 'https://zhuanlan.zhihu.com/p/1', 'MeAuthor', 'me-token', '<p>art</p>', 'art', 'art', 'h-art', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('pin:my-pin-1', 'pin', 'my-pin-1', 'Pin1', 'https://zhihu.com/pin/1', 'MeAuthor', 'me-token', '<p>pin</p>', 'pin', 'pin', 'h-pin', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('answer:other', 'answer', 'other', 'A3', 'https://zhihu.com/3', 'Other', 'other-token', '<p>3</p>', '3', '3', 'h3', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `).run();

  const statsNoOwner = await runWithDb(d1, () =>
    statsRouteModule.statsRoutes.__call("GET", "/", { url: "http://127.0.0.1/api/stats?fresh=1" }, { DB: d1 })
  );
  assert.equal(statsNoOwner.status, 200);
  assert.equal(statsNoOwner.body.my_answers_count, null);

  const statsWithOwner = await runWithDb(d1, () =>
    statsRouteModule.statsRoutes.__call(
      "GET",
      "/",
      { url: "http://127.0.0.1/api/stats?fresh=1" },
      { DB: d1, ZHIHU_USERNAME: "me-token" }
    )
  );
  assert.equal(statsWithOwner.status, 200);
  assert.equal(statsWithOwner.body.my_answers_count, 2);
});

test("[E2E-FIX-1.3] GET /:pk/root-comments 精确返回 hasMore（20 条=false，21 条第1页=true第2页=false，且绑定参数≤50）", async () => {
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const pk = "answer:exact-20-roots";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'exact-20-roots', 'T', 'https://zhihu.com/1', 'A', '<p>x</p>', 'x', 'x', 'h-20', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `).run(pk);

  const insertRoot = sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, NULL, 'U', 'body', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)
  `);
  for (let i = 1; i <= 20; i++) {
    insertRoot.run(`rc-${String(i).padStart(2, "0")}`, pk, 100 - i, `h-${i}`);
  }

  const res20 = await runWithDb(d1, () =>
    contentsRouteModule.contentRoutes.__call(
      "GET",
      "/:pk/root-comments",
      { params: { pk }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=0` },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.equal(res20.status, 200);
  assert.equal(res20.body.data.length, 20);
  assert.equal(res20.body.hasMore, false, "恰好 20 条根评论时 hasMore 必须为 false");

  // 插入第 21 条根评论
  insertRoot.run("rc-21", pk, 1, "h-21");

  const res21Page1 = await runWithDb(d1, () =>
    contentsRouteModule.contentRoutes.__call(
      "GET",
      "/:pk/root-comments",
      { params: { pk }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=0` },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.equal(res21Page1.status, 200);
  assert.equal(res21Page1.body.data.length, 20);
  assert.equal(res21Page1.body.hasMore, true, "21 条根评论时第 1 页 hasMore 必须为 true");

  const res21Page2 = await runWithDb(d1, () =>
    contentsRouteModule.contentRoutes.__call(
      "GET",
      "/:pk/root-comments",
      { params: { pk }, url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=20` },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.equal(res21Page2.status, 200);
  assert.equal(res21Page2.body.data.length, 1);
  assert.equal(res21Page2.body.hasMore, false, "21 条根评论第 2 页仅剩 1 条，hasMore 必须为 false");

  // 插入到 55 条（均带历史子评论触发 needsFallback），验证 limit=50 时单次 IN 绑定参数仍 ≤ 50
  for (let i = 22; i <= 55; i++) {
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES (?, ?, NULL, 'U', 'body', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 1)
    `).run(`rc-${i}`, pk, 1, `h-${i}`);
  }
  // 让全部 55 条根评论均触发 needsFallback，验证第 51 条探测行不会泄漏进预览 IN (...) 查询
  sqlite.prepare("UPDATE comments SET child_count = 1 WHERE content_pk = ?").run(pk);
  let maxBindLen = 0;
  const origPrepare = d1.prepare.bind(d1);
  d1.prepare = sql => {
    const stmt = origPrepare(sql);
    const origBind = stmt.bind.bind(stmt);
    stmt.bind = (...params) => {
      if (params.length > maxBindLen) maxBindLen = params.length;
      return origBind(...params);
    };
    return stmt;
  };
  const page50 = await runWithDb(d1, () =>
    commentsModule.listRootCommentsPage(d1, pk, { limit: 50, offset: 0 }, bucket)
  );
  assert.equal(page50.data.length, 50);
  assert.equal(page50.hasMore, true);
  assert.equal(maxBindLen, 50, `全部 55 条均需兜底预览时，IN (...) 绑定参数数必须严格等于 50（不得泄漏第 51 条探测行），实际 ${maxBindLen}`);
});

test("[E2E-FIX-1.5] D1 0007_query_indexes 生效：问题详情走 idx_contents_question_id，根评论排序走 idx_comments_root_rank 无 TEMP B-TREE", () => {
  const { sqlite } = createMemoryDb();

  const planQuestion = sqlite
    .prepare(`EXPLAIN QUERY PLAN SELECT * FROM contents WHERE question_id = ?`)
    .all("q-123")
    .map(r => r.detail)
    .join(" | ");
  assert.match(planQuestion, /idx_contents_question_id/, `问题查询应命中 idx_contents_question_id，实际: ${planQuestion}`);
  assert.doesNotMatch(planQuestion, /\bSCAN contents\b/, `问题查询不得全表扫描 contents，实际: ${planQuestion}`);

  const planRootComments = sqlite
    .prepare(`
      EXPLAIN QUERY PLAN
      SELECT c.id FROM comments c
      WHERE c.content_pk = ? AND c.parent_comment_id IS NULL
      ORDER BY c.is_top DESC, c.likes DESC, c.id DESC
      LIMIT 21 OFFSET 0
    `)
    .all("answer:1")
    .map(r => r.detail)
    .join(" | ");
  assert.match(planRootComments, /idx_comments_root_rank/, `根评论排序查询应命中 idx_comments_root_rank，实际: ${planRootComments}`);
  assert.doesNotMatch(planRootComments, /USE TEMP B-TREE FOR ORDER BY/i, `根评论排序查询不得出现 TEMP B-TREE，实际: ${planRootComments}`);
});

test("[PR-REVIEW-16] getSimilarContents 三阶段短路查询：同问题命中 idx_contents_question_id 且凑满 6 条直接短路", async () => {
  const recommendMod = await loadTs(
    path.join(workerSrc, "services", "recommend.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const { d1, sqlite } = createMemoryDb();
  const insert = sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, author_name, author_url_token, content_html, content_md, excerpt, content_hash, voteup_count, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', ?, ?, ?, ?, ?, ?, ?, '<p>x</p>', 'x', 'x', ?, ?, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `);
  insert.run("answer:sim-target", "sim-target", "目标回答", "q-hot-999", "深度系统架构设计", "https://zhihu.com/t", "TargetAuthor", "target-author", "h-t", 50);
  for (let i = 1; i <= 7; i++) {
    insert.run(`answer:sim-q-${i}`, `sim-q-${i}`, `同问回答${i}`, "q-hot-999", "深度系统架构设计", `https://zhihu.com/q${i}`, `Peer${i}`, `peer-${i}`, `h-q-${i}`, 100 + i * 10);
  }
  insert.run("answer:sim-author-extra", "sim-author-extra", "同答主其他回答", "q-other-1", "其他问题", "https://zhihu.com/a1", "TargetAuthor", "target-author", "h-a1", 999);

  // 1) 同问题分支 EXPLAIN QUERY PLAN 命中 idx_contents_question_id
  const planSameQuestion = sqlite
    .prepare(`EXPLAIN QUERY PLAN SELECT c.pk FROM contents c WHERE c.question_id = ? AND c.pk != ? ORDER BY c.voteup_count DESC LIMIT 6`)
    .all("q-hot-999", "answer:sim-target")
    .map(r => r.detail)
    .join(" | ");
  assert.match(planSameQuestion, /idx_contents_question_id/, `getSimilarContents 同问题查询应命中 idx_contents_question_id，实际: ${planSameQuestion}`);
  assert.doesNotMatch(planSameQuestion, /\bSCAN contents\b/, `getSimilarContents 同问题查询不得全表扫描，实际: ${planSameQuestion}`);

  // 2) 凑满 6 条同问题回答时直接短路，不再执行同答主或 LIKE 查询
  const executedSqls = [];
  const origPrepare = d1.prepare.bind(d1);
  d1.prepare = sql => {
    executedSqls.push(String(sql).replace(/\s+/g, " ").trim());
    return origPrepare(sql);
  };
  const simRes = await runWithDb(d1, () => recommendMod.getSimilarContents("answer:sim-target"));
  assert.equal(simRes.data.length, 6);
  assert.ok(simRes.data.every(item => item.relation_type === "同问题回答"), "前 6 条同问题回答应直接填满结果");
  assert.equal(
    executedSqls.some(sql => /\bLIKE\b/i.test(sql) || /author_url_token\s*=\s*\?/i.test(sql)),
    false,
    `同问题凑满 6 条时必须短路，不得执行同答主或 LIKE 查询，实际 SQL: ${JSON.stringify(executedSqls)}`
  );
});

test("[PR-REVIEW-17] POST /api/auth/settings 存量回环地址不阻断无关设置保存，显式改新非法地址或高危元数据仍返回 400", async () => {
  const authMod = workerModules.auth;
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, COOKIE_WRITE_TOKEN: "prod-secret" };
  const headers = { authorization: "Bearer prod-secret" };

  // 预置历史配置：存量包含本地联调阶段保存的 http://127.0.0.1:8788/v1
  const legacySave = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/settings", {
      url: "http://127.0.0.1/api/auth/settings",
      headers,
      body: { fallbackAiBaseUrl: "http://127.0.0.1:8788/v1", imageQuality: "original" }
    }, env)
  );
  assert.equal(legacySave.status, 200);
  assert.equal(legacySave.body.syncConfig.fallbackAiBaseUrl, "http://127.0.0.1:8788/v1");

  // 1) 生产态下修改其他设置：携带未改动的历史回环 URL 应放行（返回 200）
  const prodFullCarry = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/settings", {
      url: "https://backup.example.com/api/auth/settings",
      headers,
      body: { imageQuality: "high", fallbackAiBaseUrl: "http://127.0.0.1:8788/v1" }
    }, env)
  );
  assert.equal(prodFullCarry.status, 200, "生产态携带未修改的历史回环 URL 保存无关设置应返回 200");
  assert.equal(prodFullCarry.body.syncConfig.imageQuality, "high");

  // 2) 生产态下按模块提交精简 patch（不带 fallbackAiBaseUrl）应返回 200
  const prodPartial = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/settings", {
      url: "https://backup.example.com/api/auth/settings",
      headers,
      body: { commentsUpvotes: "full" }
    }, env)
  );
  assert.equal(prodPartial.status, 200);
  assert.equal(prodPartial.body.syncConfig.commentsUpvotes, "full");

  // 3) 生产态下显式修改为新的不安全 URL（新回环或公网 HTTP）仍返回 400
  for (const newBad of ["http://127.0.0.1:9999/v1", "http://public-proxy.example.com/v1", "http://169.254.169.254/latest/meta-data/"]) {
    const badRes = await runWithDb(d1, () =>
      authMod.authRoutes.__call("POST", "/settings", {
        url: "https://backup.example.com/api/auth/settings",
        headers,
        body: { fallbackAiBaseUrl: newBad }
      }, env)
    );
    assert.equal(badRes.status, 400, `生产态显式修改 fallbackAiBaseUrl=${newBad} 必须返回 400`);
  }

  // 4) 即使存量里被脏写入云元数据地址，再次提交也必须硬拦截返回 400
  sqlite.prepare(`UPDATE app_settings SET value = ? WHERE key = 'sync_config'`).run(
    JSON.stringify({ fallbackAiBaseUrl: "http://169.254.169.254/latest/meta-data", updatedAt: new Date(Date.now() + 60_000).toISOString() })
  );
  const hardBlockRes = await runWithDb(d1, () =>
    authMod.authRoutes.__call("POST", "/settings", {
      url: "https://backup.example.com/api/auth/settings",
      headers,
      body: { fallbackAiBaseUrl: "http://169.254.169.254/latest/meta-data" }
    }, env)
  );
  assert.equal(hardBlockRes.status, 400, "云元数据地址无论是否存量都必须硬拦截返回 400");
});

test("[PR-REVIEW-19] listRootCommentsPage 双可读 offload 目标跨库去重分页与精确 hasMore", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1, sqlite } = createMemoryDb();
  const { sqlite: remoteA } = createMemoryDb();
  const { sqlite: remoteB } = createMemoryDb();
  const pk = "answer:dual-offload-roots";

  const seedRemote = (dbInst, rows) => {
    dbInst.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
      VALUES (?, 'answer', 'dual-offload-roots', 'T', 'https://zhihu.com/1', 'A', '<p>x</p>', 'x', 'x', 'h-dual', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run(pk);
    const stmt = dbInst.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES (?, ?, NULL, 'U', ?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)
    `);
    for (const r of rows) {
      stmt.run(r.id, pk, r.body, r.likes, `h-${r.id}`);
    }
  };

  // 目标 A 存 r1, r2；目标 B 存重复的 r2 以及 r3, r4（共 4 条去重根评论）
  seedRemote(remoteA, [
    { id: "rc-1", body: "one", likes: 100 },
    { id: "rc-2", body: "two", likes: 90 }
  ]);
  seedRemote(remoteB, [
    { id: "rc-2", body: "two-dup", likes: 90 },
    { id: "rc-3", body: "three", likes: 80 },
    { id: "rc-4", body: "four", likes: 70 }
  ]);

  const targets = [
    makeTursoTarget("offload-a", "https://offload-a.example.com"),
    makeTursoTarget("offload-b", "https://offload-b.example.com")
  ];
  const nowIso = new Date().toISOString();
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify(targets), nowIso);
  const bucket = makeE2eR2();
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify(targets));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const targetUrl = String(url);
    const remoteDb = targetUrl.startsWith("https://offload-a.example.com")
      ? remoteA
      : targetUrl.startsWith("https://offload-b.example.com")
      ? remoteB
      : null;
    if (!remoteDb) throw new Error(`unexpected url: ${targetUrl}`);
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteDb.prepare(req.stmt.sql);
      const cols = statement.columns().map(col => ({ name: col.name }));
      const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
      results.push({
        type: "ok",
        response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
      });
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    const page1 = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 2, offset: 0 }, bucket)
    );
    assert.deepEqual(page1.data.map(r => r.id), ["rc-1", "rc-2"]);
    assert.equal(page1.hasMore, true, "目标 A 仅 2 条但目标 B 还有去重后的 r3/r4，hasMore 必须为 true");

    const page2 = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 2, offset: 2 }, bucket)
    );
    assert.deepEqual(page2.data.map(r => r.id), ["rc-3", "rc-4"]);
    assert.equal(page2.hasMore, false, "第 2 页取完剩余 2 条（去重后共 4 条），hasMore 必须为 false");

    const page3Size = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 3, offset: 0 }, bucket)
    );
    assert.deepEqual(page3Size.data.map(r => r.id), ["rc-1", "rc-2", "rc-3"]);
    assert.equal(page3Size.hasMore, true, "跨库去重取前 3 条仍有第 4 条，hasMore 必须为 true");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[PR-REVIEW-22] listRootCommentsPage 双可读 offload 目标跨库全局排序（is_top > likes > id）不因首个目标凑满而漏排", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1, sqlite } = createMemoryDb();
  const { sqlite: remoteA } = createMemoryDb();
  const { sqlite: remoteB } = createMemoryDb();
  const pk = "answer:dual-offload-global-sort";

  const seedRemote = (dbInst, rows) => {
    dbInst.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
      VALUES (?, 'answer', 'dual-offload-global-sort', 'T', 'https://zhihu.com/2', 'A', '<p>x</p>', 'x', 'x', 'h-sort', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run(pk);
    const stmt = dbInst.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES (?, ?, NULL, 'U', ?, ?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)
    `);
    for (const r of rows) {
      stmt.run(r.id, pk, r.body, r.likes, r.isTop ? 1 : 0, `h-${r.id}`);
    }
  };

  // 目标 A 存低赞评论 [20, 10, 5]（足以凑满 limit+1=3），目标 B 存更高赞 500 与置顶 100
  seedRemote(remoteA, [
    { id: "a-20", body: "a20", likes: 20, isTop: 0 },
    { id: "a-10", body: "a10", likes: 10, isTop: 0 },
    { id: "a-5", body: "a5", likes: 5, isTop: 0 }
  ]);
  seedRemote(remoteB, [
    { id: "b-500", body: "b500", likes: 500, isTop: 0 },
    { id: "b-top-100", body: "btop", likes: 100, isTop: 1 }
  ]);

  const targets = [
    makeTursoTarget("sort-a", "https://sort-a.example.com"),
    makeTursoTarget("sort-b", "https://sort-b.example.com")
  ];
  const nowIso = new Date().toISOString();
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify(targets), nowIso);
  const bucket = makeE2eR2();
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify(targets));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const targetUrl = String(url);
    const remoteDb = targetUrl.startsWith("https://sort-a.example.com")
      ? remoteA
      : targetUrl.startsWith("https://sort-b.example.com")
      ? remoteB
      : null;
    if (!remoteDb) throw new Error(`unexpected url: ${targetUrl}`);
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteDb.prepare(req.stmt.sql);
      const cols = statement.columns().map(col => ({ name: col.name }));
      const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
      results.push({
        type: "ok",
        response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
      });
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    const page1 = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 2, offset: 0 }, bucket)
    );
    assert.deepEqual(page1.data.map(r => r.id), ["b-top-100", "b-500"], "目标 B 的置顶与高赞热评必须排在第 1 页最前");
    assert.equal(page1.hasMore, true);

    const page2 = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 2, offset: 2 }, bucket)
    );
    assert.deepEqual(page2.data.map(r => r.id), ["a-20", "a-10"], "第 2 页衔接目标 A 的次高赞评论且无重复无遗漏");
    assert.equal(page2.hasMore, true);

    const page3 = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 2, offset: 4 }, bucket)
    );
    assert.deepEqual(page3.data.map(r => r.id), ["a-5"]);
    assert.equal(page3.hasMore, false);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[PR-REVIEW-23] listRootCommentsPage 超大 offset 有界保护（超 1000 零远程请求，边界内 LIMIT ≤ 1001 且路由钳制 offset）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1, sqlite } = createMemoryDb();
  const { sqlite: remoteA } = createMemoryDb();
  const { sqlite: remoteB } = createMemoryDb();
  const pk = "answer:dual-offload-bounded-offset";

  const targets = [
    makeTursoTarget("bound-a", "https://bound-a.example.com"),
    makeTursoTarget("bound-b", "https://bound-b.example.com")
  ];
  const nowIso = new Date().toISOString();
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify(targets), nowIso);
  const bucket = makeE2eR2();
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify(targets));

  let remoteFetchCount = 0;
  const recordedLimits = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    remoteFetchCount++;
    const targetUrl = String(url);
    const remoteDb = targetUrl.startsWith("https://bound-a.example.com")
      ? remoteA
      : targetUrl.startsWith("https://bound-b.example.com")
      ? remoteB
      : null;
    if (!remoteDb) throw new Error(`unexpected url: ${targetUrl}`);
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      // buildRemoteRootCommentsSql 参数顺序：[contentPk, limit, offset]
      if (typeof args[1] === "number") recordedLimits.push(args[1]);
      const statement = remoteDb.prepare(req.stmt.sql);
      const cols = statement.columns().map(col => ({ name: col.name }));
      const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
      results.push({
        type: "ok",
        response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
      });
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    // 1) 超大 offset=999999：短路返回空页与 hasMore=false，外部库请求次数必须为 0
    const hugePage = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 999999 }, bucket)
    );
    assert.deepEqual(hugePage, { data: [], hasMore: false });
    assert.equal(remoteFetchCount, 0, "offset 超过 MAX_MULTI_SOURCE_MERGE_ROWS 时不得向外部库发起任何请求");

    // 2) 边界内 offset=990, limit=20：单次向外部库请求的 LIMIT 必须受控在 MAX_MULTI_SOURCE_MERGE_ROWS + 1 (1001) 以内
    const edgePage = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 990 }, bucket)
    );
    assert.equal(edgePage.hasMore, false);
    assert.ok(recordedLimits.length > 0);
    for (const lim of recordedLimits) {
      assert.ok(
        lim <= commentsModule.MAX_MULTI_SOURCE_MERGE_ROWS + 1,
        `外部库单次 LIMIT (${lim}) 超过上限 ${commentsModule.MAX_MULTI_SOURCE_MERGE_ROWS + 1}`
      );
    }

    // 3) 路由层返回钳制后的 offset 语义（<= MAX_ROOT_COMMENT_OFFSET）
    remoteFetchCount = 0;
    const routeRes = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
        params: { pk },
        url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=999999`
      }, { DB: d1, BUCKET: bucket })
    );
    assert.equal(routeRes.status, 200);
    assert.equal(routeRes.body.offset, commentsModule.MAX_ROOT_COMMENT_OFFSET);
    assert.deepEqual(routeRes.body.data, []);
    assert.equal(routeRes.body.hasMore, false);
    assert.equal(remoteFetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[PR-REVIEW-24] 越界 offset (> MAX_ROOT_COMMENT_OFFSET) 直接短路空页，且满页远端探测失败保守保留 hasMore=true", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1, sqlite } = createMemoryDb();
  const pk = "answer:out-of-range-and-remote-fail";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'out-of-range-and-remote-fail', 'T', 'https://zhihu.com/3', 'A', '<p>x</p>', 'x', 'x', 'h-rf', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `).run(pk);
  const ins = sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, NULL, 'U', 'body', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0)
  `);
  for (let i = 1; i <= 20; i++) {
    ins.run(`rf-${String(i).padStart(2, "0")}`, pk, 100 - i, `h-rf-${i}`);
  }

  // 1) 越界 offset = MAX_ROOT_COMMENT_OFFSET + 20：直接短路返回空页且 hasMore=false
  const outOfRange = await runWithDb(d1, () =>
    commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: commentsModule.MAX_ROOT_COMMENT_OFFSET + 20 })
  );
  assert.deepEqual(outOfRange, { data: [], hasMore: false });

  // 2) 主库恰好 20 条根评论 + 外部 offload 目标查询抛错：保守保留 hasMore=true
  const targets = [makeTursoTarget("fail-offload", "https://fail-offload.example.com")];
  const nowIso = new Date().toISOString();
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify(targets), nowIso);
  const bucket = makeE2eR2();
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify(targets));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("simulated remote outage");
  };
  try {
    const res = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0 }, bucket)
    );
    assert.equal(res.data.length, 20);
    assert.equal(res.hasMore, true, "主库恰好满页且外部探测抛错时必须保守保留 hasMore=true");

    // 3) 主库未满页（20 < limit=25）且外部探测抛错：同样保守保留 hasMore=true，避免隐藏外部库根评论
    const underfilled = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 25, offset: 0 }, bucket)
    );
    assert.equal(underfilled.data.length, 20);
    assert.equal(underfilled.hasMore, true, "主库未满页且外部探测抛错时也必须保守保留 hasMore=true");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

// ---------- 第一轮架构与安全审计 8 项必补回归测试 ----------

test("[AUDIT-R1-1][P0-1] /api/images/* 强制 CSP 与安全类型覆写/附件下载；fetchImage 拒绝 .jpg 返回 image/svg+xml", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const imagesMod = await loadWorkerWithRealHono(path.join(workerSrc, "services", "images.ts"));
  const workerApp = indexMod.default;
  const { d1 } = createMemoryDb();

  const jpgName = `${"a".repeat(64)}.jpg`;
  const svgName = `${"b".repeat(64)}.svg`;
  const svgBody = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
  const r2Objects = new Map([
    [
      `images/${jpgName}`,
      {
        body: svgBody,
        httpEtag: `"etag-jpg"`,
        writeHttpMetadata(h) {
          h.set("content-type", "image/svg+xml");
        }
      }
    ],
    [
      `images/${svgName}`,
      {
        body: svgBody,
        httpEtag: `"etag-svg"`,
        writeHttpMetadata(h) {
          h.set("content-type", "image/svg+xml");
        }
      }
    ]
  ]);
  const bucket = {
    async head(k) { return r2Objects.has(k) ? { size: 100 } : null; },
    async get(k) { return r2Objects.get(k) ?? null; },
    async put() {},
    async delete() {}
  };

  // 1) .jpg 对象被写入错误 image/svg+xml 元数据时：必须覆写为安全 image/jpeg 且强制 CSP sandbox + nosniff
  const jpgRes = await workerApp.fetch(
    new Request(`https://worker.example/api/images/${jpgName}`),
    { DB: d1, BUCKET: bucket }
  );
  assert.equal(jpgRes.status, 200);
  assert.equal(jpgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(jpgRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(jpgRes.headers.get("content-type"), "image/jpeg");

  // 2) .svg 对象：强制 CSP sandbox + nosniff + content-disposition: attachment
  const svgRes = await workerApp.fetch(
    new Request(`https://worker.example/api/images/${svgName}`),
    { DB: d1, BUCKET: bucket }
  );
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(svgRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(svgRes.headers.get("content-disposition"), "attachment");

  // 3) fetchImage 拒绝 .jpg URL 返回 image/svg+xml，显式 cancel body 且不写入 R2
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  let putCalled = false;
  const mockBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(svgBody));
    },
    cancel() {
      cancelled = true;
    }
  });
  globalThis.fetch = async () =>
    new Response(mockBody, {
      status: 200,
      headers: { "content-type": "image/svg+xml", "content-length": String(svgBody.length) }
    });
  try {
    const res = await imagesMod.localizeImage(
      "https://pic1.zhimg.com/v2-svg-disguised.jpg",
      {
        async head() { return null; },
        async get() { return null; },
        async put() { putCalled = true; },
        async delete() {}
      },
      "original"
    );
    assert.equal(res, null);
    assert.equal(putCalled, false, "不得将伪装成 .jpg 的 SVG 写入 R2");
    assert.equal(cancelled, true, "拒绝 SVG 响应后必须显式 cancel body");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-R1-2][P0-2] POST /ingest/content R2 写入失败返回 500，D1 content_hash 与版本快照保持旧值", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();

  const pk = "answer:p02-atomic";
  const oldHtml = "<p>old readable content</p>";
  const r2Store = new Map();
  let failNextPut = false;
  const bucket = {
    async head(k) { return r2Store.has(k) ? { size: 10 } : null; },
    async get(k) {
      const val = r2Store.get(k);
      return val === undefined ? null : { async text() { return val; } };
    },
    async put(k, val) {
      if (failNextPut) throw new Error("simulated R2 put failure");
      r2Store.set(k, String(val));
    },
    async delete(k) { r2Store.delete(k); }
  };

  // 1) 先正常入库 v1
  const res1 = await workerApp.fetch(
    new Request("https://worker.example/ingest/content", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-p02" },
      body: JSON.stringify({
        sourceType: "answer",
        sourceId: "p02-atomic",
        title: "Title v1",
        sourceUrl: "https://www.zhihu.com/question/10/answer/p02",
        contentHtml: oldHtml,
        contentMd: "old readable content"
      })
    }),
    { DB: d1, BUCKET: bucket, API_SECRET: "sec-p02" }
  );
  assert.equal(res1.status, 200);
  const v1Row = sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = ?`).get(pk);
  const v1VerCount = sqlite.prepare(`SELECT COUNT(*) AS n FROM content_versions WHERE content_pk = ?`).get(pk).n;
  assert.equal(v1VerCount, 1);

  // 2) v2 时 R2 BUCKET.put 抛错：必须返回 500，D1 content_hash 保持旧值，不写悬空版本，旧正文仍可读
  failNextPut = true;
  const res2 = await workerApp.fetch(
    new Request("https://worker.example/ingest/content", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-p02" },
      body: JSON.stringify({
        sourceType: "answer",
        sourceId: "p02-atomic",
        title: "Title v2",
        sourceUrl: "https://www.zhihu.com/question/10/answer/p02",
        contentHtml: "<p>new content should fail</p>",
        contentMd: "new content should fail"
      })
    }),
    { DB: d1, BUCKET: bucket, API_SECRET: "sec-p02" }
  );
  assert.equal(res2.status, 500);

  const afterFailRow = sqlite.prepare(`SELECT content_hash, title FROM contents WHERE pk = ?`).get(pk);
  assert.equal(afterFailRow.content_hash, v1Row.content_hash, "R2 失败不得提前更新 D1 content_hash");
  assert.equal(afterFailRow.title, "Title v1");
  assert.equal(
    sqlite.prepare(`SELECT COUNT(*) AS n FROM content_versions WHERE content_pk = ?`).get(pk).n,
    1,
    "R2 失败不得产生悬空 content_versions"
  );

  // 详情接口仍可读出 v1 旧正文
  const detailRes = await workerApp.fetch(
    new Request(`https://worker.example/api/contents/${encodeURIComponent(pk)}`),
    { DB: d1, BUCKET: bucket }
  );
  assert.equal(detailRes.status, 200);
  const detailJson = await detailRes.json();
  assert.equal(detailJson.content.content_html, oldHtml);
});

test("[AUDIT-R1-3][P1-1] 失效 x-sync-owner 拦截 /ingest/* 返回 409；sync_runs 保持 running 直至 release 闭环；/api/sync/* 区分 409/503/400", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const syncMod = await loadWorkerWithRealHono(path.join(workerSrc, "routes", "sync.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();
  syncMod.resetSyncLockRenewalCache();

  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('upvotes_cursor', ?, ?)`)
    .run("https://www.zhihu.com/api/v4/members/u/activities?offset=10", NOW_ISO);
  // 写入一个属于 owner-live 的有效锁
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`)
    .run(
      JSON.stringify({
        ownerId: "owner-live",
        source: "manual",
        acquiredAt: NOW_ISO,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString()
      }),
      NOW_ISO
    );

  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "sec-lock" };

  // 1) 携带已失效/被抢占的 x-sync-owner 调 POST /ingest/content 与 POST /ingest/sync-state 必须被 409 拦截
  const staleContentRes = await workerApp.fetch(
    new Request("https://worker.example/ingest/content", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sec-lock",
        "x-sync-owner": "zombie-owner"
      },
      body: JSON.stringify({
        sourceType: "answer",
        sourceId: "zombie-1",
        title: "Z",
        sourceUrl: "https://www.zhihu.com/question/1/answer/zombie-1",
        contentHtml: "<p>z</p>"
      })
    }),
    env
  );
  assert.equal(staleContentRes.status, 409);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM contents WHERE pk = 'answer:zombie-1'`).get().n, 0);

  const staleCursorRes = await workerApp.fetch(
    new Request("https://worker.example/ingest/sync-state", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sec-lock",
        "x-sync-owner": "zombie-owner"
      },
      body: JSON.stringify({
        key: "upvotes_cursor",
        value: "https://www.zhihu.com/api/v4/members/u/activities?offset=999"
      })
    }),
    env
  );
  assert.equal(staleCursorRes.status, 409);
  assert.equal(
    sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'upvotes_cursor'`).get().value,
    "https://www.zhihu.com/api/v4/members/u/activities?offset=10",
    "409 拦截后绝不能修改 upvotes_cursor"
  );

  // 2) /api/sync/fast 非法 target 返回 400；锁冲突返回 409
  const badTargetRes = await workerApp.fetch(
    new Request("https://worker.example/api/sync/fast?target=bogus", {
      method: "POST",
      headers: { authorization: "Bearer sec-lock" }
    }),
    env
  );
  assert.equal(badTargetRes.status, 400);

  const lockedRes = await workerApp.fetch(
    new Request("https://worker.example/api/sync/fast?target=answers", {
      method: "POST",
      headers: { authorization: "Bearer sec-lock" }
    }),
    env
  );
  assert.equal(lockedRes.status, 409);

  // 3) 释放旧锁后，POST /api/sync/fast 触发 Apify 成功：sync_runs 保持 running；释放锁后闭环为 success
  sqlite.prepare(`DELETE FROM app_settings WHERE key = 'sync_lock'`).run();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ data: { id: "apify-run-123" } }), {
      status: 201,
      headers: { "content-type": "application/json" }
    });
  try {
    const triggerEnv = {
      ...env,
      APIFY_TOKEN: "tok",
      APIFY_ACTOR_ID: "act",
      WORKER_URL: "https://worker.example",
      ZHIHU_USERNAME: "u1",
      ZHIHU_COOKIE_STRING: "z_c0=abc"
    };
    const triggerRes = await workerApp.fetch(
      new Request("https://worker.example/api/sync/fast?target=answers", {
        method: "POST",
        headers: { authorization: "Bearer sec-lock" }
      }),
      triggerEnv
    );
    assert.equal(triggerRes.status, 200);
    const runRow = sqlite.prepare(`SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1`).get();
    assert.equal(runRow.status, "running", "Apify 启动成功时 sync_runs 必须保持 running");
    assert.equal(runRow.finished_at, null);
    assert.match(runRow.message, /apify-run-123/);

    const lockHolder = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get().value);
    const relRes = await workerApp.fetch(
      new Request("https://worker.example/ingest/sync-lock/release", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-lock" },
        body: JSON.stringify({ ownerId: lockHolder.ownerId })
      }),
      triggerEnv
    );
    assert.equal(relRes.status, 200);
    const closedRow = sqlite.prepare(`SELECT * FROM sync_runs WHERE id = ?`).get(runRow.id);
    assert.equal(closedRow.status, "success");
    assert.ok(closedRow.finished_at);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 4) DB 故障时 /api/sync/fast 返回 503
  const brokenD1 = {
    prepare() {
      return {
        bind() {
          return {
            run: async () => { throw new Error("DB down"); },
            get: async () => { throw new Error("DB down"); },
            all: async () => { throw new Error("DB down"); },
            first: async () => { throw new Error("DB down"); }
          };
        }
      };
    }
  };
  const err503 = await workerApp.fetch(
    new Request("https://worker.example/api/sync/fast?target=answers", {
      method: "POST",
      headers: { authorization: "Bearer sec-lock" }
    }),
    { DB: brokenD1, BUCKET: bucket, API_SECRET: "sec-lock" }
  );
  assert.equal(err503.status, 503);
});

test("[AUDIT-R1-4][P1-2] claimImageTasks 命中索引不触发 TEMP B-TREE；已全部 done 重同步返回 0 且不触发 drain", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const imagesMod = await loadWorkerWithRealHono(path.join(workerSrc, "services", "images.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const planPending = sqlite
    .prepare(
      `EXPLAIN QUERY PLAN SELECT id, content_pk, image_url, object_key, status, attempts, updated_at FROM image_tasks WHERE status = 'pending' ORDER BY updated_at ASC, id ASC LIMIT ?`
    )
    .all(8);
  const planProcessing = sqlite
    .prepare(
      `EXPLAIN QUERY PLAN SELECT id, content_pk, image_url, object_key, status, attempts, updated_at FROM image_tasks WHERE status = 'processing' AND updated_at < ? ORDER BY updated_at ASC, id ASC LIMIT ?`
    )
    .all(NOW_ISO, 8);
  for (const row of [...planPending, ...planProcessing]) {
    assert.doesNotMatch(String(row.detail || ""), /TEMP B-TREE/i, `不得触发 TEMP B-TREE: ${row.detail}`);
    assert.match(String(row.detail || ""), /idx_image_tasks_status_updated/);
  }

  // 验证已有 done 图片重同步时 enqueueImageTasks 返回 0 且 POST /ingest/content 不触发 waitUntil drain
  const html = `<p><img src="https://picx.zhimg.com/v2-done-img.jpg" /></p>`;
  const prepared = await imagesMod.prepareContentImages(html);
  assert.equal(prepared.tasks.length, 1);
  seedImageTask(sqlite, {
    imageUrl: prepared.tasks[0].imageUrl,
    objectKey: prepared.tasks[0].objectKey,
    status: "done",
    attempts: 1,
    updatedAt: NOW_ISO
  });

  const ret = await runWithDb(d1, () => imageTasksModule.enqueueImageTasks(CONTENT_PK, prepared.tasks));
  assert.equal(ret, 0, "图片已全部 done 时 enqueueImageTasks 必须返回 0");

  const r2Store = new Map();
  const bucket = {
    async head(k) { return r2Store.has(k) ? { size: 10 } : null; },
    async get(k) { const v = r2Store.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { r2Store.set(k, String(v)); },
    async delete(k) { r2Store.delete(k); }
  };
  const waitUntilCalls = [];
  const ingestPayload = {
    sourceType: "answer",
    sourceId: "1",
    title: "Title",
    sourceUrl: "https://www.zhihu.com/question/1/answer/1",
    contentHtml: html,
    contentMd: "body"
  };
  // 首次同步写入正文后，二次重同步内容未变且图片全部 done：既不触发 drain 也不触发外部 mirror
  await workerApp.fetch(
    new Request("https://worker.example/ingest/content", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-img" },
      body: JSON.stringify(ingestPayload)
    }),
    { DB: d1, BUCKET: bucket, API_SECRET: "sec-img" }
  );
  const res = await workerApp.fetch(
    new Request("https://worker.example/ingest/content", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-img" },
      body: JSON.stringify(ingestPayload)
    }),
    { DB: d1, BUCKET: bucket, API_SECRET: "sec-img" },
    { waitUntil(p) { waitUntilCalls.push(p); }, passThroughOnException() {} }
  );
  assert.equal(res.status, 200);
  assert.equal(waitUntilCalls.length, 0, "图片已 done 且内容未变重同步不得触发后台 drain 或镜像转发");
});

test("[AUDIT-R1-5][P1-3] kickImageDrain 不共享跨请求挂起 Promise，且异常/租约过期后可自愈继续消费", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  seedImageTask(sqlite, {
    imageUrl: "https://picx.zhimg.com/v2-drain-heal.jpg",
    objectKey: `images/${"c".repeat(64)}.jpg`,
    status: "pending",
    attempts: 0,
    updatedAt: NOW_ISO
  });

  imageTasksModule.resetImageDrainState();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  let releaseFirstFetch;
  const firstFetchGate = new Promise(r => { releaseFirstFetch = r; });
  let fetchMode = "hang";
  globalThis.fetch = async () => {
    if (fetchMode === "hang") {
      await firstFetchGate;
      throw new Error("first drain aborted");
    }
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/jpeg", "content-length": "3" }
    });
  };
  const bucket = {
    async head() { return null; },
    async get() { return null; },
    async put() {},
    async delete() {}
  };

  try {
    // 1) 状态落库 db.batch 抛错时 kickImageDrain 必须真正 reject，且之后可自愈
    const failingBatchD1 = {
      prepare: sql => d1.prepare(sql),
      batch: async stmts => {
        const firstSql = String(stmts?.[0]?.sql || "");
        if (/SET status = '(done|pending|failed)'/i.test(firstSql)) {
          throw new Error("batch status write failed");
        }
        return d1.batch(stmts);
      }
    };
    fetchMode = "ok";
    await assert.rejects(
      () => runWithDb(failingBatchD1, () => imageTasksModule.kickImageDrain(bucket, 4)),
      /batch status write failed/
    );

    // 2) 重置为 pending 后验证并发不共享挂起 Promise，且 60s 租约过期可接管、旧 drain 晚结算不误清新租约
    sqlite.prepare(`UPDATE image_tasks SET status = 'pending', attempts = 0 WHERE content_pk = ?`).run(CONTENT_PK);
    fetchMode = "hang";
    const p1 = runWithDb(d1, () => imageTasksModule.kickImageDrain(bucket, 4));
    await new Promise(r => setTimeout(r, 20));

    const p2 = runWithDb(d1, () => imageTasksModule.kickImageDrain(bucket, 4));
    assert.notEqual(p1, p2);
    const r2 = await Promise.race([
      p2,
      new Promise((_, rej) => setTimeout(() => rej(new Error("p2 must resolve immediately")), 200))
    ]);
    assert.deepEqual(r2, { claimed: 0, done: 0, failed: 0, retry: 0 });

    // 推进时钟越过 60s 租约：旧 p1 仍挂起，新请求 B 可接管消费；旧 p1 随后落地不得清掉 B 的租约
    fakeNow += 61_000;
    sqlite.prepare(`UPDATE image_tasks SET status = 'pending', attempts = 0 WHERE content_pk = ?`).run(CONTENT_PK);
    let releaseSecondFetch;
    const secondGate = new Promise(r => { releaseSecondFetch = r; });
    fetchMode = "gate2";
    globalThis.fetch = async () => {
      if (fetchMode === "gate2") {
        await secondGate;
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/jpeg", "content-length": "3" }
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "3" }
      });
    };

    const p3 = runWithDb(d1, () => imageTasksModule.kickImageDrain(bucket, 4));
    await new Promise(r => setTimeout(r, 20));
    // 让旧 p1 结束并进入 finally：不得清掉 p3 持有的租约
    releaseFirstFetch();
    await p1;
    let p4PrepareCount = 0;
    const origPrepare = d1.prepare;
    d1.prepare = (...args) => {
      p4PrepareCount += 1;
      return origPrepare(...args);
    };
    let p4WhileP3Active;
    try {
      p4WhileP3Active = await runWithDb(d1, () => imageTasksModule.kickImageDrain(bucket, 4));
    } finally {
      d1.prepare = origPrepare;
    }
    assert.deepEqual(p4WhileP3Active, { claimed: 0, done: 0, failed: 0, retry: 0 }, "旧 drain 晚结算不得清掉当前活跃 drain 的租约");
    assert.equal(p4PrepareCount, 0, "活跃租约必须短路拦截，不得执行任何 D1 查询");

    releaseSecondFetch();
    const r3 = await p3;
    assert.equal(r3.done, 1, "租约接管后的 drain 必须正常完成任务消费");
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    imageTasksModule.resetImageDrainState();
  }
});

test("[AUDIT-R1-6][P1-4][P1-6] validateOutboundUrl 完整 IPv6 拦截与 forwardToExternalTargets D1 ID/DDL/Supabase 加固", async () => {
  const ssrf = await loadTs(path.join(workerSrc, "utils", "ssrf.ts"));
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  ingest.resetMirrorSchemaCache();

  // 1) IPv4-compatible / IPv4-mapped / 特殊保留段拦截，且不误拦 fc::1 / fe8::1
  for (const blocked of [
    "https://[::127.0.0.1]/",
    "https://[::169.254.169.254]/",
    "https://[::100.100.100.200]/",
    "https://[::ffff:0:1]/",
    "https://[::ffff:7f00:1]/",
    "https://[fec0::1]/",
    "https://[ff02::1]/",
    "https://[0100::1]/",
    "https://198.18.0.1/",
    "https://224.0.0.1/",
    "https://240.0.0.1/"
  ]) {
    assert.notEqual(ssrf.validateOutboundUrl(blocked, { allowLocalLoopback: false }), null, `必须拦截 ${blocked}`);
  }
  assert.equal(ssrf.validateOutboundUrl("https://[fc::1]/hook", { allowLocalLoopback: false }), null, "不得误拦 fc::1");
  assert.equal(ssrf.validateOutboundUrl("https://[fe8::1]/hook", { allowLocalLoopback: false }), null, "不得误拦 fe8::1");

  // 2) forwardToExternalTargets：畸形 cloudflare_d1 databaseId (../) 拦截；Supabase 带 ?on_conflict 且 payload_json 为字符串；Turso DDL 去重
  const targets = [
    {
      id: "bad-d1-traversal",
      name: "Bad D1",
      provider: "cloudflare_d1",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://api.cloudflare.com",
      databaseId: "../evil/../../secret",
      authToken: "t",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    },
    {
      id: "good-supa",
      name: "Supa",
      provider: "supabase",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://demo.supabase.co",
      authToken: "s",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    },
    {
      id: "good-turso-ddl",
      name: "Turso Mirror",
      provider: "turso",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://mirror.turso.io",
      authToken: "t",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    }
  ];
  const bucket = {
    async get(k) {
      if (k === auth.R2_EXTERNAL_TARGETS_KEY) return { async text() { return JSON.stringify(targets); } };
      return null;
    },
    async put() {},
    async delete() {}
  };
  const { d1 } = createMemoryDb();
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    requests.push({ url: String(url), body });
    if (String(url).includes("/v2/pipeline") && Array.isArray(body?.requests)) {
      const execCount = body.requests.filter(r => r?.type === "execute").length;
      return new Response(
        JSON.stringify({ results: Array.from({ length: execCount }, () => ({ type: "ok" })) }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  try {
    await runWithDb(d1, () =>
      ingest.forwardToExternalTargets({ env: { BUCKET: bucket } }, "contents", "/content", { pk: "answer:1" }, "answer:1")
    );
    assert.equal(requests.some(r => r.url.includes("api.cloudflare.com")), false, "畸形 databaseId 必须被拦截");
    const supaReq = requests.find(r => r.url.includes("demo.supabase.co"));
    assert.ok(supaReq);
    assert.equal(supaReq.url, "https://demo.supabase.co/rest/v1/zhihu_backup_mirror?on_conflict=scope,entity_key");
    assert.equal(typeof supaReq.body.payload_json, "string");

    const tursoFirst = requests.find(r => r.url.includes("mirror.turso.io"));
    assert.equal(tursoFirst.body.requests.length, 3, "首次必须带 DDL + INSERT + close");

    requests.length = 0;
    await runWithDb(d1, () =>
      ingest.forwardToExternalTargets({ env: { BUCKET: bucket } }, "contents", "/content", { pk: "answer:2" }, "answer:2")
    );
    const tursoSecond = requests.find(r => r.url.includes("mirror.turso.io"));
    assert.equal(tursoSecond.body.requests.length, 2, "同 isolate 二次镜像不得重复发 CREATE TABLE DDL");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    ingest.resetMirrorSchemaCache();
  }
});

test("[AUDIT-R1-7][P2-1] fetchImage 遇到 content-encoding: gzip 且小虚假 content-length 但解压超 10MB 时拒绝落盘", async () => {
  const imagesMod = await loadWorkerWithRealHono(path.join(workerSrc, "services", "images.ts"));
  const originalFetch = globalThis.fetch;
  let putCalled = false;
  let cancelled = false;
  const bigChunk = new Uint8Array(6 * 1024 * 1024);
  const bigStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(bigChunk);
    },
    cancel() {
      cancelled = true;
    }
  });
  globalThis.fetch = async () =>
    new Response(bigStream, {
      status: 200,
      headers: {
        "content-type": "image/jpeg",
        "content-encoding": "gzip",
        "content-length": "128"
      }
    });
  try {
    const res = await imagesMod.localizeImage(
      "https://pic1.zhimg.com/v2-gzip-bomb.jpg",
      {
        async head() { return null; },
        async get() { return null; },
        async put() { putCalled = true; },
        async delete() {}
      },
      "original"
    );
    assert.equal(res, null);
    assert.equal(putCalled, false, "解压后超过 10MB 的 gzip 响应绝不能写入 R2");
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-R1-8][P2-3] 入库契约校验：空 sourceId 返回 400、resumeOffset 规范化、ZHIHU_COOKIE_Z_C0 补 z_c0=、非 zhihu.com upvotes_cursor 拒绝", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const apifyMod = await loadWorkerWithRealHono(path.join(workerSrc, "services", "apify.ts"));
  const followingMod = await loadWorkerWithRealHono(path.join(workerSrc, "services", "following.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = {
    DB: d1,
    BUCKET: bucket,
    API_SECRET: "sec-p23",
    APIFY_TOKEN: "tok",
    APIFY_ACTOR_ID: "act",
    WORKER_URL: "https://worker.example",
    ZHIHU_USERNAME: "u1",
    ZHIHU_COOKIE_Z_C0: "bare_zc0_token"
  };

  // 1) sourceId: "" 返回 400
  const emptySourceId = await workerApp.fetch(
    new Request("https://worker.example/ingest/content", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-p23" },
      body: JSON.stringify({
        sourceType: "answer",
        sourceId: "   ",
        title: "T",
        sourceUrl: "https://www.zhihu.com/question/1/answer/1"
      })
    }),
    env
  );
  assert.equal(emptySourceId.status, 400);

  // 2) 非 zhihu.com upvotes_cursor 在 POST /ingest/sync-state 返回 400
  const badCursorRes = await workerApp.fetch(
    new Request("https://worker.example/ingest/sync-state", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-p23" },
      body: JSON.stringify({ key: "upvotes_cursor", value: "https://evil.example.com/hook" })
    }),
    env
  );
  assert.equal(badCursorRes.status, 400);

  // 3) resumeOffset: Infinity / -5 在 direct call 与 HTTP 下安全规范化为 0
  await runWithDb(d1, () =>
    followingMod.upsertFollowedUsersSnapshot(bucket, [
      { urlToken: "u-bound", name: "User Bound" }
    ], false)
  );
  await runWithDb(d1, () =>
    followingMod.updateFollowedUserProgress(bucket, "u-bound", {
      resumeOffset: Infinity,
      historyDone: false
    })
  );
  let fMap = await runWithDb(d1, () => followingMod.getFollowedUsersMap(bucket));
  assert.equal(fMap["u-bound"].resume_offset, 0);

  const negOffsetRes = await workerApp.fetch(
    new Request("https://worker.example/ingest/followed-user-progress", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-p23" },
      body: JSON.stringify({ urlToken: "u-bound", resumeOffset: -5, historyDone: false })
    }),
    env
  );
  assert.equal(negOffsetRes.status, 200);
  fMap = await runWithDb(d1, () => followingMod.getFollowedUsersMap(bucket));
  assert.equal(fMap["u-bound"].resume_offset, 0);

  // 4) apify.ts 中 ZHIHU_COOKIE_Z_C0 裸值补齐 z_c0= 且非 zhihu.com 的历史 upvotes_cursor 不被注入
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('upvotes_cursor', ?, ?)`)
    .run("https://evil.example.com/steal", NOW_ISO);
  let apifyPayload = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    apifyPayload = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ data: { id: "r-ok" } }), { status: 201 });
  };
  try {
    const trig = await runWithDb(d1, () => apifyMod.triggerApifyRun(env, "all", true));
    assert.equal(trig.ok, true);
    assert.equal(apifyPayload.cookieString, "z_c0=bare_zc0_token");
    assert.equal(apifyPayload.upvotesCursor, undefined, "非 zhihu.com 的 upvotes_cursor 必须被 apify.ts 忽略");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-R1-9][P1-5] r2-cache 扣减 Age 头剩余 TTL（已过期不写入内存缓存）", async () => {
  const r2Cache = await loadTs(path.join(workerSrc, "utils", "r2-cache.ts"));
  let ageSeconds = 25;
  const edgeStore = new Map([
    [
      "https://r2-edge-cache.internal/v2/childcomments%2Fr-age.json",
      { body: JSON.stringify({ children: [{ id: "c1" }], complete: true }) }
    ]
  ]);
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) {
        const hit = edgeStore.get(String(url));
        if (!hit) return undefined;
        return new Response(hit.body, { headers: { Age: String(ageSeconds) } });
      },
      async put() {},
      async delete() {}
    }
  };
  const bucket = {
    gets: 0,
    async get() { this.gets++; return null; }
  };
  try {
    // 1) Age=35 >= ttlSeconds=30 -> 剩余 TTL <= 0，不得写入 memoryCache
    ageSeconds = 35;
    await r2Cache.getR2TextWithEdgeCache(bucket, "childcomments/r-age.json", { ttlSeconds: 30 });
    edgeStore.delete("https://r2-edge-cache.internal/v2/childcomments%2Fr-age.json");
    const missAfterExpired = await r2Cache.getR2TextWithEdgeCache(bucket, "childcomments/r-age.json", { ttlSeconds: 30 });
    assert.equal(missAfterExpired, null);
    assert.equal(bucket.gets, 1, "Age >= TTL 时不得写入内存缓存，必须回源 R2");
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test("[AUDIT-R1-PR9-1] renewSyncLock 禁止复活过期锁；renewSyncLockThrottled 节流期内 SELECT Fencing 拦截跨 isolate 抢占", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const syncMod = await loadWorkerWithRealHono(path.join(workerSrc, "routes", "sync.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();
  syncMod.resetSyncLockRenewalCache();

  // 1) 已过期租约严禁被 renewSyncLock 复活
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`)
    .run(JSON.stringify({
      ownerId: "owner-expired",
      source: "manual",
      acquiredAt: "2000-01-01T00:00:00.000Z",
      expiresAt: "2000-01-01T00:15:00.000Z"
    }), NOW_ISO);
  assert.equal(await runWithDb(d1, () => syncMod.renewSyncLock("owner-expired")), false, "过期租约绝不能续租复活");

  // 2) 抢锁后进入 30s 节流窗口：多次 renewSyncLockThrottled 只发 1 次 UPDATE；跨 isolate 抢占后 SELECT 立即拦截并返回 409
  sqlite.prepare(`DELETE FROM app_settings WHERE key = 'sync_lock'`).run();
  await runWithDb(d1, () => syncMod.acquireSyncLock("owner-live", "manual"));

  let lockUpdates = 0;
  let lockSelects = 0;
  const spyD1 = {
    prepare(sql) {
      const s = sql.trim();
      if (/^UPDATE app_settings[\s\S]*key = 'sync_lock'/i.test(s)) lockUpdates++;
      if (/^SELECT value FROM app_settings WHERE key = 'sync_lock'/i.test(s)) lockSelects++;
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };
  assert.equal(await runWithDb(spyD1, () => syncMod.renewSyncLockThrottled("owner-live")), true);
  assert.equal(await runWithDb(spyD1, () => syncMod.renewSyncLockThrottled("owner-live")), true);
  assert.equal(await runWithDb(spyD1, () => syncMod.renewSyncLockThrottled("owner-live")), true);
  assert.equal(lockUpdates, 1, "30s 节流窗口内只允许发 1 次 UPDATE");
  assert.equal(lockSelects, 2, "窗口内后续两次校验必须各执行 1 次主键 SELECT Fencing");

  // 模拟另一 isolate 接管了锁（不走本 isolate 的 cache）
  sqlite.prepare(`UPDATE app_settings SET value = ? WHERE key = 'sync_lock'`).run(
    JSON.stringify({
      ownerId: "owner-new-isolate",
      source: "cron",
      acquiredAt: NOW_ISO,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString()
    })
  );
  const fencedRes = await workerApp.fetch(
    new Request("https://worker.example/ingest/sync-state", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sec-fencing",
        "x-sync-owner": "owner-live"
      },
      body: JSON.stringify({ key: "upvotes_cursor", value: null })
    }),
    { DB: d1, BUCKET: makeE2eR2(), API_SECRET: "sec-fencing" }
  );
  assert.equal(fencedRes.status, 409, "即使仍在 30s 节流缓存期内，跨 isolate 抢占后必须被 SELECT Fencing 拦截为 409");
});

test("[AUDIT-R1-PR9-2] runAndRecord 关联 syncRunId 失败回滚为 error 并释放锁，且不覆写已终态 sync_runs", async () => {
  const syncMod = await loadWorkerWithRealHono(path.join(workerSrc, "routes", "sync.ts"));
  const { sqlite, d1 } = createMemoryDb();
  syncMod.resetSyncLockRenewalCache();

  // 1) 关联 $.syncRunId 影响 0 行时回滚 sync_runs 为 error、释放锁且绝不触发 Apify
  let fetchCalled = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled++;
    return new Response(JSON.stringify({ data: { id: "should-not-run" } }), { status: 201 });
  };
  const zeroLinkD1 = {
    prepare(sql) {
      if (/json_set\(value,\s*'\$\.syncRunId'/i.test(sql)) {
        const stmt = {
          bind: () => stmt,
          run: async () => ({ meta: { changes: 0 }, changes: 0 })
        };
        return stmt;
      }
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };
  try {
    const res = await runWithDb(zeroLinkD1, () =>
      syncMod.runAndRecord({ APIFY_TOKEN: "t", APIFY_ACTOR_ID: "a" }, "manual", "all", false)
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "error");
    assert.equal(fetchCalled, 0, "关联 syncRunId 失败后绝不能触发 Apify");
    const row = sqlite.prepare(`SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1`).get();
    assert.equal(row.status, "error");
    assert.ok(row.finished_at);
    assert.equal(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get(), undefined, "失败必须释放锁");

    // 2) Apify 返回期间若 sync_runs 已被提前闭环为 success，runAndRecord 的 AND status = 'running' 绝不倒退状态
    globalThis.fetch = async () => {
      sqlite.prepare(`UPDATE sync_runs SET status = 'success', message = 'closed early', finished_at = ? WHERE status = 'running'`).run(NOW_ISO);
      return new Response(JSON.stringify({ data: { id: "apify-late-1" } }), { status: 201 });
    };
    const lateRes = await runWithDb(d1, () =>
      syncMod.runAndRecord(
        {
          API_SECRET: "sec",
          APIFY_TOKEN: "t",
          APIFY_ACTOR_ID: "a",
          WORKER_URL: "https://w.example",
          ZHIHU_USERNAME: "u",
          ZHIHU_COOKIE_STRING: "z_c0=x"
        },
        "manual",
        "all",
        false
      )
    );
    assert.equal(lateRes.ok, true);
    const closedRow = sqlite.prepare(`SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1`).get();
    assert.equal(closedRow.status, "success", "已终态行不得被覆写回 running");
    assert.equal(closedRow.message, "closed early");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-R1-PR9-3] /ingest/comments-by-root 同时清理请求 origin 与 ALLOWED_ORIGIN 边缘缓存（含无 thread_hash 路径）", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  // 预写一条带子评论的旧 R2 线程，触发全量清零归档分支（该分支会调用 purgeR2EdgeCache）
  const r2Store = new Map([
    [
      "childcomments/r-edge-1.json",
      JSON.stringify({
        children: [{ id: "ch1", parent_id: "r-edge-1", author_name: "u", content: "old", likes: 1 }],
        complete: true,
        updatedAt: NOW_ISO
      })
    ]
  ]);
  const bucket = {
    async head(k) { return r2Store.has(k) ? { size: 10 } : null; },
    async get(k) { const v = r2Store.get(k); return v === undefined ? null : { async text() { return v; } }; },
    async put(k, v) { r2Store.set(k, String(v)); },
    async delete(k) { r2Store.delete(k); }
  };

  const deletedUrls = [];
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match() { return undefined; },
      async put() {},
      async delete(url) { deletedUrls.push(String(url)); return true; }
    }
  };
  try {
    const res = await workerApp.fetch(
      new Request("https://api-worker.example/ingest/comments-by-root", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-edge" },
        body: JSON.stringify({
          contentPk: CONTENT_PK,
          roots: [
            {
              id: "r-edge-1",
              author: "A",
              content: "root",
              likes: 1,
              childCount: 1,
              children: [
                { id: "ch2", parentId: "r-edge-1", author: "B", content: "new reply", likes: 2 }
              ],
              isChildrenComplete: true
            }
          ]
        })
      }),
      {
        DB: d1,
        BUCKET: bucket,
        API_SECRET: "sec-edge",
        ALLOWED_ORIGIN: "https://pages-app.example, https://custom.example"
      }
    );
    assert.equal(res.status, 200);
    assert.ok(deletedUrls.includes("https://api-worker.example/v2/childcomments%2Fr-edge-1.json"));
    assert.ok(deletedUrls.includes("https://pages-app.example/v2/childcomments%2Fr-edge-1.json"));
    assert.ok(deletedUrls.includes("https://custom.example/v2/childcomments%2Fr-edge-1.json"));

    // 2) 零回复归档分支：已有根评论 + 旧 R2 线程，提交 childCount=0, children=[], isChildrenComplete=true
    deletedUrls.length = 0;
    sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES ('r-edge-zero', ?, NULL, 'A', 'root zero', 1, 'h-zero', ?, ?, 0, 1)
    `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
    r2Store.set(
      "childcomments/r-edge-zero.json",
      JSON.stringify({
        children: [{ id: "ch-old-zero", parent_id: "r-edge-zero", author_name: "u", content: "deleted on zhihu", likes: 3 }],
        complete: true,
        updatedAt: NOW_ISO
      })
    );
    const resZero = await workerApp.fetch(
      new Request("https://api-worker.example/ingest/comments-by-root", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-edge" },
        body: JSON.stringify({
          contentPk: CONTENT_PK,
          roots: [
            {
              id: "r-edge-zero",
              author: "A",
              content: "root zero",
              likes: 1,
              childCount: 0,
              children: [],
              isChildrenComplete: true
            }
          ]
        })
      }),
      {
        DB: d1,
        BUCKET: bucket,
        API_SECRET: "sec-edge",
        ALLOWED_ORIGIN: "https://pages-app.example, https://custom.example"
      }
    );
    assert.equal(resZero.status, 200);
    assert.ok(deletedUrls.includes("https://pages-app.example/v2/childcomments%2Fr-edge-zero.json"), "零回复归档分支必须清理 ALLOWED_ORIGIN[0]");
    assert.ok(deletedUrls.includes("https://custom.example/v2/childcomments%2Fr-edge-zero.json"), "零回复归档分支必须清理 ALLOWED_ORIGIN[1]");
    assert.ok(deletedUrls.includes("https://api-worker.example/v2/childcomments%2Fr-edge-zero.json"), "零回复归档分支必须清理请求 origin");
    const archivedZero = JSON.parse(r2Store.get("childcomments/r-edge-zero.json"));
    assert.equal(archivedZero.children.length, 1);
    assert.equal(archivedZero.children[0].isDeleted, true);
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test("[AUDIT-R1-PR9-4] Turso 200 语句错与 D1 200 success=false 检出重试；保存非法 D1 databaseId 返回 400", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const auth = workerModules.auth;
  const { d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "sec-d1" };

  // 1) POST /api/auth/external-targets 拦截非法 cloudflare_d1 databaseId
  const badSave = await workerApp.fetch(
    new Request("https://worker.example/api/auth/external-targets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-d1" },
      body: JSON.stringify({
        name: "Bad D1 ID",
        provider: "cloudflare_d1",
        databaseId: "short/id",
        authToken: "tok"
      })
    }),
    env
  );
  assert.equal(badSave.status, 400);

  // 2) Turso 200 no such table 重试 + D1 200 success=false no such table 重试 + Turso 持续报错不写缓存
  auth.invalidateExternalTargetsCache();
  ingest.resetMirrorSchemaCache();
  const mirrorTargets = [
    {
      id: "t-turso-err",
      name: "Turso Err",
      provider: "turso",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://err.turso.io",
      authToken: "tok",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    },
    {
      id: "t-d1-err",
      name: "D1 Err",
      provider: "cloudflare_d1",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "mirror",
      overflowThresholdRows: 1500000,
      endpointUrl: "https://api.cloudflare.com",
      databaseId: "11223344/55667788",
      authToken: "tok",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO
    }
  ];
  const extBucket = {
    async get(k) {
      if (k === auth.R2_EXTERNAL_TARGETS_KEY) return { async text() { return JSON.stringify(mirrorTargets); } };
      return null;
    },
    async put() {},
    async delete() {}
  };
  let tursoCalls = 0;
  let d1DdlCalls = 0;
  let d1WriteCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = JSON.parse(String(init.body));
    if (u.includes("err.turso.io")) {
      tursoCalls++;
      // 首次即使带 DDL 仍返回语句错误 -> 不得写入 initializedMirrorTargets；二次仍会带 DDL 重试
      return new Response(
        JSON.stringify({
          results: [
            { type: "ok" },
            { type: "error", error: { message: "SQLITE_ERROR: simulated constraint failure" } }
          ]
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.cloudflare.com")) {
      if (/CREATE TABLE/i.test(body.sql)) {
        d1DdlCalls++;
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      d1WriteCalls++;
      if (d1WriteCalls === 2) {
        // 第 2 轮已缓存 schema 后模拟远端清库返回 200 { success: false, errors: [{ message: "no such table" }] }
        return new Response(
          JSON.stringify({ success: false, errors: [{ message: "no such table: zhihu_backup_mirror" }] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  try {
    await runWithDb(d1, () =>
      ingest.forwardToExternalTargets({ env: { BUCKET: extBucket } }, "contents", "/content", { pk: "answer:1" }, "answer:1")
    );
    await runWithDb(d1, () =>
      ingest.forwardToExternalTargets({ env: { BUCKET: extBucket } }, "contents", "/content", { pk: "answer:2" }, "answer:2")
    );
    assert.equal(tursoCalls, 2);
    assert.equal(d1DdlCalls, 2, "D1 200 success=false no such table 必须清缓存并重跑 DDL 一次");
    assert.equal(d1WriteCalls, 3, "D1 遇 no such table 后应补发 DDL 并重试写一次");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    ingest.resetMirrorSchemaCache();
  }
});

test("[AUDIT-R1-PR9-5] enqueueImageTasks 冷却期返回 0；claimImageTasks 公平回收僵尸任务且零 TEMP B-TREE", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const recent = new Date(Date.now() - 30 * 60_000).toISOString();
  const stale = new Date(Date.now() - 20 * 60_000).toISOString();
  const newerPending = new Date(Date.now() - 5 * 60_000).toISOString();

  seedImageTask(sqlite, {
    imageUrl: "https://picx.zhimg.com/cool.jpg?1",
    objectKey: `images/${"1".repeat(64)}.jpg`,
    status: "failed",
    attempts: 3,
    updatedAt: recent
  });
  const queued = await runWithDb(d1, () =>
    imageTasksModule.enqueueImageTasks(CONTENT_PK, [
      { objectKey: `images/${"1".repeat(64)}.jpg`, imageUrl: "https://picx.zhimg.com/cool.jpg?2" }
    ])
  );
  assert.equal(queued, 0, "冷却期内 failed 行跳过更新且返回值必须为 0");

  // 公平性：1 条更早超时的 processing 任务 + 2 条较新的 pending 任务，limit=2 必须先领走超时 processing 与第 1 条 pending
  sqlite.prepare(`DELETE FROM image_tasks`).run();
  const staleKey = `images/${"2".repeat(64)}.jpg`;
  const p1Key = `images/${"3".repeat(64)}.jpg`;
  const p2Key = `images/${"4".repeat(64)}.jpg`;
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/stale.jpg", objectKey: staleKey, status: "processing", attempts: 1, updatedAt: stale });
  seedImageTask(sqlite, { imageUrl: "https://picx.zhimg.com/p1.jpg", objectKey: p1Key, status: "pending", attempts: 0, updatedAt: newerPending });
  seedImageTask(sqlite, {
    imageUrl: "https://picx.zhimg.com/p2.jpg",
    objectKey: p2Key,
    status: "pending",
    attempts: 0,
    updatedAt: new Date(Date.now() - 60_000).toISOString()
  });

  const bucket = { async head() { return null; }, async get() { return null; }, async put() {}, async delete() {} };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/jpeg", "content-length": "3" }
    });
  try {
    const batch = await runWithDb(d1, () => imageTasksModule.processImageBatch(bucket, 2));
    assert.equal(batch.done, 2);
    const getStatus = k => sqlite.prepare(`SELECT status FROM image_tasks WHERE object_key = ?`).get(k).status;
    assert.equal(getStatus(staleKey), "done", "更早的超时 processing 任务不得被新 pending 长期饿死");
    assert.equal(getStatus(p1Key), "done");
    assert.equal(getStatus(p2Key), "pending");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-R1-PR9-6] IngestCommentSchema.parentId 空白归一为 null；SSRF 拦截 RFC 6890 保留/文档网段", async () => {
  const schemas = await loadTs(sharedIndexPath, new Map([["zod", resolveZod()]]));
  const ssrf = await loadTs(path.join(workerSrc, "utils", "ssrf.ts"));

  assert.equal(schemas.IngestCommentSchema.parse({ id: "c1", parentId: "   " }).parentId, null);
  assert.equal(schemas.IngestCommentSchema.parse({ id: "c2", parentId: "" }).parentId, null);
  assert.equal(schemas.IngestCommentSchema.parse({ id: "c3", parentId: " 456 " }).parentId, "456");
  assert.equal(schemas.IngestCommentSchema.parse({ id: "c4" }).parentId, null);

  for (const blocked of [
    "https://192.0.0.1/",
    "https://192.0.2.1/",
    "https://192.88.99.1/",
    "https://198.51.100.1/",
    "https://203.0.113.1/",
    "https://[2001:db8::1]/"
  ]) {
    assert.notEqual(ssrf.validateOutboundUrl(blocked, { allowLocalLoopback: false }), null, `必须拦截 ${blocked}`);
  }
});

test("[AUDIT-R1-PR9-R2-1] SQL offload content_blob_versions 保留旧版本且兼容回读旧表 content_blobs", async () => {
  const auth = workerModules.auth;
  auth.resetRemoteSchemaCache();
  const remoteDb = new Database(":memory:");
  const target = {
    id: "turso-ver-1",
    name: "Turso Versioned",
    provider: "turso",
    endpointUrl: "https://ver-test.turso.io",
    authToken: "tok-ver",
    enabled: true,
    syncScopes: ["contents"],
    storageRole: "offload"
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body || "{}"));
    const results = [];
    for (const req of body.requests || []) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const sql = req.stmt.sql;
      const args = (req.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value));
      try {
        if (/^\s*SELECT\b/i.test(sql)) {
          const rows = remoteDb.prepare(sql).all(...args);
          const cols = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : [];
          const encodedRows = rows.map(r =>
            cols.map(c => {
              const v = r[c.name];
              return v === null || v === undefined ? { type: "null" } : { type: "text", value: String(v) };
            })
          );
          results.push({ type: "ok", response: { type: "execute", result: { cols, rows: encodedRows } } });
        } else {
          remoteDb.prepare(sql).run(...args);
          results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } });
        }
      } catch (err) {
        results.push({ type: "error", error: { message: err.message } });
      }
    }
    return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    await auth.ensureRemoteCommentSchema(target);
    // 1) 写入 H1 后再写入 H2（模拟 H2 写入后 D1 upsertContent 失败）：H1 必须完整可读
    await auth.putOffloadedContentHtml(target, "answer:v1", "H1", "<p>version 1</p>");
    await auth.putOffloadedContentHtml(target, "answer:v1", "H2", "<p>version 2</p>");
    assert.equal(await auth.hasOffloadedContentHtml(target, "answer:v1", "H1"), true);
    assert.equal(await auth.hasOffloadedContentHtml(target, "answer:v1", "H2"), true);
    assert.equal(await auth.readOffloadedContentHtml(target, "answer:v1", "H1"), "<p>version 1</p>");
    assert.equal(await auth.readOffloadedContentHtml(target, "answer:v1", "H2"), "<p>version 2</p>");

    // 2) 兼容回读仅存在于旧表 content_blobs 的历史数据（带 hash 与不带 hash）
    remoteDb.prepare(
      `INSERT INTO content_blobs (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`
    ).run("answer:legacy", "H_OLD", "<p>legacy html</p>", NOW_ISO);
    assert.equal(await auth.hasOffloadedContentHtml(target, "answer:legacy", "H_OLD"), true);
    assert.equal(await auth.readOffloadedContentHtml(target, "answer:legacy", "H_OLD"), "<p>legacy html</p>");
    assert.equal(await auth.readOffloadedContentHtml(target, "answer:legacy"), "<p>legacy html</p>");

    // 3) 仅含旧表 content_blobs 的目标在首次探测 no such table 后应记忆，避免后续读写反复探测失败
    const legacyOnlyDb = new Database(":memory:");
    legacyOnlyDb.exec(`CREATE TABLE content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    legacyOnlyDb.prepare(`INSERT INTO content_blobs (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`).run(
      "answer:legacy-only", "H_L1", "<p>legacy only</p>", NOW_ISO
    );
    const legacyTarget = { ...target, id: "turso-legacy-only", endpointUrl: "https://legacy-only.turso.io" };
    let versionedProbeCount = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const body = JSON.parse(String(init.body || "{}"));
      const results = [];
      for (const req of body.requests || []) {
        if (req.type === "close") {
          results.push({ type: "ok", response: { type: "close" } });
          continue;
        }
        const sql = req.stmt.sql;
        if (/content_blob_versions/i.test(sql) && /^\s*SELECT\b/i.test(sql)) versionedProbeCount += 1;
        const args = (req.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value));
        try {
          if (/^\s*SELECT\b/i.test(sql)) {
            const rows = legacyOnlyDb.prepare(sql).all(...args);
            const cols = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : [];
            const encodedRows = rows.map(r => cols.map(c => (r[c.name] == null ? { type: "null" } : { type: "text", value: String(r[c.name]) })));
            results.push({ type: "ok", response: { type: "execute", result: { cols, rows: encodedRows } } });
          } else {
            legacyOnlyDb.prepare(sql).run(...args);
            results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } });
          }
        } catch (err) {
          results.push({ type: "error", error: { message: err.message } });
        }
      }
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      assert.equal(await auth.readOffloadedContentHtml(legacyTarget, "answer:legacy-only", "H_L1"), "<p>legacy only</p>");
      assert.equal(versionedProbeCount, 1);
      // 再次读与 has 探测均应跳过失败的 content_blob_versions 查询
      assert.equal(await auth.hasOffloadedContentHtml(legacyTarget, "answer:legacy-only", "H_L1"), true);
      assert.equal(await auth.readOffloadedContentHtml(legacyTarget, "answer:legacy-only"), "<p>legacy only</p>");
      assert.equal(versionedProbeCount, 1, "已记忆缺失 content_blob_versions 的旧目标不得重复发失败探测");
      // 建表后缓存失效，重新使用 content_blob_versions
      await auth.ensureRemoteCommentSchema(legacyTarget);
      await auth.putOffloadedContentHtml(legacyTarget, "answer:legacy-only", "H_L2", "<p>upgraded v2</p>");
      assert.equal(await auth.readOffloadedContentHtml(legacyTarget, "answer:legacy-only", "H_L2"), "<p>upgraded v2</p>");
      assert.equal(versionedProbeCount, 2);

      // 4) 并发竞态保护：旧探测在建表前发起、在建表后才返回 no such table，不得重新污染 negative cache
      const raceDb = new Database(":memory:");
      raceDb.exec(`CREATE TABLE content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      raceDb.prepare(`INSERT INTO content_blobs (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`).run(
        "answer:race", "H_RACE_OLD", "<p>race old</p>", NOW_ISO
      );
      const raceTarget = { ...target, id: "turso-race-only", endpointUrl: "https://race-only.turso.io" };
      let probeStartedResolve;
      const probeStarted = new Promise(resolve => { probeStartedResolve = resolve; });
      let releaseStaleProbe;
      const staleProbeGate = new Promise(resolve => { releaseStaleProbe = resolve; });
      let interceptedFirstMissingProbe = false;
      const racePrevFetch = globalThis.fetch;
      globalThis.fetch = async (_u, init = {}) => {
        const body = JSON.parse(String(init.body || "{}"));
        const results = [];
        for (const req of body.requests || []) {
          if (req.type === "close") {
            results.push({ type: "ok", response: { type: "close" } });
            continue;
          }
          const sql = req.stmt.sql;
          const args = (req.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value));
          if (!interceptedFirstMissingProbe && /content_blob_versions/i.test(sql) && /^\s*SELECT\b/i.test(sql)) {
            interceptedFirstMissingProbe = true;
            probeStartedResolve();
            await staleProbeGate;
            results.push({ type: "error", error: { message: "no such table: content_blob_versions" } });
            continue;
          }
          try {
            if (/^\s*SELECT\b/i.test(sql)) {
              const rows = raceDb.prepare(sql).all(...args);
              const cols = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : [];
              const encodedRows = rows.map(r => cols.map(c => (r[c.name] == null ? { type: "null" } : { type: "text", value: String(r[c.name]) })));
              results.push({ type: "ok", response: { type: "execute", result: { cols, rows: encodedRows } } });
            } else {
              raceDb.prepare(sql).run(...args);
              results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } });
            }
          } catch (err) {
            results.push({ type: "error", error: { message: err.message } });
          }
        }
        return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
      };
      try {
        const staleReadPromise = auth.readOffloadedContentHtml(raceTarget, "answer:race", "H_RACE_OLD");
        await probeStarted;
        await auth.ensureRemoteCommentSchema(raceTarget);
        await auth.putOffloadedContentHtml(raceTarget, "answer:race", "H_RACE_NEW", "<p>race v2</p>");
        releaseStaleProbe();
        assert.equal(await staleReadPromise, "<p>race old</p>");
        assert.equal(await auth.hasOffloadedContentHtml(raceTarget, "answer:race", "H_RACE_NEW"), true);
        assert.equal(await auth.readOffloadedContentHtml(raceTarget, "answer:race", "H_RACE_NEW"), "<p>race v2</p>");
      } finally {
        globalThis.fetch = racePrevFetch;
        raceDb.close();
      }

      // 5) 跨 isolate 自愈：本 isolate 记住旧库缺表后，另一 isolate 建表并写入新 hash；
      //    当旧表未命中该 hash 时，readOffloadedContentHtml 与 hasOffloadedContentHtml 均应重探版本表并清除负缓存
      const crossDb = new Database(":memory:");
      crossDb.exec(`CREATE TABLE content_blobs (pk TEXT PRIMARY KEY, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      crossDb.prepare(`INSERT INTO content_blobs (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`).run(
        "answer:cross", "H_CROSS_OLD", "<p>cross old</p>", NOW_ISO
      );
      const crossTargetA = { ...target, id: "turso-cross-a", endpointUrl: "https://cross-a.turso.io" };
      const crossTargetB = { ...target, id: "turso-cross-b", endpointUrl: "https://cross-b.turso.io" };
      let crossVersionedProbes = 0;
      const crossPrevFetch = globalThis.fetch;
      globalThis.fetch = async (_u, init = {}) => {
        const body = JSON.parse(String(init.body || "{}"));
        const results = [];
        for (const req of body.requests || []) {
          if (req.type === "close") {
            results.push({ type: "ok", response: { type: "close" } });
            continue;
          }
          const sql = req.stmt.sql;
          if (/content_blob_versions/i.test(sql) && /^\s*SELECT\b/i.test(sql)) crossVersionedProbes += 1;
          const args = (req.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value));
          try {
            if (/^\s*SELECT\b/i.test(sql)) {
              const rows = crossDb.prepare(sql).all(...args);
              const cols = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : [];
              const encodedRows = rows.map(r => cols.map(c => (r[c.name] == null ? { type: "null" } : { type: "text", value: String(r[c.name]) })));
              results.push({ type: "ok", response: { type: "execute", result: { cols, rows: encodedRows } } });
            } else {
              crossDb.prepare(sql).run(...args);
              results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } });
            }
          } catch (err) {
            results.push({ type: "error", error: { message: err.message } });
          }
        }
        return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
      };
      try {
        // 先让两个 target 都在本 isolate 写入负缓存
        assert.equal(await auth.readOffloadedContentHtml(crossTargetA, "answer:cross", "H_CROSS_OLD"), "<p>cross old</p>");
        assert.equal(await auth.hasOffloadedContentHtml(crossTargetB, "answer:cross", "H_CROSS_OLD"), true);
        assert.equal(crossVersionedProbes, 2);

        // 模拟另一 isolate 直接在远端建表并写入新 hash（不经过本 isolate 的 ensureRemoteCommentSchema/put）
        crossDb.exec(
          `CREATE TABLE content_blob_versions (pk TEXT NOT NULL, content_hash TEXT NOT NULL, content_html TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (pk, content_hash))`
        );
        crossDb.prepare(
          `INSERT INTO content_blob_versions (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`
        ).run("answer:cross", "H_CROSS_NEW", "<p>cross v2</p>", NOW_ISO);

        // readOffloadedContentHtml 遇旧表未命中应重探版本表并返回 H_CROSS_NEW，且清除负缓存
        assert.equal(await auth.readOffloadedContentHtml(crossTargetA, "answer:cross", "H_CROSS_NEW"), "<p>cross v2</p>");
        assert.equal(crossVersionedProbes, 3);
        // 负缓存已清除：下一次读直接命中版本表
        assert.equal(await auth.readOffloadedContentHtml(crossTargetA, "answer:cross", "H_CROSS_NEW"), "<p>cross v2</p>");
        assert.equal(crossVersionedProbes, 4);

        // hasOffloadedContentHtml 遇旧表未命中同样重探版本表并返回 true，且清除负缓存
        assert.equal(await auth.hasOffloadedContentHtml(crossTargetB, "answer:cross", "H_CROSS_NEW"), true);
        assert.equal(crossVersionedProbes, 5);
        assert.equal(await auth.hasOffloadedContentHtml(crossTargetB, "answer:cross", "H_CROSS_NEW"), true);
        assert.equal(crossVersionedProbes, 6);
      } finally {
        globalThis.fetch = crossPrevFetch;
        crossDb.close();
      }
    } finally {
      globalThis.fetch = prevFetch;
      legacyOnlyDb.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
    remoteDb.close();
  }
});

test("[AUDIT-R1-PR9-R2-2] 公网纯 HTTP 外部目标在保存、测试、转发三处统一拒绝", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const auth = workerModules.auth;
  const { d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "sec-http" };

  // 1) POST /api/auth/external-targets 拒绝公网 http://
  const saveRes = await workerApp.fetch(
    new Request("https://worker.example/api/auth/external-targets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-http" },
      body: JSON.stringify({
        name: "Plain HTTP Webhook",
        provider: "webhook",
        endpointUrl: "http://mirror.public.example/hook",
        authToken: "secret-tok"
      })
    }),
    env
  );
  assert.equal(saveRes.status, 400);

  // 2) POST /api/auth/external-targets/test 拒绝公网 http://
  const testRes = await workerApp.fetch(
    new Request("https://worker.example/api/auth/external-targets/test", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-http" },
      body: JSON.stringify({
        name: "Plain HTTP Webhook",
        provider: "webhook",
        endpointUrl: "http://mirror.public.example/hook",
        authToken: "secret-tok"
      })
    }),
    env
  );
  assert.equal(testRes.status, 400);

  // 3) forwardToExternalTargets 同样拦截存量公网 http:// 目标，0 次出站 fetch
  auth.invalidateExternalTargetsCache();
  await bucket.put(
    "meta/external_storage_targets.json",
    JSON.stringify([
      {
        id: "legacy-http",
        name: "Legacy Plain HTTP",
        provider: "webhook",
        endpointUrl: "http://mirror.public.example",
        authToken: "secret-tok",
        enabled: true,
        syncScopes: ["contents"],
        storageRole: "mirror"
      }
    ])
  );
  let outboundCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    outboundCalls += 1;
    return new Response("ok", { status: 200 });
  };
  try {
    await runWithDb(d1, () =>
      ingest.forwardToExternalTargets(
        { env, req: { url: "https://worker.example/ingest/content" } },
        "contents",
        "/content",
        { hello: 1 },
        "answer:1"
      )
    );
    assert.equal(outboundCalls, 0, "公网纯 HTTP 外部目标在转发阶段必须拦截");

    // 4) 存量公网 http:// offload 目标（SQL + S3）在实际分流选择、存在性检查、写入、回源四处统一拦截，
    //    且 /ingest/content 拒绝不安全目标后回退主 R2、0 次出站请求
    auth.invalidateExternalTargetsCache();
    const legacyHttpSql = {
      id: "legacy-http-turso",
      name: "Legacy Plain HTTP Turso",
      provider: "turso",
      endpointUrl: "http://legacy-sql.public.example",
      authToken: "secret-sql-tok",
      enabled: true,
      syncScopes: ["contents", "comments"],
      storageRole: "offload"
    };
    const legacyHttpS3 = {
      id: "legacy-http-s3",
      name: "Legacy Plain HTTP S3",
      provider: "s3_r2",
      endpointUrl: "http://legacy-s3.public.example",
      databaseId: "backup-bucket",
      authToken: "secret-s3-tok",
      enabled: true,
      syncScopes: ["contents"],
      storageRole: "offload"
    };
    await bucket.put(
      "meta/external_storage_targets.json",
      JSON.stringify([legacyHttpSql, legacyHttpS3])
    );

    assert.equal(await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "contents")), null);
    assert.equal(await runWithDb(d1, () => auth.resolveActiveOffloadTarget(bucket, "comments")), null);
    assert.deepEqual(await auth.listReadableContentOffloadTargets(bucket), []);
    assert.deepEqual(await auth.listReadableCommentOffloadTargets(bucket), []);

    assert.equal(await auth.hasOffloadedContentHtml(legacyHttpSql, "answer:http1", "H1"), false);
    assert.equal(await auth.hasOffloadedContentHtml(legacyHttpS3, "answer:http1", "H1"), false);
    assert.equal(await auth.readOffloadedContentHtml(legacyHttpSql, "answer:http1", "H1"), null);
    assert.equal(await auth.readOffloadedContentHtml(legacyHttpS3, "answer:http1", "H1"), null);
    await assert.rejects(() => auth.putOffloadedContentHtml(legacyHttpSql, "answer:http1", "H1", "<p>x</p>"), /不安全/);
    await assert.rejects(() => auth.putOffloadedContentHtml(legacyHttpS3, "answer:http1", "H1", "<p>x</p>"), /不安全/);
    await assert.rejects(() => auth.executeRemoteSql(legacyHttpSql, "SELECT 1"), /不安全/);

    const ingestRes = await workerApp.fetch(
      new Request("https://worker.example/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-http" },
        body: JSON.stringify({
          sourceType: "answer",
          sourceId: "http-fallback-1",
          sourceUrl: "https://www.zhihu.com/question/100/answer/http-fallback-1",
          title: "HTTP Offload Fallback",
          author: { name: "tester" },
          contentHtml: "<p>safe main r2 fallback</p>",
          contentMd: "safe main r2 fallback",
          excerpt: "safe main r2 fallback"
        })
      }),
      env
    );
    assert.equal(ingestRes.status, 200);
    const detailRes = await workerApp.fetch(
      new Request("https://worker.example/api/contents/answer:http-fallback-1"),
      env
    );
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.content?.content_html, "<p>safe main r2 fallback</p>");
    // 删掉主 R2 正文后再读详情，强制触发外部回源分支：存量公网 HTTP 目标仍必须 0 次出站请求
    if (detailJson.content?.content_hash) {
      await bucket.delete(`html/answer:http-fallback-1/${detailJson.content.content_hash}`);
    }
    const missMainRes = await workerApp.fetch(
      new Request("https://worker.example/api/contents/answer:http-fallback-1"),
      env
    );
    assert.equal(missMainRes.status, 200);
    assert.equal(outboundCalls, 0, "存量公网 HTTP 分流目标在写入与回源阶段均不得发出带 Bearer 的出站请求");

    // 5) 本地开发请求（127.0.0.1）通过 localDevContext 自动放行本机回环 Turso 评论分流（建表/写/读），
    //    而公网请求（worker.example）继续拦截该回环目标
    //    通过 workerApp 的 POST /api/auth/external-targets 保存以同步刷新 workerApp 模块内的目标缓存
    const localMockDb = new Database(":memory:");
    let localTursoHits = 0;
    const saveLocalRes = await workerApp.fetch(
      new Request("http://127.0.0.1:8787/api/auth/external-targets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-http" },
        body: JSON.stringify({
          name: "Local Dev Turso",
          provider: "turso",
          endpointUrl: "http://127.0.0.1:18080",
          authToken: "local-dev-tok",
          enabled: true,
          syncScopes: ["comments"],
          storageRole: "offload"
        })
      }),
      env
    );
    assert.equal(saveLocalRes.status, 200, "本地开发应允许保存 127.0.0.1 外部目标");
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith("http://127.0.0.1:18080/")) {
        localTursoHits += 1;
        const body = JSON.parse(String(init.body || "{}"));
        const results = [];
        for (const req of body.requests || []) {
          if (req.type === "close") {
            results.push({ type: "ok", response: { type: "close" } });
            continue;
          }
          const sql = req.stmt.sql;
          const args = (req.stmt.args || []).map(a => (a.type === "null" ? null : a.type === "integer" ? Number(a.value) : a.value));
          try {
            if (/^\s*SELECT\b/i.test(sql)) {
              const rows = localMockDb.prepare(sql).all(...args);
              const cols = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : [];
              const encodedRows = rows.map(r => cols.map(c => (r[c.name] == null ? { type: "null" } : { type: "text", value: String(r[c.name]) })));
              results.push({ type: "ok", response: { type: "execute", result: { cols, rows: encodedRows } } });
            } else {
              localMockDb.prepare(sql).run(...args);
              results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } });
            }
          } catch (err) {
            results.push({ type: "error", error: { message: err.message } });
          }
        }
        return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
      }
      outboundCalls += 1;
      return new Response("ok", { status: 200 });
    };
    try {
      // 生产域名请求：必须拦截 127.0.0.1 评论分流目标
      const prodReadRes = await workerApp.fetch(
        new Request("https://worker.example/api/contents/answer:http-fallback-1/root-comments?limit=10"),
        env
      );
      assert.equal(prodReadRes.status, 200);
      assert.equal(localTursoHits, 0, "生产请求不得放行 127.0.0.1 评论分流目标");

      // 本地开发请求：应放行 127.0.0.1 评论分流建表、写入与回读（含根评论与楼中楼）
      const localWriteRes = await workerApp.fetch(
        new Request("http://127.0.0.1:8787/ingest/comments-by-root", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer sec-http" },
          body: JSON.stringify({
            contentPk: "answer:http-fallback-1",
            roots: [
              {
                id: "local-root-1",
                author: "local-tester",
                content: "local offload root",
                likes: 5,
                childCount: 1,
                isChildrenComplete: true,
                children: [
                  {
                    id: "local-child-1",
                    parentId: "local-root-1",
                    author: "local-reply",
                    content: "local offload child",
                    likes: 2
                  }
                ]
              }
            ]
          })
        }),
        env
      );
      assert.equal(localWriteRes.status, 200);
      assert.ok(localTursoHits > 0, "本地开发请求写入评论应命中 127.0.0.1 分流库");

      const localRootsRes = await workerApp.fetch(
        new Request("http://127.0.0.1:8787/api/contents/answer:http-fallback-1/root-comments?limit=10"),
        env
      );
      assert.equal(localRootsRes.status, 200);
      const localRootsJson = await localRootsRes.json();
      assert.equal(localRootsJson.data?.length, 1);
      assert.equal(localRootsJson.data?.[0]?.id, "local-root-1");

      const localChildrenRes = await workerApp.fetch(
        new Request("http://127.0.0.1:8787/api/contents/answer:http-fallback-1/comments/local-root-1/children"),
        env
      );
      assert.equal(localChildrenRes.status, 200);
      const localChildrenJson = await localChildrenRes.json();
      assert.equal(localChildrenJson.data?.length, 1);
      assert.equal(localChildrenJson.data?.[0]?.id, "local-child-1");
    } finally {
      localMockDb.close();
      auth.resetRemoteSchemaCache();
    }
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

// ---------- 第二轮架构与安全审计 8 项必补回归测试 ----------

test("[AUDIT-R2-1][P0-1] 外部目标跨 Origin/Provider 禁继承密钥、/test 全路径脱敏与 HTTPS-only", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "r2-secret" };
  const headers = { authorization: "Bearer r2-secret" };

  // 保存目标 A（https://a.example.com, secret-xyz）
  const createRes = await runWithDb(d1, () =>
    auth.authRoutes.__call("POST", "/external-targets", {
      url: "https://zhihu-backup.pages.dev/api/auth/external-targets",
      headers,
      body: {
        name: "Target A",
        provider: "turso",
        endpointUrl: "https://a.example.com",
        authToken: "secret-xyz",
        syncScopes: ["contents", "comments"]
      }
    }, env)
  );
  assert.equal(createRes.status, 200);
  const targetAId = createRes.body.target.id;

  const originalFetch = globalThis.fetch;
  const outboundCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    outboundCalls.push({ url: String(url), auth: init.headers?.Authorization || init.headers?.authorization || "" });
    return new Response("upstream error token=secret-xyz leaked", { status: 500 });
  };
  try {
    // 1) 向 /external-targets/test 传同 id + 不同 origin 且不传 authToken：必须拦截，绝不出站携带 secret-xyz
    const crossOriginTest = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { id: targetAId, endpointUrl: "https://evil.example.com" }
      }, env)
    );
    assert.equal(crossOriginTest.status, 400);
    assert.equal(outboundCalls.length, 0, "跨 Origin 未传新密钥时绝不能出站携带旧密钥");

    // 2) 向 /external-targets 传同 id + 不同 origin 且不传 authToken：必须 400 拒绝且保留原密钥不被改向
    const crossOriginSave = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets",
        headers,
        body: { id: targetAId, name: "Target A", provider: "turso", endpointUrl: "https://evil.example.com" }
      }, env)
    );
    assert.equal(crossOriginSave.status, 400);

    // 3) 即使传同 id + 不同 provider 且未传新 authToken：同样拒绝继承
    const crossProviderTest = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { id: targetAId, provider: "webhook", endpointUrl: "https://a.example.com" }
      }, env)
    );
    assert.equal(crossProviderTest.status, 400);

    // 4) 同 Origin 测试且服务端响应回显密钥：HTTP 响应 message（无论是否传 id）均必须脱敏为 ***
    const draftLeakTest = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { provider: "turso", endpointUrl: "https://b.example.com", authToken: "secret-xyz" }
      }, env)
    );
    assert.equal(draftLeakTest.status, 200);
    assert.equal(draftLeakTest.body.message.includes("secret-xyz"), false, "无 targetId 响应 message 也不得含明文密钥");
    assert.ok(draftLeakTest.body.message.includes("***"));

    const savedLeakTest = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers,
        body: { id: targetAId }
      }, env)
    );
    assert.equal(savedLeakTest.status, 200);
    assert.equal(savedLeakTest.body.message.includes("secret-xyz"), false, "传 targetId 响应 message 同样不得含明文密钥");

    // 5) 公网明文 http:// 外部存储地址必须被拒绝
    const httpPublicSave = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets",
        headers,
        body: { name: "Plain HTTP", provider: "turso", endpointUrl: "http://public.example.com", authToken: "tok" }
      }, env)
    );
    assert.equal(httpPublicSave.status, 400);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[AUDIT-R1-PR9-R2-3] 已有 pending/超时 processing 图片任务时重同步触发 drain，全部 done 时不触发", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const { sqlite, d1 } = createMemoryDb();
  const baseBucket = makeE2eR2();
  const bucket = { ...baseBucket, async head(key) { return baseBucket.store.has(key) ? { size: 1 } : null; } };
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "sec-img" };
  imageTasksModule.resetImageDrainState();

  const imgUrl = "https://picx.zhimg.com/v2-pending-redrain.jpg";
  const bodyPayload = {
    sourceType: "answer",
    sourceId: "img-redrain-1",
    title: "Image Redrain",
    contentHtml: `<p><img src="${imgUrl}" /></p>`,
    contentMd: "img",
    sourceUrl: "https://www.zhihu.com/question/1/answer/img-redrain-1",
    authorName: "A",
    voteupCount: 1,
    commentCount: 0,
    favoriteCount: 0,
    visitCount: 0
  };

  // 先直接入库内容与一条 pending 图片任务（模拟上次 drain 未完成或被中断）
  const firstWaitUntil = [];
  const originalFetch = globalThis.fetch;
  let imgFetchCount = 0;
  globalThis.fetch = async () => {
    imgFetchCount += 1;
    // 第一次下载失败，任务回到 pending
    return new Response("err", { status: 500 });
  };
  try {
    const res1 = await workerApp.fetch(
      new Request("https://worker.example/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-img" },
        body: JSON.stringify(bodyPayload)
      }),
      env,
      { waitUntil: p => firstWaitUntil.push(p) }
    );
    assert.equal(res1.status, 200);
    await Promise.allSettled(firstWaitUntil);
    assert.ok(firstWaitUntil.length >= 1, "首次新图入队应触发 drain");
    assert.ok(imgFetchCount >= 1, "首次新图入队应发起图片下载");
    assert.equal(
      sqlite.prepare(`SELECT status FROM image_tasks WHERE content_pk = 'answer:img-redrain-1'`).get().status,
      "pending"
    );

    // 第二次重同步同一内容：enqueued=0 但存在 pending 任务 -> 必须再次触发 drain 并下载成功
    const secondWaitUntil = [];
    globalThis.fetch = async () => {
      imgFetchCount += 1;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "4" }
      });
    };
    const res2 = await workerApp.fetch(
      new Request("https://worker.example/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-img" },
        body: JSON.stringify(bodyPayload)
      }),
      env,
      { waitUntil: p => secondWaitUntil.push(p) }
    );
    assert.equal(res2.status, 200);
    await Promise.allSettled(secondWaitUntil);
    assert.equal(secondWaitUntil.length, 1, "存在未完成 pending 图片任务时重同步必须触发 drain");
    assert.equal(
      sqlite.prepare(`SELECT status FROM image_tasks WHERE content_pk = 'answer:img-redrain-1'`).get().status,
      "done"
    );

    // 第三次重同步：全部 done -> 不再触发 drain
    const thirdWaitUntil = [];
    const fetchBeforeThird = imgFetchCount;
    const res3 = await workerApp.fetch(
      new Request("https://worker.example/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-img" },
        body: JSON.stringify(bodyPayload)
      }),
      env,
      { waitUntil: p => thirdWaitUntil.push(p) }
    );
    assert.equal(res3.status, 200);
    await Promise.allSettled(thirdWaitUntil);
    assert.equal(thirdWaitUntil.length, 0, "全部图片已 done 时不得触发无意义 drain");
    assert.equal(imgFetchCount, fetchBeforeThird);
  } finally {
    globalThis.fetch = originalFetch;
    imageTasksModule.resetImageDrainState();
  }
});

test("[AUDIT-R1-PR9-R2-4] counterChanges/profileChanges 返回 metadataUpdated=true 并触发镜像，完全未变仍跳过镜像", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const auth = workerModules.auth;
  const { d1 } = createMemoryDb();
  const baseBucket = makeE2eR2();
  const bucket = { ...baseBucket, async head(key) { return baseBucket.store.has(key) ? { size: 1 } : null; } };
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "sec-meta" };
  const saveTargetRes = await workerApp.fetch(
    new Request("https://worker.example/api/auth/external-targets", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sec-meta" },
      body: JSON.stringify({
        name: "Meta Mirror",
        provider: "webhook",
        endpointUrl: "https://mirror.example.com",
        authToken: "tok-meta",
        enabled: true,
        syncScopes: ["contents"],
        storageRole: "mirror"
      })
    }),
    env
  );
  assert.equal(saveTargetRes.status, 200);

  let forwardCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).startsWith("https://mirror.example.com")) forwardCalls += 1;
    return new Response("ok", { status: 200 });
  };

  const postContent = async patch => {
    const waitList = [];
    const res = await workerApp.fetch(
      new Request("https://worker.example/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sec-meta" },
        body: JSON.stringify({
          sourceType: "answer",
          sourceId: "meta-1",
          title: "Meta Title",
          contentHtml: "<p>same body</p>",
          contentMd: "same body",
          sourceUrl: "https://www.zhihu.com/question/1/answer/meta-1",
          author: { name: "Alice", headline: "Bio 1" },
          voteupCount: 10,
          commentCount: 2,
          favoriteCount: 1,
          visitCount: 5,
          ...patch
        })
      }),
      env,
      { waitUntil: p => waitList.push(p) }
    );
    await Promise.allSettled(waitList);
    return res.json();
  };

  try {
    // 1) 首次创建 -> 触发镜像
    const r1 = await postContent({});
    assert.equal(r1.created, true);
    assert.equal(forwardCalls, 1);

    // 2) 完全未变重同步 -> changed=false, metadataUpdated=false, 跳过镜像
    const r2 = await postContent({});
    assert.equal(r2.changed, false);
    assert.equal(r2.metadataUpdated, false);
    assert.equal(forwardCalls, 1);

    // 3) 仅 profileChanges -> changed=false, metadataUpdated=true, 触发镜像
    const r3 = await postContent({ author: { name: "Alice", headline: "Bio 2" } });
    assert.equal(r3.changed, false);
    assert.equal(r3.metadataUpdated, true);
    assert.equal(forwardCalls, 2);

    // 4) 仅 counterChanges（含完整正文）-> changed=false, metadataUpdated=true, 触发镜像
    const r4 = await postContent({ author: { name: "Alice", headline: "Bio 2" }, voteupCount: 99 });
    assert.equal(r4.changed, false);
    assert.equal(r4.metadataUpdated, true);
    assert.equal(forwardCalls, 3);

    // 5) 弱数据源（contentHtml/contentMd 均为空）的纯元数据更新不得转发空正文覆写镜像
    const r5 = await postContent({
      author: { name: "Alice", headline: "Bio 2" },
      contentHtml: "",
      contentMd: "",
      voteupCount: 120
    });
    assert.equal(r5.changed, false);
    assert.equal(r5.metadataUpdated, true);
    assert.equal(forwardCalls, 3, "空正文弱数据源纯元数据更新不得覆写外部镜像完整正文");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[AUDIT-R1-PR9-R2-5] releaseSyncLock 原子 batch 失败保留锁且重试成功；acquireSyncLock 接管过期锁时原子关闭旧 sync_runs", async () => {
  const syncMod = await loadTs(
    path.join(workerSrc, "routes", "sync.ts"),
    new Map([["hono", honoMockUrl]])
  );
  const { sqlite, d1 } = createMemoryDb();

  // 1) releaseSyncLock 原子 batch 失败时锁必须保留，重试后一并关闭 sync_runs 并删锁
  const run1Id = Number(
    sqlite.prepare(
      `INSERT INTO sync_runs (job_type, status, message, started_at, finished_at) VALUES ('manual', 'running', 'running', ?, NULL)`
    ).run(NOW_ISO).lastInsertRowid
  );
  const futureIso = new Date(Date.now() + 600_000).toISOString();
  sqlite.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`).run(
    JSON.stringify({ ownerId: "owner-batch-1", source: "manual", acquiredAt: NOW_ISO, expiresAt: futureIso, syncRunId: run1Id }),
    NOW_ISO
  );

  const failingBatchD1 = {
    prepare: d1.prepare,
    async batch() {
      throw new Error("simulated batch failure");
    }
  };
  const failedRelease = await runWithDb(failingBatchD1, () =>
    syncMod.releaseSyncLock("owner-batch-1", { status: "success", message: "done" })
  );
  assert.equal(failedRelease, false);
  assert.ok(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get(), "batch 失败不得删掉 sync_lock");
  assert.equal(sqlite.prepare(`SELECT status FROM sync_runs WHERE id = ?`).get(run1Id).status, "running");

  const okRelease = await runWithDb(d1, () =>
    syncMod.releaseSyncLock("owner-batch-1", { status: "success", message: "done ok" })
  );
  assert.equal(okRelease, true);
  assert.equal(sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'sync_lock'`).get(), undefined);
  const closedRun1 = sqlite.prepare(`SELECT status, message, finished_at FROM sync_runs WHERE id = ?`).get(run1Id);
  assert.equal(closedRun1.status, "success");
  assert.equal(closedRun1.message, "done ok");
  assert.ok(closedRun1.finished_at);

  // 2) acquireSyncLock 接管已过期锁时，原子将旧 running sync_runs 标为 error 并填 finished_at
  const run2Id = Number(
    sqlite.prepare(
      `INSERT INTO sync_runs (job_type, status, message, started_at, finished_at) VALUES ('manual', 'running', 'apify run old', ?, NULL)`
    ).run(NOW_ISO).lastInsertRowid
  );
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  sqlite.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`).run(
    JSON.stringify({ ownerId: "owner-expired", source: "manual", acquiredAt: pastIso, expiresAt: pastIso, syncRunId: run2Id }),
    pastIso
  );

  const acquired = await runWithDb(d1, () => syncMod.acquireSyncLock("owner-new", "manual"));
  assert.equal(acquired.ok, true);
  assert.equal(acquired.ownerId, "owner-new");
  const expiredRun2 = sqlite.prepare(`SELECT status, message, finished_at FROM sync_runs WHERE id = ?`).get(run2Id);
  assert.equal(expiredRun2.status, "error");
  assert.match(expiredRun2.message, /lease expired/);
  assert.ok(expiredRun2.finished_at);

  // 3) 合法 JSON 锁缺失 expiresAt 时，acquireSyncLock 接管同样原子关闭其关联的 running sync_runs
  const run3Id = Number(
    sqlite.prepare(
      `INSERT INTO sync_runs (job_type, status, message, started_at, finished_at) VALUES ('manual', 'running', 'missing exp', ?, NULL)`
    ).run(NOW_ISO).lastInsertRowid
  );
  sqlite.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('sync_lock', ?, ?)`).run(
    JSON.stringify({ ownerId: "owner-null-exp", source: "manual", syncRunId: run3Id }),
    NOW_ISO
  );
  const acquiredNullExp = await runWithDb(d1, () => syncMod.acquireSyncLock("owner-takeover-null", "manual"));
  assert.equal(acquiredNullExp.ok, true);
  const expiredRun3 = sqlite.prepare(`SELECT status, message, finished_at FROM sync_runs WHERE id = ?`).get(run3Id);
  assert.equal(expiredRun3.status, "error");
  assert.match(expiredRun3.message, /lease expired/);
  assert.ok(expiredRun3.finished_at);
});

test("[AUDIT-R1-PR9-R2-6] 并发 R2 内容与 thread_hash 不匹配时不写入 immutable 版本缓存", async () => {
  const r2Cache = await loadTs(path.join(workerSrc, "utils", "r2-cache.ts"));
  const hashMod = await loadTs(path.join(workerSrc, "utils", "hash.ts"));
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);

  const childrenV1 = [{ id: "c1", parent_id: "r-hash-race", author_name: "A", content: "v1", likes: 1 }];
  const childrenV2 = [{ id: "c1", parent_id: "r-hash-race", author_name: "A", content: "v2-newer", likes: 5 }];
  const hashV1 = await hashMod.sha256(JSON.stringify({ children: childrenV1, complete: true }));
  const hashV2 = await hashMod.sha256(JSON.stringify({ children: childrenV2, complete: true }));

  sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES ('r-hash-race', ?, NULL, 'Root', 'root', 1, 'rh', ?, ?, 0, 1)
  `).run(CONTENT_PK, NOW_ISO, NOW_ISO);
  sqlite.prepare(`
    INSERT INTO comment_threads (root_id, content_pk, r2_key, child_count, is_complete, thread_hash, incoming_hash, preview_json, synced_at)
    VALUES ('r-hash-race', ?, 'childcomments/r-hash-race.json', 1, 1, ?, '', '[]', ?)
  `).run(CONTENT_PK, hashV1, NOW_ISO);

  // R2 已被并发新写入推进到 V2，但 D1 读到的 thread_hash 仍是 V1
  let r2GetCalls = 0;
  let r2Payload = JSON.stringify({ children: childrenV2, complete: true });
  const bucket = {
    async get(key) {
      if (key !== "childcomments/r-hash-race.json") return null;
      r2GetCalls += 1;
      return { async text() { return r2Payload; } };
    }
  };
  const edgeStore = new Map();
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) { return edgeStore.get(String(url)); },
      async put(url, resp) { edgeStore.set(String(url), resp.clone()); },
      async delete(url) { return edgeStore.delete(String(url)); }
    }
  };

  try {
    const resMismatch = await runWithDb(d1, () =>
      commentsModule.getChildComments(bucket, "r-hash-race", d1, { cacheOrigin: "https://app.example" })
    );
    assert.equal(resMismatch.length, 1);
    assert.equal(edgeStore.size, 0, "R2 内容哈希与 thread_hash 不一致时绝不能写入 immutable 边缘缓存");
    // 再次读取应继续回源 R2（未写入内存缓存）
    await runWithDb(d1, () =>
      commentsModule.getChildComments(bucket, "r-hash-race", d1, { cacheOrigin: "https://app.example" })
    );
    assert.equal(r2GetCalls, 2);

    // 当 D1 thread_hash 追平为 hashV2 时，内容匹配，允许写入内存与边缘缓存
    sqlite.prepare(`UPDATE comment_threads SET thread_hash = ? WHERE root_id = 'r-hash-race'`).run(hashV2);
    await runWithDb(d1, () =>
      commentsModule.getChildComments(bucket, "r-hash-race", d1, { cacheOrigin: "https://app.example" })
    );
    assert.equal(edgeStore.size, 1, "哈希匹配后应正常写入 immutable 边缘缓存");
    assert.equal(r2GetCalls, 3);
    // 再次读取命中内存缓存，不再访问 R2
    await runWithDb(d1, () =>
      commentsModule.getChildComments(bucket, "r-hash-race", d1, { cacheOrigin: "https://app.example" })
    );
    assert.equal(r2GetCalls, 3);
  } finally {
    r2Cache.evictR2MemoryCache("childcomments/r-hash-race.json");
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test("[AUDIT-R1-PR9-R2-7] resolveEdgeCacheOrigins 优先 ALLOWED_ORIGIN[0] 防止 preview host 缓存分裂且保留 reqUrl fallback", async () => {
  const r2Cache = await loadTs(path.join(workerSrc, "utils", "r2-cache.ts"));
  const origins = r2Cache.resolveEdgeCacheOrigins(
    "https://abc123.zhihu-backup.pages.dev/api/contents/a/comments",
    "https://zhihu.example.com, https://backup.example.com"
  );
  assert.deepEqual(origins, [
    "https://zhihu.example.com",
    "https://backup.example.com",
    "https://abc123.zhihu-backup.pages.dev"
  ]);
  assert.equal(
    r2Cache.resolveEdgeCacheOrigin(
      "https://abc123.zhihu-backup.pages.dev/api/contents/a/comments",
      "https://zhihu.example.com, https://backup.example.com"
    ),
    "https://zhihu.example.com"
  );
  // 未配置 ALLOWED_ORIGIN 时仍回退到 reqUrl，避免退化回 .internal
  assert.equal(
    r2Cache.resolveEdgeCacheOrigin("https://api-worker.example/api/contents/a/comments", ""),
    "https://api-worker.example"
  );
});

test("[AUDIT-R2-2][P0-1] /external-targets/test 拒绝 cloudflare_d1 畸形 databaseId 且零 fetch", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "r2-d1-sec" };
  const headers = { authorization: "Bearer r2-d1-sec" };

  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount++;
    return new Response("{}", { status: 200 });
  };
  try {
    for (const badDbId of ["acc/../../zones", "acc/db?x=1", "acc#frag/db", "onlyone"]) {
      const res = await runWithDb(d1, () =>
        auth.authRoutes.__call("POST", "/external-targets/test", {
          url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
          headers,
          body: {
            provider: "cloudflare_d1",
            endpointUrl: "https://api.cloudflare.com",
            databaseId: badDbId,
            authToken: "cf-tok"
          }
        }, env)
      );
      assert.equal(res.status, 400, `必须拒绝畸形 databaseId: ${badDbId}`);
    }
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[AUDIT-R2-3][P0-2][P1-1] following.ts R2 读异常 fail-closed 拒写，正常态 R2 ETag CAS 并发重试不丢断点", async () => {
  const followingMod = await loadTs(path.join(workerSrc, "services", "following.ts"));
  const { d1, sqlite } = createMemoryDb();
  const r2Store = new Map([
    ["meta/followed_users.json", JSON.stringify({
      u1: {
        url_token: "u1",
        name: "Author U1",
        answer_count: 10,
        articles_count: 2,
        follower_count: 100,
        sync_mode: "full",
        is_unfollowed: 0,
        first_seen_at: NOW_ISO,
        last_seen_at: NOW_ISO,
        resume_offset: 80,
        history_done: false,
        last_checked_answer_id: "ans-80"
      }
    })]
  ]);
  sqlite.prepare(`
    INSERT INTO followed_users (url_token, user_id, name, answer_count, articles_count, follower_count, sync_mode, is_unfollowed, first_seen_at, last_seen_at)
    VALUES ('u1', 'u1', 'Author U1', 10, 2, 100, 'full', 0, ?, ?)
  `).run(NOW_ISO, NOW_ISO);

  let putCalls = 0;
  const brokenGetBucket = {
    async get() { throw new Error("Simulated R2 read outage"); },
    async put() { putCalls++; }
  };

  // 1) R2 读取报错时三个写路径全部 fail-closed 拒绝，且 0 次 put
  await assert.rejects(() =>
    runWithDb(d1, () =>
      followingMod.upsertFollowedUsersSnapshot(brokenGetBucket, [{ urlToken: "u1", name: "Author U1", answerCount: 11 }], true)
    )
  );
  await assert.rejects(() =>
    runWithDb(d1, () => followingMod.setFollowedUserSyncMode(brokenGetBucket, "u1", "default"))
  );
  await assert.rejects(() =>
    runWithDb(d1, () => followingMod.updateFollowedUserProgress(brokenGetBucket, "u1", { resumeOffset: 100, historyDone: false }))
  );
  assert.equal(putCalls, 0, "R2 读取失败时绝不允许调用 BUCKET.put 覆盖原有断点");

  // 2) R2 CAS 冲突时重读再写：第一次 put 返回 null（模拟并发修改），重读最新版本后重试成功并保留并发写入字段
  let etagSeq = 1;
  let injectOnce = true;
  const casBucket = {
    async get(key) {
      const v = r2Store.get(key);
      if (v === undefined) return null;
      return { etag: `etag-${etagSeq}`, async text() { return v; } };
    },
    async put(key, val, opts) {
      assert.ok(opts?.onlyIf?.etagMatches, "R2 更新必须带 etagMatches CAS 条件");
      if (injectOnce) {
        injectOnce = false;
        // 模拟并发 isolate 在这期间抢先把 resume_offset 推进到 120
        const latest = JSON.parse(r2Store.get(key));
        latest.u1.resume_offset = 120;
        r2Store.set(key, JSON.stringify(latest));
        etagSeq++;
        return null;
      }
      if (opts.onlyIf.etagMatches !== `etag-${etagSeq}`) return null;
      etagSeq++;
      r2Store.set(key, String(val));
      return { etag: `etag-${etagSeq}` };
    }
  };
  const modeRes = await runWithDb(d1, () =>
    followingMod.setFollowedUserSyncMode(casBucket, "u1", "default")
  );
  assert.equal(modeRes.ok, true);
  const storedAfterCas = JSON.parse(r2Store.get("meta/followed_users.json"));
  assert.equal(storedAfterCas.u1.sync_mode, "default");
  assert.equal(storedAfterCas.u1.resume_offset, 120, "CAS 冲突重读重试后必须保留并发推进的 resume_offset");
});

test("[AUDIT-R2-4][P0-2][P1-1][P2-2] 800 关注作者 + 500 字符长查询不 500；stats 排除已取关作者；listQuestions 单次窗口函数查询", async () => {
  const followingMod = await loadTs(path.join(workerSrc, "services", "following.ts"));
  const questionsMod = await loadTs(path.join(workerSrc, "services", "questions.ts"));
  const auth = workerModules.auth;
  const { d1, sqlite } = createMemoryDb();

  const bucket = makeE2eR2();
  const r2Map = {};
  const insUser = sqlite.prepare(`
    INSERT INTO followed_users (url_token, user_id, name, answer_count, articles_count, follower_count, sync_mode, is_unfollowed, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, 5, 0, 10, 'default', ?, ?, ?)
  `);
  for (let i = 1; i <= 800; i++) {
    const tok = `tok-${i}`;
    insUser.run(tok, tok, `作者${i}`, 0, NOW_ISO, NOW_ISO);
    r2Map[tok] = { url_token: tok, name: `作者${i}`, sync_mode: "default", is_unfollowed: 0, answer_count: 5, articles_count: 0, follower_count: 10, first_seen_at: NOW_ISO, last_seen_at: NOW_ISO };
  }
  // 再插入 10 个已取关用户
  for (let i = 801; i <= 810; i++) {
    const tok = `tok-${i}`;
    insUser.run(tok, tok, `取关${i}`, 1, NOW_ISO, NOW_ISO);
    r2Map[tok] = { url_token: tok, name: `取关${i}`, sync_mode: "default", is_unfollowed: 1, answer_count: 5, articles_count: 0, follower_count: 10, first_seen_at: NOW_ISO, last_seen_at: NOW_ISO };
  }
  await bucket.put("meta/followed_users.json", JSON.stringify(r2Map));

  // 插入对应内容与赞同，使 listFollowingFeed 与 listQuestions 都有可命中数据
  const longPrefix = "关键长词_";
  const q500 = longPrefix + "x".repeat(495);
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_id, question_title, source_url, author_name, author_url_token, excerpt, content_md, content_hash, voteup_count, comment_count, favorite_count, is_deleted, first_seen_at, last_seen_at)
    VALUES ('answer:q800', 'answer', 'q800', ?, 'q-800', ?, 'https://www.zhihu.com/question/q-800/answer/q800', '作者1', 'tok-1', '摘要', '正文', 'h-800', 100, 5, 10, 0, ?, ?)
  `).run(longPrefix + "x".repeat(120), longPrefix + "x".repeat(120), NOW_ISO, NOW_ISO);
  sqlite.prepare(
    `INSERT INTO upvotes (content_pk, first_seen_at, last_seen_at, upvote_time) VALUES ('answer:q800', ?, ?, ?)`
  ).run(NOW_ISO, NOW_ISO, NOW_ISO);

  // 1) 800 关注作者 + 500 字符 ?q= 调用 listFollowingFeed & listQuestions 均正常返回
  const feedRes = await runWithDb(d1, () =>
    followingMod.listFollowingFeed(bucket, { page: 1, q: q500 })
  );
  assert.equal(feedRes.total, 1);
  assert.equal(feedRes.data[0].pk, "answer:q800");

  let questionPrepareCount = 0;
  const countingQuestionD1 = {
    prepare(sql) {
      questionPrepareCount++;
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };
  const qRes = await runWithDb(countingQuestionD1, () =>
    questionsMod.listQuestions({ page: 1, q: q500 })
  );
  assert.equal(qRes.total, 1);
  assert.equal(qRes.rows[0].question_id, "q-800");
  assert.equal(questionPrepareCount, 1, "listQuestions 首页必须通过 COUNT(*) OVER() 单次扫描返回");

  // 超页请求（page: 2, offset > 0）：空 rows 时必须回退计数查询返回准确 total
  const qPage2 = await runWithDb(d1, () =>
    questionsMod.listQuestions({ page: 2, q: q500 })
  );
  assert.equal(qPage2.rows.length, 0, "listQuestions 超页应返回空 rows");
  assert.equal(qPage2.total, 1, "listQuestions 超页(offset > 0)仍须回退查询返回准确 total");

  // 2) GET /api/stats total_followed_users 仅统计 is_unfollowed = 0 的 800 人
  const statsRes = await runWithDb(d1, () =>
    statsRouteModule.statsRoutes.__call("GET", "/", { url: "http://127.0.0.1/api/stats?fresh=1" }, { DB: d1 })
  );
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.body.total_followed_users, 800);
  auth.invalidateExternalTargetsCache();
});

test("[AUDIT-R2-5][P1-2] contents.ts 软删同正文复活、弱载荷后补短正文保留 content_md、不改入参及单引号/_100w 归一化", async () => {
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const imgUrlA = "https://pic1-cdn.zhimg.com/dir_100w/v2-abc_720w.jpg?source=1";
  const imgUrlB = "https://picx.zhimg.com/dir_100w/v2-abc_1440w.jpg?source=2";

  // 1) normalizeHtmlForHash 单引号与路径中间 _100w 归一化校验
  const normSingleA = contentsModule.normalizeHtmlForHash(`<p><img src='${imgUrlA}'></p>`);
  const normSingleB = contentsModule.normalizeHtmlForHash(`<p><img src='${imgUrlB}'></p>`);
  assert.equal(normSingleA, normSingleB);
  assert.ok(normSingleA.includes("dir_100w/v2-abc.jpg"), `单引号 src 必须保留路径中间 dir_100w 并剥掉末尾 _720w: ${normSingleA}`);
  const normDoubleA = contentsModule.normalizeHtmlForHash(`<p><img src="${imgUrlA}"></p>`);
  const normDoubleB = contentsModule.normalizeHtmlForHash(`<p><img src="${imgUrlB}"></p>`);
  assert.equal(normDoubleA, normDoubleB);

  // 双引号属性值内含单引号的图片 URL 也必须准确归一化
  const quoteImgA = `https://pic1.zhimg.com/o'clock_720w.jpg?sig=1`;
  const quoteImgB = `https://picx.zhimg.com/o'clock_1440w.jpg?sig=2`;
  const normQuoteA = contentsModule.normalizeHtmlForHash(`<p><img src="${quoteImgA}"></p>`);
  const normQuoteB = contentsModule.normalizeHtmlForHash(`<p><img src="${quoteImgB}"></p>`);
  assert.equal(normQuoteA, normQuoteB);
  assert.equal(normQuoteA, `<p><img src="https://zhimg.com/o'clock.jpg"></p>`);

  // 2) 软删同正文重同步后 is_deleted 复位为 0
  const baseInput = {
    sourceType: "answer",
    sourceId: "r2-soft",
    title: "标题",
    sourceUrl: "https://www.zhihu.com/question/10/answer/r2-soft",
    author: { name: "作者" },
    contentHtml: "<p>相同正文</p>",
    contentMd: "相同正文",
    excerpt: "",
    voteupCount: 5,
    commentCount: 1
  };
  await runWithDb(d1, () => contentsModule.upsertContent(baseInput, bucket));
  assert.equal(baseInput.excerpt, "", "upsertContent 不得就地修改入参 input.excerpt");
  sqlite.prepare(`UPDATE contents SET is_deleted = 1, deleted_at = ? WHERE pk = 'answer:r2-soft'`).run(NOW_ISO);

  const reviveRes = await runWithDb(d1, () => contentsModule.upsertContent({ ...baseInput }, bucket));
  assert.equal(reviveRes.changed, true);
  const revivedRow = sqlite.prepare(`SELECT is_deleted, deleted_at FROM contents WHERE pk = 'answer:r2-soft'`).get();
  assert.equal(revivedRow.is_deleted, 0);
  assert.equal(revivedRow.deleted_at, null);

  // 3) 弱载荷建行后补全同摘要短正文，content_md 必须被正确写入并可搜
  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "r2-weak",
      title: "弱载荷",
      sourceUrl: "https://www.zhihu.com/question/10/answer/r2-weak",
      author: { name: "作者" },
      contentHtml: "",
      contentMd: "",
      excerpt: "短正文补全唯一口令",
      voteupCount: 3,
      commentCount: 0
    }, bucket)
  );
  assert.equal(sqlite.prepare(`SELECT content_md FROM contents WHERE pk = 'answer:r2-weak'`).get().content_md, "");

  await runWithDb(d1, () =>
    contentsModule.upsertContent({
      sourceType: "answer",
      sourceId: "r2-weak",
      title: "弱载荷",
      sourceUrl: "https://www.zhihu.com/question/10/answer/r2-weak",
      author: { name: "作者" },
      contentHtml: "<p>短正文补全唯一口令</p>",
      contentMd: "短正文补全唯一口令",
      excerpt: "短正文补全唯一口令",
      voteupCount: 3,
      commentCount: 0
    }, bucket)
  );
  assert.equal(
    sqlite.prepare(`SELECT content_md FROM contents WHERE pk = 'answer:r2-weak'`).get().content_md,
    "短正文补全唯一口令"
  );
  const searchRes = await runWithDb(d1, () => contentsModule.listContents({ q: "短正文补全唯一口令" }));
  assert.equal(searchRes.total, 1);
});

test("[AUDIT-R2-6][P1-3] collections.ts 复活计数 added=1、空 incremental 0 写快路径及 NULL 评论数防护", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedCollection(sqlite, [itemA, { ...itemB, isRemoved: 1 }], 1);

  // 1) 已移除条目重新加入：返回 added === 1 且快照 added_count === 1
  const reviveRes = await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot(collectionInput([itemA, itemB]))
  );
  assert.equal(reviveRes.added, 1);
  const latestSnap = sqlite.prepare(
    `SELECT added_count FROM collection_snapshots WHERE collection_id = 'col1' ORDER BY id DESC LIMIT 1`
  ).get();
  assert.equal(latestSnap.added_count, 1);

  // 2) incremental: true, items: [] 命中零写快路径
  d1.writes.length = 0;
  const emptyInc = await runWithDb(d1, () =>
    collectionsModule.upsertCollectionSnapshot(collectionInput([], { incremental: true }))
  );
  assert.equal(emptyInc.unchanged, true);
  assert.equal(d1.writes.length, 0);

  // 3) archived_comment_count 为 NULL 时不得传染 comment_count；c.pk 为 NULL 时保持 null
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, archived_comment_count, is_deleted, first_seen_at, last_seen_at)
    VALUES ('answer:a', 'answer', 'a', 'A', 'https://example.com/a', 'Alice', '<p>a</p>', 'a', 'a', 'ha', 10, 15, 0, 0, ?, ?)
  `).run(NOW_ISO, NOW_ISO);

  // 用独立内存 SQLite 构造可空 archived_comment_count 列，真实验证 SQL 中 COALESCE 防止 NULL 传染
  const nullableSqlite = new Database(":memory:");
  nullableSqlite.exec(`
    CREATE TABLE contents (pk TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, title TEXT, author_name TEXT, author_url_token TEXT, author_avatar TEXT, source_url TEXT, excerpt TEXT, content_md TEXT, content_html TEXT, voteup_count INTEGER, comment_count INTEGER, archived_comment_count INTEGER, favorite_count INTEGER, visit_count INTEGER);
    CREATE TABLE collections (id TEXT PRIMARY KEY, title TEXT, owner_token TEXT, first_seen_at TEXT, last_seen_at TEXT, updated_time TEXT);
    CREATE TABLE collection_items (id INTEGER PRIMARY KEY AUTOINCREMENT, collection_id TEXT, content_pk TEXT, source_type TEXT, source_id TEXT, title TEXT, author_name TEXT, source_url TEXT, first_seen_at TEXT, last_seen_at TEXT, is_removed INTEGER, removed_at TEXT);
    CREATE TABLE collection_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, collection_id TEXT, snapshot_at TEXT, item_count INTEGER, added_count INTEGER, removed_count INTEGER);
  `);
  nullableSqlite.prepare(`INSERT INTO collections VALUES ('col1', 'Col', 'me', ?, ?, ?)`).run(NOW_ISO, NOW_ISO, NOW_ISO);
  nullableSqlite.prepare(`INSERT INTO contents VALUES ('answer:a', 'answer', 'a', 'A', 'Alice', 'alice', '', 'https://example.com/a', 'a', 'a', '<p>a</p>', 10, 15, NULL, 1, 2)`).run();
  nullableSqlite.prepare(`INSERT INTO collection_items (collection_id, content_pk, source_type, source_id, title, author_name, source_url, first_seen_at, last_seen_at, is_removed, removed_at) VALUES ('col1', 'answer:a', 'answer', 'a', 'A', 'Alice', 'https://example.com/a', ?, ?, 0, NULL)`).run(NOW_ISO, NOW_ISO);
  nullableSqlite.prepare(`INSERT INTO collection_items (collection_id, content_pk, source_type, source_id, title, author_name, source_url, first_seen_at, last_seen_at, is_removed, removed_at) VALUES ('col1', 'answer:b', 'answer', 'b', 'B', 'Bob', 'https://example.com/b', ?, ?, 0, NULL)`).run(NOW_ISO, NOW_ISO);
  const nullableD1 = new MemoryD1(nullableSqlite);

  const listItems = await runWithDb(nullableD1, () => collectionsModule.listAllCollectionItems({ page: 1 }));
  const rowA = listItems.find(i => i.source_id === "a");
  const rowB = listItems.find(i => i.source_id === "b");
  assert.equal(rowA.comment_count, 15, "archived_comment_count 为 NULL 时必须保留 comment_count=15");
  assert.equal(rowB.comment_count, null, "contents 尚未收录时 comment_count 保持 null");

  const detail = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col1", { page: 1, limit: 1 }));
  assert.equal(detail.items.length, 1, "getCollectionDetail 应支持 limit 分页上限");
  const detailFull = await runWithDb(nullableD1, () => collectionsModule.getCollectionDetail("col1"));
  assert.equal(detailFull.items.find(i => i.source_id === "a").comment_count, 15);
  assert.equal(detailFull.items.find(i => i.source_id === "b").comment_count, null);
});

test("[AUDIT-R2-7][P1-4] D1 故障拒复活旧 env 口令，saveSyncConfig 拒返回假成功", async () => {
  const auth = workerModules.auth;
  const brokenD1 = {
    prepare() {
      return {
        bind: () => ({
          first: async () => { throw new Error("D1 write outage"); },
          get: async () => { throw new Error("D1 write outage"); },
          all: async () => { throw new Error("D1 write outage"); },
          run: async () => { throw new Error("D1 write outage"); }
        }),
        first: async () => { throw new Error("D1 write outage"); },
        get: async () => { throw new Error("D1 write outage"); },
        all: async () => { throw new Error("D1 write outage"); },
        run: async () => { throw new Error("D1 write outage"); }
      };
    },
    batch: async () => { throw new Error("D1 write outage"); }
  };

  // 1) D1 报错时即使配了 COOKIE_WRITE_TOKEN，getActiveWriteTokenInfo 仍必须拒绝回退复活
  await assert.rejects(
    () => runWithDb(brokenD1, () => auth.getActiveWriteTokenInfo({ env: { COOKIE_WRITE_TOKEN: "old-env-secret" } })),
    /Auth storage unavailable/
  );

  // 2) saveSyncConfig 保存 fallbackAiApiKey 时 D1 写入抛错必须直接报错（POST /settings 返回 503，绝不假报 ok: true）
  const bucket = makeE2eR2();
  await assert.rejects(
    () => runWithDb(brokenD1, () => auth.saveSyncConfig(bucket, { fallbackAiApiKey: "sk-real-secret" }))
  );
  const settingsRes = await runWithDb(brokenD1, () =>
    auth.authRoutes.__call("POST", "/settings", {
      url: "https://zhihu-backup.pages.dev/api/auth/settings",
      headers: { authorization: "Bearer master-sec" },
      body: { fallbackAiApiKey: "sk-real-secret" }
    }, { API_SECRET: "master-sec", BUCKET: bucket })
  );
  assert.equal(settingsRes.status, 503);
  assert.notEqual(settingsRes.body?.ok, true);
});

test("[AUDIT-R2-8][P1-4][P2-3] READ_AUTH_REQUIRED 匿名不泄露游标/反代地址、支持私有改密及 8 位口令与 Origin 收敛", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();

  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('upvotes_cursor', ?, ?)`).run("https://www.zhihu.com/api/v4/cursor-secret", NOW_ISO);
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('cookie_write_token', ?, ?)`).run("old-pass-1234", NOW_ISO);
  await bucket.put("meta/sync_config.json", JSON.stringify({
    commentsMyAnswers: "full",
    commentsCollections: "full",
    commentsUpvotes: "hot",
    commentsFollowing: "hot",
    followingSensitivity: "standard",
    preferredAiModel: "@cf/qwen/qwen3-30b-a3b-fp8",
    imageQuality: "original",
    fallbackAiBaseUrl: "https://private-proxy.example.com/v1",
    fallbackAiModel: "deepseek-v4.1-flash",
    updatedAt: NOW_ISO
  }));

  const env = {
    DB: d1,
    BUCKET: bucket,
    READ_AUTH_REQUIRED: "true",
    ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev"
  };

  // 1) 匿名访问 /api/auth/zhihu-status 仅返回引导字段，隐藏 upvotesCursor 与 syncConfig.fallbackAiBaseUrl
  const anonStatus = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/zhihu-status"),
    env
  );
  assert.equal(anonStatus.status, 200);
  const anonJson = await anonStatus.json();
  assert.equal(anonJson.readAuthRequired, true);
  assert.equal(anonJson.writeTokenRequired, true);
  assert.equal(anonJson.upvotesCursor, undefined);
  assert.equal(anonJson.syncConfig, undefined);
  assert.equal(anonJson.lastRun, undefined);

  // 2) 携带有效 Bearer 访问 /api/auth/zhihu-status 返回完整状态
  const authedStatus = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/zhihu-status", {
      headers: { authorization: "Bearer old-pass-1234" }
    }),
    env
  );
  assert.equal(authedStatus.status, 200);
  const authedJson = await authedStatus.json();
  assert.equal(authedJson.upvotesCursor, "https://www.zhihu.com/api/v4/cursor-secret");
  assert.equal(authedJson.syncConfig.fallbackAiBaseUrl, "https://private-proxy.example.com/v1");

  // 3) 私有读模式下 POST /api/auth/write-token 可凭正确 currentToken 改密，且拒绝 < 8 位密码与生产态 localhost Origin
  const shortPwd = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/write-token", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://zhihu-backup.pages.dev" },
      body: JSON.stringify({ currentToken: "old-pass-1234", newToken: "short7" })
    }),
    env
  );
  assert.equal(shortPwd.status, 400);

  const prodLocalOrigin = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/write-token", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ currentToken: "old-pass-1234", newToken: "new-strong-88" })
    }),
    env
  );
  assert.equal(prodLocalOrigin.status, 403, "配置 ALLOWED_ORIGIN 的非本地请求不得放行 localhost Origin");

  const validUpdate = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/write-token", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://zhihu-backup.pages.dev" },
      body: JSON.stringify({ currentToken: "old-pass-1234", newToken: "new-strong-88" })
    }),
    env
  );
  assert.equal(validUpdate.status, 200);
});

test("[AUDIT-R2-PR11-1][P1] READ_AUTH_REQUIRED=true 空口令时拒伪造 Origin 抢注，配引导密钥后可改密，D1 故障返回 503", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const auth = workerModules.auth;
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();

  const emptySecretEnv = {
    DB: d1,
    BUCKET: bucket,
    READ_AUTH_REQUIRED: "true",
    ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev"
  };

  // 1) 无任何生效口令时，伪造白名单 Origin 请求 POST /api/auth/write-token 必须在中间件被拒且不落库
  const spoofedRes = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/write-token", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://zhihu-backup.pages.dev" },
      body: JSON.stringify({ newToken: "attacker-pass-99" })
    }),
    emptySecretEnv
  );
  assert.equal(spoofedRes.status, 401, "私有读空口令下中间件绝不可放行 POST /api/auth/write-token");
  const spoofedJson = await spoofedRes.json();
  assert.equal(spoofedJson.needToken, true);
  assert.match(String(spoofedJson.error || ""), /API_SECRET|COOKIE_WRITE_TOKEN/, "401 响应必须给出配置引导密钥的可操作提示");
  assert.equal(
    sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'cookie_write_token'`).get(),
    undefined,
    "被拒后 D1 不得写入任何密码"
  );

  // 2) 路由纵深防线：直接调用 POST /write-token 在 READ_AUTH_REQUIRED=true 且无口令时返回 403
  const directRes = await runWithDb(d1, () =>
    auth.authRoutes.__call("POST", "/write-token", {
      url: "https://zhihu-backup.pages.dev/api/auth/write-token",
      headers: { origin: "https://zhihu-backup.pages.dev" },
      body: { newToken: "attacker-pass-99" }
    }, emptySecretEnv)
  );
  assert.equal(directRes.status, 403, "私有读空口令下路由自身也必须返回 403 禁止匿名初始化");
  assert.equal(
    sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'cookie_write_token'`).get(),
    undefined
  );

  // 3) getActiveWriteToken 查询 D1 抛错时，中间件直接返回 503 Auth storage unavailable
  const brokenD1 = {
    prepare() {
      return {
        bind: () => ({
          first: async () => { throw new Error("D1 read outage"); },
          get: async () => { throw new Error("D1 read outage"); },
          all: async () => { throw new Error("D1 read outage"); },
          run: async () => { throw new Error("D1 read outage"); }
        })
      };
    },
    batch: async () => { throw new Error("D1 read outage"); }
  };
  const outageRes = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/write-token", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://zhihu-backup.pages.dev" },
      body: JSON.stringify({ currentToken: "any", newToken: "new-strong-88" })
    }),
    { ...emptySecretEnv, DB: brokenD1 }
  );
  assert.equal(outageRes.status, 503);

  // 4) 配置引导密钥 COOKIE_WRITE_TOKEN 后，凭 currentToken 改密成功
  const bootstrapEnv = {
    ...emptySecretEnv,
    COOKIE_WRITE_TOKEN: "bootstrap-secret-123"
  };
  const rotateRes = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/write-token", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://zhihu-backup.pages.dev" },
      body: JSON.stringify({ currentToken: "bootstrap-secret-123", newToken: "rotated-strong-456" })
    }),
    bootstrapEnv
  );
  assert.equal(rotateRes.status, 200);
  assert.equal(
    sqlite.prepare(`SELECT value FROM app_settings WHERE key = 'cookie_write_token'`).get()?.value,
    "rotated-strong-456"
  );
});

test("[AUDIT-R2-PR11-2][P1][P2] getCollectionDetail 同时间戳稳定分页无重复无遗漏，且 >1000 条返回准确计数与 hasMore", async () => {
  const { sqlite, d1 } = createMemoryDb();

  // 1) 同 last_seen_at 跨页稳定排序（ci.id DESC tie-breaker）与 sort=vote 校验
  sqlite.prepare(`INSERT INTO collections (id, title, owner_token, first_seen_at, last_seen_at, updated_time) VALUES ('col-tie', 'Tie Col', 'me', ?, ?, ?)`).run(NOW_ISO, NOW_ISO, NOW_ISO);
  const insItem = sqlite.prepare(`
    INSERT INTO collection_items (collection_id, content_pk, source_type, source_id, title, author_name, source_url, first_seen_at, last_seen_at, is_removed, removed_at)
    VALUES (?, ?, 'answer', ?, ?, 'Author', ?, ?, ?, ?, NULL)
  `);
  const insContent = sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, excerpt, content_md, content_hash, voteup_count, comment_count, favorite_count, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', ?, ?, ?, 'Author', 'ex', 'md', ?, ?, 0, 0, 0, ?, ?)
  `);
  const votes = [10, 500, 50, 300, 50];
  for (let i = 1; i <= 5; i++) {
    const sid = `tie-${i}`;
    insContent.run(`answer:${sid}`, sid, `T${i}`, `https://www.zhihu.com/question/1/answer/${sid}`, `h-${sid}`, votes[i - 1], NOW_ISO, NOW_ISO);
    insItem.run("col-tie", `answer:${sid}`, sid, `T${i}`, `https://www.zhihu.com/question/1/answer/${sid}`, NOW_ISO, NOW_ISO, 0);
  }
  const p1 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col-tie", { page: 1, limit: 2 }));
  const p2 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col-tie", { page: 2, limit: 2 }));
  const p3 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col-tie", { page: 3, limit: 2 }));
  assert.equal(p1.total, 5);
  assert.equal(p1.activeCount, 5);
  assert.equal(p1.removedCount, 0);
  assert.equal(p1.hasMore, true);
  assert.equal(p2.hasMore, true);
  assert.equal(p3.hasMore, false);
  const allTieIds = [...p1.items, ...p2.items, ...p3.items].map(i => i.id);
  assert.equal(new Set(allTieIds).size, 5, "同时间戳跨页绝不可出现重复或遗漏");
  for (let i = 1; i < allTieIds.length; i++) {
    assert.ok(allTieIds[i - 1] > allTieIds[i], "同时间戳必须按 ci.id DESC 稳定排序");
  }
  const voteSorted = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col-tie", { page: 1, limit: 5, sort: "vote" }));
  assert.deepEqual(
    voteSorted.items.map(i => i.voteup_count),
    [500, 300, 50, 50, 10],
    "sort=vote 必须按 voteup_count DESC 排序"
  );
  assert.ok(voteSorted.items[2].id > voteSorted.items[3].id, "同赞同数同时间戳仍按 ci.id DESC 稳定排序");

  // 2) >1000 条大收藏夹（1005 有效 + 3 已移除 = 1008）分页与聚合计数校验
  sqlite.prepare(`INSERT INTO collections (id, title, owner_token, first_seen_at, last_seen_at, updated_time) VALUES ('col-big', 'Big Col', 'me', ?, ?, ?)`).run(NOW_ISO, NOW_ISO, NOW_ISO);
  sqlite.exec("BEGIN");
  for (let i = 1; i <= 1005; i++) {
    insItem.run("col-big", `answer:big-${i}`, `big-${i}`, `Big ${i}`, `https://www.zhihu.com/question/2/answer/big-${i}`, NOW_ISO, NOW_ISO, 0);
  }
  for (let i = 1; i <= 3; i++) {
    insItem.run("col-big", `answer:rem-${i}`, `rem-${i}`, `Rem ${i}`, `https://www.zhihu.com/question/2/answer/rem-${i}`, NOW_ISO, NOW_ISO, 1);
  }
  sqlite.exec("COMMIT");

  const bigP1 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col-big", { page: 1, limit: 1000 }));
  assert.equal(bigP1.items.length, 1000);
  assert.equal(bigP1.total, 1008);
  assert.equal(bigP1.activeCount, 1005);
  assert.equal(bigP1.removedCount, 3);
  assert.equal(bigP1.page, 1);
  assert.equal(bigP1.limit, 1000);
  assert.equal(bigP1.hasMore, true);

  const bigP2 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col-big", { page: 2, limit: 1000 }));
  assert.equal(bigP2.items.length, 8);
  assert.equal(bigP2.total, 1008);
  assert.equal(bigP2.activeCount, 1005);
  assert.equal(bigP2.removedCount, 3);
  assert.equal(bigP2.page, 2);
  assert.equal(bigP2.hasMore, false);
  const bigIds = new Set([...bigP1.items, ...bigP2.items].map(i => i.id));
  assert.equal(bigIds.size, 1008, ">1000 条收藏夹跨两页必须覆盖全部 1008 条且零重复");
  assert.equal(bigP2.items.filter(i => i.is_removed === 1).length, 3, "已移除条目应沉底排在末页");
});

test("[AUDIT-R2-PR11-3][P2] saveExternalTargetsRaw 预检与 D1 提交后窄窗口 R2 对账绝不重复新建目标", async () => {
  const auth = workerModules.auth;
  const authHeaders = { authorization: "Bearer test-secret" };
  const makeTargetBody = (name) => ({
    name,
    provider: "turso",
    endpointUrl: "https://my-db-org.turso.io",
    authToken: "tok-secret-1",
    storageRole: "offload",
    syncScopes: ["contents", "comments"]
  });
  const initTarget = {
    id: "ext-init",
    name: "Init",
    provider: "turso",
    enabled: true,
    syncScopes: ["contents", "comments"],
    storageRole: "offload",
    overflowThresholdRows: 200000,
    endpointUrl: "https://init-db.turso.io",
    authToken: "tok-init",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };

  const createHeadEtagBucket = () => {
    let seq = 0;
    const objects = new Map();
    const puts = [];
    let headCount = 0;
    let beforeHead = null;
    let beforePut = null;
    const bucket = {
      objects,
      puts,
      setBeforeHead(fn) { beforeHead = fn; },
      setBeforePut(fn) { beforePut = fn; },
      seed(key, body, updatedAt = "2026-01-01T00:00:00.000Z") {
        const etag = `etag-${++seq}`;
        objects.set(key, { body: String(body), etag, customMetadata: { updatedAt } });
        return etag;
      },
      async head(key) {
        headCount++;
        if (beforeHead) await beforeHead({ bucket, key, count: headCount });
        const cur = objects.get(key);
        if (!cur) return null;
        return { etag: cur.etag, httpEtag: `"${cur.etag}"`, customMetadata: cur.customMetadata };
      },
      async get(key) {
        const cur = objects.get(key);
        if (!cur) return null;
        return {
          etag: cur.etag,
          httpEtag: `"${cur.etag}"`,
          customMetadata: cur.customMetadata,
          text: async () => cur.body
        };
      },
      async put(key, body, opts = {}) {
        const count = puts.length + 1;
        if (beforePut) await beforePut({ bucket, key, body, opts, count });
        puts.push({ key, opts });
        const cur = objects.get(key);
        const onlyIf = opts?.onlyIf;
        if (onlyIf) {
          if ("etagMatches" in onlyIf && (!cur || cur.etag !== onlyIf.etagMatches)) return null;
          if ("etagDoesNotMatch" in onlyIf && cur) return null;
        }
        const etag = `etag-${++seq}`;
        objects.set(key, { body: String(body), etag, customMetadata: opts.customMetadata || {} });
        return { etag, httpEtag: `"${etag}"` };
      },
      async delete(key) { objects.delete(key); }
    };
    return bucket;
  };

  // 1) 写 D1 前 bucket.head 预检命中 R2 ETag 变化 -> 在写 D1 前即抛冲突并由外层重读合并重试，绝不重复新建
  {
    auth.invalidateExternalTargetsCache();
    const { d1, sqlite } = createMemoryDb();
    const bucket = createHeadEtagBucket();
    sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");

    const concurrentTarget = { ...initTarget, id: "ext-concurrent-head", name: "Concurrent", updatedAt: "2026-01-02T00:00:00.000Z" };
    let d1WriteAttempts = 0;
    const countingD1 = {
      prepare(sql) {
        const stmt = d1.prepare(sql);
        if (/UPDATE app_settings|INSERT/i.test(sql)) {
          return {
            bind(...params) {
              const bound = stmt.bind(...params);
              return {
                first: () => bound.first(),
                all: () => bound.all(),
                execute: () => bound.execute(),
                run: async () => { d1WriteAttempts++; return bound.run(); }
              };
            }
          };
        }
        return stmt;
      },
      batch: stmts => d1.batch(stmts)
    };

    bucket.setBeforeHead(({ bucket: b, key, count }) => {
      if (count === 1) {
        const nextList = [initTarget, concurrentTarget];
        b.seed(key, JSON.stringify(nextList), "2026-01-02T00:00:00.000Z");
        sqlite.prepare(`UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ?`)
          .run(JSON.stringify(nextList), "2026-01-02T00:00:00.000Z", auth.EXTERNAL_TARGETS_KEY);
      }
    });

    const res = await runWithDb(countingD1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("New Target A")
      }, { API_SECRET: "test-secret", BUCKET: bucket })
    );
    assert.equal(res.status, 200);
    assert.equal(d1WriteAttempts, 1, "首轮 R2 head 预检失败必须在写 D1 之前拦截，整次流程仅写 D1 一次");
    const d1List = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(auth.EXTERNAL_TARGETS_KEY).value);
    const r2List = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.equal(d1List.length, 3);
    assert.equal(r2List.length, 3);
    assert.equal(d1List.filter(t => t.name === "New Target A").length, 1, "绝不重复新建目标");
  }

  // 2) D1 已提交后的窄窗口 R2 ETag 失配（远端 R2 时间戳 <= writeMs）：按最新 ETag 条件回写追平 D1，不重试、不重复新建
  {
    auth.invalidateExternalTargetsCache();
    const { d1, sqlite } = createMemoryDb();
    const bucket = createHeadEtagBucket();
    sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");

    let staleRaceEtag = "";
    bucket.setBeforePut(({ bucket: b, key, count }) => {
      if (count === 1) {
        staleRaceEtag = b.seed(key, JSON.stringify([initTarget]), "2025-01-01T00:00:00.000Z");
      }
    });

    const res = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("New Target B1")
      }, { API_SECRET: "test-secret", BUCKET: bucket })
    );
    assert.equal(res.status, 200);
    assert.equal(bucket.puts.length, 2, "首次 put 返回 null 后应执行一次条件回写追平");
    assert.deepEqual(bucket.puts[1].opts.onlyIf, { etagMatches: staleRaceEtag });
    const d1List = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(auth.EXTERNAL_TARGETS_KEY).value);
    const r2List = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.equal(d1List.length, 2);
    assert.equal(r2List.length, 2);
    assert.equal(d1List.filter(t => t.name === "New Target B1").length, 1);
    assert.equal(r2List.filter(t => t.name === "New Target B1").length, 1);
  }

  // 3) D1 已提交后的窄窗口 R2 ETag 失配（远端 R2 时间戳 > writeMs）：抛出冲突由外层在最新快照上幂等重放，保留双方变更且不重复新建
  {
    auth.invalidateExternalTargetsCache();
    const { d1, sqlite } = createMemoryDb();
    const bucket = createHeadEtagBucket();
    sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");

    const newerR2Target = { ...initTarget, id: "ext-newer-r2", name: "Newer R2", updatedAt: "2101-12-31T00:00:00.000Z" };
    bucket.setBeforePut(({ bucket: b, key, count }) => {
      if (count === 1) {
        b.seed(key, JSON.stringify([initTarget, newerR2Target]), "2101-12-31T00:00:00.000Z");
      }
    });

    const res = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("New Target B2")
      }, { API_SECRET: "test-secret", BUCKET: bucket })
    );
    assert.equal(res.status, 200, "单次窄窗口遇更新 R2 快照应自动在最新快照上重放并合并成功");
    const d1List = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(auth.EXTERNAL_TARGETS_KEY).value);
    const r2List = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.equal(d1List.length, 3, "重放后 D1 必须同时包含初始目标、远端更新目标与本次新建目标");
    assert.equal(r2List.length, 3, "重放后 R2 必须同时包含初始目标、远端更新目标与本次新建目标");
    assert.equal(d1List.filter(t => t.name === "New Target B2").length, 1, "幂等重放绝不可重复新建");
    assert.equal(r2List.filter(t => t.name === "New Target B2").length, 1);
    assert.ok(d1List.some(t => t.id === "ext-newer-r2"), "远端更新目标不得丢失");
    assert.ok(r2List.some(t => t.id === "ext-newer-r2"), "远端更新目标必须保留");
  }

  // 4) 持续窄窗口 R2 更新耗尽重试：明确返回 409 conflict，绝不假报 200 ok:true
  {
    auth.invalidateExternalTargetsCache();
    const { d1, sqlite } = createMemoryDb();
    const bucket = createHeadEtagBucket();
    sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");

    let bumpYear = 2102;
    bucket.setBeforePut(({ bucket: b, key }) => {
      const yr = ++bumpYear;
      const newer = { ...initTarget, id: `ext-newer-${yr}`, name: `Newer ${yr}`, updatedAt: `${yr}-12-31T00:00:00.000Z` };
      b.seed(key, JSON.stringify([initTarget, newer]), `${yr}-12-31T00:00:00.000Z`);
    });

    const res = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("Always Conflict")
      }, { API_SECRET: "test-secret", BUCKET: bucket })
    );
    assert.equal(res.status, 409, "持续遇更新 R2 快照耗尽重试必须明确返回 409 而非假成功");
    assert.equal(res.body.conflict, true);
  }

  // 5) 冲突重放期间 R2 GET 瞬时失败 -> 必须拒绝盲写 D1/R2 并等待重新读取成功后再合并双方变更
  {
    auth.invalidateExternalTargetsCache();
    const { d1, sqlite } = createMemoryDb();
    const bucket = createHeadEtagBucket();
    sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");

    const degradedR2Target = { ...initTarget, id: "ext-degraded-b", name: "Degraded B", updatedAt: "2108-12-31T00:00:00.000Z" };
    bucket.setBeforePut(({ bucket: b, key, count }) => {
      if (count === 1) {
        b.seed(key, JSON.stringify([initTarget, degradedR2Target]), "2108-12-31T00:00:00.000Z");
      }
    });
    const origGet = bucket.get.bind(bucket);
    let getCalls = 0;
    bucket.get = async (key) => {
      getCalls++;
      // getCalls===1: 首轮读；getCalls===2: 首轮对账读（发现 2096 较新抛冲突）；getCalls===3: 重放第 1 次读模拟瞬时故障
      if (getCalls === 3) throw new Error("R2 transient get outage");
      return origGet(key);
    };

    const res = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets", {
        headers: authHeaders,
        body: makeTargetBody("Replay After Transient Get")
      }, { API_SECRET: "test-secret", BUCKET: bucket })
    );
    assert.equal(res.status, 200, "R2 GET 瞬时故障恢复后应基于最新 R2 快照重放合并成功");
    assert.ok(getCalls >= 4, `应触发瞬时 R2 GET 失败并重试重读，实际 getCalls=${getCalls}`);
    const d1List = JSON.parse(sqlite.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(auth.EXTERNAL_TARGETS_KEY).value);
    const r2List = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.ok(d1List.some(t => t.id === "ext-degraded-b"), "重放期间不得丢弃 R2 中的并发目标 B");
    assert.ok(r2List.some(t => t.id === "ext-degraded-b"), "R2 中的并发目标 B 必须完整保留");
    assert.equal(r2List.filter(t => t.name === "Replay After Transient Get").length, 1);
  }

  // 6) 冲突重放期间 R2 GET 持续失败 -> 明确抛出存储错误，绝不跳过 onlyIf 盲写覆盖 R2
  {
    auth.invalidateExternalTargetsCache();
    const { d1, sqlite } = createMemoryDb();
    const bucket = createHeadEtagBucket();
    sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .run(auth.EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");
    bucket.seed(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([initTarget]), "2026-01-01T00:00:00.000Z");

    const degradedR2Target = { ...initTarget, id: "ext-degraded-keep", name: "Degraded Keep", updatedAt: "2109-12-31T00:00:00.000Z" };
    bucket.setBeforePut(({ bucket: b, key, count }) => {
      if (count === 1) {
        b.seed(key, JSON.stringify([initTarget, degradedR2Target]), "2109-12-31T00:00:00.000Z");
      }
    });
    const origGet = bucket.get.bind(bucket);
    let getCalls = 0;
    bucket.get = async (key) => {
      getCalls++;
      if (getCalls >= 3) throw new Error("R2 persistent get outage");
      return origGet(key);
    };

    await assert.rejects(
      () => runWithDb(d1, () =>
        auth.authRoutes.__call("POST", "/external-targets", {
          headers: authHeaders,
          body: makeTargetBody("Must Not Blind Overwrite")
        }, { API_SECRET: "test-secret", BUCKET: bucket })
      ),
      /R2 persistent get outage/
    );
    assert.ok(getCalls >= 4, `应实际进入重放并遭遇持续 R2 GET 失败，实际 getCalls=${getCalls}`);
    assert.equal(bucket.puts.length, 1, "R2 GET 持续失败时绝不可发起无条件盲写 put");
    const r2List = JSON.parse(bucket.objects.get(auth.R2_EXTERNAL_TARGETS_KEY).body);
    assert.ok(r2List.some(t => t.id === "ext-degraded-keep"), "R2 中的并发目标必须完好无损");
  }
});

test("[AUDIT-R2-PR11-4][P2] listFollowingFeed 过滤 D1 滞留已取关用户，且降级路径普通分页突破 1500 截断", async () => {
  const followingMod = await loadTs(path.join(workerSrc, "services", "following.ts"));
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();

  // D1 同时有 tok-active 与 tok-stale 且均滞留为 is_unfollowed = 0
  const insUser = sqlite.prepare(`
    INSERT INTO followed_users (url_token, user_id, name, answer_count, articles_count, follower_count, sync_mode, is_unfollowed, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, 5, 0, 10, 'default', 0, ?, ?)
  `);
  insUser.run("tok-active", "tok-active", "活跃作者", NOW_ISO, NOW_ISO);
  insUser.run("tok-stale", "tok-stale", "已取关滞留作者", NOW_ISO, NOW_ISO);

  // R2 权威态：tok-stale 已取关（is_unfollowed = 1）
  const r2Map = {
    "tok-active": { url_token: "tok-active", name: "活跃作者", sync_mode: "default", is_unfollowed: 0, answer_count: 5, articles_count: 0, follower_count: 10, first_seen_at: NOW_ISO, last_seen_at: NOW_ISO },
    "tok-stale": { url_token: "tok-stale", name: "已取关滞留作者", sync_mode: "default", is_unfollowed: 1, answer_count: 5, articles_count: 0, follower_count: 10, first_seen_at: NOW_ISO, last_seen_at: NOW_ISO }
  };
  await bucket.put("meta/followed_users.json", JSON.stringify(r2Map));

  const insContent = sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, author_url_token, excerpt, content_md, content_hash, voteup_count, comment_count, favorite_count, is_deleted, first_seen_at, last_seen_at, updated_time)
    VALUES (?, 'answer', ?, ?, ?, ?, ?, '摘要', '正文', ?, 10, 1, 1, ?, ?, ?, ?)
  `);
  insContent.run("answer:active-1", "active-1", "活跃内容", "https://www.zhihu.com/question/1/answer/active-1", "活跃作者", "tok-active", "ha-1", 0, NOW_ISO, NOW_ISO, "2026-05-01T00:00:00.000Z");
  insContent.run("answer:stale-1", "stale-1", "已取关高危内容", "https://www.zhihu.com/question/1/answer/stale-1", "已取关滞留作者", "tok-stale", "hs-1", 1, NOW_ISO, NOW_ISO, "2026-05-02T00:00:00.000Z");

  // 1) 快路径（含 <=40 个 staleD1Tokens）：普通 feed 与 onlyRisk 均不得返回已取关滞留作者内容
  const fastNormal = await runWithDb(d1, () => followingMod.listFollowingFeed(bucket, { page: 1 }));
  assert.equal(fastNormal.total, 1);
  assert.deepEqual(fastNormal.data.map(r => r.pk), ["answer:active-1"]);

  const fastRisk = await runWithDb(d1, () => followingMod.listFollowingFeed(bucket, { page: 1, onlyRisk: true }));
  assert.equal(fastRisk.data.some(r => r.author_url_token === "tok-stale"), false, "快路径 onlyRisk 绝不可返回已取关滞留用户");

  // 2) 降级路径（增加仅存于 R2 的 tok-r2only，并插入 1510 条内容突破原 1500 截断）
  r2Map["tok-r2only"] = { url_token: "tok-r2only", name: "R2独有作者", sync_mode: "default", is_unfollowed: 0, answer_count: 1510, articles_count: 0, follower_count: 10, first_seen_at: NOW_ISO, last_seen_at: NOW_ISO };
  await bucket.put("meta/followed_users.json", JSON.stringify(r2Map));

  sqlite.exec("BEGIN");
  for (let i = 1; i <= 1510; i++) {
    const id = `r2-${String(i).padStart(4, "0")}`;
    insContent.run(`answer:${id}`, id, `R2内容 ${i}`, `https://www.zhihu.com/question/2/answer/${id}`, "R2独有作者", "tok-r2only", `hr-${i}`, 0, NOW_ISO, NOW_ISO, "2026-04-01T00:00:00.000Z");
  }
  sqlite.exec("COMMIT");

  const fallbackP1 = await runWithDb(d1, () => followingMod.listFollowingFeed(bucket, { page: 1 }));
  assert.equal(fallbackP1.total, 1511, "降级路径普通分页 total 必须为真实 SQL 总数（1511），不得受 1500 截断且不含已取关用户");
  assert.equal(fallbackP1.data.length, 30);
  assert.equal(fallbackP1.data.some(r => r.author_url_token === "tok-stale"), false);

  // 第 51 页（offset = 1500）必须返回最后 11 条，证明超过 1500 条后页完全可达
  const fallbackP51 = await runWithDb(d1, () => followingMod.listFollowingFeed(bucket, { page: 51 }));
  assert.equal(fallbackP51.total, 1511);
  assert.equal(fallbackP51.data.length, 11, "超过 1500 条后的第 51 页必须可达");
  assert.equal(fallbackP51.data.some(r => r.author_url_token === "tok-stale"), false);

  // 降级路径 onlyRisk 同样不得泄露 D1 滞留已取关用户
  const fallbackRisk = await runWithDb(d1, () => followingMod.listFollowingFeed(bucket, { page: 1, onlyRisk: true }));
  assert.equal(fallbackRisk.data.some(r => r.author_url_token === "tok-stale"), false, "降级路径 onlyRisk 绝不可返回已取关滞留用户");
});

test("[AUDIT-R2-PR11-5][Major] 弱载荷软删恢复不转发覆写外部镜像完整正文，完整正文变更正常转发", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = {
    DB: d1,
    BUCKET: bucket,
    API_SECRET: "mirror-sec"
  };

  // 通过 workerApp 配置一条 Turso mirror 目标
  const saveTargetRes = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/auth/external-targets", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer mirror-sec"
      },
      body: JSON.stringify({
        name: "Mirror Turso",
        provider: "turso",
        endpointUrl: "https://mirror-test.turso.io",
        authToken: "turso-tok-1",
        storageRole: "mirror",
        syncScopes: ["contents"]
      })
    }),
    env
  );
  assert.equal(saveTargetRes.status, 200);

  const origFetch = globalThis.fetch;
  const forwardedPayloads = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://mirror-test.turso.io/v2/pipeline")) {
      const parsedBody = JSON.parse(String(init?.body || "{}"));
      const execCount = Array.isArray(parsedBody.requests)
        ? parsedBody.requests.filter(r => r?.type === "execute").length
        : 0;
      forwardedPayloads.push(parsedBody);
      return new Response(
        JSON.stringify({ results: Array.from({ length: execCount }, () => ({ type: "ok" })) }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return origFetch(url, init);
  };

  const pendingWaitUntil = [];
  const ctx = { waitUntil: p => pendingWaitUntil.push(p) };
  const flushWaitUntil = async () => {
    while (pendingWaitUntil.length > 0) {
      await Promise.allSettled(pendingWaitUntil.splice(0));
    }
  };

  try {
    // 1) 完整正文首次入库：应触发镜像转发
    const fullRes = await workerApp.fetch(
      new Request("https://zhihu-backup.pages.dev/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer mirror-sec" },
        body: JSON.stringify({
          sourceType: "answer",
          sourceId: "weak-mirror-1",
          title: "镜像测试标题",
          sourceUrl: "https://www.zhihu.com/question/100/answer/weak-mirror-1",
          author: { name: "作者A" },
          contentHtml: "<p>这是完整正文</p>",
          contentMd: "这是完整正文",
          excerpt: "这是完整正文",
          voteupCount: 10,
          commentCount: 2
        })
      }),
      env,
      ctx
    );
    assert.equal(fullRes.status, 200);
    await flushWaitUntil();
    assert.equal(forwardedPayloads.length, 1, "首次完整正文入库必须转发到外部镜像");

    // 2) 软删后收到空正文弱载荷（触发 result.changed=true 复活）：绝不可转发空正文覆写镜像
    sqlite.prepare(`UPDATE contents SET is_deleted = 1, deleted_at = ? WHERE pk = 'answer:weak-mirror-1'`).run(NOW_ISO);
    const weakReviveRes = await workerApp.fetch(
      new Request("https://zhihu-backup.pages.dev/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer mirror-sec" },
        body: JSON.stringify({
          sourceType: "answer",
          sourceId: "weak-mirror-1",
          title: "镜像测试标题",
          sourceUrl: "https://www.zhihu.com/question/100/answer/weak-mirror-1",
          author: { name: "作者A" },
          contentHtml: "",
          contentMd: "",
          excerpt: "这是完整正文",
          voteupCount: 10,
          commentCount: 2
        })
      }),
      env,
      ctx
    );
    assert.equal(weakReviveRes.status, 200);
    const weakBody = await weakReviveRes.json();
    assert.equal(weakBody.changed, true, "软删恢复应置 changed=true");
    await flushWaitUntil();
    assert.equal(forwardedPayloads.length, 1, "空正文弱载荷恢复绝不可转发覆盖外部镜像完整正文");

    // 3) 完整正文更新：应正常转发到外部镜像
    const updateFullRes = await workerApp.fetch(
      new Request("https://zhihu-backup.pages.dev/ingest/content", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer mirror-sec" },
        body: JSON.stringify({
          sourceType: "answer",
          sourceId: "weak-mirror-1",
          title: "镜像测试标题",
          sourceUrl: "https://www.zhihu.com/question/100/answer/weak-mirror-1",
          author: { name: "作者A" },
          contentHtml: "<p>这是更新后的完整正文</p>",
          contentMd: "这是更新后的完整正文",
          excerpt: "这是更新后的完整正文",
          voteupCount: 12,
          commentCount: 3
        })
      }),
      env,
      ctx
    );
    assert.equal(updateFullRes.status, 200);
    await flushWaitUntil();
    assert.equal(forwardedPayloads.length, 2, "完整正文变更必须正常转发到外部镜像");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("[AUDIT-R2-PR11-6][Major] following.ts R2 改名而 D1 滞留旧名时命中新名内容，且 EXPLAIN 不扫 followed_users", async () => {
  const followingMod = await loadTs(path.join(workerSrc, "services", "following.ts"));
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();

  // D1 滞留旧昵称，R2 已更新为新昵称
  sqlite.prepare(`
    INSERT INTO followed_users (url_token, user_id, name, answer_count, articles_count, follower_count, sync_mode, is_unfollowed, first_seen_at, last_seen_at)
    VALUES ('tok-rename', 'tok-rename', '旧名字', 5, 0, 10, 'default', 0, ?, ?)
  `).run(NOW_ISO, NOW_ISO);

  const r2Map = {
    "tok-rename": {
      url_token: "tok-rename",
      name: "新名字",
      sync_mode: "default",
      is_unfollowed: 0,
      answer_count: 5,
      articles_count: 0,
      follower_count: 10,
      first_seen_at: NOW_ISO,
      last_seen_at: NOW_ISO
    }
  };
  await bucket.put("meta/followed_users.json", JSON.stringify(r2Map));

  // 插入无 author_url_token、仅凭新名字匹配的内容
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, author_url_token, excerpt, content_md, content_hash, voteup_count, comment_count, favorite_count, is_deleted, first_seen_at, last_seen_at, updated_time)
    VALUES ('answer:rename-1', 'answer', 'rename-1', '改名后内容', 'https://www.zhihu.com/question/9/answer/rename-1', '新名字', '', '摘要', '正文', 'hr-ren-1', 10, 1, 0, 0, ?, ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO);

  const recordedContentsQueries = [];
  const recordingD1 = {
    prepare(sql) {
      const stmt = d1.prepare(sql);
      if (/FROM\s+contents\b/i.test(sql)) {
        return {
          bind(...params) {
            const bound = stmt.bind(...params);
            return {
              first: () => { recordedContentsQueries.push({ sql, params }); return bound.first(); },
              all: () => { recordedContentsQueries.push({ sql, params }); return bound.all(); },
              execute: () => { recordedContentsQueries.push({ sql, params }); return bound.execute(); },
              run: () => bound.run()
            };
          }
        };
      }
      return stmt;
    },
    batch: stmts => d1.batch(stmts)
  };

  const feed = await runWithDb(recordingD1, () => followingMod.listFollowingFeed(bucket, { page: 1 }));
  assert.equal(feed.total, 1, "listFollowingFeed 必须按合并后的 R2 新名命中无 author_url_token 内容");
  assert.equal(feed.data[0].pk, "answer:rename-1");

  const usersRes1 = await runWithDb(recordingD1, () => followingMod.listFollowedUsers(bucket));
  assert.equal(usersRes1.users[0].backed_up_count, 1, "listFollowedUsers 必须按新名统计已备份数");

  // 再次在 R2 改名（不手动清缓存）：验证缓存键包含 (url_token, name) 稳定指纹，自动失效重算
  r2Map["tok-rename"].name = "再改新名";
  await bucket.put("meta/followed_users.json", JSON.stringify(r2Map));
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, author_url_token, excerpt, content_md, content_hash, voteup_count, comment_count, favorite_count, is_deleted, first_seen_at, last_seen_at, updated_time)
    VALUES ('answer:rename-2', 'answer', 'rename-2', '再改名内容', 'https://www.zhihu.com/question/9/answer/rename-2', '再改新名', '', '摘要', '正文', 'hr-ren-2', 10, 1, 0, 0, ?, ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO);

  const usersRes2 = await runWithDb(recordingD1, () => followingMod.listFollowedUsers(bucket));
  assert.equal(usersRes2.users[0].backed_up_count, 1, "跨 isolate 改名后缓存指纹变化，必须命中最新统计");

  // 对生产代码实际发出的全部 contents SQL 执行 EXPLAIN QUERY PLAN，验证均不扫描 followed_users 表
  assert.ok(recordedContentsQueries.length >= 3, `应捕获到至少 3 条生产 contents 查询，实际 ${recordedContentsQueries.length}`);
  for (const q of recordedContentsQueries) {
    const planRows = sqlite.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params);
    const planText = planRows.map(r => r.detail || "").join(" | ");
    assert.equal(/followed_users/i.test(planText), false, `生产查询执行计划不得扫描 followed_users 表: ${planText}`);
  }
});

test("[AUDIT-R2-PR11-7][Minor] /external-targets/test Turso 与 D1 200 响应体超时中止必须返回 ok:false 且 lastTestOk:false", async () => {
  const auth = workerModules.auth;
  const { d1 } = createMemoryDb();
  const bucket = makeE2eR2();
  const env = { API_SECRET: "test-sec", BUCKET: bucket };
  const authHeaders = { authorization: "Bearer test-sec" };

  auth.invalidateExternalTargetsCache();
  const tursoSave = await runWithDb(d1, () =>
    auth.authRoutes.__call("POST", "/external-targets", {
      url: "https://zhihu-backup.pages.dev/api/auth/external-targets",
      headers: authHeaders,
      body: {
        name: "Slow Turso",
        provider: "turso",
        endpointUrl: "https://slow-turso.turso.io",
        authToken: "tok-slow-turso"
      }
    }, env)
  );
  assert.equal(tursoSave.status, 200);
  const tursoId = tursoSave.body.target.id;

  const d1Save = await runWithDb(d1, () =>
    auth.authRoutes.__call("POST", "/external-targets", {
      url: "https://zhihu-backup.pages.dev/api/auth/external-targets",
      headers: authHeaders,
      body: {
        name: "Slow D1",
        provider: "cloudflare_d1",
        endpointUrl: "https://api.cloudflare.com",
        databaseId: "abcdef1234567890/12345678-1234-1234-1234-1234567890ab",
        authToken: "tok-slow-d1"
      }
    }, env)
  );
  assert.equal(d1Save.status, 200);
  const d1Id = d1Save.body.target.id;

  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  // 将 8000ms 超时定时器缩短为 25ms，真实触发 AbortController + readRemoteResponseBody 中止路径
  globalThis.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 8000 ? 25 : ms, ...args);
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    body: { cancel: async () => {} },
    json: () => new Promise(() => {})
  });

  try {
    const tursoTest = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers: authHeaders,
        body: { id: tursoId, provider: "turso", endpointUrl: "https://slow-turso.turso.io" }
      }, env)
    );
    assert.equal(tursoTest.status, 200);
    assert.equal(tursoTest.body.ok, false, "Turso 200 响应体超时必须返回 ok:false");
    assert.match(tursoTest.body.message, /超时/);
    assert.equal(tursoTest.body.target?.lastTestOk, false, "Turso 超时必须写回 lastTestOk:false");

    const d1Test = await runWithDb(d1, () =>
      auth.authRoutes.__call("POST", "/external-targets/test", {
        url: "https://zhihu-backup.pages.dev/api/auth/external-targets/test",
        headers: authHeaders,
        body: {
          id: d1Id,
          provider: "cloudflare_d1",
          endpointUrl: "https://api.cloudflare.com",
          databaseId: "abcdef1234567890/12345678-1234-1234-1234-1234567890ab"
        }
      }, env)
    );
    assert.equal(d1Test.status, 200);
    assert.equal(d1Test.body.ok, false, "Cloudflare D1 200 响应体超时必须返回 ok:false");
    assert.match(d1Test.body.message, /超时/);
    assert.equal(d1Test.body.target?.lastTestOk, false, "Cloudflare D1 超时必须写回 lastTestOk:false");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSetTimeout;
  }
});

// ---------- 第三轮架构与安全审计 8 项必补回归测试 ----------

test("[AUDIT-R3-1][P0-1] 切外部 offload 迁移期提交部分回复根，合并主 D1/R2 历史并标记已删", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { d1, sqlite } = createMemoryDb();
  // 外部扩容库必须是生产形态：空库 + ensureRemoteCommentSchema 自建表（无 contents 外键），
  // 不能套主 D1 的迁移（那会带上 comments → contents 的外键，offload 写入必然 FOREIGN KEY 失败）
  const remoteSqlite = new Database(":memory:");
  const pk = "answer:audit-r3-migrate";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r3-migrate', 'T', 'https://zhihu.com/m1', 'A', '<p>x</p>', 'x', 'x', 'h-m1', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const bucket = makeE2eR2();
  // 1) 先在主库同步根 R1 及其 3 条子评论 C1, C2, C3
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({
      contentPk: pk,
      partial: false,
      roots: [{
        id: "r3-m1",
        author: "RootUser",
        authorAvatar: "",
        content: "root",
        img: "",
        time: NOW_ISO,
        location: "北京",
        likes: 10,
        isAuthor: false,
        isTop: false,
        isFeatured: false,
        childCount: 3,
        isChildrenComplete: true,
        children: [
          { id: "c1", parentId: "r3-m1", author: "U1", content: "one", likes: 1 },
          { id: "c2", parentId: "r3-m1", author: "U2", content: "two", likes: 2 },
          { id: "c3", parentId: "r3-m1", author: "U3", content: "three", likes: 3 }
        ]
      }]
    }, { DB: d1, BUCKET: bucket })
  );

  // 2) 启用外部 offload，并提交 R1 仅含 [C1] 且 isChildrenComplete=true（原站已删 C2/C3）
  const target = makeTursoTarget("audit-r3-offload", "https://audit-r3-offload.example.com");
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target]));
  // 第 1 步的无外部库写入已经填过 auth 的外部目标缓存：必须显式失效，
  // 否则第 2 次写入仍按「无外部库」处理，整条 offload 迁移路径根本不会被执行（假绿）。
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  let remoteFetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith("https://audit-r3-offload.example.com")) {
      throw new Error(`unexpected fetch: ${url}`);
    }
    remoteFetchCount++;
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteSqlite.prepare(req.stmt.sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: pk,
        partial: false,
        roots: [{
          id: "r3-m1",
          author: "RootUser",
          authorAvatar: "",
          content: "root",
          img: "",
          time: NOW_ISO,
          location: "北京",
          likes: 10,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 1,
          isChildrenComplete: true,
          children: [
            { id: "c1", parentId: "r3-m1", author: "U1", content: "one-updated", likes: 2 }
          ]
        }]
      }, { DB: d1, BUCKET: bucket })
    );

    // 必须真的走了外部库：mock fetch 被调用过，且根评论与楼中楼索引确实写进了外部库
    assert.ok(remoteFetchCount > 0, "启用 offload 后第二次写入必须真实请求外部库（mock fetch 调用次数必须 > 0）");
    const remoteRootCount = remoteSqlite.prepare(
      `SELECT COUNT(*) AS n FROM comments WHERE content_pk = ? AND parent_comment_id IS NULL`
    ).get(pk).n;
    assert.equal(remoteRootCount, 1, "外部库必须写入根评论 r3-m1");
    const remoteThreadCount = remoteSqlite.prepare(
      `SELECT COUNT(*) AS n FROM comment_threads WHERE root_id = ?`
    ).get("r3-m1").n;
    assert.equal(remoteThreadCount, 1, "外部库必须写入 comment_threads 楼中楼索引");

    const children = await runWithDb(d1, () => commentsModule.getChildComments(bucket, "r3-m1", d1));
    assert.equal(children.length, 3, "必须完整迁移并保留全部 3 条历史子评论");
    const byId = new Map(children.map(c => [c.id, c]));
    assert.equal(byId.get("c1")?.isDeleted, undefined);
    assert.equal(byId.get("c2")?.isDeleted, true);
    assert.equal(byId.get("c3")?.isDeleted, true);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-R3-2][P0-2] listRootCommentsPage 主 D1 1050 条 + 外部置顶与新根，全量翻页均可达不截断", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  const { d1, sqlite } = createMemoryDb();
  const { sqlite: remoteSqlite } = createMemoryDb();
  const pk = "answer:audit-r3-1050-overflow";

  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r3-1050-overflow', 'T', 'https://zhihu.com/m2', 'A', '<p>x</p>', 'x', 'x', 'h-m2', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const insMain = sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, NULL, 'MainU', 'body', ?, 0, ?, ?, ?, 0, 0)
  `);
  sqlite.exec("BEGIN");
  for (let i = 1; i <= 1050; i++) {
    insMain.run(`m-${String(i).padStart(4, "0")}`, pk, 10 + i, `hm-${i}`, NOW_ISO, NOW_ISO);
  }
  sqlite.exec("COMMIT");

  remoteSqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r3-1050-overflow', 'T', 'https://zhihu.com/m2', 'A', '<p>x</p>', 'x', 'x', 'h-m2', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);
  const insRemote = remoteSqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, NULL, 'ExtU', 'ext', ?, ?, ?, ?, ?, 0, 0)
  `);
  insRemote.run("ext-top", pk, 1, 1, "htop", NOW_ISO, NOW_ISO);
  for (let i = 1; i <= 5; i++) {
    insRemote.run(`ext-new-${i}`, pk, i, 0, `hext-${i}`, NOW_ISO, NOW_ISO);
  }

  const target = {
    ...makeTursoTarget("audit-r3-over", "https://audit-r3-over.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 100
  };
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);
  const bucket = makeE2eR2();
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target]));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteSqlite.prepare(req.stmt.sql);
      const cols = statement.columns().map(col => ({ name: col.name }));
      const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
      results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    const seenIds = new Set();
    const allRows = [];
    let totalReturned = 0;
    let offset = 0;
    let firstPageIds = [];
    for (let guard = 0; guard < 200; guard++) {
      const page = await runWithDb(d1, () =>
        commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset }, bucket)
      );
      if (offset === 0) firstPageIds = page.data.map(r => r.id);
      for (const r of page.data) {
        seenIds.add(r.id);
        allRows.push(r);
        totalReturned++;
      }
      if (!page.hasMore) break;
      offset += 20;
    }
    assert.equal(firstPageIds[0], "ext-top", "首页首位必须是外部库置顶新根评论");
    assert.ok(seenIds.has("ext-top"));
    for (let i = 1; i <= 5; i++) {
      assert.ok(seenIds.has(`ext-new-${i}`), `翻页至末尾必须能到达 ext-new-${i}`);
    }

    // 主 D1 的 1050 条必须一条不漏，且跨源重复不得让总返回行数虚高
    assert.equal(totalReturned, 1056, "总返回行数必须正好 1056（无重复返回）");
    assert.equal(seenIds.size, 1056, "去重后必须正好 1056 个根评论");
    for (let i = 1; i <= 1050; i++) {
      assert.ok(seenIds.has(`m-${String(i).padStart(4, "0")}`), `主库 m-${String(i).padStart(4, "0")} 必须可达`);
    }
    // 跨页拼接后的整体顺序必须严格满足 compareRootComments（全局热度序，不因 offset 突破 1000 而错乱）
    for (let i = 1; i < allRows.length; i++) {
      const prev = allRows[i - 1];
      const cur = allRows[i];
      assert.ok(
        commentsModule.compareRootComments(prev, cur) < 0,
        `第 ${i - 1}→${i} 行顺序错误：${prev.id} 应排在 ${cur.id} 之前`
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

// ---------- 本轮 review 修复点的专项回归测试 ----------

/**
 * 构造一个「主 D1 + 多个可读外部库」的 listRootCommentsPage 测试台。
 * 每个外部库都是独立内存 SQLite，按 Turso v2 pipeline 协议真实执行 Worker 发来的 SQL。
 */
function makeMultiSourcePagingHarness(pk, remoteDbs) {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { d1, sqlite } = createMemoryDb();
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', ?, 'T', 'https://zhihu.com/mm', 'A', '<p>x</p>', 'x', 'x', 'h-mm', 0, ?, ?)
  `).run(pk, pk.split(":")[1], NOW_ISO, NOW_ISO);

  const targets = remoteDbs.map(({ id, endpointUrl }) => ({
    ...makeTursoTarget(id, endpointUrl),
    storageRole: "overflow",
    overflowThresholdRows: 100
  }));
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify(targets), NOW_ISO);
  const bucket = makeE2eR2();
  bucket.store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify(targets));

  const byEndpoint = new Map(remoteDbs.map(r => [r.endpointUrl, r.sqlite]));
  const failEndpoints = new Set();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const endpoint = String(url);
    const matched = remoteDbs.find(r => endpoint.startsWith(r.endpointUrl));
    if (!matched) throw new Error(`unexpected fetch: ${endpoint}`);
    if (failEndpoints.has(matched.endpointUrl)) throw new Error(`remote ${matched.endpointUrl} down`);
    const remoteSqlite = matched.sqlite;
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteSqlite.prepare(req.stmt.sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  return {
    d1,
    sqlite,
    bucket,
    targets,
    failEndpoints,
    restore() {
      globalThis.fetch = originalFetch;
      auth.invalidateExternalTargetsCache();
      auth.invalidateMainCommentCountCache();
      auth.resetRemoteSchemaCache();
    }
  };
}

function ensureRemoteRootTable(remoteSqlite) {
  remoteSqlite.exec(`
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, parent_comment_id TEXT,
      author_name TEXT, author_avatar TEXT, be_replied TEXT, content_md TEXT,
      img_url TEXT, time_text TEXT, location TEXT, likes INTEGER NOT NULL DEFAULT 0,
      is_author INTEGER NOT NULL DEFAULT 0, is_top INTEGER NOT NULL DEFAULT 0,
      is_featured INTEGER NOT NULL DEFAULT 0, comment_hash TEXT NOT NULL,
      first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT,
      child_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS comment_threads (
      root_id TEXT PRIMARY KEY, content_pk TEXT NOT NULL, r2_key TEXT NOT NULL,
      child_count INTEGER NOT NULL DEFAULT 0, is_complete INTEGER NOT NULL DEFAULT 0,
      thread_hash TEXT NOT NULL DEFAULT '', incoming_hash TEXT NOT NULL DEFAULT '',
      preview_json TEXT NOT NULL DEFAULT '[]', synced_at TEXT NOT NULL
    );
  `);
}

function insertRootRows(sqlite, pk, rows) {
  const ins = sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, NULL, 'U', 'body', ?, ?, ?, ?, ?, 0, 0)
  `);
  sqlite.exec("BEGIN");
  for (const row of rows) ins.run(row.id, pk, row.likes, row.isTop ?? 0, `h-${row.id}`, NOW_ISO, NOW_ISO);
  sqlite.exec("COMMIT");
}

test("[AUDIT-R3-NEW-1][P0] 多可读外库（主库 + 2 外库，1400 条排名交错且含跨库重复）翻页突破 offset=1000 全量可达、无漏无重", async () => {
  const pk = "answer:audit-r3-kway";
  const remoteA = new Database(":memory:");
  const remoteB = new Database(":memory:");
  ensureRemoteRootTable(remoteA);
  ensureRemoteRootTable(remoteB);

  // 三库 likes 按 10000-3i / 10001-3i / 10002-3i 交错，全局顺序必须严格按热度穿插
  const mainRows = [];
  for (let i = 1; i <= 700; i++) mainRows.push({ id: `m-${String(i).padStart(4, "0")}`, likes: 10000 - 3 * i });
  const aRows = [];
  for (let i = 1; i <= 400; i++) aRows.push({ id: `a-${String(i).padStart(4, "0")}`, likes: 10001 - 3 * i });
  const bRows = [];
  for (let i = 1; i <= 300; i++) bRows.push({ id: `b-${String(i).padStart(4, "0")}`, likes: 10002 - 3 * i });
  // 迁移期跨库重复：外库 A 带主库前 50 条副本，外库 B 带外库 A 前 30 条副本（排序键完全一致）
  for (let i = 1; i <= 50; i++) aRows.push({ id: `m-${String(i).padStart(4, "0")}`, likes: 10000 - 3 * i });
  for (let i = 1; i <= 30; i++) bRows.push({ id: `a-${String(i).padStart(4, "0")}`, likes: 10001 - 3 * i });

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "kway-a", endpointUrl: "https://kway-a.example.com", sqlite: remoteA },
    { id: "kway-b", endpointUrl: "https://kway-b.example.com", sqlite: remoteB }
  ]);
  insertRootRows(h.sqlite, pk, mainRows);
  insertRootRows(remoteA, pk, aRows);
  insertRootRows(remoteB, pk, bRows);

  try {
    const seen = new Set();
    const all = [];
    let total = 0;
    let offset = 0;
    let maxOffsetReached = 0;
    for (let guard = 0; guard < 400; guard++) {
      const page = await runWithDb(h.d1, () =>
        commentsModule.listRootCommentsPage(h.d1, pk, { limit: 20, offset }, h.bucket)
      );
      for (const r of page.data) {
        seen.add(r.id);
        all.push(r);
        total++;
      }
      if (!page.hasMore) break;
      offset += 20;
      maxOffsetReached = Math.max(maxOffsetReached, offset);
    }

    assert.ok(maxOffsetReached >= 1000, `必须真正翻过 offset=1000（实际最大 offset=${maxOffsetReached}）`);
    assert.equal(total, 1400, "总返回行数必须正好 1400（跨库重复不得重复返回）");
    assert.equal(seen.size, 1400, "去重后必须正好 1400 个唯一根评论");
    for (const row of mainRows) assert.ok(seen.has(row.id), `主库 ${row.id} 必须可达`);
    for (let i = 1; i <= 400; i++) assert.ok(seen.has(`a-${String(i).padStart(4, "0")}`), `外库 A a-${i} 必须可达`);
    for (let i = 1; i <= 300; i++) assert.ok(seen.has(`b-${String(i).padStart(4, "0")}`), `外库 B b-${i} 必须可达`);
    for (let i = 1; i < all.length; i++) {
      assert.ok(
        commentsModule.compareRootComments(all[i - 1], all[i]) < 0,
        `跨页全局顺序错误：${all[i - 1].id} 应排在 ${all[i].id} 之前`
      );
    }
  } finally {
    h.restore();
  }
});

test("[AUDIT-R3-NEW-2][P0] 迁移期外库前 25 条全与主库重复 + 后 5 条独有：不得提前 hasMore=false，独有根全可达", async () => {
  const pk = "answer:audit-r3-migdups";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);

  const mainRows = [];
  for (let i = 1; i <= 1050; i++) mainRows.push({ id: `m-${String(i).padStart(4, "0")}`, likes: 2001 - i });
  // 外库前 25 条全是主库副本（排序键一致），后 5 条是主库没有的独有根（点赞最低，排在最后）
  const remoteRows = [];
  for (let i = 1; i <= 25; i++) remoteRows.push({ id: `m-${String(i).padStart(4, "0")}`, likes: 2001 - i });
  for (let i = 1; i <= 5; i++) remoteRows.push({ id: `ext-only-${i}`, likes: 6 - i });

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "migdups-ext", endpointUrl: "https://migdups-ext.example.com", sqlite: remote }
  ]);
  insertRootRows(h.sqlite, pk, mainRows);
  insertRootRows(remote, pk, remoteRows);

  try {
    const seen = new Set();
    const all = [];
    let total = 0;
    let offset = 0;
    let lastHasMore = true;
    for (let guard = 0; guard < 400; guard++) {
      const page = await runWithDb(h.d1, () =>
        commentsModule.listRootCommentsPage(h.d1, pk, { limit: 20, offset }, h.bucket)
      );
      for (const r of page.data) {
        seen.add(r.id);
        all.push(r);
        total++;
      }
      lastHasMore = page.hasMore;
      if (!page.hasMore) break;
      offset += 20;
    }

    assert.equal(total, 1055, "总返回行数必须正好 1055（25 条重复副本不得重复返回）");
    assert.equal(seen.size, 1055, "去重后必须正好 1055 个唯一根评论");
    for (let i = 1; i <= 5; i++) {
      assert.ok(seen.has(`ext-only-${i}`), `外库独有根 ext-only-${i} 必须可达（重复副本不得吃掉 offset）`);
    }
    for (let i = 1; i <= 1050; i++) {
      assert.ok(seen.has(`m-${String(i).padStart(4, "0")}`), `主库 m-${i} 必须可达`);
    }
    assert.equal(lastHasMore, false, "全部 1055 条读完后 hasMore 才允许为 false");
    for (let i = 1; i < all.length; i++) {
      assert.ok(commentsModule.compareRootComments(all[i - 1], all[i]) < 0, "跨页全局顺序必须严格满足 compareRootComments");
    }
  } finally {
    h.restore();
  }
});

test("[AUDIT-R3-NEW-3][P1] 纯外库页远端故障时 hasMore 必须为 true（不得把临时故障报成到底）", async () => {
  const pk = "answer:audit-r3-remotefail";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "remotefail-ext", endpointUrl: "https://remotefail-ext.example.com", sqlite: remote }
  ]);
  // 主 D1 没有任何根评论：这一页完全依赖外部库
  h.failEndpoints.add("https://remotefail-ext.example.com");

  try {
    for (const offset of [0, 20, 1000, 5000]) {
      const page = await runWithDb(h.d1, () =>
        commentsModule.listRootCommentsPage(h.d1, pk, { limit: 20, offset }, h.bucket)
      );
      assert.equal(page.data.length, 0, `offset=${offset} 主库为空时不应返回任何行`);
      assert.equal(page.hasMore, true, `offset=${offset} 远端故障必须返回 hasMore=true，让调用方重试`);
    }
  } finally {
    h.restore();
  }
});

test("[AUDIT-R3-NEW-4][P1] 根评论同步省略 isAuthor/isTop/isFeatured 时主库与外库均保留原有 1 标记", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { d1, sqlite } = createMemoryDb();
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);
  const pk = "answer:audit-r3-badges";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r3-badges', 'T', 'https://zhihu.com/mb', 'A', '<p>x</p>', 'x', 'x', 'h-mb', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const bucket = makeE2eR2();
  const rootBase = {
    id: "badge-root",
    author: "BadgeUser",
    authorAvatar: "",
    content: "body v1",
    img: "",
    time: NOW_ISO,
    location: "北京",
    likes: 10,
    childCount: 0,
    isChildrenComplete: true,
    children: []
  };
  const withBadges = { ...rootBase, isAuthor: true, isTop: true, isFeatured: true };

  // 1) 主库：先带徽标写入，再分别走「hash 变化更新分支」与「hash 未变刷新分支」省略字段
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot({ contentPk: pk, partial: true, roots: [withBadges] }, { DB: d1, BUCKET: bucket })
  );
  assert.deepEqual(
    sqlite.prepare(`SELECT is_author, is_top, is_featured FROM comments WHERE id = 'badge-root'`).get(),
    { is_author: 1, is_top: 1, is_featured: 1 },
    "首次写入必须落 1"
  );

  // hash 变化（正文变更）→ 更新分支，入参省略徽标字段
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      { contentPk: pk, partial: true, roots: [{ ...rootBase, content: "body v2" }] },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.deepEqual(
    sqlite.prepare(`SELECT is_author, is_top, is_featured FROM comments WHERE id = 'badge-root'`).get(),
    { is_author: 1, is_top: 1, is_featured: 1 },
    "更新分支省略徽标字段时必须保留库内已有 1"
  );

  // hash 未变但 location 变化 → 轻量刷新分支，入参省略徽标字段
  await runWithDb(d1, () =>
    commentsModule.replaceCommentsByRoot(
      { contentPk: pk, partial: true, roots: [{ ...rootBase, content: "body v2", location: "上海" }] },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.deepEqual(
    sqlite.prepare(`SELECT is_author, is_top, is_featured FROM comments WHERE id = 'badge-root'`).get(),
    { is_author: 1, is_top: 1, is_featured: 1 },
    "刷新分支省略徽标字段时必须保留库内已有 1"
  );

  // 2) 外库：同样两条分支都必须保留 1
  const target = makeTursoTarget("badges-ext", "https://badges-ext.example.com");
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target]));
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith("https://badges-ext.example.com")) throw new Error(`unexpected fetch: ${url}`);
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remote.prepare(req.stmt.sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    const remoteBadgeRow = () =>
      remote.prepare(`SELECT is_author, is_top, is_featured FROM comments WHERE id = 'badge-root'`).get();

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({ contentPk: pk, partial: true, roots: [withBadges] }, { DB: d1, BUCKET: bucket })
    );
    assert.deepEqual(remoteBadgeRow(), { is_author: 1, is_top: 1, is_featured: 1 }, "外库首次写入必须落 1");

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        { contentPk: pk, partial: true, roots: [{ ...rootBase, content: "body v3" }] },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.deepEqual(remoteBadgeRow(), { is_author: 1, is_top: 1, is_featured: 1 }, "外库更新分支省略徽标字段必须保留 1");

    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot(
        { contentPk: pk, partial: true, roots: [{ ...rootBase, content: "body v3", location: "广州" }] },
        { DB: d1, BUCKET: bucket }
      )
    );
    assert.deepEqual(remoteBadgeRow(), { is_author: 1, is_top: 1, is_featured: 1 }, "外库刷新分支省略徽标字段必须保留 1");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-R3-NEW-5][P0] flushAiBudget 并发 ETag 冲突重试不得双倍扣减 R2 日用量", async () => {
  const { d1, sqlite } = createMemoryDb();
  const freshRecommend = await loadFreshRecommend("audit-r3-flush-cas");

  // 预算 150：前两次预留（各 60）刚好放得下，第三次起超预算 → 走 flushAiBudget(force=true)
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("ai_daily_neuron_budget", "150", NOW_ISO);

  const day = new Date().toISOString().slice(0, 10);
  const budgetKey = `meta/ai-budget/${day}.json`;
  let store = null;
  let etagSeq = 0;
  const putLog = [];

  const bucket = {
    async get(key) {
      if (key !== budgetKey) return null;
      if (!store) return null;
      return {
        text: async () => JSON.stringify({ day, used: store.used, budget: 150 }),
        httpEtag: store.etag,
        etag: store.etag
      };
    },
    async put(key, value, opts) {
      const onlyIf = opts?.onlyIf;
      const payload = JSON.parse(String(value));
      putLog.push({ used: payload.used, onlyIf });
      // R2 条件写语义：etagMatches 不符或 etagDoesNotMatch:"*" 但对象已存在 → 返回 null（前置条件失败）
      if (onlyIf?.etagMatches && onlyIf.etagMatches !== store?.etag) return null;
      if (onlyIf?.etagDoesNotMatch === "*" && store) return null;
      store = { used: payload.used, etag: `"e${++etagSeq}"` };
      return { httpEtag: store.etag };
    },
    async delete() {}
  };

  const env = { DB: d1, BUCKET: bucket };

  // 1) 顺序预留 2 次：pending=120，但未达落盘阈值，不会写 R2
  assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  assert.equal(store, null, "未达落盘阈值前不得写 R2");

  // 2) 并发两次超预算预留：两个 flushAiBudget(force=true) 同时进入，
  //    旧实现会在入口各自快照同一批 pending=120，CAS 冲突重试时把同一批再写一次 → R2 变成 240
  const [r1, r2] = await runWithDb(d1, () =>
    Promise.all([
      freshRecommend.reserveAiBudget(env, 60),
      freshRecommend.reserveAiBudget(env, 60)
    ])
  );
  assert.equal(r1, false, "超出每日预算必须返回 false");
  assert.equal(r2, false, "超出每日预算必须返回 false");
  assert.ok(store !== null, "强制落盘必须写入 R2");
  assert.equal(
    store.used,
    120,
    `R2 日用量必须正好是 120（两次预留各计一次），实际 ${store.used}（putLog=${JSON.stringify(putLog)}）`
  );
});

test("[AUDIT-R3-NEW-6][P1] assessContentWithWorkersAI 仅在真正发起模型/远端调用前消耗限流", async () => {
  const pk = "answer:audit-r3-ratelimit";
  const failKey = `meta/ai-fail/single-${pk.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;

  const seedContentRow = sqlite => {
    sqlite.prepare(`
      INSERT INTO contents (pk, source_type, source_id, title, question_title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, favorite_count, is_deleted, is_collapsed, is_labeled, first_seen_at, last_seen_at)
      VALUES (?, 'answer', 'audit-r3-ratelimit', 'T', 'Q', 'https://zhihu.com/rl', 'A', '<p>x</p>', 'x', 'x', 'h-rl', 10, 1, 1, 0, 0, 0, ?, ?)
    `).run(pk, NOW_ISO, NOW_ISO);
  };

  const makeCountingBucket = (extra = new Map()) => {
    const store = new Map(extra);
    const counters = { htmlGets: 0, gets: 0 };
    return {
      counters,
      store,
      async get(key) {
        counters.gets++;
        if (String(key).startsWith("html/")) counters.htmlGets++;
        if (!store.has(key)) return null;
        const val = store.get(key);
        return { text: async () => val, httpEtag: `"${key}"` };
      },
      async put(key, val) {
        store.set(key, String(val));
        return { httpEtag: `"${key}"` };
      },
      async delete(key) {
        store.delete(key);
      }
    };
  };

  // 1) 无 AI 绑定 + 未配置可用反代 → 规则兜底：既不消耗限流，也不读 R2 正文
  {
    const { d1, sqlite } = createMemoryDb();
    seedContentRow(sqlite);
    const freshRecommend = await loadFreshRecommend("audit-r3-rl-noai");
    const bucket = makeCountingBucket();
    let limitCalls = 0;
    const res = await runWithDb(d1, () =>
      freshRecommend.assessContentWithWorkersAI(
        { DB: d1, BUCKET: bucket },
        pk,
        { consumeRateLimit: () => { limitCalls++; return true; } }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.ai.model, "rule-fallback", "无 AI 且无可用反代必须走规则兜底");
    assert.equal(limitCalls, 0, "规则兜底路径不得消耗 AI 调用限流配额");
    assert.equal(bucket.counters.htmlGets, 0, "规则兜底路径不得读取 R2/外库正文");
  }

  // 2) Workers AI 处于失败冷却期 + 无可用反代 → 规则兜底：同样不消耗限流、不读正文
  {
    const { d1, sqlite } = createMemoryDb();
    seedContentRow(sqlite);
    const freshRecommend = await loadFreshRecommend("audit-r3-rl-cooldown");
    const bucket = makeCountingBucket([
      [failKey, JSON.stringify({ failedAt: new Date().toISOString(), models: ["@cf/x"] })]
    ]);
    let limitCalls = 0;
    let aiRuns = 0;
    const res = await runWithDb(d1, () =>
      freshRecommend.assessContentWithWorkersAI(
        {
          DB: d1,
          BUCKET: bucket,
          AI: { async run() { aiRuns++; return { response: "should-not-run" }; } }
        },
        pk,
        { consumeRateLimit: () => { limitCalls++; return true; } }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(res.ai.model, "rule-fallback", "冷却期且无可用反代必须走规则兜底");
    assert.equal(aiRuns, 0, "冷却期不得再调 Workers AI");
    assert.equal(limitCalls, 0, "冷却期规则兜底不得消耗限流配额");
    assert.equal(bucket.counters.htmlGets, 0, "冷却期规则兜底不得读取正文");
  }

  // 3) Workers AI 可用：限流在 reserveAiBudget / 读正文 / 调模型之前消耗，超限直接 429
  {
    const { d1, sqlite } = createMemoryDb();
    seedContentRow(sqlite);
    const freshRecommend = await loadFreshRecommend("audit-r3-rl-ai-429");
    const bucket = makeCountingBucket();
    let limitCalls = 0;
    let aiRuns = 0;
    const res = await runWithDb(d1, () =>
      freshRecommend.assessContentWithWorkersAI(
        {
          DB: d1,
          BUCKET: bucket,
          AI: { async run() { aiRuns++; return { response: "ai text" }; } }
        },
        pk,
        { consumeRateLimit: () => { limitCalls++; return false; } }
      )
    );
    assert.equal(res.ok, false);
    assert.equal(res.rateLimited, true, "有可用模型时超限必须返回 rateLimited");
    assert.equal(limitCalls, 1, "限流闭包必须且只能被调用一次");
    assert.equal(aiRuns, 0, "超限不得调用模型");
    assert.equal(bucket.counters.htmlGets, 0, "超限不得读取正文");
  }

  // 4) Workers AI 可用且限流放行：正常调用模型，限流只扣一次
  {
    const { d1, sqlite } = createMemoryDb();
    seedContentRow(sqlite);
    const freshRecommend = await loadFreshRecommend("audit-r3-rl-ai-ok");
    const bucket = makeCountingBucket();
    let limitCalls = 0;
    let aiRuns = 0;
    const res = await runWithDb(d1, () =>
      freshRecommend.assessContentWithWorkersAI(
        {
          DB: d1,
          BUCKET: bucket,
          AI: { async run() { aiRuns++; return { response: "ai text" }; } }
        },
        pk,
        { consumeRateLimit: () => { limitCalls++; return true; } }
      )
    );
    assert.equal(res.ok, true);
    assert.equal(aiRuns, 1, "放行后必须真正调用模型");
    assert.equal(limitCalls, 1, "同一请求限流最多扣一次（Workers AI 失败转反代也不得扣第二次）");
  }

  // 5) 无 AI 绑定但反代 endpoint 可用：限流在 fetch 之前消耗，超限直接 429 且不读正文
  {
    const { d1, sqlite } = createMemoryDb();
    seedContentRow(sqlite);
    const freshRecommend = await loadFreshRecommend("audit-r3-rl-fallback-429");
    const bucket = makeCountingBucket();
    let limitCalls = 0;
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("should not fetch");
    };
    try {
      const res = await runWithDb(d1, () =>
        freshRecommend.assessContentWithWorkersAI(
          { DB: d1, BUCKET: bucket },
          pk,
          { allowLocalLoopback: true, consumeRateLimit: () => { limitCalls++; return false; } }
        )
      );
      assert.equal(res.ok, false);
      assert.equal(res.rateLimited, true, "反代可用时超限必须返回 rateLimited");
      assert.equal(limitCalls, 1, "限流闭包必须且只能被调用一次");
      assert.equal(fetchCalls, 0, "超限不得发起远端 fetch");
      // 正文读取现在被刻意提前到限流扣减之前（这样「冷却复检 → 扣限流 → fetch」之间不再有 await），
      // 所以这里不再断言正文 0 读取；关键不变式是「超限绝不发起远端调用」。
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

// ---------- 第二轮 review（coderabbitai + cubic-dev-ai）修复点回归 ----------

test("[AUDIT-R4-1][P1] /api/recommend/ai-assess 首次 D1 鉴权报错、二次读取恢复时仍返回 503（非 401）", async () => {
  const recommend = await loadTs(
    path.join(workerSrc, "routes", "recommend.ts"),
    new Map([["hono", honoMockUrl]])
  );

  // 首次读取 write_token 抛错，之后的读取全部恢复正常：
  // 旧实现靠第二次读取推断失败原因，第二次成功就会把存储故障误报成 401。
  let prepareCalls = 0;
  const flakyD1 = {
    prepare() {
      const stmt = {
        bind: () => stmt,
        first: async () => {
          prepareCalls++;
          if (prepareCalls === 1) throw new Error("D1 transient failure");
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => ({ success: true })
      };
      return stmt;
    },
    batch: async () => []
  };

  let aiCalls = 0;
  const env = {
    ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev",
    AI: { async run() { aiCalls++; return { response: "bad" }; } }
  };

  const res = await runWithDb(flakyD1, () =>
    recommend.recommendRoutes.__call("POST", "/ai-assess", {
      headers: { origin: "https://zhihu-backup.pages.dev", authorization: "Bearer whatever" },
      body: { pk: "answer:1" }
    }, env)
  );
  assert.equal(res.status, 503, "首次鉴权读取失败必须 503，即使后续读取已恢复");
  assert.equal(res.body.error, "Auth storage unavailable");
  assert.equal(aiCalls, 0, "存储故障时绝不调用 AI");
});

test("[AUDIT-R4-2][P1] 旧扁平通道省略 isAuthor/isTop/isFeatured 保留原有 1，显式传 false 可清除为 0", async () => {
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const pk = "answer:audit-r4-flat-badges";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r4-flat-badges', 'T', 'https://zhihu.com/f1', 'A', '<p>x</p>', 'x', 'x', 'h-f1', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const base = {
    id: "flat-1",
    parentId: null,
    author: "FlatUser",
    authorAvatar: "",
    beReplied: null,
    content: "flat body v1",
    img: "",
    imageUrl: "",
    time: NOW_ISO,
    location: "北京",
    likes: 5
  };
  const badges = () =>
    sqlite.prepare(`SELECT is_author, is_top, is_featured FROM comments WHERE id = 'flat-1'`).get();

  // 1) 首次带徽标写入
  await runWithDb(d1, () =>
    commentsModule.replaceComments(
      { contentPk: pk, partial: true, comments: [{ ...base, isAuthor: true, isTop: true, isFeatured: true }] },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.deepEqual(badges(), { is_author: 1, is_top: 1, is_featured: 1 }, "首次写入必须落 1");

  // 2) 正文变化（走更新分支）+ 省略三个徽标 → 必须保留 1
  await runWithDb(d1, () =>
    commentsModule.replaceComments(
      { contentPk: pk, partial: true, comments: [{ ...base, content: "flat body v2" }] },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.deepEqual(badges(), { is_author: 1, is_top: 1, is_featured: 1 }, "更新分支省略徽标必须保留 1");

  // 3) 正文不变但 location 变化（走轻量刷新分支）+ 省略三个徽标 → 必须保留 1
  await runWithDb(d1, () =>
    commentsModule.replaceComments(
      { contentPk: pk, partial: true, comments: [{ ...base, content: "flat body v2", location: "上海" }] },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.deepEqual(badges(), { is_author: 1, is_top: 1, is_featured: 1 }, "刷新分支省略徽标必须保留 1");

  // 4) 显式传 false → 必须清除为 0
  await runWithDb(d1, () =>
    commentsModule.replaceComments(
      {
        contentPk: pk,
        partial: true,
        comments: [{ ...base, content: "flat body v2", location: "上海", isAuthor: false, isTop: false, isFeatured: false }]
      },
      { DB: d1, BUCKET: bucket }
    )
  );
  assert.deepEqual(badges(), { is_author: 0, is_top: 0, is_featured: 0 }, "显式 false 必须能清除徽标");
});

test("[AUDIT-R4-3][P0] 跨源同 ID 排序键变化：先按 ID 定权威副本再分页，无漏无重", async () => {
  const pk = "answer:audit-r4-sameid";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "sameid-ext", endpointUrl: "https://sameid-ext.example.com", sqlite: remote }
  ]);

  const OLD_TS = "2024-01-01T00:00:00.000Z";
  const NEW_TS = "2024-06-01T00:00:00.000Z";
  const insertWithTs = (sqlite, rows) => {
    const ins = sqlite.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
      VALUES (?, ?, NULL, 'U', 'body', ?, 0, ?, ?, ?, 0, 0)
    `);
    sqlite.exec("BEGIN");
    for (const r of rows) ins.run(r.id, pk, r.likes, `h-${r.id}`, r.ts, r.ts);
    sqlite.exec("COMMIT");
  };

  // 主库：旧 A(100)、B(90)；外库：新 C(80)、A(0)——外库的 A 更新鲜但排序键更低
  insertWithTs(h.sqlite, [
    { id: "A", likes: 100, ts: OLD_TS },
    { id: "B", likes: 90, ts: OLD_TS }
  ]);
  insertWithTs(remote, [
    { id: "C", likes: 80, ts: NEW_TS },
    { id: "A", likes: 0, ts: NEW_TS }
  ]);

  try {
    const pages = [];
    for (const offset of [0, 1, 2]) {
      const page = await runWithDb(h.d1, () =>
        commentsModule.listRootCommentsPage(h.d1, pk, { limit: 1, offset }, h.bucket)
      );
      pages.push(page.data.map(r => ({ id: r.id, likes: r.likes })));
    }
    assert.deepEqual(
      pages,
      [[{ id: "B", likes: 90 }], [{ id: "C", likes: 80 }], [{ id: "A", likes: 0 }]],
      "权威副本是外库的新 A(0)，全局顺序必须是 B → C → A(0)，旧 A(100) 不得输出"
    );
  } finally {
    h.restore();
  }
});

test("[AUDIT-R4-4][P0] flushAiBudget 读取失败（get 成功但 text() 抛错）不得零基数覆写，且保留 pending", async () => {
  const { d1, sqlite } = createMemoryDb();
  const freshRecommend = await loadFreshRecommend("audit-r4-flush-readfail");
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("ai_daily_neuron_budget", "200", NOW_ISO);

  const day = new Date().toISOString().slice(0, 10);
  const budgetKey = `meta/ai-budget/${day}.json`;
  let textThrows = true;
  let storedUsed = 3000;
  let etagSeq = 0;
  let etag = '"e0"';
  const putLog = [];

  const bucket = {
    async get(key) {
      if (key !== budgetKey) return null;
      return {
        httpEtag: etag,
        etag,
        async text() {
          if (textThrows) throw new Error("R2 body read failed");
          return JSON.stringify({ day, used: storedUsed, budget: 200 });
        }
      };
    },
    async put(key, value, opts) {
      const payload = JSON.parse(String(value));
      putLog.push(payload.used);
      storedUsed = payload.used;
      etag = `"e${++etagSeq}"`;
      return { httpEtag: etag };
    },
    async delete() {}
  };
  const env = { DB: d1, BUCKET: bucket };

  // 3 次顺序预留（各 60）→ 第 3 次触发落盘；此时 text() 一直抛错
  for (let i = 0; i < 3; i++) {
    assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  }
  assert.equal(putLog.length, 0, "读取失败时绝不能提交（否则会把历史 3000 覆写成 180）");
  assert.equal(storedUsed, 3000, "R2 历史用量必须保持不变");

  // 读取恢复正常后，pending 必须仍在并被正确补刷：3000 + 180
  textThrows = false;
  await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60));
  assert.equal(storedUsed, 3180, `pending 必须保留并按历史基数补刷（实际 ${storedUsed}，putLog=${JSON.stringify(putLog)}）`);
});

test("[AUDIT-R4-5][P0] flushAiBudget 同 isolate 并发落盘不双倍累加本地 state.used", async () => {
  const { d1, sqlite } = createMemoryDb();
  const freshRecommend = await loadFreshRecommend("audit-r4-flush-singleflight");
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("ai_daily_neuron_budget", "450", NOW_ISO);

  const day = new Date().toISOString().slice(0, 10);
  const budgetKey = `meta/ai-budget/${day}.json`;
  let storedUsed = 0;
  let etagSeq = 0;
  let etag = null;
  let releasePut;
  const putGate = new Promise(resolve => { releasePut = resolve; });
  let enterPut;
  const putEntered = new Promise(resolve => { enterPut = resolve; });

  const bucket = {
    async get(key) {
      if (key !== budgetKey || etag === null) return null;
      return {
        httpEtag: etag,
        etag,
        async text() { return JSON.stringify({ day, used: storedUsed, budget: 450 }); }
      };
    },
    async put(key, value) {
      // 先在存储端提交，再挂起：模拟「已落盘但调用方尚未恢复」
      storedUsed = JSON.parse(String(value)).used;
      etag = `"e${++etagSeq}"`;
      enterPut();
      await putGate;
      return { httpEtag: etag };
    },
    async delete() {}
  };
  const env = { DB: d1, BUCKET: bucket };

  // A：3 次预留，第 3 次触发落盘并卡在 put 上（inFlight = 180）
  assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  const aPromise = runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60));
  await putEntered;

  // B：put 在途期间再预留 3 次；单飞下它们的 flush 必须直接返回，不重复认领
  for (let i = 0; i < 3; i++) {
    assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  }

  releasePut();
  assert.equal(await aPromise, true);

  // 磁盘最终值 = 6 × 60 = 360，且本地 used 必须与之对齐（不双计）
  assert.equal(storedUsed, 360, `磁盘日用量必须正好 360（实际 ${storedUsed}）`);
  // used 若被双计成 540，剩余 90 额度就再也放不下第 7 次（540+60 > 450）
  assert.equal(
    await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)),
    true,
    "本地 state.used 不得把在途增量重复计入（360+60 <= 450 必须仍可预留）"
  );
});

test("[AUDIT-R4-6][P1] 剩余 1 次预算时双并发 assessContentWithWorkersAI 仅扣 1 次限流", async () => {
  const { d1, sqlite } = createMemoryDb();
  const pk = "answer:audit-r4-budget-gate";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, favorite_count, is_deleted, is_collapsed, is_labeled, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r4-budget-gate', 'T', 'Q', 'https://zhihu.com/g1', 'A', '<p>x</p>', 'x', 'x', 'h-g1', 10, 1, 1, 0, 0, 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);
  // 预算刚好只够 1 次 60 neurons
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("ai_daily_neuron_budget", "60", NOW_ISO);

  const freshRecommend = await loadFreshRecommend("audit-r4-budget-gate");
  const bucket = makeE2eR2();
  let limitCalls = 0;
  let aiRuns = 0;
  const env = {
    DB: d1,
    BUCKET: bucket,
    AI: { async run() { aiRuns++; return { response: "ai text" }; } }
  };
  const opts = { consumeRateLimit: () => { limitCalls++; return true; } };

  const results = await runWithDb(d1, () =>
    Promise.all([
      freshRecommend.assessContentWithWorkersAI(env, pk, opts),
      freshRecommend.assessContentWithWorkersAI(env, pk, opts)
    ])
  );

  assert.equal(limitCalls, 1, "只剩 1 次额度时，两个并发请求合计只能扣 1 次限流");
  assert.equal(aiRuns, 1, "只有拿到额度的那一个能真正调用模型");
  const okCount = results.filter(r => r.ok && r.ai && String(r.ai.model).startsWith("@cf/")).length;
  assert.equal(okCount, 1, "恰好一个请求拿到真实模型结论");
});

test("[AUDIT-R4-7][P1] Fallback 在 getBodySnippet() 期间进入冷却时不扣限流，且全程只读 1 次配置", async () => {
  const { d1, sqlite } = createMemoryDb();
  const pk = "answer:audit-r4-fallback-cooldown";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, favorite_count, is_deleted, is_collapsed, is_labeled, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r4-fallback-cooldown', 'T', 'Q', 'https://zhihu.com/c1', 'A', '<p>x</p>', 'x', 'x', 'h-c1', 10, 1, 1, 0, 0, 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const freshRecommend = await loadFreshRecommend("audit-r4-fallback-cooldown");
  const store = new Map();
  let syncConfigReads = 0;
  const bucket = {
    async get(key) {
      if (String(key) === "meta/sync_config.json") syncConfigReads++;
      if (String(key).startsWith("html/")) {
        // 读正文期间另一条链路把反代打进冷却：模拟网络失败触发的进程内冷却
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => { throw new Error("proxy down"); };
        try {
          await freshRecommend.runFallbackOpenAiChat(
            { DB: d1, BUCKET: { async get() { return null; }, async put() {}, async delete() {} } },
            [{ role: "user", content: "warm" }],
            1,
            { allowLocalLoopback: true }
          );
        } finally {
          globalThis.fetch = originalFetch;
        }
      }
      if (!store.has(key)) return null;
      const val = store.get(key);
      return { text: async () => val, httpEtag: `"${key}"` };
    },
    async put(key, val) { store.set(key, String(val)); return { httpEtag: `"${key}"` }; },
    async delete(key) { store.delete(key); }
  };

  let limitCalls = 0;
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("should not fetch"); };
  try {
    const res = await runWithDb(d1, () =>
      freshRecommend.assessContentWithWorkersAI(
        { DB: d1, BUCKET: bucket },
        pk,
        { allowLocalLoopback: true, consumeRateLimit: () => { limitCalls++; return true; } }
      )
    );
    assert.equal(res.ok, true, "冷却期必须降级为规则兜底而不是报错");
    assert.equal(res.ai.model, "rule-fallback");
    assert.equal(res.ai.fallbackError, "fallback-cooldown", "必须透出 fallback-cooldown");
    assert.equal(limitCalls, 0, "读正文期间已进入冷却时不得扣限流");
    assert.equal(fetchCalls, 0, "冷却期不得发起远端 fetch");
    assert.equal(syncConfigReads, 1, `配置只能读 1 次（实际 ${syncConfigReads}）`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------- 第三轮 review（cubic-dev-ai x4）修复点回归 ----------

/** 首次 prepare().first() 抛错、之后全部恢复正常的 D1 替身：用来验证「首次读失败不得被二次读覆盖」 */
function makeFlakyD1() {
  let calls = 0;
  return {
    get calls() { return calls; },
    prepare() {
      const stmt = {
        bind: () => stmt,
        first: async () => {
          calls++;
          if (calls === 1) throw new Error("D1 transient failure");
          return null;
        },
        get: async () => {
          calls++;
          if (calls === 1) throw new Error("D1 transient failure");
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => ({ success: true })
      };
      return stmt;
    },
    batch: async () => []
  };
}

test("[AUDIT-R5-1][P1] auth 写路由（denyWrite）与 following 写路由：首次 D1 读报错、二次读恢复时仍返回 503", async () => {
  const auth = workerModules.auth;
  const followingRoute = await loadTs(
    path.join(workerSrc, "routes", "following.ts"),
    new Map([["hono", honoMockUrl]])
  );

  const origin = "https://zhihu-backup.pages.dev";
  const headers = { origin, authorization: "Bearer whatever" };

  // 1) auth 写路由：authorizeWrite 首次读取抛错 → storageError → denyWrite 必须直接 503，
  //    不能再靠 denyWrite 里的第二次读取把存储故障误报成 401。
  for (const [method, routePath, body] of [
    ["POST", "/zhihu-cookie", { cookie: "z_c0=abc" }],
    ["POST", "/verify-token", { token: "x" }],
    ["POST", "/zhihu-cookie/clear", {}]
  ]) {
    const flaky = makeFlakyD1();
    const res = await runWithDb(flaky, () =>
      auth.authRoutes.__call(method, routePath, { url: `https://zhihu-backup.pages.dev/api/auth${routePath}`, headers, body }, { ALLOWED_ORIGIN: origin })
    );
    assert.equal(res.status, 503, `${routePath} 首次鉴权读取失败必须 503（实际 ${res.status}）`);
    assert.equal(res.body.error, "Auth storage unavailable", `${routePath} 必须返回 Auth storage unavailable`);
  }

  // 2) following 写路由：同样必须 503 而不是 401
  const flakyFollowing = makeFlakyD1();
  const followingRes = await runWithDb(flakyFollowing, () =>
    followingRoute.followingRoutes.__call("POST", "/users/:token/mode", {
      url: "https://zhihu-backup.pages.dev/api/following/users/someone/mode",
      headers,
      params: { token: "someone" },
      body: { syncMode: "full" }
    }, { ALLOWED_ORIGIN: origin })
  );
  assert.equal(followingRes.status, 503, `following 写路由首次鉴权读取失败必须 503（实际 ${followingRes.status}）`);
  assert.equal(followingRes.body.error, "Auth storage unavailable");
});

test("[AUDIT-R5-2][P0] 扫描护栏空页返回 hasMore:true + nextCursor，携带游标可续扫到深页且无漏无重；畸形游标不抛 500", async () => {
  const pk = "answer:audit-r5-cursor";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "cursor-ext", endpointUrl: "https://cursor-ext.example.com", sqlite: remote }
  ]);

  // 主库 26000 条（点赞递减），外库 1 条排在最末：双源 maxRounds=20 × 1000 行/轮 ≈ 20000 行扫描上限
  const mainRows = [];
  for (let i = 1; i <= 26000; i++) {
    mainRows.push({ id: `m-${String(i).padStart(5, "0")}`, likes: 200000 - i });
  }
  insertRootRows(h.sqlite, pk, mainRows);
  insertRootRows(remote, pk, [{ id: "ext-last", likes: 1 }]);

  try {
    // offset=25000 远超单次有界扫描能力：必然护栏截断且当前页为空
    const first = await runWithDb(h.d1, () =>
      commentsModule.listRootCommentsPage(h.d1, pk, { limit: 20, offset: 25000 }, h.bucket)
    );
    assert.equal(first.data.length, 0, "护栏截断时当前页为空");
    assert.equal(first.hasMore, true, "空页 + 已推进水位必须仍报 hasMore:true（否则深页永久不可达）");
    assert.ok(first.nextCursor, "护栏截断且已推进水位时必须产出可续扫 nextCursor");

    // 携带游标续扫：必须真正推进并完整拿到目标深页
    const second = await runWithDb(h.d1, () =>
      commentsModule.listRootCommentsPage(h.d1, pk, { limit: 20, offset: 25000, cursor: first.nextCursor }, h.bucket)
    );
    assert.deepEqual(
      second.data.map(r => r.id),
      Array.from({ length: 20 }, (_, i) => `m-${String(25001 + i).padStart(5, "0")}`),
      "续扫必须精确拿到全局第 25001..25020 条，无漏无重"
    );
    assert.equal(new Set(second.data.map(r => r.id)).size, 20, "续扫页内不得重复");

    // 路由层：/api/contents/:pk/root-comments?cursor=... 同样可续扫
    const routeRes = await runWithDb(h.d1, () =>
      contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
        params: { pk },
        url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=25000&cursor=${encodeURIComponent(first.nextCursor)}`
      }, { DB: h.d1, BUCKET: h.bucket })
    );
    assert.equal(routeRes.status, 200);
    assert.deepEqual(
      routeRes.body.data.map(r => r.id),
      second.data.map(r => r.id),
      "路由层携带 cursor 续扫结果必须与 service 一致"
    );

    // 畸形游标：安全回退到普通 offset 分页，绝不抛 500
    for (const bad of ["!!!not-base64!!!", "x".repeat(2000), "", "eyJ2IjoyfQ", "eyJ2IjoxLCJhZnRlciI6e30sInNraXAiOjF9"]) {
      const res = await runWithDb(h.d1, () =>
        contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
          params: { pk },
          url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=0&cursor=${encodeURIComponent(bad)}`
        }, { DB: h.d1, BUCKET: h.bucket })
      );
      assert.equal(res.status, 200, `畸形游标 ${JSON.stringify(bad.slice(0, 20))} 不得抛 500`);
      assert.ok(Array.isArray(res.body.data), "畸形游标必须安全回退为普通分页");
    }
  } finally {
    h.restore();
  }
});

test("[AUDIT-R5-3][P1] GET /api/contents/:pk/root-comments 外库故障时返回 degraded:true，外库正常时不带 degraded", async () => {
  const pk = "answer:audit-r5-degraded";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "degraded-ext", endpointUrl: "https://degraded-ext.example.com", sqlite: remote }
  ]);
  insertRootRows(h.sqlite, pk, [{ id: "main-1", likes: 10 }]);
  insertRootRows(remote, pk, [{ id: "ext-1", likes: 5 }]);

  const callRoute = () =>
    runWithDb(h.d1, () =>
      contentsRouteModule.contentRoutes.__call("GET", "/:pk/root-comments", {
        params: { pk },
        url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/root-comments?limit=20&offset=0`
      }, { DB: h.d1, BUCKET: h.bucket })
    );

  try {
    // 1) 外库故障：必须透出 degraded + hasMore
    h.failEndpoints.add("https://degraded-ext.example.com");
    const degradedRes = await callRoute();
    assert.equal(degradedRes.status, 200);
    assert.equal(degradedRes.body.degraded, true, "外库故障时响应必须包含 degraded:true");
    assert.equal(degradedRes.body.hasMore, true, "外库故障时必须 hasMore:true 让调用方重试");
    assert.ok(degradedRes.body.data.some(r => r.id === "main-1"), "主库可用行必须照常返回");

    // 2) 外库正常：不污染旧字段
    h.failEndpoints.clear();
    const healthyRes = await callRoute();
    assert.equal(healthyRes.status, 200);
    assert.equal(healthyRes.body.degraded, undefined, "外库正常时不得出现 degraded 字段");
    assert.equal(healthyRes.body.nextCursor, undefined, "无续扫需求时不得出现 nextCursor 字段");
  } finally {
    h.restore();
  }
});

test("[AUDIT-R5-4][P1] flushAiBudget 在途已认领 pendingCalls===0 时收到 force=true 且 CAS 全失败后，forceFlushPending 保留并由下一次普通预留立即补刷", async () => {
  const { d1, sqlite } = createMemoryDb();
  const freshRecommend = await loadFreshRecommend("audit-r5-force-preserved");
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("ai_daily_neuron_budget", "100", NOW_ISO);

  const day = new Date().toISOString().slice(0, 10);
  const budgetKey = `meta/ai-budget/${day}.json`;
  let storedUsed = 0;
  let etag = null;
  let etagSeq = 0;
  let failPuts = true;
  let putAttempts = 0;
  let releasePut;
  const putGate = new Promise(resolve => { releasePut = resolve; });
  let enterPut;
  const putEntered = new Promise(resolve => { enterPut = resolve; });

  const bucket = {
    async get(key) {
      if (key !== budgetKey || etag === null) return null;
      return {
        httpEtag: etag,
        etag,
        async text() { return JSON.stringify({ day, used: storedUsed, budget: 100 }); }
      };
    },
    async put(key, value, opts) {
      putAttempts++;
      if (putAttempts === 1) {
        enterPut();
        await putGate;
      }
      if (failPuts) return null; // ETag 冲突：在途 CAS 全部失败
      const onlyIf = opts?.onlyIf;
      if (onlyIf?.etagMatches && onlyIf.etagMatches !== etag) return null;
      if (onlyIf?.etagDoesNotMatch === "*" && etag !== null) return null;
      storedUsed = JSON.parse(String(value)).used;
      etag = `"e${++etagSeq}"`;
      return { httpEtag: etag };
    },
    async delete() {}
  };
  const env = { DB: d1, BUCKET: bucket };

  // 1) 一次成功预留（不触发落盘：未达 3 次阈值）
  assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), true);
  assert.equal(putAttempts, 0, "未达阈值前不得写 R2");

  // 2) 第二次预留超预算 → 强制落盘，卡在 put 上（此时 pendingCalls 已被认领为 0）
  const inFlight = runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60));
  await putEntered;

  // 3) 在途期间再收到一次 force=true：pendingCalls===0 但 inFlightCalls>0，必须记住这次强推
  assert.equal(await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 60)), false);

  // 4) 放行后 CAS 全部失败：退回 pending，且 forceFlushPending 必须保留
  releasePut();
  assert.equal(await inFlight, false, "超预算预留必须返回 false");
  assert.equal(storedUsed, 0, "CAS 全部失败时不得写入任何用量");

  // 5) 下一次普通预留（pendingCalls=2，未达 3 次阈值）必须立即强制补刷落盘
  failPuts = false;
  const attemptsBefore = putAttempts;
  assert.equal(
    await runWithDb(d1, () => freshRecommend.reserveAiBudget(env, 40)),
    true,
    "60 + 40 <= 100 预算内必须仍可预留"
  );
  assert.ok(putAttempts > attemptsBefore, "保留的 forceFlushPending 必须让本次普通预留立即落盘");
  assert.equal(storedUsed, 100, `落盘值必须正好是 60 + 40 = 100（实际 ${storedUsed}）`);
});

// ---------- 第四轮 review（cubic-dev-ai x2 + 顺手修的多轮丢行）回归 ----------

/** 按行指定 last_seen_at 的根评论插入（跨源同 id 需要区分新旧副本） */
function insertRootRowsWithTs(sqlite, pk, rows) {
  const ins = sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, is_top, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, NULL, 'U', 'body', ?, 0, ?, ?, ?, 0, 0)
  `);
  sqlite.exec("BEGIN");
  for (const row of rows) ins.run(row.id, pk, row.likes, `h-${row.id}`, row.ts, row.ts);
  sqlite.exec("COMMIT");
}

test("[AUDIT-R6-1][P0] 无外部库场景携带有效 cursor 续翻主 D1：按 after keyset 严格继续，不重复首页并持续产出合法 nextCursor", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();

  const { d1, sqlite } = createMemoryDb();
  const pk = "answer:audit-r6-maincursor";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r6-maincursor', 'T', 'https://zhihu.com/mc', 'A', '<p>x</p>', 'x', 'x', 'h-mc', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const rows = [];
  for (let i = 1; i <= 100; i++) rows.push({ id: `m-${String(i).padStart(3, "0")}`, likes: 1000 - i });
  insertRootRows(sqlite, pk, rows);

  // 无外部库：bucket 里没有任何外部目标配置
  const bucket = makeE2eR2();

  try {
    const first = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0 }, bucket)
    );
    assert.deepEqual(
      first.data.map(r => r.id),
      Array.from({ length: 20 }, (_, i) => `m-${String(i + 1).padStart(3, "0")}`),
      "首页必须是全局前 20 条"
    );
    assert.equal(first.nextCursor, undefined, "无游标请求保持原有返回字段不变");

    // 用首页末行的排序键构造续扫游标（等价于多源路径签发的 nextCursor）
    const lastRow = first.data[first.data.length - 1];
    const cursor = commentsModule.encodeRootCommentCursor({
      v: 1,
      after: { isTop: Number(lastRow.is_top ?? 0), likes: Number(lastRow.likes ?? 0), id: lastRow.id },
      skip: 0
    });

    const collected = [...first.data.map(r => r.id)];
    let next = cursor;
    let pages = 1;
    while (next) {
      const page = await runWithDb(d1, () =>
        commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0, cursor: next }, bucket)
      );
      pages++;
      for (const r of page.data) collected.push(r.id);
      if (!page.hasMore) {
        assert.equal(page.nextCursor, undefined, "没有后续时不得签发 nextCursor");
        break;
      }
      assert.ok(page.nextCursor, "有后续时必须持续产出合法 nextCursor");
      assert.ok(
        commentsModule.decodeRootCommentCursor(page.nextCursor),
        "签发的 nextCursor 必须能被严格解析回来"
      );
      next = page.nextCursor;
      if (pages > 20) break;
    }

    assert.equal(new Set(collected).size, collected.length, "续扫全程不得重复返回任何根评论");
    assert.equal(collected.length, 100, "必须完整覆盖主库 100 条");
    assert.deepEqual(
      collected,
      Array.from({ length: 100 }, (_, i) => `m-${String(i + 1).padStart(3, "0")}`),
      "带游标续扫必须严格按 after keyset 继续，不得退回 OFFSET 0 重复首页"
    );
  } finally {
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
  }
});

test("[AUDIT-R6-2][P0] 真实配置读取失败注入：D1+R2 双失败时降级且不毒化缓存，恢复后立刻重新发现外部目标", async () => {
  const auth = workerModules.auth;
  const { d1, sqlite } = createMemoryDb();
  const pk = "answer:audit-r6-discovery";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r6-discovery', 'T', 'https://zhihu.com/d1', 'A', '<p>x</p>', 'x', 'x', 'h-d1', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const rows = [];
  for (let i = 1; i <= 100; i++) rows.push({ id: `m-${String(i).padStart(3, "0")}`, likes: 1000 - i });
  insertRootRows(sqlite, pk, rows);

  // 一个可读外库：恢复后必须能立刻被重新发现
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);
  insertRootRows(remote, pk, [{ id: "ext-top", likes: 5000 }]);
  const target = makeTursoTarget("r6-discovery-ext", "https://r6-discovery-ext.example.com");
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);

  // 真实注入：D1 上下文抛错 + R2 bucket.get 抛错（不 monkey-patch 发现函数）
  const brokenContextD1 = {
    prepare() {
      const stmt = {
        bind: () => stmt,
        first: async () => { throw new Error("D1 unavailable"); },
        get: async () => { throw new Error("D1 unavailable"); },
        all: async () => { throw new Error("D1 unavailable"); },
        run: async () => { throw new Error("D1 unavailable"); }
      };
      return stmt;
    },
    batch: async () => { throw new Error("D1 unavailable"); }
  };
  let r2Throws = true;
  const bucket = {
    store: new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target])]]),
    async head(key) { return this.store.has(key) ? { key, httpEtag: `"${key}"` } : null; },
    async get(key) {
      if (r2Throws) throw new Error("R2 unavailable");
      if (!this.store.has(key)) return null;
      const val = this.store.get(key);
      return { text: async () => val, httpEtag: `"${key}"` };
    },
    async put(key, val) { this.store.set(key, String(val)); return { httpEtag: `"${key}"` }; },
    async delete(key) { this.store.delete(key); }
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const endpoint = String(url);
    if (!endpoint.startsWith("https://r6-discovery-ext.example.com")) throw new Error(`unexpected fetch: ${endpoint}`);
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remote.prepare(req.stmt.sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rs = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows: rs, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    // 1) 双失败：无游标首页
    auth.invalidateExternalTargetsCache();
    const first = await runWithDb(brokenContextD1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0 }, bucket)
    );
    assert.equal(first.degraded, true, "D1+R2 配置读取双失败必须标记 degraded");
    assert.equal(first.hasMore, true, "发现失败必须 hasMore:true 让调用方重试");
    assert.equal(first.nextCursor, undefined, "降级时绝不能签发可能已错位的 nextCursor");
    assert.deepEqual(
      first.data.map(r => r.id),
      Array.from({ length: 20 }, (_, i) => `m-${String(i + 1).padStart(3, "0")}`),
      "降级时主库首页仍按全局前 20 条返回"
    );

    // 2) 双失败 + 携带有效游标：必须遵守 after 边界，绝不能退回 OFFSET 0 重复首页
    const lastRow = first.data[first.data.length - 1];
    const cursor = commentsModule.encodeRootCommentCursor({
      v: 1,
      after: { isTop: Number(lastRow.is_top ?? 0), likes: Number(lastRow.likes ?? 0), id: lastRow.id },
      skip: 0
    });
    const second = await runWithDb(brokenContextD1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0, cursor }, bucket)
    );
    assert.deepEqual(
      second.data.map(r => r.id),
      Array.from({ length: 20 }, (_, i) => `m-${String(i + 21).padStart(3, "0")}`),
      "带游标续扫必须从 after 之后继续，不得退回 OFFSET 0"
    );
    assert.equal(second.degraded, true, "发现失败时续扫同样必须标记 degraded");
    assert.equal(second.hasMore, true, "降级时必须 hasMore:true");
    assert.equal(second.nextCursor, undefined, "降级时绝不能签发 nextCursor");

    // 3) 恢复 D1 与 R2 读取后【不清缓存】再次请求：必须立刻重新发现外部目标且不再降级，
    //    证明双失败时的空结果没有毒化缓存
    r2Throws = false;
    const recovered = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0 }, bucket)
    );
    assert.equal(recovered.degraded, undefined, "恢复后不得再降级（空结果不得毒化缓存）");
    assert.equal(recovered.data[0].id, "ext-top", "恢复后必须立刻发现并回源外部库最高赞根");

    // 4) 单边读失败（仅 R2 抛错、D1 可读）：仍能发现目标，但 partialFailure 必须传播成降级，
    //    保留 hasMore 允许重试且绝不签发可能跳过缺失外库的 nextCursor
    auth.invalidateExternalTargetsCache();
    r2Throws = true;
    const oneSided = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 20, offset: 0 }, bucket)
    );
    assert.equal(oneSided.degraded, true, "单边配置源失败必须标记 degraded（partialFailure 传播）");
    assert.equal(oneSided.hasMore, true, "单边失败必须 hasMore:true 让调用方重试");
    assert.equal(oneSided.nextCursor, undefined, "降级时绝不能签发 nextCursor");
    assert.equal(oneSided.data[0].id, "ext-top", "单边读失败时仍应正常发现外部目标");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

test("[AUDIT-R6-3][P1] 多源外库故障：非空降级页与护栏空页均返回 degraded/hasMore 且无 nextCursor；恢复后重试原 offset 可完整找回高赞外库根", async () => {
  // --- 形态 A：非空降级页 + 外库恢复后重试原 offset ---
  const pkA = "answer:audit-r6-degraded-page";
  const remoteA = new Database(":memory:");
  ensureRemoteRootTable(remoteA);
  const hA = makeMultiSourcePagingHarness(pkA, [
    { id: "r6-a-ext", endpointUrl: "https://r6-a-ext.example.com", sqlite: remoteA }
  ]);
  const mainRowsA = [];
  for (let i = 1; i <= 30; i++) mainRowsA.push({ id: `m-${String(i).padStart(3, "0")}`, likes: 100 - i });
  const remoteRowsA = [];
  for (let i = 1; i <= 10; i++) remoteRowsA.push({ id: `x-${String(i).padStart(3, "0")}`, likes: 200 - i });
  insertRootRows(hA.sqlite, pkA, mainRowsA);
  insertRootRows(remoteA, pkA, remoteRowsA);

  try {
    hA.failEndpoints.add("https://r6-a-ext.example.com");
    const degraded = await runWithDb(hA.d1, () =>
      commentsModule.listRootCommentsPage(hA.d1, pkA, { limit: 20, offset: 0 }, hA.bucket)
    );
    assert.ok(degraded.data.length > 0, "外库故障时主库可用行必须照常返回（非空降级页）");
    assert.equal(degraded.degraded, true, "外库故障必须标记 degraded");
    assert.equal(degraded.hasMore, true, "外库故障必须 hasMore:true");
    assert.equal(degraded.nextCursor, undefined, "降级页绝不能签发 nextCursor");

    // 外库恢复后重试「原 offset」：必须完整找回排序在前的高赞外库根
    hA.failEndpoints.clear();
    const recovered = await runWithDb(hA.d1, () =>
      commentsModule.listRootCommentsPage(hA.d1, pkA, { limit: 20, offset: 0 }, hA.bucket)
    );
    assert.equal(recovered.degraded, undefined, "恢复后不应再标记 degraded");
    for (const row of remoteRowsA.slice(0, 10)) {
      assert.ok(
        recovered.data.some(r => r.id === row.id),
        `外库恢复后重试原 offset 必须找回高赞外库根 ${row.id}`
      );
    }
    assert.equal(recovered.data[0].id, "x-001", "恢复后首位必须是外库最高赞根");
  } finally {
    hA.restore();
  }

  // --- 形态 B：触发 scanGuardHit 的空降级页 ---
  // 必须有两个外库：故障的那个让 anyRemoteFailed 成立，健康的那个留一行在 buffer 里
  // 挡住「单源直跳」（否则主库会直接 OFFSET 跳到深页，护栏根本不会触发）。
  const pkB = "answer:audit-r6-degraded-guard";
  const remoteB1 = new Database(":memory:");
  const remoteB2 = new Database(":memory:");
  ensureRemoteRootTable(remoteB1);
  ensureRemoteRootTable(remoteB2);
  const hB = makeMultiSourcePagingHarness(pkB, [
    { id: "r6-b-fail", endpointUrl: "https://r6-b-fail.example.com", sqlite: remoteB1 },
    { id: "r6-b-ok", endpointUrl: "https://r6-b-ok.example.com", sqlite: remoteB2 }
  ]);
  const mainRowsB = [];
  for (let i = 1; i <= 26000; i++) mainRowsB.push({ id: `m-${String(i).padStart(5, "0")}`, likes: 200000 - i });
  insertRootRows(hB.sqlite, pkB, mainRowsB);
  insertRootRows(remoteB2, pkB, [{ id: "ext-ok-last", likes: 1 }]);

  try {
    hB.failEndpoints.add("https://r6-b-fail.example.com");
    const guardPage = await runWithDb(hB.d1, () =>
      commentsModule.listRootCommentsPage(hB.d1, pkB, { limit: 20, offset: 25000 }, hB.bucket)
    );
    assert.equal(guardPage.data.length, 0, "护栏截断且外库故障时当前页为空");
    assert.equal(guardPage.degraded, true, "空降级页必须标记 degraded");
    assert.equal(guardPage.hasMore, true, "空降级页必须 hasMore:true 让调用方重试原 offset");
    assert.equal(guardPage.nextCursor, undefined, "空降级页绝不能签发 nextCursor");
  } finally {
    hB.restore();
  }
});

test("[AUDIT-R6-4][P0] 多轮归并：获胜新副本不得被 deferredWinners 误删，A(0) 最终精确出现 1 次且无旧 A(100)", async () => {
  const pk = "answer:audit-r6-deferred";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);
  const h = makeMultiSourcePagingHarness(pk, [
    { id: "r6-d-ext", endpointUrl: "https://r6-d-ext.example.com", sqlite: remote }
  ]);

  const OLD_TS = "2024-01-01T00:00:00.000Z";
  const NEW_TS = "2024-06-01T00:00:00.000Z";

  // 主库 3000 条 + 旧高赞 A(100)：A 落在第 3 轮批次内，且该轮主库尚未耗尽（水位非空）
  const mainRows = [];
  for (let i = 1; i <= 3000; i++) {
    mainRows.push({ id: `m-${String(i).padStart(4, "0")}`, likes: 3001 - i, ts: OLD_TS });
  }
  mainRows.push({ id: "A", likes: 100, ts: OLD_TS });
  // 外库首轮即耗尽，只含更新但更低赞的 A(0)
  const remoteRows = [{ id: "A", likes: 0, ts: NEW_TS }];

  insertRootRowsWithTs(h.sqlite, pk, mainRows);
  insertRootRowsWithTs(remote, pk, remoteRows);

  try {
    const collected = [];
    let offset = 0;
    for (let guard = 0; guard < 200; guard++) {
      const page = await runWithDb(h.d1, () =>
        commentsModule.listRootCommentsPage(h.d1, pk, { limit: 50, offset }, h.bucket)
      );
      for (const r of page.data) collected.push({ id: r.id, likes: r.likes });
      if (!page.hasMore) break;
      offset += 50;
    }

    const ids = collected.map(r => r.id);
    assert.equal(new Set(ids).size, ids.length, "全量翻页不得重复返回任何根评论");
    assert.equal(ids.length, 3001, `必须完整返回 3001 个唯一根（实际 ${ids.length}）`);
    for (let i = 1; i <= 3000; i++) {
      assert.ok(ids.includes(`m-${String(i).padStart(4, "0")}`), `主库 m-${i} 必须可达`);
    }

    const aRows = collected.filter(r => r.id === "A");
    assert.equal(aRows.length, 1, `A 必须精确出现 1 次（实际 ${aRows.length} 次）`);
    assert.equal(aRows[0].likes, 0, "A 必须以外库更新但低赞的副本 A(0) 输出");
    assert.ok(!collected.some(r => r.id === "A" && r.likes === 100), "旧的 A(100) 绝不能被输出");
    assert.equal(ids[ids.length - 1], "A", "A(0) 排序键最低，必须排在最后");
  } finally {
    h.restore();
  }
});

// ---------- 第五轮 review（coderabbitai x2）修复点回归 ----------

/** 沿 nextCursor 连续翻页直到 hasMore === false，返回每页的 {id, likes} 序列 */
async function pageAlongNextCursor(h, pk, limit) {
  const collected = [];
  let cursor;
  for (let guard = 0; guard < 50; guard++) {
    const page = await runWithDb(h.d1, () =>
      commentsModule.listRootCommentsPage(
        h.d1,
        pk,
        cursor ? { limit, offset: 0, cursor } : { limit, offset: 0 },
        h.bucket
      )
    );
    for (const r of page.data) collected.push({ id: r.id, likes: r.likes });
    if (!page.hasMore) break;
    assert.ok(page.nextCursor, "有后续时必须签发 nextCursor");
    cursor = page.nextCursor;
  }
  return collected;
}

test("[AUDIT-R7-1][P0] 游标连续翻页跨源不同排序键：正向（旧 A(0) 不得跨页复活）", async () => {
  const pk = "answer:audit-r7-forward";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);
  const h = makeMultiSourcePagingHarness(pk, [
    { id: "r7-fwd-ext", endpointUrl: "https://r7-fwd-ext.example.com", sqlite: remote }
  ]);

  // 主库：A(100, 新)、B(90, 新)；外库：C(80, 旧)、旧 A(0, 旧)
  insertRootRowsWithTs(h.sqlite, pk, [
    { id: "A", likes: 100, ts: "2024-06-01T00:00:00.000Z" },
    { id: "B", likes: 90, ts: "2024-06-01T00:00:00.000Z" }
  ]);
  insertRootRowsWithTs(remote, pk, [
    { id: "C", likes: 80, ts: "2024-01-01T00:00:00.000Z" },
    { id: "A", likes: 0, ts: "2024-01-01T00:00:00.000Z" }
  ]);

  try {
    const collected = await pageAlongNextCursor(h, pk, 1);
    assert.deepEqual(
      collected.map(r => r.id),
      ["A", "B", "C"],
      "沿游标连续翻页必须严格返回 A → B → C，旧 A(0) 不得跨页复活"
    );
    const aRows = collected.filter(r => r.id === "A");
    assert.equal(aRows.length, 1, "A 必须精确出现 1 次");
    assert.equal(aRows[0].likes, 100, "A 必须是主库 likes=100 的新副本");
  } finally {
    h.restore();
  }
});

test("[AUDIT-R7-2][P0] 游标连续翻页跨源不同排序键：反向（外库新 A(0) 为权威副本，无漏无重）", async () => {
  const pk = "answer:audit-r7-reverse";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);
  const h = makeMultiSourcePagingHarness(pk, [
    { id: "r7-rev-ext", endpointUrl: "https://r7-rev-ext.example.com", sqlite: remote }
  ]);

  // 主库：旧 A(100)、B(90)；外库：C(80, 新)、新 A(0, 新)
  insertRootRowsWithTs(h.sqlite, pk, [
    { id: "A", likes: 100, ts: "2024-01-01T00:00:00.000Z" },
    { id: "B", likes: 90, ts: "2024-01-01T00:00:00.000Z" }
  ]);
  insertRootRowsWithTs(remote, pk, [
    { id: "C", likes: 80, ts: "2024-06-01T00:00:00.000Z" },
    { id: "A", likes: 0, ts: "2024-06-01T00:00:00.000Z" }
  ]);

  try {
    const collected = await pageAlongNextCursor(h, pk, 1);
    assert.deepEqual(
      collected.map(r => r.id),
      ["B", "C", "A"],
      "沿游标连续翻页必须严格返回 B → C → A，无漏无重"
    );
    const aRows = collected.filter(r => r.id === "A");
    assert.equal(aRows.length, 1, "A 必须精确出现 1 次");
    assert.equal(aRows[0].likes, 0, "A 必须是外库 likes=0 的新副本");
  } finally {
    h.restore();
  }
});

test("[AUDIT-R7-3][P1] 游标跨源点查期间远端抛错：必须降级且不签发 nextCursor", async () => {
  const pk = "answer:audit-r7-probefail";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);

  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const { d1, sqlite } = createMemoryDb();
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r7-probefail', 'T', 'https://zhihu.com/pf', 'A', '<p>x</p>', 'x', 'x', 'h-pf', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);
  insertRootRowsWithTs(sqlite, pk, [
    { id: "A", likes: 100, ts: "2024-06-01T00:00:00.000Z" },
    { id: "B", likes: 90, ts: "2024-06-01T00:00:00.000Z" }
  ]);
  insertRootRowsWithTs(remote, pk, [
    { id: "C", likes: 80, ts: "2024-01-01T00:00:00.000Z" },
    { id: "A", likes: 0, ts: "2024-01-01T00:00:00.000Z" }
  ]);

  const target = {
    ...makeTursoTarget("r7-pf-ext", "https://r7-pf-ext.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 100
  };
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);
  const bucket = makeE2eR2();
  bucket.store.set(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target]));

  let failProbe = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const endpoint = String(url);
    if (!endpoint.startsWith("https://r7-pf-ext.example.com")) throw new Error(`unexpected fetch: ${endpoint}`);
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      const sql = String(req.stmt.sql);
      // 跨源权威副本点查（轻量 id IN (...)）在远端抛错
      if (failProbe && /c\.id\s+IN\s*\(/i.test(sql) && /thread_synced_at/i.test(sql)) {
        throw new Error("remote probe failed");
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remote.prepare(sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rs = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({ type: "ok", response: { type: "execute", result: { cols, rows: rs, affected_row_count: 0, last_insert_rowid: null } } });
      } else {
        const info = statement.run(...args);
        results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } } });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  try {
    // 首页（无游标）不触发点查：正常返回并签发游标
    const first = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 1, offset: 0 }, bucket)
    );
    assert.deepEqual(first.data.map(r => r.id), ["A"], "首页必须返回主库权威 A");
    assert.ok(first.nextCursor, "首页必须签发 nextCursor");

    // 携带游标续扫：点查在远端抛错 → 降级且不签发游标
    failProbe = true;
    const second = await runWithDb(d1, () =>
      commentsModule.listRootCommentsPage(d1, pk, { limit: 1, offset: 0, cursor: first.nextCursor }, bucket)
    );
    assert.equal(second.degraded, true, "点查远端失败必须标记 degraded");
    assert.equal(second.hasMore, true, "点查远端失败必须 hasMore:true 让调用方重试原游标");
    assert.equal(second.nextCursor, undefined, "点查失败时绝不能签发 nextCursor");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
    auth.resetRemoteSchemaCache();
  }
});

// ---------- 第六轮 review（cubic-dev-ai x1）修复点回归 ----------

test("[AUDIT-R8-1][P1] 单边读失败不毒化缓存：仅 D1 存有外部目标、R2 无该配置对象", async () => {
  const auth = workerModules.auth;
  const target = makeTursoTarget("r8-d1-only", "https://r8-d1-only.example.com");

  let d1Throws = true;
  const d1Row = { value: JSON.stringify([target]), updated_at: NOW_ISO };
  const contextD1 = {
    prepare() {
      const stmt = {
        bind: () => stmt,
        get: async () => {
          if (d1Throws) throw new Error("D1 unavailable");
          return d1Row;
        },
        first: async () => {
          if (d1Throws) throw new Error("D1 unavailable");
          return d1Row;
        },
        all: async () => ({ results: [] }),
        run: async () => ({ success: true })
      };
      return stmt;
    },
    batch: async () => []
  };

  // R2 里没有该配置对象：get 正常返回 null（不是读取失败）
  const bucket = {
    async head() { return null; },
    async get() { return null; },
    async put() { return { httpEtag: '"x"' }; },
    async delete() {}
  };

  try {
    auth.invalidateExternalTargetsCache();

    // 1) D1 抛错 + R2 正常返回 null：本次请求仍走单边降级语义（不标记 failed）
    const failedOnce = await runWithDb(contextD1, () =>
      auth.listReadableCommentOffloadTargetsWithStatus(bucket)
    );
    assert.equal(failedOnce.failed, false, "单边失败时不应误报整体失败");
    assert.equal(failedOnce.targets.length, 0, "本次请求确实读不到任何目标");

    // 2) 恢复 D1 后【不调用 invalidateExternalTargetsCache()】立即再请求：
    //    必须立刻读到 D1 里的外部目标，证明单边失败时的空快照没有毒化 60 秒缓存
    d1Throws = false;
    const recovered = await runWithDb(contextD1, () =>
      auth.listReadableCommentOffloadTargetsWithStatus(bucket)
    );
    assert.equal(recovered.failed, false);
    assert.deepEqual(
      recovered.targets.map(t => t.id),
      ["r8-d1-only"],
      "恢复后必须立刻读到 D1 中的外部目标（缓存不得被单边失败的空快照毒化）"
    );

    // getExternalTargetsRaw 走同一条读取路径，同样必须立刻恢复
    const raw = await runWithDb(contextD1, () => auth.getExternalTargetsRaw(bucket));
    assert.deepEqual(raw.map(t => t.id), ["r8-d1-only"], "getExternalTargetsRaw 也必须立刻恢复");
  } finally {
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
  }
});

test("[AUDIT-R8-2][P1] 单边读失败不毒化缓存：仅 R2 存有外部目标、D1 无记录（满额降级只写 R2）", async () => {
  const auth = workerModules.auth;
  const target = makeTursoTarget("r8-r2-only", "https://r8-r2-only.example.com");

  // D1 无该记录：get 正常返回 null（不是读取失败）
  const contextD1 = {
    prepare() {
      const stmt = {
        bind: () => stmt,
        get: async () => null,
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => ({ success: true })
      };
      return stmt;
    },
    batch: async () => []
  };

  let r2Throws = true;
  const store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target])]]);
  const bucket = {
    async head(key) { return store.has(key) ? { key, httpEtag: `"${key}"` } : null; },
    async get(key) {
      if (r2Throws) throw new Error("R2 unavailable");
      if (!store.has(key)) return null;
      const val = store.get(key);
      return { text: async () => val, httpEtag: `"${key}"` };
    },
    async put(key, val) { store.set(key, String(val)); return { httpEtag: `"${key}"` }; },
    async delete(key) { store.delete(key); }
  };

  try {
    auth.invalidateExternalTargetsCache();

    // 1) R2 抛错 + D1 正常返回空：本次请求读不到任何目标
    const failedOnce = await runWithDb(contextD1, () =>
      auth.listReadableCommentOffloadTargetsWithStatus(bucket)
    );
    assert.equal(failedOnce.failed, false, "单边失败时不应误报整体失败");
    assert.equal(failedOnce.targets.length, 0, "本次请求确实读不到任何目标");

    // 2) 恢复 R2 后【不调用 invalidateExternalTargetsCache()】立即再请求
    r2Throws = false;
    const recovered = await runWithDb(contextD1, () =>
      auth.listReadableCommentOffloadTargetsWithStatus(bucket)
    );
    assert.equal(recovered.failed, false);
    assert.deepEqual(
      recovered.targets.map(t => t.id),
      ["r8-r2-only"],
      "恢复后必须立刻读到 R2 中的外部目标（缓存不得被单边失败的空快照毒化）"
    );

    const raw = await runWithDb(contextD1, () => auth.getExternalTargetsRaw(bucket));
    assert.deepEqual(raw.map(t => t.id), ["r8-r2-only"], "getExternalTargetsRaw 也必须立刻恢复");
  } finally {
    auth.invalidateExternalTargetsCache();
    auth.invalidateMainCommentCountCache();
  }
});

test("[AUDIT-R3-3][P1-1] 旧子评论查询走 parent_comment_id IN (?) 且 listComments 强制 LIMIT 上限", async () => {
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const pk = "answer:audit-r3-scoped-children";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r3-scoped-children', 'T', 'https://zhihu.com/m3', 'A', '<p>x</p>', 'x', 'x', 'h-m3', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const ins = sqlite.prepare(`
    INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, likes, comment_hash, first_seen_at, last_seen_at, is_deleted, child_count)
    VALUES (?, ?, ?, 'U', 'body', 1, 'h', ?, ?, 0, 10)
  `);
  sqlite.exec("BEGIN");
  for (let r = 1; r <= 200; r++) {
    const rid = `root-${r}`;
    ins.run(rid, pk, null, NOW_ISO, NOW_ISO);
    for (let c = 1; c <= 10; c++) {
      ins.run(`${rid}-c-${c}`, pk, rid, NOW_ISO, NOW_ISO);
    }
  }
  sqlite.exec("COMMIT");

  const capturedChildSqls = [];
  const originalPrepare = d1.prepare.bind(d1);
  d1.prepare = (sql, ...rest) => {
    if (/parent_comment_id\s+IN|parent_comment_id\s+IS\s+NOT\s+NULL/i.test(sql)) {
      capturedChildSqls.push(sql.replace(/\s+/g, " ").trim());
    }
    return originalPrepare(sql, ...rest);
  };

  try {
    await runWithDb(d1, () =>
      commentsModule.replaceCommentsByRoot({
        contentPk: pk,
        partial: true,
        roots: [{
          id: "root-1",
          author: "U",
          authorAvatar: "",
          content: "body",
          img: "",
          time: NOW_ISO,
          location: "",
          likes: 1,
          isAuthor: false,
          isTop: false,
          isFeatured: false,
          childCount: 1,
          isChildrenComplete: false,
          children: [{ id: "root-1-c-1", parentId: "root-1", author: "U", content: "body", likes: 1 }]
        }]
      }, { DB: d1, BUCKET: bucket })
    );
    assert.ok(capturedChildSqls.length >= 1);
    assert.match(capturedChildSqls[0], /parent_comment_id IN \(\?\)/i);
    assert.doesNotMatch(capturedChildSqls[0], /parent_comment_id IS NOT NULL/i);

    const rowsDefault = await runWithDb(d1, () => commentsModule.listComments(pk));
    assert.equal(rowsDefault.length, commentsModule.MAX_LIST_COMMENTS_LIMIT);

    const routeRes = await runWithDb(d1, () =>
      contentsRouteModule.contentRoutes.__call("GET", "/:pk/comments", {
        params: { pk },
        url: `http://127.0.0.1/api/contents/${encodeURIComponent(pk)}/comments?limit=9999`
      }, { DB: d1 })
    );
    assert.equal(routeRes.status, 200);
    assert.equal(routeRes.body.data.length, commentsModule.MAX_LIST_COMMENTS_LIMIT);
  } finally {
    d1.prepare = originalPrepare;
  }
});

async function loadFreshRecommend(salt) {
  const file = path.join(workerSrc, "services", "recommend.ts");
  const source = `${readFileSync(file, "utf8")}\n// test-isolation=${salt}\n`;
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      esModuleInterop: true,
      isolatedModules: true
    },
    fileName: file
  }).outputText;
  const overrides = new Map([["hono", honoMockUrl]]);
  const specRe = /(\bfrom\s*)(["'])([^"'\n]+)\2/g;
  const specs = new Set([...transpiled.matchAll(specRe)].map(match => match[3]));
  const replacements = new Map();
  for (const spec of specs) {
    if (spec.startsWith(".")) {
      const target = resolveRelativeTs(spec, file);
      if (!target) throw new Error(`cannot resolve ${spec} from ${file}`);
      replacements.set(spec, await moduleUrlFor(target, overrides, moduleUrlCache));
    } else if (overrides.has(spec)) {
      replacements.set(spec, overrides.get(spec));
    } else if (spec === "zod") {
      replacements.set(spec, resolveZod());
    } else if (spec.startsWith("node:")) {
      replacements.set(spec, spec);
    } else {
      throw new Error(`unexpected bare import "${spec}" in ${file}`);
    }
  }
  const rewritten = transpiled.replace(
    specRe,
    (_match, prefix, quote, spec) => `${prefix}${quote}${replacements.get(spec)}${quote}`
  );
  return await import(toDataUrl(rewritten));
}

test("[AUDIT-R3-4][P1-2] ensureAiBudgetState 延后发布状态，并发 reserveAiBudget 不穿透已满额度", async () => {
  const { d1 } = createMemoryDb();
  const freshRecommend = await loadFreshRecommend("audit-r3-4");

  const day = new Date().toISOString().slice(0, 10);
  const delayedBucket = {
    async get(key) {
      if (key === `meta/ai-budget/${day}.json`) {
        await new Promise(resolve => setTimeout(resolve, 50));
        return { async text() { return JSON.stringify({ day, used: 6000, budget: 6000 }); } };
      }
      return null;
    },
    async put() {},
    async delete() {}
  };

  const env = { DB: d1, BUCKET: delayedBucket };
  const [res1, res2] = await runWithDb(d1, () =>
    Promise.all([
      freshRecommend.reserveAiBudget(env, 60),
      freshRecommend.reserveAiBudget(env, 60)
    ])
  );
  assert.equal(res1, false, "首个并发调用等待 R2 读取完毕后必须识别额度已满");
  assert.equal(res2, false, "第二个并发调用不得因提前发布 used=0 而穿透额度");
});

test("[AUDIT-R3-5][P1-3] runFallbackOpenAiChat 在 200 后 res.json() 挂死时硬超时并取消 res.body", async () => {
  const { d1 } = createMemoryDb();
  const freshRecommend = await loadFreshRecommend("audit-r3-5");

  let cancelled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    type: "default",
    headers: new Headers(),
    body: {
      async cancel() {
        cancelled = true;
      }
    },
    json: () => new Promise(() => {})
  });

  try {
    const res = await runWithDb(d1, () =>
      freshRecommend.runFallbackOpenAiChat(
        { DB: d1, BUCKET: makeE2eR2(), FALLBACK_AI_BASE_URL: "https://proxy.example.com/v1" },
        [{ role: "user", content: "hi" }],
        64,
        { timeoutMs: 40 }
      )
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, "fallback-network-error");
    assert.equal(cancelled, true, "超时后必须显式 cancel() 挂死的响应流");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[AUDIT-R3-6][P1-4] isCollapsed 变更时 evaluateFollowingWithAI 与 assessContentWithWorkersAI 均失效缓存重评", async () => {
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const freshRecommend = await loadFreshRecommend("audit-r3-6");

  let followAiCalls = 0;
  let singleAiCalls = 0;
  const mockEnv = {
    DB: d1,
    BUCKET: bucket,
    AI: {
      async run(_model, opts) {
        const sys = String(opts?.messages?.[0]?.content || "");
        if (sys.includes("JSON 数组")) {
          followAiCalls++;
          return { response: JSON.stringify([{ id: 1, worth: followAiCalls > 1, risk: 60, reason: "collapsed check" }]) };
        }
        singleAiCalls++;
        return { response: `single-run-${singleAiCalls}` };
      }
    }
  };

  // 1) evaluateFollowingWithAI
  const baseItem = {
    sourceId: "ans-collapse-1",
    sourceType: "answer",
    title: "Same Title",
    questionTitle: "Same Question",
    excerpt: "Same Excerpt",
    isCollapsed: false,
    isLabeled: false
  };
  const r1 = await runWithDb(d1, () => freshRecommend.evaluateFollowingWithAI(mockEnv, [baseItem], "standard"));
  assert.equal(r1.cachedCount, 0);
  assert.equal(followAiCalls, 1);

  const r2 = await runWithDb(d1, () => freshRecommend.evaluateFollowingWithAI(mockEnv, [baseItem], "standard"));
  assert.equal(r2.cachedCount, 1);
  assert.equal(followAiCalls, 1);

  const r3 = await runWithDb(d1, () =>
    freshRecommend.evaluateFollowingWithAI(mockEnv, [{ ...baseItem, isCollapsed: true }], "standard")
  );
  assert.equal(r3.cachedCount, 0, "isCollapsed 由 false 变为 true 时不得命中旧缓存");
  assert.equal(followAiCalls, 2);

  // 2) assessContentWithWorkersAI
  const pk = "answer:collapse-cache-1";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, question_title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, favorite_count, is_deleted, is_collapsed, is_labeled, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'collapse-cache-1', 'Same Title', 'Same Question', 'https://zhihu.com/c1', 'AuthA', '<p>Same</p>', 'Same', 'Same Excerpt', 'same-hash', 50, 10, 5, 0, 0, 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const a1 = await runWithDb(d1, () => freshRecommend.assessContentWithWorkersAI(mockEnv, pk));
  assert.equal(a1.cached, false);
  assert.equal(singleAiCalls, 1);

  const a2 = await runWithDb(d1, () => freshRecommend.assessContentWithWorkersAI(mockEnv, pk));
  assert.equal(a2.cached, true);
  assert.equal(singleAiCalls, 1);

  sqlite.prepare(`UPDATE contents SET is_collapsed = 1 WHERE pk = ?`).run(pk);
  const a3 = await runWithDb(d1, () => freshRecommend.assessContentWithWorkersAI(mockEnv, pk));
  assert.equal(a3.cached, false, "contents.is_collapsed 变为 1 后必须重新触发 AI 评估");
  assert.equal(singleAiCalls, 2);
});

test("[AUDIT-R3-7][P1-5] 根评论仅 isTop 变更同步更新 D1 is_top；多外库非活跃探测失败返回 unknown", async () => {
  const { d1, sqlite } = createMemoryDb();
  const bucket = makeE2eR2();
  const pk = "answer:audit-r3-istop";
  sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', 'audit-r3-istop', 'T', 'https://zhihu.com/m7', 'A', '<p>x</p>', 'x', 'x', 'h-m7', 0, ?, ?)
  `).run(pk, NOW_ISO, NOW_ISO);

  const rootPayload = isTop => ({
    contentPk: pk,
    partial: true,
    roots: [{
      id: "r7-1",
      author: "Author7",
      authorAvatar: "",
      content: "same root body",
      img: "",
      time: NOW_ISO,
      location: "上海",
      likes: 10,
      isAuthor: false,
      isTop,
      isFeatured: false,
      childCount: 0,
      isChildrenComplete: true,
      children: []
    }]
  });

  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(rootPayload(false), { DB: d1, BUCKET: bucket }));
  assert.equal(sqlite.prepare(`SELECT is_top FROM comments WHERE id = 'r7-1'`).get()?.is_top, 0);

  await runWithDb(d1, () => commentsModule.replaceCommentsByRoot(rootPayload(true), { DB: d1, BUCKET: bucket }));
  assert.equal(sqlite.prepare(`SELECT is_top FROM comments WHERE id = 'r7-1'`).get()?.is_top, 1);

  // 多外部库场景：活跃库 clean，闲置外部库抛错时返回 "unknown"
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  const { sqlite: remoteActive } = createMemoryDb();
  const tActive = makeTursoTarget("b2-act", "https://b2-act.example.com");
  const tInactive = {
    ...makeTursoTarget("b2-inact", "https://b2-inact.example.com"),
    storageRole: "overflow",
    overflowThresholdRows: 999999
  };
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([tActive, tInactive]), NOW_ISO);
  await bucket.put(auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([tActive, tInactive]));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://b2-inact.example.com")) {
      throw new Error("inactive probe timeout");
    }
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remoteActive.prepare(req.stmt.sql);
      const cols = statement.columns().map(col => ({ name: col.name }));
      const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
      results.push({ type: "ok", response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } } });
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };
  try {
    const res = await runWithDb(d1, () => commentsModule.probeIncompleteLiveRoot(d1, pk, bucket));
    assert.equal(res, "unknown");
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[AUDIT-R3-8][P1-4] /api/recommend/ai-assess D1 报错固定 503 且空口令不凭 localhost Origin 放行", async () => {
  const indexMod = await loadWorkerWithRealHono(path.join(workerSrc, "index.ts"));
  const workerApp = indexMod.default;
  const { d1 } = createMemoryDb();

  let aiCalls = 0;
  const brokenD1 = {
    prepare() {
      return {
        bind: () => ({
          first: async () => { throw new Error("D1 down"); },
          get: async () => { throw new Error("D1 down"); },
          all: async () => { throw new Error("D1 down"); },
          run: async () => { throw new Error("D1 down"); }
        }),
        first: async () => { throw new Error("D1 down"); },
        get: async () => { throw new Error("D1 down"); },
        all: async () => { throw new Error("D1 down"); },
        run: async () => { throw new Error("D1 down"); }
      };
    },
    batch: async () => { throw new Error("D1 down"); }
  };

  // 1) D1 报错即使配了 COOKIE_WRITE_TOKEN 并带该 Bearer，也不得回退，必须返回 503
  const d1ErrRes = await workerApp.fetch(
    new Request("https://zhihu-backup.pages.dev/api/recommend/ai-assess", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://zhihu-backup.pages.dev",
        authorization: "Bearer stale-env-token"
      },
      body: JSON.stringify({ pk: "answer:1" })
    }),
    {
      DB: brokenD1,
      COOKIE_WRITE_TOKEN: "stale-env-token",
      ALLOWED_ORIGIN: "https://zhihu-backup.pages.dev",
      AI: { async run() { aiCalls++; return { response: "bad" }; } }
    }
  );
  assert.equal(d1ErrRes.status, 503);
  assert.equal(aiCalls, 0);

  // 2) 空口令环境且携带 Origin: http://localhost:5173 不得仅凭 Origin 放行，必须返回 401
  const noTokenLocalOrigin = await workerApp.fetch(
    new Request("http://127.0.0.1/api/recommend/ai-assess", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:5173"
      },
      body: JSON.stringify({ pk: "answer:1" })
    }),
    {
      DB: d1,
      AI: { async run() { aiCalls++; return { response: "bad" }; } }
    }
  );
  assert.equal(noTokenLocalOrigin.status, 401);
  assert.equal(aiCalls, 0);
});

test("[AUDIT-R5][P1-1] 1200 条大收藏夹 getCollectionDetail 分页、总数统计与 sort=vote", async () => {
  const collectionsModule = workerModules.collections;
  const { d1, sqlite } = createMemoryDb();

  const NOW_ISO = "2026-12-21T08:00:00.000Z";
  sqlite.prepare(`
    INSERT INTO collections (id, title, owner_token, first_seen_at, last_seen_at, updated_time)
    VALUES ('col_1200', 'Big Col', 'me', ?, ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO);

  const insertContent = sqlite.prepare(`
    INSERT INTO contents (pk, source_type, source_id, title, source_url, author_name, content_html, content_md, excerpt, content_hash, voteup_count, comment_count, archived_comment_count, is_deleted, first_seen_at, last_seen_at)
    VALUES (?, 'answer', ?, ?, ?, 'Author', '<p>hi</p>', 'hi', 'hi', ?, ?, 0, 0, 0, ?, ?)
  `);
  const insertItem = sqlite.prepare(`
    INSERT INTO collection_items (collection_id, content_pk, source_type, source_id, title, author_name, source_url, first_seen_at, last_seen_at, is_removed, removed_at)
    VALUES ('col_1200', ?, 'answer', ?, ?, 'Author', ?, ?, ?, ?, NULL)
  `);

  sqlite.exec("BEGIN");
  for (let i = 1; i <= 1200; i++) {
    const pk = `answer:${i}`;
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    insertContent.run(pk, String(i), `Title ${i}`, `https://example.com/${i}`, `hash_${i}`, i * 10, ts, ts);
    insertItem.run(pk, String(i), `Title ${i}`, `https://example.com/${i}`, ts, ts, i === 1200 ? 1 : 0);
  }
  sqlite.exec("COMMIT");

  const page1 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col_1200", { page: 1 }));
  assert.equal(page1.total, 1200);
  assert.equal(page1.activeCount, 1199);
  assert.equal(page1.removedCount, 1);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.page, 1);
  assert.equal(page1.limit, 1000);
  assert.equal(page1.items.length, 1000);

  const page2 = await runWithDb(d1, () => collectionsModule.getCollectionDetail("col_1200", { page: 2 }));
  assert.equal(page2.total, 1200);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.page, 2);
  assert.equal(page2.items.length, 200);

  const page1Ids = new Set(page1.items.map(x => x.id));
  for (const item of page2.items) {
    assert.equal(page1Ids.has(item.id), false, "第 2 页不应与第 1 页重叠");
  }

  const voteSorted = await runWithDb(d1, () =>
    collectionsModule.getCollectionDetail("col_1200", { page: 1, limit: 5, sort: "vote" })
  );
  assert.equal(voteSorted.hasMore, true);
  assert.equal(voteSorted.items[0].source_id, "1199", "未移除条目按赞数降序排在最前，已移除条目沉底");
});

// ---------------------------------------------------------------------------
// [R5D] CodeRabbit 复审：forceRewriteBody 强制重写 + 楼中楼读取失败必须可重试
// ---------------------------------------------------------------------------
test("[R5D] ingest /content：forceRewriteBody 强制重写，0 字节空对象不得挡住重写", async () => {
  const schemasSrc = readFileSync(path.join(repoRoot, "packages", "shared", "src", "schemas.ts"), "utf8").replace(/\r\n/g, "\n");
  const ingestSrc = readFileSync(path.join(workerSrc, "routes", "ingest.ts"), "utf8").replace(/\r\n/g, "\n");
  const gapRepairSrc = readFileSync(path.join(repoRoot, "scripts", "repair-upvotes-and-gaps.mjs"), "utf8").replace(/\r\n/g, "\n");

  // 1) schema 声明可选布尔字段
  assert.match(schemasSrc, /forceRewriteBody:\s*z\.boolean\(\)\.optional\(\)/);

  // 2) 路由：强制重写时跳过 offload 复用与 head 探测；非强制路径也防 0 字节空对象
  assert.match(ingestSrc, /const forceRewriteBody = parsed\.data\.forceRewriteBody === true;/);
  assert.match(ingestSrc, /const alreadyOffloaded = !forceRewriteBody && isSameContentHash/);
  assert.match(ingestSrc, /const existing = forceRewriteBody \? null : await bucket\.head\(key\)\.catch\(\(\) => null\);/);
  assert.match(ingestSrc, /if \(existing && existing\.size > 0\) return false;/);

  // 3) 真实执行 putIfAbsent 语义（从源码按大括号配平提取）
  const header = /const putIfAbsent = async \(/.exec(ingestSrc);
  assert.ok(header, "源码中缺少 putIfAbsent");
  const braceStart = ingestSrc.indexOf("{", header.index + header[0].length);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < ingestSrc.length; i++) {
    if (ingestSrc[i] === "{") depth++;
    else if (ingestSrc[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > 0, "putIfAbsent 未闭合");
  // 源码是 TS（带参数类型注解），先 transpile 再进 vm 执行
  const fnSrc = ts.transpileModule(`${ingestSrc.slice(header.index, end + 1)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const runPut = async ({ forceRewriteBody, head, kind = "html", key = "html/answer:1/h" }) => {
    const puts = [];
    const purges = [];
    const originArgs = [];
    let headCalls = 0;
    const ctx = vm.createContext({
      forceRewriteBody,
      pk: "answer:1",
      c: { req: { url: "https://app.example/api/ingest/content" }, env: { ALLOWED_ORIGIN: "https://app.example" } },
      resolveEdgeCacheOrigins: (reqUrl, allowedOrigin) => {
        originArgs.push([reqUrl, allowedOrigin]);
        return [allowedOrigin, new URL(reqUrl).origin];
      },
      purgeR2EdgeCache: async (purgeKey, opts) => {
        purges.push({ key: purgeKey, opts });
      },
      bucket: {
        head: async () => {
          headCalls++;
          return head;
        },
        put: async (putKey, body, meta) => {
          puts.push({ key: putKey, body, meta });
        }
      }
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__put = putIfAbsent;`, ctx);
    const result = await ctx.__put(key, "<p>x</p>", "text/html; charset=utf-8", kind);
    return { result, puts, headCalls, purges, originArgs };
  };

  // 强制重写：不得 head 探测，必须覆盖写入，并在写入后立刻失效两层缓存
  const forced = await runPut({ forceRewriteBody: true, head: { size: 12 } });
  assert.equal(forced.headCalls, 0, "forceRewriteBody 必须跳过 head 探测");
  assert.equal(forced.result, true);
  assert.equal(forced.puts.length, 1);
  assert.equal(forced.purges.length, 1, "写入成功后必须立刻 purge 该 key 的边缘/内存缓存");
  assert.equal(forced.purges[0].key, "html/answer:1/h");
  assert.deepEqual(forced.purges[0].opts.cacheOrigins, ["https://app.example", "https://app.example"]);
  assert.deepEqual(forced.originArgs[0], ["https://app.example/api/ingest/content", "https://app.example"]);

  // 非强制 + 0 字节空对象：必须重写（否则损坏 blob 永远修不回来），同样要 purge
  const emptyObj = await runPut({ forceRewriteBody: false, head: { size: 0 } });
  assert.equal(emptyObj.result, true, "0 字节空对象不得挡住重写");
  assert.equal(emptyObj.puts.length, 1);
  assert.equal(emptyObj.purges.length, 1, "覆盖 0 字节空对象后必须 purge");

  // 非强制 + 已有非空对象：保持跳过（不写也不 purge）
  const existing = await runPut({ forceRewriteBody: false, head: { size: 12 } });
  assert.equal(existing.result, false);
  assert.equal(existing.puts.length, 0);
  assert.equal(existing.purges.length, 0, "未写入时不得 purge");

  // md/ 对象详情页直接走 bucket.get、从不进边缘缓存：写入后不得触发 purge
  const mdWrite = await runPut({
    forceRewriteBody: true,
    head: { size: 12 },
    kind: "md",
    key: "md/answer:1/h"
  });
  assert.equal(mdWrite.result, true);
  assert.equal(mdWrite.puts.length, 1, "md 必须照常写入");
  assert.equal(mdWrite.purges.length, 0, "md 对象不得触发边缘缓存 purge");
  assert.equal(mdWrite.originArgs.length, 0, "md 对象不得解析缓存 origin");

  // 4) repair-upvotes-and-gaps 调用侧校验已独立拆分至 scripts/repair-scripts-r4-regression.test.mjs

  // 5) 写入 html/{pk}/{hash} 时必须顺手失效历史旧 key html/{pk}
  assert.match(
    ingestSrc,
    /const wroteHtml = await putIfAbsent\(`html\/\$\{pk\}\/\$\{targetHash\}`[\s\S]{0,320}purgeR2EdgeCache\(`html\/\$\{pk\}`, \{ cacheOrigins \}\);/,
    "覆盖正文后必须一并失效历史旧 key 的缓存"
  );
});

test("[R5D] getChildComments：R2 读取失败且 D1 无历史行时抛可重试错误，路由返回 503 且不缓存", async () => {
  const { d1 } = createMemoryDb();
  workerModules.auth.invalidateExternalTargetsCache();

  // 1) R2 读取失败 + D1 无历史行：必须抛错，不能返回成功空数组
  const failingBucket = {
    async get() {
      throw new Error("r2 read boom");
    }
  };
  await assert.rejects(
    () => runWithDb(d1, () => commentsModule.getChildComments(failingBucket, "r1", d1)),
    /child_comments_storage_unavailable/,
    "读取失败且无 D1 回退时不得伪装成空线程"
  );

  // 2) R2 确认没有（missing）+ D1 无历史行：仍必须正常返回空数组
  const missingBucket = {
    async get() {
      return null;
    }
  };
  const empty = await runWithDb(d1, () => commentsModule.getChildComments(missingBucket, "r1", d1));
  assert.deepEqual(empty, [], "确认没有子评论时仍必须返回空数组");

  // 2b) 路由真实行为：R2 读取失败且 D1 无历史行时必须返回 503 且带 Cache-Control: no-store
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const contentsRoutes = await loadTs(
    path.join(workerSrc, "routes", "contents.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const unavailableRes = await runWithDb(d1, () =>
    contentsRoutes.contentRoutes.__call(
      "GET",
      "/:pk/comments/:rootId/children",
      {
        params: { pk: CONTENT_PK, rootId: "r1" },
        url: "https://app.example/api/contents/x/comments/r1/children"
      },
      { DB: d1, BUCKET: failingBucket, ALLOWED_ORIGIN: "https://app.example" }
    )
  );
  assert.equal(unavailableRes.status, 503, "R2 失败且无 D1 历史行时路由必须返回 503");
  assert.equal(unavailableRes.headers["cache-control"], "no-store", "503 响应绝不能被缓存");
  assert.equal(unavailableRes.body.error, "child_comments_storage_unavailable");

  // 3) 路由：降级结果必须 no-store + degraded 标记；非降级读取成功后才设置缓存头；失败返回 503 + no-store
  const contentsRouteSrc = readFileSync(path.join(workerSrc, "routes", "contents.ts"), "utf8").replace(/\r\n/g, "\n");
  const commentsSrc = readFileSync(path.join(workerSrc, "services", "comments.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    contentsRouteSrc,
    /const result = await getChildCommentsDetailed\([\s\S]{0,300}if \(result\.degraded\) \{[\s\S]{0,400}c\.header\("Cache-Control", "no-store"\);[\s\S]{0,200}return c\.json\(\{ data: result\.data, degraded: true \}\);/,
    "降级结果必须 no-store 且带 degraded 标记"
  );
  assert.match(
    contentsRouteSrc,
    /c\.header\("Cache-Control", "public, max-age=30, stale-while-revalidate=300"\);[\s\S]{0,160}return c\.json\(\{ data: result\.data \}\);/,
    "非降级结果必须先读成功再设置缓存头"
  );
  assert.match(
    contentsRouteSrc,
    /catch \{[\s\S]{0,360}c\.header\("Cache-Control", "no-store"\);[\s\S]{0,180}return c\.json\(\{ error: "child_comments_storage_unavailable" \}, 503\);/
  );

  // 4) 兼容签名：getChildComments 仍返回数组；detailed 版本才带 degraded
  assert.match(
    commentsSrc,
    /export async function getChildComments\([\s\S]{0,320}return \(await getChildCommentsDetailed\(bucket, rootId, database, opts\)\)\.data;/,
    "getChildComments 必须保持原有签名并委托给 detailed 版本"
  );
  assert.match(
    commentsSrc,
    /export async function getChildCommentsDetailed\([\s\S]{0,260}Promise<\{ data: ChildCommentRecord\[\]; degraded: boolean \}>/,
    "detailed 版本必须返回 { data, degraded }"
  );
  assert.match(
    commentsSrc,
    /if \(rows\.length > 0\) return \{ data: rows\.map\(mapStoredChildRow\), degraded: r2ReadFailed \};/,
    "D1 历史行兜底必须按 r2ReadFailed 标记 degraded"
  );
  // 5) 外部库扁平行读取失败必须在「长度判定之前」计入失败标记，且回退结果必须标 degraded
  const rowResIdx = commentsSrc.indexOf("const rowRes = await readRemoteChildRows(target, rootId);");
  const statusIdx = commentsSrc.indexOf('if (rowRes.status === "error") r2ReadFailed = true;', rowResIdx);
  const lenIdx = commentsSrc.indexOf("if (rowRes.children.length > 0) return", rowResIdx);
  assert.ok(rowResIdx > 0 && statusIdx > rowResIdx && lenIdx > statusIdx, "失败状态必须在长度判定之前计入 r2ReadFailed");
  assert.match(
    commentsSrc.slice(lenIdx, lenIdx + 160),
    /if \(rowRes\.children\.length > 0\) return \{ data: rowRes\.children, degraded: r2ReadFailed \};/,
    "故障后回退的外部库扁平表必须透传 degraded"
  );
});

// ---------------------------------------------------------------------------
// [R5E] 第三轮复审：读侧不缓存 0 字节正文 + 写侧 purge；楼中楼降级标记
// ---------------------------------------------------------------------------
test("[R5E] readRemoteChildRows：读取失败必须返回 status=error，成功返回 status=ok", async () => {
  const commentsSrc = readFileSync(path.join(workerSrc, "services", "comments.ts"), "utf8").replace(/\r\n/g, "\n");
  const header = /async function readRemoteChildRows\(/.exec(commentsSrc);
  assert.ok(header, "源码中缺少 readRemoteChildRows");
  // 返回类型注解里带 { status; children }，必须跳过它再找函数体左括号
  const sigEnd = commentsSrc.indexOf("> {", header.index);
  assert.ok(sigEnd > 0, "readRemoteChildRows 缺少函数体");
  const braceStart = commentsSrc.indexOf("{", sigEnd);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < commentsSrc.length; i++) {
    if (commentsSrc[i] === "{") depth++;
    else if (commentsSrc[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > 0, "readRemoteChildRows 未闭合");
  const fnSrc = ts.transpileModule(`${commentsSrc.slice(header.index, end + 1)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;

  const run = async executeRemoteSql => {
    const ctx = vm.createContext({
      executeRemoteSql,
      mapRemoteChildRow: row => ({ id: row.id, content_md: row.content_md }),
      console: { warn() {} }
    });
    vm.runInContext(`${fnSrc}\nglobalThis.__rows = readRemoteChildRows;`, ctx);
    return ctx.__rows({ name: "ext" }, "r1");
  };

  const failed = await run(async () => {
    throw new Error("remote boom");
  });
  // 跨 vm realm 的数组原型不同，不能用 deepEqual 比较，逐项断言
  assert.equal(failed.status, "error", "外部库扁平行读取失败必须返回 status=error（不得静默当成空结果）");
  assert.equal(failed.children.length, 0);

  const ok = await run(async () => ({ rows: [{ id: "c1", content_md: "hello" }] }));
  assert.equal(ok.status, "ok");
  assert.equal(ok.children.length, 1);
  assert.equal(ok.children[0].id, "c1");
  assert.equal(ok.children[0].content_md, "hello");
});

test("[R5E] 楼中楼：R2 失败 + D1 历史行返回 degraded，路由 no-store；前端不锁死重试", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  insertLegacyChild(sqlite, { id: "c-legacy-1", rootId: "r1", content: "legacy reply" });
  workerModules.auth.invalidateExternalTargetsCache();

  const failingBucket = {
    async get() {
      throw new Error("r2 read boom");
    }
  };

  // 1) service 层：degraded=true + 仍返回 D1 历史行
  const detailed = await runWithDb(d1, () => commentsModule.getChildCommentsDetailed(failingBucket, "r1", d1));
  assert.equal(detailed.degraded, true, "R2 读取失败仅靠 D1 兜底时必须标记 degraded");
  assert.deepEqual(detailed.data.map(child => child.id), ["c-legacy-1"]);

  // 2) 兼容签名：getChildComments 仍返回数组
  const legacy = await runWithDb(d1, () => commentsModule.getChildComments(failingBucket, "r1", d1));
  assert.deepEqual(legacy.map(child => child.id), ["c-legacy-1"]);

  // 3) 路由：degraded 必须 no-store 且带标记，绝不能进边缘缓存
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const contentsRoutes = await loadTs(
    path.join(workerSrc, "routes", "contents.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const degradedRes = await runWithDb(d1, () =>
    contentsRoutes.contentRoutes.__call(
      "GET",
      "/:pk/comments/:rootId/children",
      {
        params: { pk: CONTENT_PK, rootId: "r1" },
        url: "https://app.example/api/contents/x/comments/r1/children"
      },
      { DB: d1, BUCKET: failingBucket, ALLOWED_ORIGIN: "https://app.example" }
    )
  );
  assert.equal(degradedRes.status, 200);
  assert.equal(degradedRes.headers["cache-control"], "no-store", "降级结果绝不能被边缘缓存");
  assert.equal(degradedRes.body.degraded, true);
  assert.deepEqual(degradedRes.body.data.map(child => child.id), ["c-legacy-1"]);

  // 4) 前端 CommentTree / api.ts 消费侧校验已独立拆分至 scripts/web-r4-regression.test.mjs
});

test("[R5E] 详情读侧不缓存 0 字节正文；forceRewriteBody 覆盖后写侧 purge，详情立即拿到新正文", async () => {
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const r2Cache = await loadTs(path.join(workerSrc, "utils", "r2-cache.ts"));
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const contentsRoutes = await loadTs(
    path.join(workerSrc, "routes", "contents.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  // 内存版 caches.default（与 Workers Cache API 同形）
  const edgeStore = new Map();
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) {
        const hit = edgeStore.get(String(url));
        return hit === undefined ? undefined : new Response(hit);
      },
      async put(url, response) {
        edgeStore.set(String(url), await response.text());
      },
      async delete(url) {
        edgeStore.delete(String(url));
      }
    }
  };

  const { sqlite, d1 } = createMemoryDb();
  const PK = "answer:r5e-empty";
  const store = new Map();
  const stats = { gets: 0, puts: 0 };
  // 按 key 统计回源次数：0 字节正文不得被缓存，每次读取都必须真的回源
  const keyGets = new Map();
  const bucket = {
    async head(key) {
      const value = store.get(key);
      return value === undefined ? null : { size: value.length };
    },
    async get(key) {
      stats.gets++;
      keyGets.set(key, (keyGets.get(key) || 0) + 1);
      const value = store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) {
      stats.puts++;
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    }
  };
  const env = { DB: d1, BUCKET: bucket, API_SECRET: "r5e-secret", ALLOWED_ORIGIN: "https://app.example" };
  const waitUntil = [];
  const executionCtx = { waitUntil: p => waitUntil.push(p) };
  const ingestUrl = "https://app.example/api/ingest/content";
  const detailUrl = `https://app.example/api/contents/${encodeURIComponent(PK)}`;
  const body = {
    sourceType: "answer",
    sourceId: "r5e-empty",
    title: "T",
    sourceUrl: "https://www.zhihu.com/question/1/answer/r5e-empty",
    contentHtml: "<p>real body</p>"
  };

  try {
    // 1) 正常入库：写入 html/{pk}/{hash}
    const first = await runWithDb(d1, () =>
      ingest.ingestRoutes.__call(
        "POST",
        "/content",
        { headers: { authorization: "Bearer r5e-secret" }, url: ingestUrl, executionCtx, body },
        env
      )
    );
    assert.equal(first.status, 200);
    const row = sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = ?`).get(PK);
    const htmlKey = `html/${PK}/${row.content_hash}`;
    assert.equal(store.get(htmlKey), "<p>real body</p>");

    // 2) 模拟 blob 损坏：同一个 key 变成 0 字节
    store.set(htmlKey, "");
    await r2Cache.purgeR2EdgeCache(htmlKey);

    // 3) 详情读取：0 字节正文不得置 htmlFound（继续回退旧 key / md），且绝不能进内存/边缘缓存
    keyGets.clear();
    const empty1 = await runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call("GET", "/:pk", { params: { pk: PK }, url: detailUrl }, env)
    );
    assert.equal(empty1.body.content.content_html, "");
    const empty2 = await runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call("GET", "/:pk", { params: { pk: PK }, url: detailUrl }, env)
    );
    assert.equal(empty2.body.content.content_html, "");
    assert.equal(
      keyGets.get(htmlKey) || 0,
      2,
      "0 字节正文不得被缓存：两次读取都必须回源 R2（按 key 计数，不受旧 key / md 回退读取影响）"
    );
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(htmlKey)}`),
      false,
      "0 字节正文不得写进 1 年 immutable 边缘缓存"
    );

    // 4) 修复脚本强制覆盖同一 key：写侧必须 purge 正文 key 与历史旧 key
    const legacyKey = `html/${PK}`;
    edgeStore.set(`https://app.example/${encodeURIComponent(htmlKey)}`, "");
    edgeStore.set(`https://app.example/${encodeURIComponent(legacyKey)}`, "<p>stale legacy</p>");
    const repair = await runWithDb(d1, () =>
      ingest.ingestRoutes.__call(
        "POST",
        "/content",
        {
          headers: { authorization: "Bearer r5e-secret" },
          url: ingestUrl,
          executionCtx,
          body: { ...body, forceRewriteBody: true }
        },
        env
      )
    );
    assert.equal(repair.status, 200);
    assert.equal(store.get(htmlKey), "<p>real body</p>", "forceRewriteBody 必须覆盖损坏的 0 字节对象");
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(htmlKey)}`),
      false,
      "写入后必须 purge 正文 key 的边缘缓存"
    );
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(legacyKey)}`),
      false,
      "写入后必须一并 purge 历史旧 key 的边缘缓存"
    );

    // 5) 再次读取详情：立即拿到新非空正文
    const after = await runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call("GET", "/:pk", { params: { pk: PK }, url: detailUrl }, env)
    );
    assert.equal(after.body.content.content_html, "<p>real body</p>", "修复后详情必须立即拿到新正文");
  } finally {
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
    await Promise.allSettled(waitUntil);
  }
});

// ---------------------------------------------------------------------------
// [R5F] 第四轮复审：缓存命中也要校验；md 对象不 purge；探测失败 fail-closed
// ---------------------------------------------------------------------------
test("[R5F] r2-cache：内存/边缘命中同样校验 validateForCache，坏空缓存自动驱逐并穿透回源", async () => {
  const r2Cache = await loadTs(path.join(workerSrc, "utils", "r2-cache.ts"));

  // 内存版 caches.default（与 Workers Cache API 同形，带 delete）
  const edgeStore = new Map();
  const deletes = [];
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) {
        const hit = edgeStore.get(String(url));
        if (hit === undefined) return undefined;
        return new Response(hit.body, {
          headers: { "cache-control": hit.cacheControl, date: new Date().toUTCString() }
        });
      },
      async put(url, response) {
        edgeStore.set(String(url), {
          body: await response.text(),
          cacheControl: response.headers.get("cache-control")
        });
      },
      async delete(url) {
        deletes.push(String(url));
        edgeStore.delete(String(url));
      }
    }
  };

  const makeBucket = store => {
    const stats = { gets: 0 };
    return {
      stats,
      bucket: {
        async get(key) {
          stats.gets++;
          const value = store.get(key);
          return value === undefined ? null : { async text() { return value; } };
        },
        async put() {},
        async delete() {}
      }
    };
  };
  const validate = text => text.length > 0;
  const edgeUrl = key => `https://r2-edge-cache.internal/${encodeURIComponent(key)}`;

  const memKey = "html/answer:r5f-mem/h1";
  const edgeKey = "html/answer:r5f-edge/h2";

  try {
    // A) 内存缓存命中但内容无效：必须驱逐并穿透回源
    const memStore = new Map([[memKey, ""]]);
    const memBucket = makeBucket(memStore);
    // 先用无校验读取把 0 字节正文写进内存 + 边缘缓存（模拟修复前线上状态）
    const seeded = await r2Cache.getR2TextWithEdgeCache(memBucket.bucket, memKey, { immutable: true });
    assert.equal(seeded, "");
    assert.equal(memBucket.stats.gets, 1);
    assert.equal(edgeStore.has(edgeUrl(memKey)), true, "无校验读取会把空正文写进边缘缓存");

    memStore.set(memKey, "<p>repaired</p>");
    const healedMem = await r2Cache.getR2TextWithEdgeCache(memBucket.bucket, memKey, {
      immutable: true,
      validateForCache: validate
    });
    assert.equal(healedMem, "<p>repaired</p>", "内存命中的无效条目必须被驱逐并回源拿到新正文");
    assert.equal(memBucket.stats.gets, 2, "必须穿透回源 R2");
    assert.equal(edgeStore.get(edgeUrl(memKey)).body, "<p>repaired</p>", "边缘缓存必须被新正文覆盖");

    // B) 边缘缓存命中但内容无效（另一个 isolate / 机房）：必须删除并回源
    const edgeR2 = new Map([[edgeKey, ""]]);
    const seeder = makeBucket(edgeR2);
    await r2Cache.getR2TextWithEdgeCache(seeder.bucket, edgeKey, { immutable: true });
    assert.equal(edgeStore.get(edgeUrl(edgeKey)).body, "");

    edgeR2.set(edgeKey, "<p>edge repaired</p>");
    const otherIsolate = makeBucket(edgeR2); // 新 bucket 实例：内存必然未命中，只能命中边缘
    const healedEdge = await r2Cache.getR2TextWithEdgeCache(otherIsolate.bucket, edgeKey, {
      immutable: true,
      validateForCache: validate
    });
    assert.equal(healedEdge, "<p>edge repaired</p>", "边缘命中的无效条目必须删除并回源拿到新正文");
    assert.equal(otherIsolate.stats.gets, 1, "必须穿透回源 R2");
    assert.ok(deletes.includes(edgeUrl(edgeKey)), "无效的边缘条目必须被删除");
    assert.equal(edgeStore.get(edgeUrl(edgeKey)).body, "<p>edge repaired</p>", "回源后必须重写边缘缓存");

    // C) 合法内容仍然命中缓存，0 次 R2 Class B（不轮换缓存键，热正文缓存不失效）
    const warm = makeBucket(new Map([[edgeKey, "<p>edge repaired</p>"]]));
    const warmRead = await r2Cache.getR2TextWithEdgeCache(warm.bucket, edgeKey, {
      immutable: true,
      validateForCache: validate
    });
    assert.equal(warmRead, "<p>edge repaired</p>");
    assert.equal(warm.stats.gets, 0, "合法内容必须继续命中缓存，0 次 R2 读取");

    // D) 校验器抛错按「不可信」处理：同样驱逐并回源
    const throwKey = "html/answer:r5f-throw/h3";
    const throwStore = new Map([[throwKey, ""]]);
    const throwBucket = makeBucket(throwStore);
    await r2Cache.getR2TextWithEdgeCache(throwBucket.bucket, throwKey, { immutable: true });
    throwStore.set(throwKey, "<p>throw repaired</p>");
    const healedThrow = await r2Cache.getR2TextWithEdgeCache(throwBucket.bucket, throwKey, {
      immutable: true,
      validateForCache: () => {
        throw new Error("validator boom");
      }
    });
    assert.equal(healedThrow, "<p>throw repaired</p>", "校验器抛错必须按不可信处理并回源");
  } finally {
    await r2Cache.purgeR2EdgeCache(memKey);
    await r2Cache.purgeR2EdgeCache(edgeKey);
    await r2Cache.purgeR2EdgeCache("html/answer:r5f-throw/h3");
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

// ---------------------------------------------------------------------------
// [R5G] 第五轮深审：degraded 标记补齐（配置读失败 / 外部库失败回退）+ 0 字节正文不阻断回退
// ---------------------------------------------------------------------------
test("[R5G] getChildCommentsDetailed：外部目标配置读取失败必须 degraded；无故障早期 D1 数据不标 degraded", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  insertLegacyChild(sqlite, { id: "c-legacy-1", rootId: "r1", content: "legacy reply" });
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();

  // 1) 外部目标配置读取失败（D1 + R2 双边都失败）：必须计入 r2ReadFailed → degraded
  const failConfigD1 = {
    prepare: sql => {
      if (/FROM app_settings/i.test(sql)) throw new Error("d1 config read boom");
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };
  const failConfigBucket = {
    async get(key) {
      if (key === auth.R2_EXTERNAL_TARGETS_KEY) throw new Error("r2 config read boom");
      return null;
    }
  };
  const cfgFailed = await runWithDb(failConfigD1, () =>
    commentsModule.getChildCommentsDetailed(failConfigBucket, "r1", failConfigD1)
  );
  assert.equal(cfgFailed.degraded, true, "外部目标配置读取失败必须标 degraded");
  assert.deepEqual(cfgFailed.data.map(child => child.id), ["c-legacy-1"]);

  // 2) 无存储故障：主 R2 missing + D1 历史行 = R2 架构前的早期权威数据，不标 degraded
  auth.invalidateExternalTargetsCache();
  const cleanBucket = {
    async get() {
      return null;
    }
  };
  const clean = await runWithDb(d1, () => commentsModule.getChildCommentsDetailed(cleanBucket, "r1", d1));
  assert.equal(clean.degraded, false, "无故障的早期 D1 数据属正常权威返回，不得误标 degraded");
  assert.deepEqual(clean.data.map(child => child.id), ["c-legacy-1"]);

  // 3) D1 单边失败 + R2 无配置对象（partialFailure）：同样必须标 degraded / 抛错，
  //    不能把「配置源读失败」当成「确认没有外部库」而把结果缓存成权威数据
  auth.invalidateExternalTargetsCache();
  const partialD1 = {
    prepare: sql => {
      if (/FROM app_settings/i.test(sql)) throw new Error("d1 config read boom");
      return d1.prepare(sql);
    },
    batch: stmts => d1.batch(stmts)
  };
  const noConfigBucket = {
    async get() {
      return null;
    }
  };
  const partial = await runWithDb(partialD1, () =>
    commentsModule.getChildCommentsDetailed(noConfigBucket, "r1", partialD1)
  );
  assert.equal(partial.degraded, true, "D1 单边配置源失败也必须标 degraded");
  assert.deepEqual(partial.data.map(child => child.id), ["c-legacy-1"]);
  await assert.rejects(
    () => runWithDb(partialD1, () => commentsModule.getChildCommentsDetailed(noConfigBucket, "r-none", partialD1)),
    /child_comments_storage_unavailable/,
    "单边配置源失败 + D1 无历史行时不得伪装成空线程"
  );

  // 4) 源码：必须改用 WithStatus 版本并透传三处 degraded + partialFailure
  const commentsSrc = readFileSync(path.join(workerSrc, "services", "comments.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    commentsSrc,
    /const offloadRes = await listReadableCommentOffloadTargetsWithStatus\(bucket\)\.catch\(\(\) => \(\{\s*targets: \[\] as ExternalStorageTarget\[\],\s*failed: true,\s*partialFailure: true\s*\}\)\);\s*\n\s*if \(offloadRes\.failed \|\| offloadRes\.partialFailure\) r2ReadFailed = true;/
  );
  assert.match(
    commentsSrc,
    /if \(rowRes\.children\.length > 0\) return \{ data: rowRes\.children, degraded: r2ReadFailed \};/,
    "外部库失败后回退的外部扁平表必须标 degraded"
  );
  assert.match(
    commentsSrc,
    /degraded: r2ReadFailed\s*\n\s*\};\s*\n\s*\}\s*\n\s*if \(stored\.status === "error"\) r2ReadFailed = true;/,
    "外部库失败后回退的主 R2 旧快照必须标 degraded"
  );

  // 5) auth：failed 契约保持不变（单边失败仍 failed:false），partialFailure 单独透出
  const authSrc = readFileSync(path.join(workerSrc, "routes", "auth.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    authSrc,
    /Promise<\{ targets: ExternalStorageTarget\[\]; failed: boolean; partialFailure: boolean \}>/,
    "返回类型必须新增 partialFailure"
  );
  assert.match(authSrc, /const anyReadFailed = Boolean\(result\.d1ReadErr\) \|\| Boolean\(result\.r2ReadErr\);/);
  assert.match(authSrc, /return \{ targets: \[\], failed: true, partialFailure: true \};/);
  assert.match(
    authSrc,
    /return \{\s*targets: filterReadableCommentOffloadTargets\(result\.targets, policy\),\s*failed: false,\s*partialFailure: anyReadFailed\s*\};/,
    "单边失败必须 failed:false + partialFailure:true（不破坏既有契约）"
  );
});

test("[R5G] getChildCommentsDetailed：外部库 blob 失败回退外部扁平表 / 主 R2 旧快照必须 degraded", async () => {
  const { sqlite, d1 } = createMemoryDb();
  seedContent(sqlite);
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.resetRemoteSchemaCache();

  const targetConfig = {
    id: "ext-r5g",
    name: "Turso 扩容库",
    provider: "turso",
    enabled: true,
    syncScopes: ["comments"],
    storageRole: "offload",
    overflowThresholdRows: 1500000,
    endpointUrl: "https://ext-r5g.example.com",
    authToken: "turso-unit-token",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO
  };
  const r2Store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([targetConfig])]]);
  const bucket = {
    async get(key) {
      const value = r2Store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key, value) {
      r2Store.set(key, String(value));
    },
    async head() {
      return null;
    },
    async delete(key) {
      r2Store.delete(key);
    }
  };

  // 内存 SQLite 充当远程 Turso：表缺失时 prepare 抛错 = 外部库读取失败
  const installRemote = remoteSqlite => {
    globalThis.fetch = async (url, init = {}) => {
      if (String(url) !== "https://ext-r5g.example.com/v2/pipeline") {
        throw new Error(`unexpected fetch in r5g offload test: ${url}`);
      }
      const body = JSON.parse(String(init.body));
      const results = [];
      for (const request of body.requests) {
        if (request.type === "close") {
          results.push({ type: "ok", response: { type: "close" } });
          continue;
        }
        const sql = request.stmt.sql;
        const args = (request.stmt.args || []).map(arg => {
          if (!arg || arg.type === "null") return null;
          if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
          return String(arg.value);
        });
        const statement = remoteSqlite.prepare(sql);
        if (statement.reader) {
          const cols = statement.columns().map(column => ({ name: column.name }));
          const rows = statement.all(...args).map(row => cols.map(column => tursoCell(row[column.name])));
          results.push({
            type: "ok",
            response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
          });
        } else {
          const info = statement.run(...args);
          results.push({
            type: "ok",
            response: {
              type: "execute",
              result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null }
            }
          });
        }
      }
      return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
    };
  };

  const originalFetch = globalThis.fetch;
  try {
    // A) blob 查询失败（无 child_comment_blobs 表）→ 回退外部扁平行 → 必须 degraded
    const remoteA = new Database(":memory:");
    remoteA.exec(`
      CREATE TABLE comments (
        id TEXT PRIMARY KEY, content_pk TEXT, parent_comment_id TEXT, author_name TEXT, author_avatar TEXT,
        be_replied TEXT, content_md TEXT, img_url TEXT, time_text TEXT, location TEXT, likes INTEGER,
        is_author INTEGER, is_deleted INTEGER, first_seen_at TEXT
      );
    `);
    remoteA.prepare(`
      INSERT INTO comments (id, content_pk, parent_comment_id, author_name, content_md, img_url, time_text, location, likes, is_author, is_deleted, first_seen_at)
      VALUES ('ext-ch-1', 'answer:1', 'r-ext', 'Ext', 'remote reply', '', '', '', 1, 0, 0, ?)
    `).run(NOW_ISO);
    installRemote(remoteA);

    const fallbackRows = await runWithDb(d1, () =>
      commentsModule.getChildCommentsDetailed(bucket, "r-ext", d1)
    );
    assert.equal(fallbackRows.degraded, true, "外部库 blob 读取失败后回退的扁平行必须标 degraded");
    assert.deepEqual(fallbackRows.data.map(child => child.id), ["ext-ch-1"]);

    // B) 外部库整体失败 → 回退主 R2 迁移前旧快照 → 必须 degraded
    installRemote(new Database(":memory:"));
    r2Store.set(
      "childcomments/r-ext2.json",
      JSON.stringify({ children: [{ id: "r2-ch-1", content_md: "old snapshot" }], complete: true })
    );
    const fallbackR2 = await runWithDb(d1, () =>
      commentsModule.getChildCommentsDetailed(bucket, "r-ext2", d1)
    );
    assert.equal(fallbackR2.degraded, true, "外部库失败后回退的主 R2 旧快照必须标 degraded");
    assert.deepEqual(fallbackR2.data.map(child => child.id), ["r2-ch-1"]);
  } finally {
    globalThis.fetch = originalFetch;
    auth.invalidateExternalTargetsCache();
  }
});

test("[R5G] contents.ts：0 字节 html/{pk}/{hash} 不得阻断旧 key / md 回退", async () => {
  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const contentsRoutes = await loadTs(
    path.join(workerSrc, "routes", "contents.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );
  workerModules.auth.invalidateExternalTargetsCache();

  const { sqlite, d1 } = createMemoryDb();
  const PK1 = "answer:r5g-legacy";
  const PK2 = "answer:r5g-md";
  seedContent(sqlite, PK1);
  seedContent(sqlite, PK2);

  const store = new Map([
    [`html/${PK1}/h`, ""],
    [`html/${PK1}`, "<p>legacy body</p>"],
    [`html/${PK2}/h`, ""],
    [`md/${PK2}/h`, "markdown body"]
  ]);
  const bucket = {
    async head(key) {
      const value = store.get(key);
      return value === undefined ? null : { size: value.length };
    },
    async get(key) {
      const value = store.get(key);
      return value === undefined ? null : { async text() { return value; } };
    },
    async put() {},
    async delete() {}
  };
  const env = { DB: d1, BUCKET: bucket, ALLOWED_ORIGIN: "https://app.example" };
  const callDetail = pk =>
    runWithDb(d1, () =>
      contentsRoutes.contentRoutes.__call(
        "GET",
        "/:pk",
        { params: { pk }, url: `https://app.example/api/contents/${encodeURIComponent(pk)}` },
        env
      )
    );

  // 1) 0 字节新 key 不得置 htmlFound：必须继续回退到历史旧 key html/{pk}
  const legacyRes = await callDetail(PK1);
  assert.equal(
    legacyRes.body.content.content_html,
    "<p>legacy body</p>",
    "0 字节损坏正文不得阻断历史旧 key 回退"
  );

  // 2) 新旧 key 都拿不到有效 HTML：必须继续回退到 md/
  const mdRes = await callDetail(PK2);
  assert.equal(mdRes.body.content.content_md, "markdown body", "0 字节正文不得阻断 md 回退");

  // 3) 源码：两处判定都必须是真值判断
  const contentsSrc = readFileSync(path.join(workerSrc, "routes", "contents.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(contentsSrc, /if \(hashedHtml\) \{/);
  assert.match(contentsSrc, /if \(legacyHtml\) \{/);
  assert.doesNotMatch(contentsSrc, /if \(hashedHtml !== null\)/);
  assert.doesNotMatch(contentsSrc, /if \(legacyHtml !== null\)/);
});

// ---------------------------------------------------------------------------
// [R5J] 第七轮：根评论分页必须把 partialFailure 传播进降级/重试判定
// ---------------------------------------------------------------------------
test("[R5J] listRootCommentsPage：单边配置源失败必须 degraded + hasMore 且不签发 nextCursor", async () => {
  const auth = workerModules.auth;
  const pk = "answer:r5j-paging";

  // A) D1 配置读抛错 + R2 无配置对象 → offloadTargets 为空（走单库路径），partialFailure=true
  const remoteA = new Database(":memory:");
  ensureRemoteRootTable(remoteA);
  const hA = makeMultiSourcePagingHarness(pk, [{ id: "r5j-a", endpointUrl: "https://r5j-a.example.com", sqlite: remoteA }]);
  try {
    insertRootRows(hA.sqlite, pk, [{ id: "m-1", likes: 10 }]);
    hA.bucket.store.delete(auth.R2_EXTERNAL_TARGETS_KEY); // R2 侧没有配置对象
    auth.invalidateExternalTargetsCache();
    const failingD1 = {
      prepare: sql => {
        if (/FROM app_settings/i.test(sql)) throw new Error("d1 config read boom");
        return hA.d1.prepare(sql);
      },
      batch: stmts => hA.d1.batch(stmts)
    };
    const single = await runWithDb(failingD1, () =>
      commentsModule.listRootCommentsPage(failingD1, pk, { limit: 20, offset: 0 }, hA.bucket)
    );
    assert.equal(single.degraded, true, "D1 单边配置源失败（单库路径）必须 degraded");
    assert.equal(single.hasMore, true, "必须保留 hasMore 允许调用方重试");
    assert.equal(single.nextCursor, undefined, "绝不得签发可能跳过缺失外库的游标");
  } finally {
    hA.restore();
  }

  // B) R2 配置读抛错 + D1 返回 1 个外部目标 → offloadTargets 非空（走 K-way 归并），partialFailure=true
  const remoteB = new Database(":memory:");
  ensureRemoteRootTable(remoteB);
  const hB = makeMultiSourcePagingHarness(pk, [{ id: "r5j-b", endpointUrl: "https://r5j-b.example.com", sqlite: remoteB }]);
  try {
    insertRootRows(hB.sqlite, pk, [{ id: "m-1", likes: 10 }]);
    insertRootRows(remoteB, pk, [{ id: "r-1", likes: 20 }]);
    auth.invalidateExternalTargetsCache();
    const failingR2 = {
      ...hB.bucket,
      async get(key) {
        if (key === auth.R2_EXTERNAL_TARGETS_KEY) throw new Error("r2 config read boom");
        return hB.bucket.get(key);
      }
    };
    const merged = await runWithDb(hB.d1, () =>
      commentsModule.listRootCommentsPage(hB.d1, pk, { limit: 20, offset: 0 }, failingR2)
    );
    assert.equal(merged.degraded, true, "R2 单边配置源失败（K-way 归并）同样必须 degraded");
    assert.equal(merged.hasMore, true, "必须保留 hasMore 允许调用方重试");
    assert.equal(merged.nextCursor, undefined, "绝不得签发可能跳过缺失外库的游标");
    assert.ok(
      merged.data.some(row => row.id === "r-1"),
      "仍应走多源归并并返回外部库的行（证明 degraded 来自配置源故障而非外库查询失败）"
    );
  } finally {
    hB.restore();
  }

  // C) 源码：partialFailure 必须传播到 targetDiscoveryFailed，并初始化 K-way 的 anyRemoteFailed
  const commentsSrc = readFileSync(path.join(workerSrc, "services", "comments.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    commentsSrc,
    /targets: \[\] as ExternalStorageTarget\[\],\s*failed: true,\s*partialFailure: true\s*\}\)\);\s*\n\s*offloadTargets = discovery\.targets;\s*\n\s*targetDiscoveryFailed = discovery\.failed \|\| discovery\.partialFailure;/
  );
  assert.match(commentsSrc, /let anyRemoteFailed = targetDiscoveryFailed;/);
  // auth 的 failed 语义不得改动（单边失败仍 failed:false）
  const authSrc = readFileSync(path.join(workerSrc, "routes", "auth.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    authSrc,
    /failed: false,\s*partialFailure: anyReadFailed/,
    "auth 的 failed 契约必须保持不变"
  );
});

// ---------------------------------------------------------------------------
// [R6] 第八轮：外部库 blob 降级透传 / 探测 unknown / 正文 offload 清理主 R2
// ---------------------------------------------------------------------------
test("[R6A] getChildCommentsDetailed：前置外库失败或配置 partialFailure 后命中外库旧 blob 必须 degraded，路由 no-store", async () => {
  const auth = workerModules.auth;
  const pk = "answer:r6a-blob";
  const blobDdl = `
    CREATE TABLE child_comment_blobs (
      root_id TEXT PRIMARY KEY,
      content_pk TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      complete INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `;
  const remoteFirst = new Database(":memory:");
  ensureRemoteRootTable(remoteFirst);
  remoteFirst.exec(blobDdl);
  const remoteSecond = new Database(":memory:");
  ensureRemoteRootTable(remoteSecond);
  remoteSecond.exec(blobDdl);
  remoteSecond.prepare(`
    INSERT INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at)
    VALUES (?, ?, ?, 1, ?)
  `).run(
    "r6a-root",
    pk,
    JSON.stringify({ children: [{ id: "ext-blob-1", content_md: "old blob reply" }], complete: true }),
    NOW_ISO
  );

  const h = makeMultiSourcePagingHarness(pk, [
    { id: "r6a-first", endpointUrl: "https://r6a-first.example.com", sqlite: remoteFirst },
    { id: "r6a-second", endpointUrl: "https://r6a-second.example.com", sqlite: remoteSecond }
  ]);
  const callChildrenRoute = (db, bucket) =>
    runWithDb(db, () =>
      workerModules.contentsRoute.contentRoutes.__call(
        "GET",
        "/:pk/comments/:rootId/children",
        { params: { pk, rootId: "r6a-root" }, url: "https://app.example/api/contents/x/comments/r6a-root/children" },
        { DB: db, BUCKET: bucket, ALLOWED_ORIGIN: "https://app.example" }
      )
    );

  try {
    // A) 前置外库整库读取失败 → 回退命中后续外库的旧 blob：必须 degraded，
    //    否则路由会下发 30s stale 缓存把陈旧楼中楼写进边缘
    h.failEndpoints.add("https://r6a-first.example.com");
    const multi = await runWithDb(h.d1, () =>
      commentsModule.getChildCommentsDetailed(h.bucket, "r6a-root", h.d1)
    );
    assert.equal(multi.degraded, true, "前置外库读取失败后命中的后续外库旧 blob 必须标 degraded");
    assert.deepEqual(Array.from(multi.data.map(child => child.id)), ["ext-blob-1"]);

    const routeA = await callChildrenRoute(h.d1, h.bucket);
    assert.equal(routeA.status, 200);
    assert.equal(routeA.headers["cache-control"], "no-store", "降级楼中楼绝不能进边缘缓存");
    assert.equal(routeA.body.degraded, true);
    assert.deepEqual(Array.from(routeA.body.data.map(child => child.id)), ["ext-blob-1"]);

    // B) 配置源单边失败（D1 读抛错 + R2 有配置）命中外库 blob：partialFailure 同样必须 degraded
    h.failEndpoints.clear();
    auth.invalidateExternalTargetsCache();
    const failingD1 = {
      prepare: sql => {
        if (/FROM app_settings/i.test(sql)) throw new Error("d1 config read boom");
        return h.d1.prepare(sql);
      },
      batch: stmts => h.d1.batch(stmts)
    };
    const partial = await runWithDb(failingD1, () =>
      commentsModule.getChildCommentsDetailed(h.bucket, "r6a-root", failingD1)
    );
    assert.equal(partial.degraded, true, "配置源单边失败时命中的外库 blob 必须标 degraded");
    assert.deepEqual(Array.from(partial.data.map(child => child.id)), ["ext-blob-1"]);
    const routeB = await callChildrenRoute(failingD1, h.bucket);
    assert.equal(routeB.headers["cache-control"], "no-store");
    assert.equal(routeB.body.degraded, true);

    // C) 健康对照：配置与全部外库读取正常时命中权威 blob 不得误标 degraded
    auth.invalidateExternalTargetsCache();
    const healthy = await runWithDb(h.d1, () =>
      commentsModule.getChildCommentsDetailed(h.bucket, "r6a-root", h.d1)
    );
    assert.equal(healthy.degraded, false, "无任何读取故障时命中外库权威 blob 不得误标 degraded");
  } finally {
    h.restore();
  }

  // D) 源码：blob 出口必须透传 degraded: r2ReadFailed（与其余三个出口一致）
  const commentsSrc = readFileSync(path.join(workerSrc, "services", "comments.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    commentsSrc,
    /if \(blob\.status === "ok" && \(blob\.complete \|\| blob\.children\.length > 0\)\) \{\s*\n\s*return \{ data: blob\.children, degraded: r2ReadFailed \};/,
    "外部库 blob 出口必须透传 degraded: r2ReadFailed"
  );
});

test("[R6B] 外部库配置读取失败：probeIncompleteLiveRoot 返回 unknown，root-comments 降级且绝不签发 has_incomplete_roots:false", async () => {
  const auth = workerModules.auth;
  const pk = "answer:r6b-probe";
  const remote = new Database(":memory:");
  ensureRemoteRootTable(remote);
  const h = makeMultiSourcePagingHarness(pk, [
    { id: "r6b-ext", endpointUrl: "https://r6b-ext.example.com", sqlite: remote }
  ]);
  const callRootComments = (db, bucket) =>
    runWithDb(db, () =>
      workerModules.contentsRoute.contentRoutes.__call(
        "GET",
        "/:pk/root-comments",
        {
          params: { pk },
          url: `https://app.example/api/contents/${encodeURIComponent(pk)}/root-comments?live_only=1`
        },
        { DB: db, BUCKET: bucket, ALLOWED_ORIGIN: "https://app.example" }
      )
    );

  try {
    insertRootRows(h.sqlite, pk, [{ id: "m-1", likes: 10 }]);

    // 0) 健康基线：配置可读且无未完成活根 → probe complete，路由仍可签发 false（不得破坏既有契约）
    const healthyProbe = await runWithDb(h.d1, () => commentsModule.probeIncompleteLiveRoot(h.d1, pk, h.bucket));
    assert.equal(healthyProbe, "complete");
    const healthyRes = await callRootComments(h.d1, h.bucket);
    assert.equal(healthyRes.body.degraded, undefined, "健康页不得带 degraded");
    assert.equal(healthyRes.body.has_incomplete_roots, false, "健康且无未完成根时仍可签发 false");

    // A) D1 + R2 双源失败（failed）：探测必须 unknown，路由降级且不得写 false
    auth.invalidateExternalTargetsCache();
    const failingD1 = {
      prepare: sql => {
        if (/FROM app_settings/i.test(sql)) throw new Error("d1 config read boom");
        return h.d1.prepare(sql);
      },
      batch: stmts => h.d1.batch(stmts)
    };
    const failingBucket = {
      ...h.bucket,
      async get(key) {
        if (key === auth.R2_EXTERNAL_TARGETS_KEY) throw new Error("r2 config read boom");
        return h.bucket.get(key);
      }
    };
    const probeA = await runWithDb(failingD1, () =>
      commentsModule.probeIncompleteLiveRoot(failingD1, pk, failingBucket)
    );
    assert.equal(probeA, "unknown", "配置双源读取失败时探测必须 unknown");
    const resA = await callRootComments(failingD1, failingBucket);
    assert.equal(resA.body.degraded, true, "配置读取失败时根评论分页必须 degraded");
    assert.notEqual(resA.body.has_incomplete_roots, false, "绝不得凭残缺目标列表签发 has_incomplete_roots:false");

    // B) 单边失败（partialFailure：D1 抛错 + R2 有配置）：同样必须 unknown / 不签发 false
    auth.invalidateExternalTargetsCache();
    const probeB = await runWithDb(failingD1, () =>
      commentsModule.probeIncompleteLiveRoot(failingD1, pk, h.bucket)
    );
    assert.equal(probeB, "unknown", "配置单边读取失败时探测同样必须 unknown");
    const resB = await callRootComments(failingD1, h.bucket);
    assert.equal(resB.body.degraded, true);
    assert.notEqual(resB.body.has_incomplete_roots, false, "单边失败时同样不得签发 has_incomplete_roots:false");
  } finally {
    h.restore();
  }

  // C) 源码：两处都必须改用 WithStatus 并在 failed / partialFailure 时 fail-closed
  const commentsSrc = readFileSync(path.join(workerSrc, "services", "comments.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    commentsSrc,
    /withDatabaseContext\(\(\) => listReadableCommentOffloadTargetsWithStatus\(bucket\)\)\.catch\(\(\) => \(\{\s*targets: \[\] as ExternalStorageTarget\[\],\s*failed: true,\s*partialFailure: true\s*\}\)\)/,
    "probeIncompleteLiveRoot 必须改用 WithStatus 且 catch 兜底按失败处理"
  );
  assert.match(
    commentsSrc,
    /if \(discovery\.failed \|\| discovery\.partialFailure\) return "unknown";/,
    "配置读取失败（双源或单边）时探测必须直接返回 unknown"
  );
  const contentsSrc = readFileSync(path.join(workerSrc, "routes", "contents.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    contentsSrc,
    /const discoveryUnreliable = degraded === true \|\| discovery\.failed \|\| discovery\.partialFailure;/,
    "路由必须把 degraded 与配置读取失败一起视为不可信"
  );
  assert.match(
    contentsSrc,
    /\} else if \(probeResult === "complete" && !discoveryUnreliable\) \{/,
    "只有配置可读且未降级时才允许签发 has_incomplete_roots:false"
  );
  assert.doesNotMatch(
    contentsSrc,
    /await listReadableCommentOffloadTargets\(c\.env\.BUCKET\)/,
    "live_only 分支不得再用丢弃错误状态的旧接口"
  );
});

test("[R6C] ingest 正文 offload：forceRewriteBody 清理主 R2 同 hash 遗留对象并失效边缘缓存；md/ 0 字节回退旧 key", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );

  const edgeStore = new Map();
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) {
        const hit = edgeStore.get(String(url));
        return hit === undefined ? undefined : new Response(hit);
      },
      async put(url, response) {
        edgeStore.set(String(url), await response.text());
      },
      async delete(url) {
        edgeStore.delete(String(url));
      }
    }
  };

  const { sqlite, d1 } = createMemoryDb();
  const PK = "answer:r6c-offload";
  const PK_MD = "answer:r6c-md";
  seedContent(sqlite, PK_MD);

  const target = {
    ...makeTursoTarget("r6c-ext", "https://r6c-ext.example.com"),
    syncScopes: ["contents"],
    storageRole: "offload"
  };
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);

  const store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target])]]);
  const bucket = {
    async head(key) {
      const value = store.get(key);
      return value === undefined ? null : { size: value.length };
    },
    async get(key) {
      const value = store.get(key);
      return value === undefined ? null : { httpEtag: `"${key}"`, async text() { return value; } };
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    }
  };

  // 内存 SQLite 充当远程 Turso：建表由 ensureRemoteCommentSchema 完成，正文写入/回读都走它
  const remote = new Database(":memory:");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith("https://r6c-ext.example.com")) {
      throw new Error(`unexpected fetch in r6c offload test: ${url}`);
    }
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remote.prepare(req.stmt.sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({
          type: "ok",
          response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
        });
      } else {
        const info = statement.run(...args);
        results.push({
          type: "ok",
          response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } }
        });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  const env = { DB: d1, BUCKET: bucket, API_SECRET: "r6c-secret", ALLOWED_ORIGIN: "https://app.example" };
  const waitUntil = [];
  const executionCtx = { waitUntil: p => waitUntil.push(p) };
  const ingestUrl = "https://app.example/api/ingest/content";
  const body = {
    sourceType: "answer",
    sourceId: "r6c-offload",
    title: "T",
    sourceUrl: "https://www.zhihu.com/question/1/answer/r6c-offload",
    contentHtml: "<p>offloaded body</p>"
  };
  const postContent = payload =>
    runWithDb(d1, () =>
      ingest.ingestRoutes.__call(
        "POST",
        "/content",
        { headers: { authorization: "Bearer r6c-secret" }, url: ingestUrl, executionCtx, body: payload },
        env
      )
    );
  const callDetail = pk =>
    runWithDb(d1, () =>
      workerModules.contentsRoute.contentRoutes.__call(
        "GET",
        "/:pk",
        { params: { pk }, url: `https://app.example/api/contents/${encodeURIComponent(pk)}` },
        env
      )
    );

  try {
    // 1) 正常入库：正文落外部扩容库，主 R2 不再写正文
    const first = await postContent(body);
    assert.equal(first.status, 200);
    assert.equal(first.body.offloadedTo, "r6c-ext", "正文应写入外部扩容库");
    const row = sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = ?`).get(PK);
    const htmlKey = `html/${PK}/${row.content_hash}`;
    const legacyKey = `html/${PK}`;
    assert.equal(store.has(htmlKey), false, "offload 成功后主 R2 不应再写正文");

    // 2) 模拟主 R2 遗留的同 hash 坏对象 + 边缘缓存里的旧正文（历史损坏修复场景）
    store.set(htmlKey, "<p>corrupt main r2</p>");
    edgeStore.set(`https://app.example/${encodeURIComponent(htmlKey)}`, "<p>corrupt main r2</p>");
    edgeStore.set(`https://app.example/${encodeURIComponent(legacyKey)}`, "<p>stale legacy</p>");

    // 3) 强制重写：必须清理主 R2 遗留对象并失效两层缓存，否则详情页永远读到旧/坏正文
    const repair = await postContent({ ...body, forceRewriteBody: true });
    assert.equal(repair.status, 200);
    assert.equal(
      store.has(htmlKey),
      false,
      "forceRewriteBody 必须删除主 R2 遗留的同 hash 对象，否则它会永久遮蔽外部库新正文"
    );
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(htmlKey)}`),
      false,
      "必须失效主 R2 正文 key 的边缘缓存"
    );
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(legacyKey)}`),
      false,
      "必须一并失效历史旧 key html/{pk} 的边缘缓存"
    );

    // 4) 详情页必须读到外部库新正文
    const detail = await callDetail(PK);
    assert.equal(detail.body.content.content_html, "<p>offloaded body</p>", "详情页必须读到外部库新正文");

    // 5) md/{pk}/{hash} 为 0 字节时必须继续回退 md/{pk}
    store.set(`md/${PK_MD}/h`, "");
    store.set(`md/${PK_MD}`, "legacy markdown");
    const mdDetail = await callDetail(PK_MD);
    assert.equal(mdDetail.body.content.content_md, "legacy markdown", "0 字节 md/{pk}/{hash} 不得阻断 md/{pk} 回退");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
    await Promise.allSettled(waitUntil);
  }
});

// ---------------------------------------------------------------------------
// [R7A] 第九轮：主 R2 删除失败不得吞错，必须降级走主 R2 覆盖写入；主 R2 也不可写时报错
// ---------------------------------------------------------------------------
test("[R7A] ingest 正文 offload：bucket.delete 失败必须降级走主 R2 覆盖写入并 purge；主 R2 也不可写时抛错（路由 500）", async () => {
  const auth = workerModules.auth;
  auth.invalidateExternalTargetsCache();
  auth.invalidateMainCommentCountCache();
  auth.resetRemoteSchemaCache();

  const sharedIndexUrl = await moduleUrlFor(sharedIndexPath);
  const ingest = await loadTs(
    path.join(workerSrc, "routes", "ingest.ts"),
    new Map([["hono", honoMockUrl], ["shared", sharedIndexUrl]])
  );

  const edgeStore = new Map();
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(url) {
        const hit = edgeStore.get(String(url));
        return hit === undefined ? undefined : new Response(hit);
      },
      async put(url, response) {
        edgeStore.set(String(url), await response.text());
      },
      async delete(url) {
        edgeStore.delete(String(url));
      }
    }
  };

  const { sqlite, d1 } = createMemoryDb();
  const PK = "answer:r7a-delete";
  const target = {
    ...makeTursoTarget("r7a-ext", "https://r7a-ext.example.com"),
    syncScopes: ["contents"],
    storageRole: "offload"
  };
  sqlite.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`)
    .run("external_storage_targets", JSON.stringify([target]), NOW_ISO);

  const store = new Map([[auth.R2_EXTERNAL_TARGETS_KEY, JSON.stringify([target])]]);
  const state = { deleteThrows: false, putThrows: false, deletes: [], puts: [] };
  const bucket = {
    async head(key) {
      const value = store.get(key);
      return value === undefined ? null : { size: value.length };
    },
    async get(key) {
      const value = store.get(key);
      return value === undefined ? null : { httpEtag: `"${key}"`, async text() { return value; } };
    },
    async put(key, value) {
      if (state.putThrows) throw new Error("r2 put boom");
      state.puts.push(key);
      store.set(key, String(value));
    },
    async delete(key) {
      state.deletes.push(key);
      if (state.deleteThrows) throw new Error("r2 delete boom");
      store.delete(key);
    }
  };

  const remote = new Database(":memory:");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith("https://r7a-ext.example.com")) {
      throw new Error(`unexpected fetch in r7a offload test: ${url}`);
    }
    const body = JSON.parse(String(init.body));
    const results = [];
    for (const req of body.requests) {
      if (req.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }
      const args = (req.stmt.args || []).map(arg => {
        if (!arg || arg.type === "null") return null;
        if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
        return String(arg.value);
      });
      const statement = remote.prepare(req.stmt.sql);
      if (statement.reader) {
        const cols = statement.columns().map(col => ({ name: col.name }));
        const rows = statement.all(...args).map(row => cols.map(col => tursoCell(row[col.name])));
        results.push({
          type: "ok",
          response: { type: "execute", result: { cols, rows, affected_row_count: 0, last_insert_rowid: null } }
        });
      } else {
        const info = statement.run(...args);
        results.push({
          type: "ok",
          response: { type: "execute", result: { cols: [], rows: [], affected_row_count: info.changes, last_insert_rowid: null } }
        });
      }
    }
    return { ok: true, status: 200, json: async () => ({ results }), text: async () => "" };
  };

  const env = { DB: d1, BUCKET: bucket, API_SECRET: "r7a-secret", ALLOWED_ORIGIN: "https://app.example" };
  const waitUntil = [];
  const executionCtx = { waitUntil: p => waitUntil.push(p) };
  const body = {
    sourceType: "answer",
    sourceId: "r7a-delete",
    title: "T",
    sourceUrl: "https://www.zhihu.com/question/1/answer/r7a-delete",
    contentHtml: "<p>offloaded body</p>"
  };
  const postContent = payload =>
    runWithDb(d1, () =>
      ingest.ingestRoutes.__call(
        "POST",
        "/content",
        {
          headers: { authorization: "Bearer r7a-secret" },
          url: "https://app.example/api/ingest/content",
          executionCtx,
          body: payload
        },
        env
      )
    );

  try {
    const first = await postContent(body);
    assert.equal(first.status, 200);
    assert.equal(first.body.offloadedTo, "r7a-ext");
    const row = sqlite.prepare(`SELECT content_hash FROM contents WHERE pk = ?`).get(PK);
    const htmlKey = `html/${PK}/${row.content_hash}`;
    const legacyKey = `html/${PK}`;
    assert.equal(store.has(htmlKey), false);

    // 1) 主 R2 删除失败：不得吞错，必须降级把正文覆盖写回主 R2 并 purge 两层缓存
    store.set(htmlKey, "<p>corrupt main r2</p>");
    edgeStore.set(`https://app.example/${encodeURIComponent(htmlKey)}`, "<p>corrupt main r2</p>");
    edgeStore.set(`https://app.example/${encodeURIComponent(legacyKey)}`, "<p>stale legacy</p>");
    state.deleteThrows = true;
    state.puts = [];

    const fallback = await postContent({ ...body, forceRewriteBody: true });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.offloadedTo, undefined, "删除失败必须降级回主 R2，不得继续声称已 offload");
    assert.deepEqual(Array.from(state.puts), [htmlKey], "降级路径必须覆盖写入主 R2 同 hash key");
    assert.equal(store.get(htmlKey), "<p>offloaded body</p>", "主 R2 必须被覆盖成新正文");
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(htmlKey)}`),
      false,
      "降级写入后必须 purge 正文 key 的边缘缓存"
    );
    assert.equal(
      edgeStore.has(`https://app.example/${encodeURIComponent(legacyKey)}`),
      false,
      "降级写入后必须一并 purge 历史旧 key 的边缘缓存"
    );

    // 2) 主 R2 删除与写入都失败：必须向上抛错（真实路由返回 500），绝不假成功
    state.putThrows = true;
    await assert.rejects(
      () => postContent({ ...body, forceRewriteBody: true }),
      /r2 put boom/,
      "主 R2 不可写时必须抛错供修复脚本重试"
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
    auth.invalidateExternalTargetsCache();
    auth.resetRemoteSchemaCache();
    await Promise.allSettled(waitUntil);
  }

  // 3) 源码：delete 上不得再挂 .catch(() => {})
  const ingestSrc = readFileSync(path.join(workerSrc, "routes", "ingest.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(ingestSrc, /await bucket\.delete\(`html\/\$\{pk\}\/\$\{targetHash\}`\);/);
  assert.doesNotMatch(
    ingestSrc,
    /bucket\.delete\(`html\/\$\{pk\}\/\$\{targetHash\}`\)\.catch/,
    "主 R2 删除失败绝不能被吞掉"
  );
});

test("[AUDIT-R5F] 详情正文读侧契约：两处读取都带 validateForCache，缓存命中同样校验并自愈（不轮换缓存键）", async () => {
  const contentsSrc = readFileSync(path.join(workerSrc, "routes", "contents.ts"), "utf8").replace(/\r\n/g, "\n");
  const cacheSrc = readFileSync(path.join(workerSrc, "utils", "r2-cache.ts"), "utf8").replace(/\r\n/g, "\n");
  // 1) 详情页两处正文读取都必须带 validateForCache：0 字节空正文不得进 1 年 immutable 缓存
  assert.equal(
    (contentsSrc.match(/validateForCache: text => text\.length > 0/g) || []).length,
    2,
    "带 hash 的新 key 与历史旧 key 读取都必须校验"
  );

  // 2) r2-cache：内存命中与边缘命中都必须校验，无效条目驱逐/删除后穿透回源
  assert.match(cacheSrc, /async function isCacheTextValid\(/);
  assert.match(
    cacheSrc,
    /const fromMemory = readMemory\(memKey, bucket\);\s*\n\s*if \(fromMemory !== null\) \{\s*\n\s*if \(await isCacheTextValid\(fromMemory, opts\.validateForCache\)\) return fromMemory;[\s\S]{0,220}evictMemory\(memKey\);\s*\n\s*\}/,
    "内存命中的无效条目必须驱逐并继续回源"
  );
  assert.match(
    cacheSrc,
    /const text = await hit\.text\(\);\s*\n\s*if \(await isCacheTextValid\(text, opts\.validateForCache\)\) \{[\s\S]{0,340}return text;\s*\n\s*\}/,
    "边缘命中的无效条目不得直接返回"
  );
  assert.match(cacheSrc, /await \(edge as any\)\.delete\?\.\(cacheUrl\)/, "无效的边缘条目必须被删除以自愈跨机房旧缓存");
  assert.match(
    cacheSrc,
    /if \(!\(await isCacheTextValid\(text, opts\.validateForCache\)\)\) return text;/,
    "回源路径必须复用同一个校验 helper"
  );

  // 3) 自愈不得靠轮换缓存键版本：那会让全球合法热正文的 1 年缓存冷启动失效
  assert.doesNotMatch(contentsSrc, /cacheVersion/, "详情正文读取不得引入 cacheVersion 轮换");
});

test("[AUDIT-R8-3-Worker] images.ts toFetchableUrl 兼容数字/十六进制字符引用（&#38; / &#x26;）", async () => {
  const imagesSrc = readFileSync(path.join(workerSrc, "services", "images.ts"), "utf8").replace(/\r\n/g, "\n");
  const imagesJs = ts.transpileModule(imagesSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  const extractFn = (src, name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `缺少函数 ${name}`);
    const end = src.indexOf("\n}\n", start);
    assert.ok(end >= 0, `函数 ${name} 未闭合`);
    return src.slice(start, end + 3);
  };
  const wCtx = vm.createContext({ URL });
  vm.runInContext(`${extractFn(imagesJs, "isZhihuImageUrl")}\n${extractFn(imagesJs, "toFetchableUrl")}\nglobalThis.__fetchable = toFetchableUrl;`, wCtx);
  assert.equal(
    wCtx.__fetchable("https://pic.zhimg.com/v2-abc.jpg?source=1&#38;sig=xyz"),
    new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString()
  );
  assert.equal(
    wCtx.__fetchable("https://pic.zhimg.com/v2-abc.jpg?source=1&#038;sig=xyz"),
    new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString()
  );
  assert.equal(
    wCtx.__fetchable("https://pic.zhimg.com/v2-abc.jpg?source=1&#x26;sig=xyz"),
    new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString()
  );
  assert.equal(
    wCtx.__fetchable("https://pic.zhimg.com/v2-abc.jpg?source=1&#x0026;sig=xyz"),
    new URL("https://pic.zhimg.com/v2-abc.jpg?source=1&sig=xyz").toString()
  );
  assert.ok(
    imagesSrc.includes('src.trim().replace(/&(?:amp|#0*38|#x0*26);/gi, "&")'),
    "images.ts toFetchableUrl 必须兼容数字/十六进制字符引用（含前导零）"
  );
});
