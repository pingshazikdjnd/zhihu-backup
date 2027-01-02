#!/usr/bin/env node
/**
 * 本地全量备份 → Cloudflare D1 + R2 上云工具（默认纯只读预检）
 *
 * 设计原则：
 *   1. 默认模式（无参数 / --dry-run）100% 只读：只扫描本地 D1/R2 与 bundle 目录，
 *      估算分片数/对象数/耗时，明确打印后续命令；不写任何文件、不发任何网络请求。
 *   2. --export-only：只读读取本地 Miniflare D1/R2，生成
 *        data/cf-upload-bundle/d1-chunks/chunk-NNNN.sql
 *        data/cf-upload-bundle/0000_wipe_remote_tables.sql
 *        data/cf-upload-bundle/r2-manifest.jsonl（零拷贝，直接指向 blobs/<blob_id>）
 *      不复制任何 blob，不占双倍磁盘。
 *   3. --execute-remote --confirm-wipe-remote：两个 flag 缺一不可，才会真正
 *      清空线上 D1/R2 并断点续传导入。每片 SQL / 每个 R2 key 成功后写
 *      data/cf-upload-bundle/upload-progress.json，中断重跑自动跳过已完成项。
 *
 * 安全约定：
 *   - 本地 SQLite 一律 { readonly: true, fileMustExist: true } + PRAGMA query_only = ON；
 *   - 不读取/打印 .env* / .dev.vars / INPUT.json / zhihu_cookie 明文；
 *   - 不打印 CF_API_TOKEN / CF_ACCOUNT_ID 值，只打印“已配置/未配置”；
 *   - 任何 --remote 操作只会在 --execute-remote --confirm-wipe-remote 同时出现时发生。
 *
 * 用法：
 *   node scripts/upload-to-cloudflare.mjs                 # 纯只读预检
 *   node scripts/upload-to-cloudflare.mjs --dry-run       # 同上
 *   node scripts/upload-to-cloudflare.mjs --export-only   # 本地打包到 data/cf-upload-bundle
 *   node scripts/upload-to-cloudflare.mjs --execute-remote --confirm-wipe-remote
 *
 * 可选参数：
 *   --concurrency=16       R2 上传并发（默认 16，wrangler 回退模式内部上限 8）
 *   --chunk-rows=2000      每片最多行数
 *   --chunk-mb=5           每片最多 MB
 *   --skip-r2-wipe         跳过“清空线上 R2 旧对象”（仅 API 凭据缺失时使用）
 *   --force-wipe           即使已有导入进度也重新清空线上（危险，需显式指定）
 *   --json                 预检结果以 JSON 输出（仅 dry-run）
 *   --help
 *
 * 环境变量（仅 execute 模式需要）：
 *   CF_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID
 *   CF_API_TOKEN  / CLOUDFLARE_API_TOKEN
 *   未配置时：D1 走 wrangler CLI；R2 上传也回退 wrangler（较慢），
 *   但“清空线上 R2 全部旧对象”无法用 wrangler 3 枚举，需 --skip-r2-wipe。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  CORE_D1_TABLES,
  MAX_FREE_CF_SHARDS,
  buildDryRunFollowUpCommands,
  buildWranglerError,
  computeCloudAccountFingerprint,
  computeCloudTargetFingerprint,
  exportCommentShards,
  loadCloudUploadProgress,
  planCommentShards,
  planRemoteR2ResumeListing,
  readJsonProgressFile,
  readWranglerD1DatabaseId,
  redactSecrets,
  resolveBundleR2WipeScope,
  resolveS3DoneLogPath,
  resolveSkipDoneImageTasksOption,
  runPool,
  uploadCommentsToTurso,
  uploadManifestToS3,
  validateAndBindShardProgress,
  withRetry as sharedWithRetry
} from "./lib/federated-upload.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const WORKER_DIR = path.join(ROOT, "apps", "worker");
const D1_STATE_DIR = path.join(WORKER_DIR, ".wrangler", "state", "v3", "d1", "miniflare-D1DatabaseObject");
const R2_STATE_DIR = path.join(WORKER_DIR, ".wrangler", "state", "v3", "r2", "miniflare-R2BucketObject");
const R2_BLOB_DIR = path.join(WORKER_DIR, ".wrangler", "state", "v3", "r2", "zhihu-backup-storage", "blobs");

const BUNDLE_DIR = path.join(ROOT, "data", "cf-upload-bundle");
const CHUNK_DIR = path.join(BUNDLE_DIR, "d1-chunks");
const SHARD_ROOT_DIR = path.join(BUNDLE_DIR, "d1-shards");
const WIPE_SQL_PATH = path.join(BUNDLE_DIR, "0000_wipe_remote_tables.sql");
const MANIFEST_PATH = path.join(BUNDLE_DIR, "r2-manifest.jsonl");
const PROGRESS_PATH = path.join(BUNDLE_DIR, "upload-progress.json");
const R2_DONE_LOG = path.join(BUNDLE_DIR, "r2-done.log");
const TURSO_PROGRESS_PATH = path.join(BUNDLE_DIR, "turso-progress.json");
const S3_DONE_LOG = path.join(BUNDLE_DIR, "s3-done.log");
const BUNDLE_META_PATH = path.join(BUNDLE_DIR, "bundle-meta.json");

const DB_NAME = "zhihu-backup";
const BUCKET_NAME = "zhihu-backup-storage";
const CF_API_BASE = "https://api.cloudflare.com/client/v4";

const MAX_STATEMENT_BYTES = 90 * 1024; // D1 单条 SQL 上限 100 KB，留 10 KB 余量
const MAX_SINGLE_STATEMENT_HARD_BYTES = 98 * 1024; // D1 单条单行语句硬上限校验（接近 100 KB 时显式阻断）
const D1_FREE_DAILY_WRITES = 100_000;  // D1 免费计划每日写入行数
const D1_FREE_DB_LIMIT = 500 * 1024 ** 2; // D1 免费计划单库上限 500 MB

// 导出顺序：严格按外键依赖从父到子
const EXPORT_TABLES = [
  "contents",
  "image_tasks",
  "content_versions",
  "comments",
  "comment_versions",
  "comment_threads",
  "collections",
  "collection_items",
  "collection_snapshots",
  "upvotes",
  "followed_users",
  "change_events",
  "app_settings",
  "sync_runs"
];

// 清空顺序：外键逆序
const WIPE_ORDER = [
  "change_events",
  "comment_threads",
  "comment_versions",
  "comments",
  "content_versions",
  "collection_snapshots",
  "collection_items",
  "collections",
  "upvotes",
  "followed_users",
  "sync_runs",
  "image_tasks",
  "contents"
];

// app_settings 采用明确白名单（默认空集）：线上运行态配置（sync_config / external_storage_targets /
// zhihu_cookie / fallback_ai_api_key / cookie_write_token / zhihu_username / comment_refresh_queue /
// 各类游标与锁）全部由线上侧维护，本地导出绝不把本地旧值回填覆盖线上运行态。
const APP_SETTINGS_EXPORT_KEYS = [];

// 清空线上 app_settings 时必须保留的键：线上登录凭据、上传口令、账号名、外部存储目标、
// 同步策略、评论补采队列、断点游标、Apify 运行态、AI 每日预算与分布式同步锁。
// 这些都属于「远端运行态」，清空后不能回填本地值，否则线上会立即失去登录态或锁状态。
const APP_SETTINGS_PRESERVE_ON_WIPE = [
  "zhihu_cookie",
  "zhihu_username",
  "fallback_ai_api_key",
  "cookie_write_token",
  "external_storage_targets",
  "sync_config",
  "comment_refresh_queue",
  "upvotes_cursor",
  "apify_last_run",
  "ai_daily_neuron_budget",
  "sync_lock"
];

/** 仅导出白名单内的 app_settings 键（纯函数：供回归测试隔离执行） */
function shouldExportAppSetting(key) {
  return APP_SETTINGS_EXPORT_KEYS.includes(String(key));
}

const R2_PRESERVED_EXACT_KEYS = [
  "meta/external_storage_targets.json",
  "meta/sync_config.json"
];
const R2_PRESERVED_PREFIXES = [
  "meta/ai-budget/",
  "meta/ai-fail/"
];
// 本地计算缓存对象：禁止从本地导出上传到线上（例如本地 280 万行 comments 的 stats_cache
// 会污染线上 /api/stats 与 overflow 阈值判定）；但步骤 A2 清空远端旧缓存时仍允许删掉让线上重算。
const R2_EXPORT_EXCLUDED_EXACT_KEYS = [
  "meta/stats_cache.json",
  "meta/questions_page1.json"
];

/**
 * R2 远端运行态保留规则（与 D1 APP_SETTINGS_PRESERVE_ON_WIPE 对齐）：
 * 保护线上外部存储密钥、同步配置及 AI 预算/冷却对象，上云清空时跳过删除。
 */
function isPreservedRemoteR2Key(key) {
  const k = String(key || "");
  if (!k) return false;
  if (R2_PRESERVED_EXACT_KEYS.includes(k)) return true;
  return R2_PRESERVED_PREFIXES.some((prefix) => k.startsWith(prefix));
}

/** 导出/预检阶段需要排除的 R2 键：包含受保护的远端运行态对象 + 本地派生缓存对象 */
function shouldExcludeR2KeyFromExport(key) {
  const k = String(key || "");
  if (!k) return false;
  if (isPreservedRemoteR2Key(k)) return true;
  return R2_EXPORT_EXCLUDED_EXACT_KEYS.includes(k);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const VALID_PROFILES = new Set(["full", "cf-core", "cf-sharded", "federated"]);
const explicitFlags = {
  maxShardMb: false,
  concurrency: false,
  chunkRows: false,
  chunkMb: false,
  tursoBatchRows: false
};
const opts = {
  dryRun: false,
  exportOnly: false,
  executeRemote: false,
  confirmWipeRemote: false,
  skipR2Wipe: false,
  wipeUnlistedR2Prefixes: false,
  forceWipe: false,
  allowMissingBlobs: false,
  json: false,
  help: false,
  concurrency: 16,
  chunkRows: 2000,
  chunkMb: 5,
  profile: "full",
  maxShardMb: 360,
  r2Prefixes: null,
  skipDoneFlag: false,
  includeDoneFlag: false,
  executeShard: null,
  targetDb: "",
  resetShardProgress: false,
  resetTursoProgress: false,
  uploadTurso: false,
  tursoIncludeChildBlobs: false,
  tursoBatchRows: 200,
  uploadS3: false,
  s3Prefixes: ["images"]
};

for (const arg of argv) {
  if (arg === "--dry-run") opts.dryRun = true;
  else if (arg === "--export-only") opts.exportOnly = true;
  else if (arg === "--execute-remote") opts.executeRemote = true;
  else if (arg === "--confirm-wipe-remote") opts.confirmWipeRemote = true;
  else if (arg === "--skip-r2-wipe") opts.skipR2Wipe = true;
  else if (arg === "--wipe-unlisted-r2-prefixes") opts.wipeUnlistedR2Prefixes = true;
  else if (arg === "--force-wipe") opts.forceWipe = true;
  else if (arg === "--allow-missing-blobs") opts.allowMissingBlobs = true;
  else if (arg === "--skip-done-image-tasks") opts.skipDoneFlag = true;
  else if (arg === "--include-done-image-tasks") opts.includeDoneFlag = true;
  else if (arg === "--reset-shard-progress") opts.resetShardProgress = true;
  else if (arg === "--reset-turso-progress") opts.resetTursoProgress = true;
  else if (arg === "--upload-turso") opts.uploadTurso = true;
  else if (arg === "--turso-include-child-blobs") opts.tursoIncludeChildBlobs = true;
  else if (arg === "--upload-s3") opts.uploadS3 = true;
  else if (arg === "--json") opts.json = true;
  else if (arg === "--help" || arg === "-h") opts.help = true;
  else if (arg.startsWith("--profile=")) {
    const p = arg.split("=")[1] || "";
    if (!VALID_PROFILES.has(p)) {
      console.error(`[FATAL] 无效的 --profile=${p}（可选：full | cf-core | cf-sharded | federated）`);
      process.exit(2);
    }
    opts.profile = p;
  } else if (arg.startsWith("--max-shard-mb=")) {
    opts.maxShardMb = Math.max(20, Math.min(480, Number(arg.split("=")[1]) || 360));
    explicitFlags.maxShardMb = true;
  } else if (arg.startsWith("--r2-prefixes=")) {
    const raw = arg.slice("--r2-prefixes=".length);
    const list = raw.split(",").map(s => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
    if (!list.length || list.some(p => p.includes("/"))) {
      console.error("[FATAL] --r2-prefixes 必须为非空的顶级前缀名（逗号分隔、不含 /），例如 --r2-prefixes=html,childcomments");
      process.exit(2);
    }
    opts.r2Prefixes = list;
  } else if (arg.startsWith("--s3-prefixes=")) {
    const raw = arg.slice("--s3-prefixes=".length);
    const list = raw.split(",").map(s => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
    if (!list.length || list.some(p => p.includes("/"))) {
      console.error("[FATAL] --s3-prefixes 必须为非空的顶级前缀名（逗号分隔、不含 /），例如 --s3-prefixes=images");
      process.exit(2);
    }
    opts.s3Prefixes = list;
  } else if (arg.startsWith("--execute-shard=")) {
    const n = Number(arg.split("=")[1]);
    if (!Number.isInteger(n) || n <= 0) {
      console.error(`[FATAL] --execute-shard 必须为正整数（如 --execute-shard=1）`);
      process.exit(2);
    }
    opts.executeShard = n;
  } else if (arg.startsWith("--target-db=")) {
    opts.targetDb = arg.slice("--target-db=".length).trim();
  } else if (arg.startsWith("--turso-batch-rows=")) {
    opts.tursoBatchRows = Math.max(20, Math.min(1000, Number(arg.split("=")[1]) || 200));
    explicitFlags.tursoBatchRows = true;
  } else if (arg.startsWith("--concurrency=")) {
    opts.concurrency = Math.max(1, Math.min(64, Number(arg.split("=")[1]) || 16));
    explicitFlags.concurrency = true;
  } else if (arg.startsWith("--chunk-rows=")) {
    opts.chunkRows = Math.max(1, Number(arg.split("=")[1]) || 2000);
    explicitFlags.chunkRows = true;
  } else if (arg.startsWith("--chunk-mb=")) {
    opts.chunkMb = Math.max(1, Number(arg.split("=")[1]) || 5);
    explicitFlags.chunkMb = true;
  } else {
    console.error(`[FATAL] 未知参数：${arg}（用 --help 查看用法）`);
    process.exit(2);
  }
}

const isDedicatedAction = opts.executeShard !== null || opts.uploadTurso || opts.uploadS3;
if (!opts.dryRun && !opts.exportOnly && !opts.executeRemote && !isDedicatedAction) opts.dryRun = true;
let effectiveSkipDoneImageTasks;
try {
  effectiveSkipDoneImageTasks = resolveSkipDoneImageTasksOption({
    skipDoneFlag: opts.skipDoneFlag,
    includeDoneFlag: opts.includeDoneFlag,
    profile: opts.profile
  });
} catch (err) {
  console.error(`[FATAL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
const effectiveMainTables = opts.profile === "full" ? EXPORT_TABLES : CORE_D1_TABLES;
const effectiveR2PrefixSet = opts.r2Prefixes ? new Set(opts.r2Prefixes) : null;

if (opts.help) {
  console.log(`本地备份上云工具（支持纯 Cloudflare 单库/多 D1 分库 + 多云免费拼装）

默认（无参数）与 --dry-run：纯只读预检 + 开源部署路线自动评估（不写文件、不联网）
--export-only：生成 data/cf-upload-bundle 下的主 D1 分片 SQL、评论分片（cf-sharded）与 R2 清单
--execute-remote --confirm-wipe-remote：清空线上主 D1/R2 并断点续传导入（两个 flag 缺一不可）

开源上云档位 (--profile)：
  --profile=full        单 D1 全量导入（默认，适合总 D1 ≤ 450MB）
  --profile=cf-core     仅主 D1 核心表（不含评论表），适合轻量上云或后续增量走外部库
  --profile=cf-sharded  纯 Cloudflare 多 D1 分库：主 D1 放核心表，评论自动切为 ≤360MB 的多个分片目录
  --profile=federated   多云免费拼装：主 D1 放核心表，评论直传 Turso，图片直传 B2/外部 R2/Tigris

分片与联邦直传命令：
  --execute-shard=N --target-db=<name>   将 d1-shards/shard-NN 断点续传导入第 N 个 CF D1 库
    --reset-shard-progress               清除该目标库的旧分片断点后从头导入
  --upload-turso                         将本地评论 + comment_threads 批量直传 Turso（需 TURSO_URL / TURSO_AUTH_TOKEN）
    --turso-include-child-blobs          同时把 R2 childcomments/*.json 写入 Turso child_comment_blobs 表
    --turso-batch-rows=200               每批 Hrana pipeline 行数
    --reset-turso-progress               忽略本地源快照指纹变化并清空 Turso 断点后重传
  --upload-s3                            将指定前缀 R2 对象直传 B2/外部 R2/Tigris（需 S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY）
    --s3-prefixes=images                 上传到外部 S3 的前缀列表（逗号分隔，默认 images）

其他选项：
  --max-shard-mb=360        cf-sharded 每个评论分片的目标上限 MB（默认 360，安全低于 CF 500MB）
  --r2-prefixes=html,childcomments  限制主 R2 仅打包/上传指定顶级前缀（--execute-remote 默认也仅清空这些前缀）
  --wipe-unlisted-r2-prefixes       --execute-remote 时连同未列入 --r2-prefixes 的线上 R2 前缀一并清空（危险）
  --skip-done-image-tasks     跳过已完成的历史 image_tasks（非 full 档默认开启）
  --include-done-image-tasks  保留已完成的历史 image_tasks（避免上云后重同步历史文章全量重入队）
  --concurrency=16          R2 / S3 上传并发
  --chunk-rows=2000         分片最大行数
  --chunk-mb=5              分片最大 MB
  --skip-r2-wipe            跳过清空线上 R2（无 API 凭据时）
  --force-wipe              已有进度也强制重新清空线上（危险）
  --allow-missing-blobs     --export-only 存在缺失 blob 时仍生成 bundle
  --json                    预检 JSON 输出
`);
  process.exit(0);
}

if ([opts.exportOnly, opts.executeRemote, opts.executeShard !== null, opts.uploadTurso, opts.uploadS3].filter(Boolean).length > 1) {
  console.error("[FATAL] --export-only / --execute-remote / --execute-shard / --upload-turso / --upload-s3 每次只能执行其中一种模式。");
  process.exit(2);
}
if (opts.executeShard !== null && !opts.targetDb) {
  console.error("[FATAL] --execute-shard=N 必须配合 --target-db=<CF D1 数据库名> 使用。");
  process.exit(2);
}
if (opts.executeRemote && !opts.confirmWipeRemote) {
  console.error("[FATAL] 真上云必须同时提供 --execute-remote 和 --confirm-wipe-remote（双重确认，缺一不可）。");
  console.error("        如果只想本地打包，请使用 --export-only。");
  process.exit(2);
}
if (!opts.executeRemote && opts.confirmWipeRemote) {
  console.error("[FATAL] --confirm-wipe-remote 必须与 --execute-remote 一起使用。");
  process.exit(2);
}

const CHUNK_BYTES = Math.max(1024, opts.chunkMb * 1024 * 1024 - 64 * 1024); // 预留文件头/换行余量，确保成品 ≤ chunkMb
const CONCURRENCY = opts.concurrency;
const WRANGLER_CONCURRENCY = Math.min(CONCURRENCY, 8);

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------
const nf = new Intl.NumberFormat("en-US");
const fmtInt = (n) => nf.format(Number(n) || 0);

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i += 1;
  }
  return `${x.toFixed(2)} ${units[i]}`;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return `${m} 分 ${rest} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function discoverSqlite(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sqlite"))
    .map((f) => {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      return { file: p, name: f, size: st.size, mtimeMs: st.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files[0] || null;
}

function openReadonly(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    db.pragma("query_only = ON");
  } catch {
    /* ignore */
  }
  return db;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function tableInfo(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
  } catch {
    return [];
  }
}

function tableExists(db, table) {
  try {
    return !!db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
  } catch {
    return false;
  }
}

function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value)) return `X'${value.toString("hex")}'`;
  const s = String(value);
  if (s.includes("\u0000")) {
    // 含 NUL 的文本无法放进 SQL 字符串字面量，用 hex 再 CAST 回 TEXT
    return `CAST(X'${Buffer.from(s, "utf8").toString("hex")}' AS TEXT)`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows 上目标文件被占用时 rename 会失败：先保留 .bak 备份再退化为直接覆盖，
    // 防止断电/中断截断进度文件后完全不可恢复
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(file)) {
        fs.copyFileSync(file, `${file}.bak`);
      }
    } catch {
      /* ignore */
    }
    fs.writeFileSync(file, content);
    if (err && err.code !== "EPERM" && err.code !== "EEXIST" && err.code !== "EACCES") throw err;
  }
}

// ---------------------------------------------------------------------------
// 本地库探测与统计（只读）
// ---------------------------------------------------------------------------
const d1File = discoverSqlite(D1_STATE_DIR);
const r2File = discoverSqlite(R2_STATE_DIR);

if (!d1File) {
  console.error(`[FATAL] 找不到本地 D1 Miniflare SQLite：${D1_STATE_DIR}`);
  process.exit(1);
}
if (!r2File && !opts.dryRun && !opts.exportOnly) {
  // execute 模式只用 bundle，不依赖本地库；但保持提示
  console.warn("[WARN] 未找到本地 R2 Miniflare SQLite（execute 模式仅使用 bundle，可忽略）");
}

function readTableEstimates(db, tableList = EXPORT_TABLES) {
  const out = [];
  for (const table of tableList) {
    if (!tableExists(db, table)) continue;
    const cols = tableInfo(db, table);
    if (!cols.length) continue;
    const expr = cols
      .map((c) => `COALESCE(length(CAST(${quoteIdent(c.name)} AS TEXT)), 0)`)
      .join(" + ");
    const whereClause = table === "image_tasks" && effectiveSkipDoneImageTasks ? " WHERE status != 'done'" : "";
    let row;
    try {
      row = db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(${expr}), 0) AS bytes FROM ${quoteIdent(table)}${whereClause}`).get();
    } catch {
      row = { c: 0, bytes: 0 };
    }
    const overheadPerRow = cols.length * 8 + 24;
    const estimatedSqlBytes = Math.round(row.bytes * 1.12 + row.c * overheadPerRow);
    const byRows = Math.ceil(row.c / opts.chunkRows);
    const byBytes = Math.ceil(estimatedSqlBytes / CHUNK_BYTES);
    out.push({
      table,
      rows: row.c,
      textBytes: row.bytes,
      estimatedSqlBytes,
      estimatedChunks: Math.max(byRows, byBytes)
    });
  }
  return out;
}

function readR2Summary(db, prefixFilterSet = null) {
  const rows = safeAll(db, "SELECT key, size FROM _mf_objects");
  const summary = {
    totalCount: 0,
    totalBytes: 0,
    prefixes: {},
    skippedPreservedCount: 0,
    skippedFilteredCount: 0
  };
  for (const row of rows) {
    // 与 --export-only 清单口径一致：受保护的远端运行态对象与本地派生缓存不会被导出，
    // 预检也不得把它们计入待上传数量/容量/耗时。
    if (shouldExcludeR2KeyFromExport(row.key)) {
      summary.skippedPreservedCount += 1;
      continue;
    }
    const prefix = String(row.key).split("/")[0] || "(none)";
    if (prefixFilterSet && !prefixFilterSet.has(prefix)) {
      summary.skippedFilteredCount += 1;
      continue;
    }
    summary.totalCount += 1;
    summary.totalBytes += row.size;
    if (!summary.prefixes[prefix]) summary.prefixes[prefix] = { count: 0, bytes: 0 };
    summary.prefixes[prefix].count += 1;
    summary.prefixes[prefix].bytes += row.size;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// 模式一：纯只读预检
// ---------------------------------------------------------------------------
if (opts.dryRun) {
  const d1 = openReadonly(d1File.file);
  const r2 = r2File ? openReadonly(r2File.file) : null;

  const tables = readTableEstimates(d1, effectiveMainTables);
  const coreTablesSummary = opts.profile === "full" ? tables.filter(t => CORE_D1_TABLES.includes(t.table)) : tables;
  const coreRows = coreTablesSummary.reduce((a, t) => a + t.rows, 0);
  const coreEstSqliteBytes = Math.round(coreTablesSummary.reduce((a, t) => a + t.textBytes, 0) * 1.65 + coreRows * 140);
  const shardPlans = planCommentShards(d1, { maxShardMb: opts.maxShardMb });
  const totalRows = tables.reduce((a, t) => a + t.rows, 0);
  const estimatedSqlBytes = tables.reduce((a, t) => a + t.estimatedSqlBytes, 0);
  const estimatedChunks = tables.reduce((a, t) => a + t.estimatedChunks, 0);
  const r2Summary = r2 ? readR2Summary(r2, effectiveR2PrefixSet) : { totalCount: 0, totalBytes: 0, prefixes: {}, skippedPreservedCount: 0, skippedFilteredCount: 0 };

  const pageSize = d1.pragma("page_size", { simple: true }) || 0;
  const pageCount = d1.pragma("page_count", { simple: true }) || 0;
  const d1Bytes = pageSize * pageCount;

  const hasApi = !!(
    (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID) &&
    (process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN)
  );

  const d1Seconds = estimatedChunks * 4;
  const r2PerSecond = hasApi ? 80 : 2;
  const r2Seconds = Math.ceil(r2Summary.totalCount / r2PerSecond);

  const warnings = [];
  if (totalRows > D1_FREE_DAILY_WRITES) {
    warnings.push(
      `D1 免费计划每日只允许写入 10 万行，本次约 ${fmtInt(totalRows)} 行；单日导入会中途触发限额。` +
        "可升级 Workers Paid，或等 UTC 0 点后重跑同一命令续传（脚本会跳过已完成分片）。"
    );
  }
  if (d1Bytes > D1_FREE_DB_LIMIT * 0.9) {
    warnings.push(
      `本地 D1 已 ${fmtBytes(d1Bytes)}，接近免费计划单库 500 MB 上限（账户总存储 5 GB 不是单库上限）。`
    );
  }
  if (!hasApi) {
    warnings.push(
      "未配置 CF_ACCOUNT_ID + CF_API_TOKEN：R2 上传将逐个 spawn wrangler，约 2 对象/秒；且无法枚举删除线上 R2 旧对象。"
    );
  }

  const bundleExists = fs.existsSync(MANIFEST_PATH) && fs.existsSync(CHUNK_DIR);

  const oversizedShards = shardPlans.filter(s => s.oversized);
  if (oversizedShards.length > 0) {
    warnings.push(
      `发现 ${oversizedShards.length} 个评论分片预估超过上限（${oversizedShards.map(s => `${s.name}:${fmtBytes(s.estimatedSqliteBytes)}`).join(", ")}），` +
        "单篇超大热帖可能逼近 CF D1 单库 500 MB 上限，建议改用 --profile=federated（Turso 5 GB 单库）。"
    );
  }
  if (shardPlans.length > MAX_FREE_CF_SHARDS) {
    warnings.push(
      `纯 CF 评论分片数已达 ${shardPlans.length} 个（连同 1 个主库共需 ${shardPlans.length + 1} 个 D1），` +
        `已超出 Cloudflare 免费计划同账号 10 个 D1 数据库上限（最多 ${MAX_FREE_CF_SHARDS} 个评论分片）。` +
        "可尝试增大 --max-shard-mb（最高 480），或改用 --profile=federated（Turso 5 GB 单库）。"
    );
  }
  let skippedDoneImageTasksCount = 0;
  if (effectiveSkipDoneImageTasks && tableExists(d1, "image_tasks")) {
    try {
      skippedDoneImageTasksCount = Number(
        d1.prepare("SELECT COUNT(*) AS c FROM image_tasks WHERE status = 'done'").get()?.c || 0
      );
    } catch {
      skippedDoneImageTasksCount = 0;
    }
    if (skippedDoneImageTasksCount > 0) {
      warnings.push(
        `当前配置跳过 ${fmtInt(skippedDoneImageTasksCount)} 条已完成的历史 image_tasks（非 full 档默认跳过）。` +
          "上云后若对历史文章执行重同步，其正文图片将重新入队并按 SHA-256 去重核销；如需保留历史记录可追加 --include-done-image-tasks。"
      );
    }
  }

  const followUp = buildDryRunFollowUpCommands(opts, explicitFlags);
  const profileCommands = followUp.commands;

  const result = {
    mode: "dry-run",
    generatedAt: new Date().toISOString(),
    source: {
      d1Path: d1File.file,
      r2Path: r2File ? r2File.file : null,
      r2BlobDir: R2_BLOB_DIR,
      d1Bytes,
      bundleDir: BUNDLE_DIR,
      bundleExists
    },
    d1: {
      profile: opts.profile,
      tables,
      totalRows,
      estimatedSqlBytes,
      estimatedChunks,
      chunkRows: opts.chunkRows,
      chunkMb: opts.chunkMb,
      statementMaxBytes: MAX_STATEMENT_BYTES,
      skipDoneImageTasks: effectiveSkipDoneImageTasks,
      skippedDoneImageTasksCount,
      coreOnlyEstimate: {
        rows: coreRows,
        estimatedSqliteBytes: coreEstSqliteBytes
      },
      commentShardPlan: {
        maxShardMb: opts.maxShardMb,
        shardCount: shardPlans.length,
        maxFreeShardCount: MAX_FREE_CF_SHARDS,
        exceedsFreeShardLimit: shardPlans.length > MAX_FREE_CF_SHARDS,
        shards: shardPlans.map(s => ({
          name: s.name,
          contentCount: s.contentPks.length,
          commentRows: s.commentRows,
          threadRows: s.threadRows,
          estimatedSqliteBytes: s.estimatedSqliteBytes,
          oversized: Boolean(s.oversized)
        }))
      }
    },
    r2: r2Summary,
    credentials: {
      accountIdConfigured: !!(process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID),
      apiTokenConfigured: !!(process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN),
      apiMode: hasApi,
      note: hasApi
        ? "R2 走 Cloudflare REST API 直传 + 可枚举删除线上旧对象"
        : "未配置 CF_ACCOUNT_ID/CF_API_TOKEN：R2 上传回退 wrangler（慢），且清空线上 R2 需 --skip-r2-wipe"
    },
    estimates: {
      d1Seconds,
      r2ObjectsPerSecond: r2PerSecond,
      r2Seconds,
      totalSeconds: d1Seconds + r2Seconds
    },
    warnings,
    commands: profileCommands
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    d1.close();
    if (r2) r2.close();
    process.exit(0);
  }

  console.log("");
  console.log("=".repeat(74));
  console.log("Cloudflare 上云 · 纯只读预检（0 写入 / 0 网络请求）");
  console.log("=".repeat(74));
  console.log(`D1  SQLite：${d1File.file}`);
  if (r2File) console.log(`R2  SQLite：${r2File.file}`);
  console.log(`Bundle 目录：${BUNDLE_DIR}${bundleExists ? "（已存在旧产物，--export-only 会重建）" : "（尚不存在，--export-only 时创建）"}`);
  console.log("");

  console.log("一、D1 分片预估");
  console.log("  表名                     行数        文本量       预估 SQL 体积   预估分片");
  for (const t of tables) {
    console.log(
      `  ${t.table.padEnd(22)} ${fmtInt(t.rows).padStart(10)}  ${fmtBytes(t.textBytes).padStart(10)}  ${fmtBytes(t.estimatedSqlBytes).padStart(13)}  ${String(t.estimatedChunks).padStart(6)}`
    );
  }
  console.log(
    `  合计：${fmtInt(totalRows)} 行，${fmtBytes(estimatedSqlBytes)}，预计 ${fmtInt(estimatedChunks)} 个分片（每片 ≤${opts.chunkRows} 行 / ≤${opts.chunkMb} MB，单条 INSERT ≤90 KB）`
  );
  console.log(`  D1 当前逻辑大小：${fmtBytes(d1Bytes)}（Cloudflare D1 免费单库 500 MB / 同账号 10 库共 5 GB）`);
  console.log("");

  console.log("  开源免费上云档位评估（当前档位：--profile=" + opts.profile + "）：");
  console.log(`    · 核心主库（不含评论）：约 ${fmtInt(coreRows)} 行 / ${fmtBytes(coreEstSqliteBytes)}（远低于单 D1 500 MB 上限）`);
  if (shardPlans.length > 0) {
    const exceedTag = shardPlans.length > MAX_FREE_CF_SHARDS ? "（已超免费 10 库上限！）" : "";
    console.log(
      `    · 纯 CF 多 D1 分片（--profile=cf-sharded，每片 ≤${opts.maxShardMb} MB）：评论需拆 ${shardPlans.length} 个分片库（共需 ${shardPlans.length + 1}/10 个免费 D1）${exceedTag}`
    );
    for (const s of shardPlans.slice(0, 10)) {
      console.log(
        `        - ${s.name}: ${fmtInt(s.contentPks.length)} 篇内容 / ${fmtInt(s.commentRows)} 根评论 / ${fmtInt(s.threadRows)} 线程 / 预估 ${fmtBytes(s.estimatedSqliteBytes)}`
      );
    }
    if (shardPlans.length > 10) {
      console.log(`        …… 另有 ${shardPlans.length - 10} 个分片未展开`);
    }
    console.log(
      `    · 多云免费拼装（--profile=federated）：主 D1 放核心表 + Turso 5 GB 单库一次性直传全部评论 + B2/外部 R2/Tigris 放图片`
    );
  }
  console.log("");

  console.log("二、R2 待上传对象预估（来自本地 _mf_objects 活跃对象，已排除磁盘孤立 blob）");
  for (const [prefix, v] of Object.entries(r2Summary.prefixes).sort((a, b) => b[1].count - a[1].count)) {
    console.log(`  ${prefix.padEnd(16)} ${fmtInt(v.count).padStart(8)} 个  ${fmtBytes(v.bytes)}`);
  }
  console.log(`  合计：${fmtInt(r2Summary.totalCount)} 个对象 / ${fmtBytes(r2Summary.totalBytes)}（Cloudflare R2 免费 10 GB）`);
  console.log("");

  console.log("三、凭据与路径");
  console.log(`  CF_ACCOUNT_ID：${result.credentials.accountIdConfigured ? "已配置" : "未配置"}`);
  console.log(`  CF_API_TOKEN ：${result.credentials.apiTokenConfigured ? "已配置" : "未配置"}`);
  console.log(`  模式：${result.credentials.note}`);
  console.log("");

  console.log("四、耗时粗估");
  console.log(`  D1 导入：约 ${fmtDuration(d1Seconds)}（${fmtInt(estimatedChunks)} 片 × 约 4 秒）`);
  console.log(`  R2 上传：约 ${fmtDuration(r2Seconds)}（${hasApi ? "REST API 约 80 对象/秒" : "wrangler 回退约 2 对象/秒"}）`);
  console.log(`  合计：约 ${fmtDuration(d1Seconds + r2Seconds)}（不含线上清空旧对象的时间）`);
  console.log("");

  console.log("五、风险提示");
  if (!warnings.length) {
    console.log("  未发现容量/凭据风险。");
  } else {
    for (const w of warnings) console.log(`  - ${w}`);
  }
  console.log("");

  console.log("六、后续命令（当前预检没有执行任何一步）");
  if (opts.profile === "cf-sharded") {
    console.log("  [纯 Cloudflare 多 D1 路线]");
    console.log(`  1) 导出主 D1 核心表 + 评论分片（每片 ≤${opts.maxShardMb} MB）：`);
    console.log(`     ${followUp.exportCmd}`);
    console.log("  2) 上传主 D1 核心表 + 主 R2：");
    console.log(`     ${followUp.executeRemoteCmd}`);
    console.log("  3) 按序上传各评论分片 D1（撞每日 10 万行限额后次日重跑自动续传），并在 /settings 填为 Cloudflare D1：");
    console.log(`     ${followUp.executeShardCmd}`);
  } else if (opts.profile === "federated") {
    console.log("  [多云免费拼装路线：CF 主 D1 + Turso 评论 + B2/外部 R2/Tigris 图片]");
    console.log("  1) 仅导出主 D1 核心表 + 主 R2（默认过滤图片：--r2-prefixes=html,childcomments）：");
    console.log(`     ${followUp.exportCmd}`);
    console.log("  2) 上传主 D1 核心表 + 主 R2：");
    console.log(`     ${followUp.executeRemoteCmd}`);
    console.log("  3) 批量直传全部评论到 Turso（需设置 TURSO_URL / TURSO_AUTH_TOKEN）：");
    console.log(`     ${followUp.uploadTursoCmd}`);
    console.log("  4) 直传图片到 Backblaze B2 / 外部 R2 / Tigris（需设置 S3_ENDPOINT / S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY）：");
    console.log(`     ${followUp.uploadS3Cmd}`);
  } else {
    console.log("  1) 本地打包（只读本地库，生成 SQL 分片与 R2 清单，不联网）：");
    console.log(`     ${followUp.exportCmd}`);
    console.log("  2) 等人工确认后真上云（清空线上 D1/R2 + 断点续传导入）：");
    console.log(`     ${followUp.executeRemoteCmd}`);
    if (d1Bytes > D1_FREE_DB_LIMIT * 0.9) {
      console.log("  提示：当前 D1 已超免费单库 500 MB，建议改用：");
      console.log("     · 纯 CF 多 D1：node scripts/upload-to-cloudflare.mjs --dry-run --profile=cf-sharded");
      console.log("     · 多云免费拼装：node scripts/upload-to-cloudflare.mjs --dry-run --profile=federated");
    }
  }
  if (!hasApi) {
    console.log("  注意：未配置 CF_ACCOUNT_ID/CF_API_TOKEN 时，R2 无法枚举线上旧对象，");
    console.log("        执行第 2 步需追加 --skip-r2-wipe，或先配置 API 凭据。");
  }
  console.log("");
  console.log("提示：预检全程只读本地 SQLite，未写文件、未发任何网络请求。");
  console.log("");

  d1.close();
  if (r2) r2.close();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 模式二：本地打包导出
// ---------------------------------------------------------------------------
/**
 * 删除本轮 --export-only 生成的 bundle 产物（清单 / 清空 SQL / 元信息 / 分片 SQL）。
 * 导出中途失败时调用：否则下一次 --execute-remote 会把本轮不完整的 D1 分片
 * 与上一轮的 R2 清单 / 清空 SQL 混用。
 */
function cleanupExportArtifacts() {
  for (const f of [MANIFEST_PATH, WIPE_SQL_PATH, BUNDLE_META_PATH]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    if (fs.existsSync(CHUNK_DIR)) {
      for (const f of fs.readdirSync(CHUNK_DIR)) {
        if (f.endsWith(".sql")) fs.rmSync(path.join(CHUNK_DIR, f), { force: true });
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (fs.existsSync(SHARD_ROOT_DIR)) {
      fs.rmSync(SHARD_ROOT_DIR, { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
}

if (opts.exportOnly) {
  const startedAt = Date.now();
  fs.mkdirSync(BUNDLE_DIR, { recursive: true });
  fs.mkdirSync(CHUNK_DIR, { recursive: true });

  // 清理旧分片与本轮进度，避免旧 chunk 与旧进度混用
  for (const f of fs.readdirSync(CHUNK_DIR)) {
    if (f.endsWith(".sql")) fs.rmSync(path.join(CHUNK_DIR, f), { force: true });
  }
  fs.rmSync(SHARD_ROOT_DIR, { recursive: true, force: true });
  fs.rmSync(PROGRESS_PATH, { force: true });
  fs.rmSync(R2_DONE_LOG, { force: true });
  fs.rmSync(TURSO_PROGRESS_PATH, { force: true });
  // 上一轮的清单 / 清空 SQL / 元信息同样必须先删：导出中途失败时不得残留旧产物
  fs.rmSync(MANIFEST_PATH, { force: true });
  fs.rmSync(WIPE_SQL_PATH, { force: true });
  fs.rmSync(BUNDLE_META_PATH, { force: true });

  // 任意失败路径（抛错 / process.exit）都清掉本轮半截产物；整套 bundle 写完才放行
  let exportSucceeded = false;
  process.on("exit", () => {
    if (!exportSucceeded) cleanupExportArtifacts();
  });

  const d1 = openReadonly(d1File.file);
  const r2 = r2File ? openReadonly(r2File.file) : null;

  // Ctrl+C / SIGTERM 时 process.on("exit") 不会被触发（未注册信号监听时 Node 直接退出），
  // 必须显式收尾：关库、清掉本轮半截产物，再以 130 / 143 退出，避免留下残缺 bundle
  const onExportSignal = signal => {
    try {
      d1.close();
    } catch {
      /* ignore */
    }
    try {
      if (r2) r2.close();
    } catch {
      /* ignore */
    }
    cleanupExportArtifacts();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const onExportSigint = () => onExportSignal("SIGINT");
  const onExportSigterm = () => onExportSignal("SIGTERM");
  process.once("SIGINT", onExportSigint);
  process.once("SIGTERM", onExportSigterm);

  if (!r2) {
    // 缺本地 R2 时禁止生成空清单：后续 --execute-remote 会清空线上全部非保护对象，
    // 却不会上传任何替代对象。
    cleanupExportArtifacts();
    console.error("[FATAL] 找不到本地 R2 Miniflare SQLite：不能生成空 R2 清单。");
    console.error(`        请确认本地 R2 状态目录存在后重试：${R2_STATE_DIR}`);
    try {
      d1.close();
    } catch {
      /* ignore */
    }
    process.exit(1);
  }

  console.log("");
  console.log("=".repeat(74));
  console.log("本地打包导出 → data/cf-upload-bundle");
  console.log("=".repeat(74));
  const d1AgeMs = Date.now() - fs.statSync(d1File.file).mtimeMs;
  const r2AgeMs = r2File ? Date.now() - fs.statSync(r2File.file).mtimeMs : Infinity;
  if (d1AgeMs < 60_000 || r2AgeMs < 60_000) {
    console.log("  [WARN] 本地 D1/R2 最近 60 秒内仍有写入，后台扒取可能尚未结束；");
    console.log("         本次导出是“当前时刻的一致快照”，等全量跑完后请重新执行 --export-only。");
  }

  // 单一读事务：拿到跨表一致的 WAL 快照（只读，不阻塞后台扒取）
  d1.exec("BEGIN");
  const chunkMeta = [];
  let chunkSeq = 0;
  let exportedRows = 0;
  let exportedBytes = 0;

  function makeChunkWriter(table, cols) {
    const columnSql = cols.map((c) => quoteIdent(c.name)).join(", ");
    const prefix = `INSERT OR REPLACE INTO ${quoteIdent(table)} (${columnSql}) VALUES\n  `;
    let lines = [];
    let chunkRows = 0;
    let flushedStatementBytes = 0; // 已写入 lines 的完整语句字节数
    let stmtRows = 0;
    let stmtText = "";
    let stmtBytes = 0; // 当前尚未 flush 的语句字节数

    const flushStatement = () => {
      if (!stmtRows) return;
      lines.push(prefix + stmtText + ";");
      flushedStatementBytes += stmtBytes;
      stmtRows = 0;
      stmtText = "";
      stmtBytes = 0;
    };

    const flushChunk = () => {
      flushStatement();
      if (!chunkRows) return;
      chunkSeq += 1;
      const name = `chunk-${String(chunkSeq).padStart(4, "0")}.sql`;
      const file = path.join(CHUNK_DIR, name);
      const body = lines.join("\n");
      const header =
        `-- generated by scripts/upload-to-cloudflare.mjs\n` +
        `-- table=${table} rows=${chunkRows}\n` +
        `-- 注意：本文件可能包含个人内容，请勿提交到 git。\n`;
      const content = header + body + "\n";
      fs.writeFileSync(file, content, "utf8");
      const bytes = Buffer.byteLength(content);
      const sha256 = crypto.createHash("sha256").update(content).digest("hex");
      chunkMeta.push({ file, name, table, rows: chunkRows, bytes, sha256 });
      exportedRows += chunkRows;
      exportedBytes += bytes;
      lines = [];
      chunkRows = 0;
      flushedStatementBytes = 0;
    };

    return {
      addRow(valuesSql) {
        const rowSql = `(${valuesSql})`;
        const singleRowBytes = Buffer.byteLength(prefix) + Buffer.byteLength(rowSql) + 1;
        if (singleRowBytes > MAX_SINGLE_STATEMENT_HARD_BYTES) {
          // 错误信息只保留表名与字节数：把行内容写进终端/CI 日志会泄露评论与正文。
          throw new Error(
            `表 ${table} 存在单行 INSERT 超过 D1 100 KB 上限的记录（${singleRowBytes} B > ${MAX_SINGLE_STATEMENT_HARD_BYTES} B）`
          );
        }
        let pendingText = stmtText + (stmtRows ? ",\n  " : "") + rowSql;
        let pendingBytes = Buffer.byteLength(prefix) + Buffer.byteLength(pendingText) + 1;

        // 单条 INSERT 不超过 90 KB，避免撞 D1 的 100 KB 单语句上限
        if (stmtRows > 0 && (pendingBytes > MAX_STATEMENT_BYTES || stmtRows >= 500)) {
          flushStatement();
          pendingText = rowSql;
          pendingBytes = Buffer.byteLength(prefix) + Buffer.byteLength(pendingText) + 1;
        }
        // 单个分片不超过 N 行 / N MB（含本分片内已 flush 的语句）
        if (
          chunkRows > 0 &&
          (chunkRows >= opts.chunkRows || flushedStatementBytes + pendingBytes > CHUNK_BYTES)
        ) {
          flushChunk();
          // 前面积累在 stmtText 里的行已由 flushChunk 写入上一分片，下一分片只留当前行
          pendingText = rowSql;
          pendingBytes = Buffer.byteLength(prefix) + Buffer.byteLength(pendingText) + 1;
        }

        stmtText = pendingText;
        stmtRows += 1;
        chunkRows += 1;
        stmtBytes = pendingBytes;

        // 单行就超大的极端情况：允许它独占一个分片
        if (chunkRows === 1 && stmtBytes > CHUNK_BYTES) flushChunk();
      },
      finish() {
        flushChunk();
      }
    };
  }

  let skippedDoneImageTasks = 0;
  try {
    for (const table of effectiveMainTables) {
      if (!tableExists(d1, table)) continue;
      const cols = tableInfo(d1, table);
      if (!cols.length) continue;

      const writer = makeChunkWriter(table, cols);
      const whereSql = table === "image_tasks" && effectiveSkipDoneImageTasks ? " WHERE status != 'done'" : "";
      if (table === "image_tasks" && effectiveSkipDoneImageTasks) {
        skippedDoneImageTasks = Number(
          d1.prepare("SELECT COUNT(*) AS c FROM image_tasks WHERE status = 'done'").get()?.c || 0
        );
      }
      const rows = d1.prepare(`SELECT * FROM ${quoteIdent(table)}${whereSql} ORDER BY rowid`).iterate();
      let skippedSettings = 0;
      for (const row of rows) {
        if (table === "app_settings" && !shouldExportAppSetting(row.key)) {
          skippedSettings += 1;
          continue;
        }
        const valuesSql = cols.map((c) => sqlLiteral(row[c.name])).join(", ");
        writer.addRow(valuesSql);
      }
      writer.finish();
      if (table === "app_settings" && skippedSettings) {
        console.log(`  app_settings：已跳过 ${skippedSettings} 个非白名单键（不打印键值）`);
      }
    }
    if (opts.profile === "cf-sharded") {
      const shardPlans = planCommentShards(d1, { maxShardMb: opts.maxShardMb });
      const exportedShards = exportCommentShards({
        d1,
        shardRootDir: SHARD_ROOT_DIR,
        shardPlans,
        chunkRows: opts.chunkRows,
        chunkBytes: CHUNK_BYTES,
        maxStatementBytes: MAX_STATEMENT_BYTES,
        maxSingleRowHardBytes: MAX_SINGLE_STATEMENT_HARD_BYTES,
        sqlLiteral,
        quoteIdent,
        tableInfo,
        atomicWrite
      });
      console.log(`  纯 CF 评论分片：共 ${exportedShards.shards.length} 个分片目录（${SHARD_ROOT_DIR}）`);
      for (const s of exportedShards.shards) {
        console.log(
          `    ${s.name}: ${fmtInt(s.contentCount)} 篇 / ${fmtInt(s.commentRows)} 评论 / ${fmtInt(s.threadRows)} 线程 / ${s.chunks.length} 片 / 预估 ${fmtBytes(s.estimatedSqliteBytes)}`
        );
      }
    }
    d1.exec("COMMIT");
  } catch (err) {
    try {
      d1.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    console.error(`[FATAL] 导出 D1 失败：${err?.message || err}`);
    // 前序 chunk 已写出：必须清掉本轮半截产物，避免与下一次 --execute-remote 混用
    cleanupExportArtifacts();
    d1.close();
    if (r2) r2.close();
    process.exit(1);
  }

  // 清空线上表数据（保留表结构、d1_migrations 与线上凭据）
  const wipeLines = [];
  wipeLines.push("-- 清空线上 D1 业务数据：按外键逆序 DELETE，保留表结构与 d1_migrations");
  wipeLines.push("-- app_settings 仅保留线上凭据与运行态白名单键，避免上传后 Worker 失去登录态或锁状态");
  wipeLines.push("-- 本文件由 scripts/upload-to-cloudflare.mjs 生成，仅允许人工确认后 --remote 执行");
  wipeLines.push("");
  for (const table of WIPE_ORDER) {
    if (!tableExists(d1, table)) continue;
    wipeLines.push(`DELETE FROM ${quoteIdent(table)};`);
  }
  if (tableExists(d1, "app_settings")) {
    wipeLines.push("");
    wipeLines.push(`-- 保留线上凭据/运行态：${APP_SETTINGS_PRESERVE_ON_WIPE.join(", ")}`);
    wipeLines.push(
      `DELETE FROM app_settings WHERE key NOT IN (${APP_SETTINGS_PRESERVE_ON_WIPE.map((k) => `'${k.replace(/'/g, "''")}'`).join(", ")});`
    );
  }
  wipeLines.push("");
  atomicWrite(WIPE_SQL_PATH, wipeLines.join("\n"));

  // R2 清单（零拷贝）
  const manifestRows = r2
    ? safeAll(
        r2,
        "SELECT key, blob_id, size, etag, http_metadata FROM _mf_objects ORDER BY key"
      )
    : [];
  const manifestLines = [];
  const missingBlobs = [];
  let skippedPreservedR2 = 0;
  let manifestBytes = 0;
  const prefixSummary = {};
  for (const row of manifestRows) {
    if (shouldExcludeR2KeyFromExport(row.key)) {
      skippedPreservedR2 += 1;
      continue;
    }
    const rowPrefix = String(row.key).split("/")[0] || "(none)";
    if (effectiveR2PrefixSet && !effectiveR2PrefixSet.has(rowPrefix)) {
      continue;
    }
    const blobId = typeof row.blob_id === "string" ? row.blob_id.trim() : "";
    if (!blobId) {
      missingBlobs.push({ key: row.key, blobId: row.blob_id ?? null });
      continue;
    }
    const blobPath = path.join(R2_BLOB_DIR, blobId);
    let diskSize = -1;
    try {
      const st = fs.statSync(blobPath);
      // 磁盘 blob 与 _mf_objects.size 不一致 = 截断/损坏：绝不能进清单，
      // 否则 --execute-remote 会用残缺对象覆盖线上唯一副本。
      // 仅 NULL 视为「未知」；0 / 负数 / 非安全整数（畸形值）一律严格比对。
      const expectedSize = row.size == null ? null : Number(row.size);
      const badSize =
        expectedSize !== null &&
        (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || st.size !== expectedSize);
      if (!st.isFile() || badSize) {
        missingBlobs.push({
          key: row.key,
          blobId,
          reason: !st.isFile() ? "not_a_file" : "size_mismatch",
          expectedSize: Number.isSafeInteger(expectedSize) ? expectedSize : row.size,
          diskSize: st.size
        });
        continue;
      }
      diskSize = st.size;
    } catch {
      missingBlobs.push({ key: row.key, blobId });
      continue;
    }
    let contentType = "application/octet-stream";
    try {
      contentType = JSON.parse(row.http_metadata || "{}").contentType || contentType;
    } catch {
      /* ignore */
    }
    const rec = {
      key: row.key,
      blobPath,
      size: diskSize,
      contentType,
      etag: row.etag || null,
      declaredSize: row.size
    };
    manifestLines.push(JSON.stringify(rec));
    manifestBytes += diskSize;
    const prefix = String(row.key).split("/")[0] || "(none)";
    if (!prefixSummary[prefix]) prefixSummary[prefix] = { count: 0, bytes: 0 };
    prefixSummary[prefix].count += 1;
    prefixSummary[prefix].bytes += diskSize;
  }
  // 半残 bundle 绝不能放行：--execute-remote 会先清空线上 R2，而缺失的 blob 永远不会被补传，
  // 等于把线上唯一副本删掉。默认 fail-closed：清理本轮产物并以 1 退出，
  // 只有显式 --allow-missing-blobs（确认这些对象可以放弃）才允许继续。
  if (missingBlobs.length > 0 && !opts.allowMissingBlobs) {
    console.error(`[FATAL] ${fmtInt(missingBlobs.length)} 个 _mf_objects 记录的 blob 文件缺失或大小不匹配（疑似截断/损坏），禁止生成半残 bundle：`);
    for (const m of missingBlobs.slice(0, 8)) {
      console.error(`    - ${m.key}${m.reason === "size_mismatch" ? `（声明 ${m.expectedSize} 字节 / 磁盘 ${m.diskSize} 字节）` : ""}`);
    }
    if (missingBlobs.length > 8) console.error(`    …… 另有 ${fmtInt(missingBlobs.length - 8)} 条`);
    console.error("        确认这些对象可以放弃后，可加 --allow-missing-blobs 强制放行（清单仍会排除它们）。");
    cleanupExportArtifacts();
    try {
      d1.close();
    } catch {
      /* ignore */
    }
    try {
      if (r2) r2.close();
    } catch {
      /* ignore */
    }
    process.exit(1);
  }
  atomicWrite(MANIFEST_PATH, manifestLines.join("\n") + (manifestLines.length ? "\n" : ""));

  const meta = {
    generatedAt: new Date().toISOString(),
    profile: opts.profile,
    r2Prefixes: opts.r2Prefixes ? [...opts.r2Prefixes] : null,
    skipDoneImageTasks: effectiveSkipDoneImageTasks,
    skippedDoneImageTasks,
    source: { d1Path: d1File.file, r2Path: r2File ? r2File.file : null, r2BlobDir: R2_BLOB_DIR },
    d1: {
      tables: chunkMeta.length
        ? [...new Set(chunkMeta.map((c) => c.table))].map((table) => ({
            table,
            chunks: chunkMeta.filter((c) => c.table === table).length,
            rows: chunkMeta.filter((c) => c.table === table).reduce((a, c) => a + c.rows, 0)
          }))
        : [],
      chunkCount: chunkMeta.length,
      totalRows: exportedRows,
      totalSqlBytes: exportedBytes
    },
    r2: {
      count: manifestLines.length,
      bytes: manifestBytes,
      prefixes: prefixSummary,
      skippedPreserved: skippedPreservedR2,
      missingBlobs
    },
    wipeSql: WIPE_SQL_PATH,
    note: "R2 清单不复制 blob，直接指向本地 blobs/<blob_id>；上传前请确认后台扒取已完全结束"
  };
  atomicWrite(BUNDLE_META_PATH, JSON.stringify(meta, null, 2));
  // 整套 bundle（分片 SQL / 清空 SQL / R2 清单 / 元信息）已完整落盘，放行退出清理
  exportSucceeded = true;
  // 导出已完成：注销信号监听，避免后续收尾阶段被 Ctrl+C 误清理已完整落盘的 bundle
  process.off("SIGINT", onExportSigint);
  process.off("SIGTERM", onExportSigterm);

  d1.close();
  if (r2) r2.close();

  console.log(`  D1 分片：${fmtInt(chunkMeta.length)} 个，${fmtInt(exportedRows)} 行，SQL 约 ${fmtBytes(exportedBytes)}`);
  for (const line of meta.d1.tables) {
    console.log(`    ${line.table.padEnd(22)} ${String(line.chunks).padStart(4)} 片 / ${fmtInt(line.rows)} 行`);
  }
  if (effectiveSkipDoneImageTasks) {
    console.log(
      `  image_tasks：已跳过 ${fmtInt(skippedDoneImageTasks)} 条 status='done' 历史记录` +
        "（上云后若重同步历史文章，将会对其正文图片重新入队并按 SHA-256 去重；若需保留历史状态请改加 --include-done-image-tasks）"
    );
  }
  console.log(`  清空 SQL：${WIPE_SQL_PATH}`);
  console.log(`  R2 清单：${MANIFEST_PATH}（${fmtInt(manifestLines.length)} 个对象 / ${fmtBytes(manifestBytes)}，零拷贝）`);
  for (const [prefix, v] of Object.entries(prefixSummary).sort((a, b) => b[1].count - a[1].count)) {
    console.log(`    ${prefix.padEnd(16)} ${fmtInt(v.count).padStart(8)} 个  ${fmtBytes(v.bytes)}`);
  }
  if (skippedPreservedR2 > 0) {
    console.log(`  R2 运行态保护：已排除 ${fmtInt(skippedPreservedR2)} 个本地配置/预算对象（不覆盖线上运行态）`);
  }
  if (missingBlobs.length) {
    console.log(`  [WARN] ${fmtInt(missingBlobs.length)} 个 _mf_objects 记录的 blob 文件缺失或大小不匹配（疑似截断/损坏），已从清单排除：`);
    for (const m of missingBlobs.slice(0, 8)) {
      console.log(`    - ${m.key}${m.reason === "size_mismatch" ? `（声明 ${m.expectedSize} 字节 / 磁盘 ${m.diskSize} 字节）` : ""}`);
    }
  }
  console.log("");
  console.log(`完成，用时 ${fmtDuration((Date.now() - startedAt) / 1000)}。`);
  console.log("下一步（等人工确认后再执行）：");
  console.log("  node scripts/upload-to-cloudflare.mjs --execute-remote --confirm-wipe-remote");
  console.log("");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 模式三：真上云（双重 flag 已校验）
// ---------------------------------------------------------------------------
const ACCOUNT_ID = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || "";
const API_TOKEN = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || "";
const HAS_API = !!(ACCOUNT_ID && API_TOKEN);
const WRANGLER_DB_ID = readWranglerD1DatabaseId(path.join(WORKER_DIR, "wrangler.toml"), DB_NAME);
const TARGET_FINGERPRINT = computeCloudTargetFingerprint({
  dbName: DB_NAME,
  dbId: WRANGLER_DB_ID,
  bucketName: BUCKET_NAME
});
const ACCOUNT_FINGERPRINT = computeCloudAccountFingerprint(ACCOUNT_ID);

function findWrangler() {
  const candidates = [
    path.join(WORKER_DIR, "node_modules", "wrangler", "bin", "wrangler.js"),
    path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js")
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const WRANGLER_BIN = findWrangler();

function wranglerEnv() {
  const env = { ...process.env };
  if (API_TOKEN) env.CLOUDFLARE_API_TOKEN = API_TOKEN;
  if (ACCOUNT_ID) env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
  return env;
}

function runWrangler(args, { timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    if (interrupted) {
      resolve({
        code: -1,
        signal: "SIGINT",
        interrupted: true,
        stdout: "",
        stderr: "已收到中断信号，跳过启动 wrangler"
      });
      return;
    }
    if (!WRANGLER_BIN) {
      resolve({ code: -1, interrupted: false, stdout: "", stderr: "找不到 wrangler（apps/worker/node_modules/wrangler/bin/wrangler.js）" });
      return;
    }
    const child = spawn(process.execPath, [WRANGLER_BIN, ...args], {
      cwd: WORKER_DIR,
      env: wranglerEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const cap = 128 * 1024;
    child.stdout.on("data", (b) => {
      if (stdout.length < cap) stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b) => {
      if (stderr.length < cap) stderr += b.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, interrupted: Boolean(interrupted), stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal === "SIGINT") {
        interrupted = true;
        notifyInterruptWaiters();
      }
      resolve({
        code: code === null ? -1 : code,
        signal,
        interrupted: Boolean(interrupted || signal === "SIGINT"),
        stdout,
        stderr
      });
    });
  });
}

async function withRetry(fn, opts = {}) {
  return sharedWithRetry(fn, {
    ...opts,
    shouldStop: typeof opts.shouldStop === "function" ? opts.shouldStop : () => interrupted,
    subscribeWake: subscribeInterruptWake
  });
}

function parseRetryAfterMs(headerVal, fallbackMs = 5000) {
  const raw = typeof headerVal === "string" ? headerVal.trim() : "";
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(120_000, Math.round(seconds * 1000));
  }
  const at = Date.parse(raw);
  if (Number.isFinite(at)) {
    return Math.max(0, Math.min(120_000, at - Date.now()));
  }
  return fallbackMs;
}

function shortErr(err) {
  const msg = err?.message || String(err);
  return msg.replace(/\s+/g, " ").slice(0, 300);
}

async function cfApi(method, apiPath, { body, contentType, timeoutMs = 120000 } = {}) {
  const url = `${CF_API_BASE}${apiPath}`;
  const headers = { Authorization: `Bearer ${API_TOKEN}` };
  if (contentType) headers["Content-Type"] = contentType;

  return withRetry(
    async () => {
      const res = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.status === 429) {
        const retryHeader = res.headers?.get?.("retry-after") || "";
        const retryAfterMs = parseRetryAfterMs(retryHeader, 5000);
        await res.body?.cancel?.().catch(() => {});
        const err = new Error(`HTTP 429 限流，retry-after=${Math.round(retryAfterMs / 1000)}s`);
        err.retryAfterMs = retryAfterMs;
        throw err;
      }
      if (res.status >= 500) {
        const retryHeader = res.headers?.get?.("retry-after") || "";
        await res.body?.cancel?.().catch(() => {});
        const err = new Error(`HTTP ${res.status} 服务端错误`);
        if (retryHeader) err.retryAfterMs = parseRetryAfterMs(retryHeader, 1200);
        throw err;
      }
      if (!res.ok) {
        const text = redactSecrets(await res.text().catch(() => ""), [API_TOKEN, ACCOUNT_ID]);
        const err = new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
        // 4xx（除 429）是权限/参数错误，重试没有意义
        err.fatal = res.status >= 400 && res.status < 500 && res.status !== 429;
        throw err;
      }
      if (method === "DELETE") {
        await res.arrayBuffer().catch(() => null);
        return null;
      }
      const json = await res.json().catch(() => null);
      return json;
    },
    {
      attempts: method === "DELETE" ? 3 : 4,
      label: `${method} ${redactSecrets(apiPath.split("?")[0], [API_TOKEN, ACCOUNT_ID]).slice(0, 80)}`
    }
  );
}

function encodeObjectKey(key) {
  return String(key)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/** 去掉 ETag 外层双引号（纯函数：供回归测试隔离执行） */
function normalizeR2Etag(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^"+|"+$/g, "");
}

/**
 * R2 续传身份：manifest 的 key + 内容 etag，二者缺一不可。
 * - 只有裸 key 不足以证明内容未变（同名 childcomments 可能已被重抓覆盖），返回空串；
 * - 用换行分隔：key 可能含空格/中文/冒号，但不会含换行；etag 也不含换行。
 */
function r2ProgressIdentity(rec) {
  if (!rec || typeof rec !== "object") return "";
  const key = typeof rec.key === "string" ? rec.key : "";
  const etag = normalizeR2Etag(rec.etag);
  if (!key || !etag) return "";
  return `${key}\n${etag}`;
}

/** 本地进度能否证明该 manifest 记录已完成：只认 key+etag 完全一致，裸 key/无 etag 一律不认 */
function isR2DoneForManifest(rec, doneIdentities) {
  const identity = r2ProgressIdentity(rec);
  if (!identity || !doneIdentities) return false;
  if (typeof doneIdentities.has === "function") return doneIdentities.has(identity);
  if (Array.isArray(doneIdentities)) return doneIdentities.includes(identity);
  return false;
}

/** R2_DONE_LOG 新格式（JSON Lines）：只有能构成 key+etag 身份的记录才写入 */
function formatR2DoneLogLine(rec) {
  const identity = r2ProgressIdentity(rec);
  if (!identity) return "";
  return JSON.stringify({ key: String(rec.key), etag: normalizeR2Etag(rec.etag) });
}

/** 解析 R2_DONE_LOG 一行：新格式返回身份；旧纯 key 行/无 etag 行返回空串（按无身份处理） */
function parseR2DoneLogLine(line) {
  const text = String(line || "").trim();
  if (!text || text[0] !== "{") return "";
  try {
    return r2ProgressIdentity(JSON.parse(text));
  } catch {
    return "";
  }
}

/**
 * R2 断点续传跳过判定：只有 manifest 与线上对象都有非空 etag、且去引号后完全一致才可跳过。
 * 仅 size 相同不能证明内容一致（同名 childcomments 可能已被重抓覆盖），
 * etag 缺失/不同都必须重传，绝不据此把内容不同的对象标记为已完成。
 */
function isR2ObjectResumable(manifestRec, remoteObj) {
  const local = normalizeR2Etag(manifestRec && manifestRec.etag);
  const remote = normalizeR2Etag(remoteObj && remoteObj.etag);
  if (!local || !remote) return false;
  return local === remote;
}

async function listRemoteObjects(prefix = "") {
  const objects = [];
  let cursor = "";
  for (let page = 0; page < 10000; page += 1) {
    const qs = new URLSearchParams({ per_page: "1000" });
    if (prefix) qs.set("prefix", prefix);
    if (cursor) qs.set("cursor", cursor);
    const json = await cfApi(
      "GET",
      `/accounts/${ACCOUNT_ID}/r2/buckets/${BUCKET_NAME}/objects?${qs.toString()}`
    );
    const result = Array.isArray(json?.result) ? json.result : [];
    objects.push(...result);
    cursor = json?.result_info?.cursor || "";
    if (!cursor || !result.length) break;
  }
  return objects;
}

function loadProgress() {
  return loadCloudUploadProgress({
    progressPath: PROGRESS_PATH,
    forceWipe: opts.forceWipe,
    targetFingerprint: TARGET_FINGERPRINT,
    accountId: ACCOUNT_ID
  });
}

function sortChunkFileNamesNumeric(files) {
  return [...files].sort((a, b) => {
    const na = Number((/^chunk-(\d+)\.sql$/.exec(a) || [])[1] || 0);
    const nb = Number((/^chunk-(\d+)\.sql$/.exec(b) || [])[1] || 0);
    return na - nb || a.localeCompare(b);
  });
}

let interrupted = false;
let sigintCount = 0;
let activeSigintFlush = null;
const interruptWaiters = new Set();
function subscribeInterruptWake(cb) {
  if (typeof cb !== "function") return () => {};
  interruptWaiters.add(cb);
  return () => interruptWaiters.delete(cb);
}
function notifyInterruptWaiters() {
  for (const cb of [...interruptWaiters]) {
    try {
      cb();
    } catch {
      /* ignore */
    }
  }
}
process.on("SIGINT", () => {
  sigintCount += 1;
  interrupted = true;
  notifyInterruptWaiters();
  if (sigintCount === 1) {
    console.warn("\n[WARN] 收到 Ctrl+C，将在当前批次落盘后优雅保存进度并退出（再按一次 Ctrl+C 立即强退）...");
    if (activeSigintFlush) {
      try {
        activeSigintFlush();
      } catch {
        /* ignore */
      }
    }
    return;
  }
  console.warn("\n[WARN] 再次收到 Ctrl+C，立即退出...");
  process.exit(130);
});

async function resolveTargetD1Identity(targetDbName) {
  if (HAS_API) {
    for (let page = 1; page <= 10; page += 1) {
      const json = await cfApi(
        "GET",
        `/accounts/${ACCOUNT_ID}/d1/database?name=${encodeURIComponent(targetDbName)}&per_page=100&page=${page}`
      );
      const list = Array.isArray(json?.result) ? json.result : [];
      const match = list.find(d => d && d.name === targetDbName);
      if (match?.uuid) {
        return { accountId: ACCOUNT_ID, databaseUuid: String(match.uuid) };
      }
      const totalPages = Number(json?.result_info?.total_pages || 1);
      if (page >= totalPages || list.length === 0) break;
    }
    throw new Error(
      `在当前 Cloudflare 账号下找不到名为 ${targetDbName} 的 D1 数据库，请先确认创建无误。`
    );
  }
  try {
    const r = await runWrangler(["d1", "list", "--json"], { timeoutMs: 30_000 });
    if (r.interrupted || r.signal === "SIGINT") {
      throw buildWranglerError(r, { interrupted });
    }
    if (r.code !== 0) {
      console.warn(`[WARN] wrangler d1 list --json 失败（退出码 ${r.code}），跳过 UUID 绑定校验`);
      return { accountId: null, databaseUuid: null };
    }
    const raw = String(r.stdout || "").trim();
    const jsonStart = raw.indexOf("[");
    const parsed = JSON.parse(jsonStart >= 0 ? raw.slice(jsonStart) : raw);
    const list = Array.isArray(parsed) ? parsed : [];
    const match = list.find(d => d && d.name === targetDbName);
    const uuid = match?.uuid || match?.id || null;
    if (!uuid) {
      console.warn(`[WARN] wrangler d1 list --json 未精确匹配到 ${targetDbName}，跳过 UUID 绑定校验`);
      return { accountId: null, databaseUuid: null };
    }
    return { accountId: null, databaseUuid: String(uuid) };
  } catch (err) {
    if (interrupted || err?.interrupted || err?.fatal) throw err;
    console.warn(`[WARN] 解析目标 D1 UUID 失败，跳过 UUID 绑定校验：${shortErr(err)}`);
    return { accountId: null, databaseUuid: null };
  }
}

// ---------------------------------------------------------------------------
// 模式三 A：导入单个纯 Cloudflare D1 评论分片（--execute-shard=N --target-db=...）
// ---------------------------------------------------------------------------
if (opts.executeShard !== null) {
  const shardName = `shard-${String(opts.executeShard).padStart(2, "0")}`;
  const shardDir = path.join(SHARD_ROOT_DIR, shardName);
  const schemaPath = path.join(shardDir, "0000_schema.sql");
  const safeDbSlug = opts.targetDb.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "default";
  const shardProgressPath = path.join(shardDir, `progress.${safeDbSlug}.json`);
  let shardProgress = null;
  let shardProgressLoaded = false;
  const persistShardProgress = () => {
    if (shardProgressLoaded && shardProgress) {
      atomicWrite(shardProgressPath, JSON.stringify(shardProgress, null, 2));
    }
  };
  activeSigintFlush = persistShardProgress;

  try {
    if (!fs.existsSync(shardDir) || !fs.existsSync(schemaPath)) {
      console.error(`[FATAL] 找不到分片目录或建表文件：${shardDir}`);
      console.error("        请先执行：node scripts/upload-to-cloudflare.mjs --export-only --profile=cf-sharded");
      process.exit(1);
    }
    const shardChunks = sortChunkFileNamesNumeric(
      fs.readdirSync(shardDir).filter(f => /^chunk-\d+\.sql$/.test(f))
    );
    // 按目标数据库名 + 解析到的真实 (accountId, databaseUuid) 绑定并校验进度文件
    const targetIdentity = await resolveTargetD1Identity(opts.targetDb);
    if (opts.resetShardProgress && fs.existsSync(shardProgressPath)) {
      fs.rmSync(shardProgressPath, { force: true });
    }
    const rawShardProgress = fs.existsSync(shardProgressPath)
      ? readJsonProgressFile(shardProgressPath, {
          resetFlag: "--reset-shard-progress",
          label: "分片断点文件"
        })
      : null;
    shardProgress = validateAndBindShardProgress(rawShardProgress, {
      targetDb: opts.targetDb,
      accountId: targetIdentity.accountId,
      databaseUuid: targetIdentity.databaseUuid
    });
    shardProgressLoaded = true;

    console.log("");
    console.log("=".repeat(74));
    console.log(`纯 Cloudflare 多 D1 评论分片导入：${shardName} → ${opts.targetDb}`);
    console.log("=".repeat(74));
    console.log(`  分片 SQL 数：${fmtInt(shardChunks.length)} 个，进度文件：${shardProgressPath}`);

    if (!shardProgress.schemaDone && !interrupted) {
      process.stdout.write("  初始化分片表结构与索引 (0000_schema.sql) ... ");
      await withRetry(
        async () => {
          const r = await runWrangler(["d1", "execute", opts.targetDb, "--remote", "--file", schemaPath, "--yes"], {
            timeoutMs: 10 * 60 * 1000
          });
          if (r.code !== 0) throw buildWranglerError(r, { interrupted, tailChars: 600 });
          return r;
        },
        { attempts: 3, label: `${shardName} schema` }
      );
      shardProgress.schemaDone = true;
      persistShardProgress();
      console.log("OK");
    }

    let imported = 0;
    let skipped = 0;
    for (let i = 0; i < shardChunks.length && !interrupted; i++) {
      const name = shardChunks[i];
      const file = path.join(shardDir, name);
      const sha = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      if (shardProgress.chunks[name]?.sha256 === sha) {
        skipped += 1;
        continue;
      }
      const label = `[${i + 1}/${shardChunks.length}] ${shardName}/${name}`;
      process.stdout.write(`  ${label} ... `);
      const started = Date.now();
      await withRetry(
        async () => {
          const r = await runWrangler(["d1", "execute", opts.targetDb, "--remote", "--file", file, "--yes"], {
            timeoutMs: 15 * 60 * 1000
          });
          if (r.code !== 0) throw buildWranglerError(r, { interrupted, tailChars: 600 });
          return r;
        },
        { attempts: 3, label }
      );
      shardProgress.chunks[name] = { sha256: sha, at: new Date().toISOString(), ms: Date.now() - started };
      persistShardProgress();
      imported += 1;
      console.log(`OK（${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
    }
    console.log(`\n分片 ${shardName} ${interrupted ? "已安全暂停（可重跑续传）" : "完成"}：新导入 ${fmtInt(imported)} 片，跳过 ${fmtInt(skipped)} 片。`);
    if (interrupted) {
      console.warn(`[WARN] 断点进度已保存至：${shardProgressPath}`);
    } else {
      console.log("下一步：在 Web 设置页 → 外部数据库与多云存储扩展 中添加该 D1（写满后点「封存只读」即可透明回读）。");
    }
    process.exit(interrupted ? 130 : 0);
  } catch (err) {
    try {
      persistShardProgress();
    } catch {
      /* ignore */
    }
    if (interrupted || err?.interrupted) {
      console.warn(`\n[WARN] 分片 ${shardName} 阶段收到中断信号，已安全保存断点进度（${shardProgressPath}），重跑同一命令即可续传。`);
      process.exit(130);
    }
    console.error(`\n[FATAL] 分片 ${shardName} 导入中断：${err instanceof Error ? err.message : String(err)}`);
    if (shardProgressLoaded) {
      console.error(`        断点已保存至 ${shardProgressPath}，修复问题或等待额度重置后重跑同一命令即可续传。`);
    }
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// 模式三 B：评论直传 Turso（--upload-turso）
// ---------------------------------------------------------------------------
if (opts.uploadTurso) {
  const tursoUrl = (process.env.TURSO_URL || process.env.TURSO_DATABASE_URL || "").trim();
  const tursoToken = (process.env.TURSO_AUTH_TOKEN || "").trim();
  if (opts.tursoIncludeChildBlobs && !r2File) {
    console.error(`[FATAL] 指定了 --turso-include-child-blobs 但找不到本地 R2 SQLite：${R2_STATE_DIR}`);
    process.exit(1);
  }
  fs.mkdirSync(BUNDLE_DIR, { recursive: true });
  const d1 = openReadonly(d1File.file);
  const r2 = opts.tursoIncludeChildBlobs && r2File ? openReadonly(r2File.file) : null;
  try {
    try {
      await uploadCommentsToTurso({
        d1,
        r2,
        r2BlobDir: R2_BLOB_DIR,
        d1Path: d1File.file,
        tursoUrl,
        authToken: tursoToken,
        includeChildBlobs: opts.tursoIncludeChildBlobs,
        allowMissingBlobs: opts.allowMissingBlobs,
        resetProgress: opts.resetTursoProgress,
        batchRows: opts.tursoBatchRows,
        progressPath: TURSO_PROGRESS_PATH,
        atomicWrite,
        withRetry,
        fmtInt,
        tableInfo,
        quoteIdent,
        isInterrupted: () => interrupted
      });
    } finally {
      d1.close();
      if (r2) r2.close();
    }
    if (interrupted) {
      console.warn(`\n[WARN] Turso 直传阶段收到中断信号，已完成批次的断点已安全保存（${TURSO_PROGRESS_PATH}），重跑同一命令即可续传。`);
      process.exit(130);
    }
    process.exit(0);
  } catch (err) {
    if (interrupted || err?.interrupted) {
      console.warn(`\n[WARN] Turso 直传阶段收到中断信号，已完成批次的断点已安全保存（${TURSO_PROGRESS_PATH}），重跑同一命令即可续传。`);
      process.exit(130);
    }
    console.error(`\n[FATAL] Turso 直传中断：${err instanceof Error ? err.message : String(err)}`);
    console.error(`        已完成批次已保存至 ${TURSO_PROGRESS_PATH}，修复后重跑同一命令即可续传。`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// 模式三 C：图片/指定前缀直传 Backblaze B2 / 外部 R2 / Tigris / S3（--upload-s3）
// ---------------------------------------------------------------------------
if (opts.uploadS3) {
  const s3Endpoint = (process.env.S3_ENDPOINT || "").trim();
  const s3Bucket = (process.env.S3_BUCKET || "").trim();
  const s3AccessKeyId = (process.env.S3_ACCESS_KEY_ID || "").trim();
  const s3SecretAccessKey = (process.env.S3_SECRET_ACCESS_KEY || "").trim();
  const s3Region = (process.env.S3_REGION || "").trim();
  if (!s3Endpoint || !s3Bucket || !s3AccessKeyId || !s3SecretAccessKey) {
    console.error("[FATAL] --upload-s3 需要配置环境变量：S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY（可选 S3_REGION）");
    process.exit(2);
  }
  if (!r2File) {
    console.error(`[FATAL] 找不到本地 R2 Miniflare SQLite：${R2_STATE_DIR}`);
    process.exit(1);
  }
  fs.mkdirSync(BUNDLE_DIR, { recursive: true });
  const targetDoneLogPath = resolveS3DoneLogPath(BUNDLE_DIR, s3Endpoint, s3Bucket);
  const r2 = openReadonly(r2File.file);
  try {
    try {
      const rows = safeAll(r2, "SELECT key, blob_id, size, etag, http_metadata FROM _mf_objects ORDER BY key");
      const prefixSet = new Set(opts.s3Prefixes);
      const manifestForS3 = [];
      const missingBlobs = [];
      for (const row of rows) {
        if (shouldExcludeR2KeyFromExport(row.key)) continue;
        const prefix = String(row.key || "").split("/")[0] || "";
        if (prefixSet.size > 0 && !prefixSet.has(prefix)) continue;
        const blobId = typeof row.blob_id === "string" ? row.blob_id.trim() : "";
        if (!blobId) {
          missingBlobs.push({ key: row.key, reason: "empty_blob_id" });
          continue;
        }
        const blobPath = path.join(R2_BLOB_DIR, blobId);
        let st = null;
        try {
          st = fs.statSync(blobPath);
        } catch {
          st = null;
        }
        const expectedSize = row.size == null ? null : Number(row.size);
        const badSize = expectedSize !== null && (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || !st || st.size !== expectedSize);
        if (!st || !st.isFile() || badSize) {
          missingBlobs.push({ key: row.key, reason: !st ? "missing" : "size_mismatch" });
          continue;
        }
        let contentType = "application/octet-stream";
        try {
          contentType = JSON.parse(row.http_metadata || "{}").contentType || contentType;
        } catch {
          /* ignore */
        }
        manifestForS3.push({ key: row.key, blobPath, size: st.size, etag: row.etag || null, contentType });
      }
      if (missingBlobs.length > 0 && !opts.allowMissingBlobs) {
        console.error(`[FATAL] ${fmtInt(missingBlobs.length)} 个本地 R2 blob 缺失或大小不匹配（默认 fail-closed 中止，确认可放弃可加 --allow-missing-blobs）：`);
        for (const m of missingBlobs.slice(0, 8)) console.error(`    - ${m.key} (${m.reason})`);
        process.exit(1);
      }
      await uploadManifestToS3({
        manifest: manifestForS3,
        prefixes: opts.s3Prefixes,
        endpoint: s3Endpoint,
        bucket: s3Bucket,
        accessKeyId: s3AccessKeyId,
        secretAccessKey: s3SecretAccessKey,
        region: s3Region,
        concurrency: CONCURRENCY,
        doneLogPath: targetDoneLogPath,
        runPool,
        withRetry,
        fmtInt,
        fmtBytes,
        isInterrupted: () => interrupted
      });
    } finally {
      r2.close();
    }
    if (interrupted) {
      console.warn(`\n[WARN] S3 直传阶段收到中断信号，已完成对象的断点已安全记录（${targetDoneLogPath}），重跑同一命令即可续传。`);
      process.exit(130);
    }
    process.exit(0);
  } catch (err) {
    if (interrupted || err?.interrupted) {
      console.warn(`\n[WARN] S3 直传阶段收到中断信号，已完成对象的断点已安全记录（${targetDoneLogPath}），重跑同一命令即可续传。`);
      process.exit(130);
    }
    console.error(`\n[FATAL] S3 直传中断：${err instanceof Error ? err.message : String(err)}`);
    console.error(`        已完成对象记录在 ${targetDoneLogPath}，修复后重跑同一命令即可续传。`);
    process.exit(1);
  }
}

const progress = loadProgress();
// 旧版 progress 的 doneKeys 是裸 key：原样保留用于 anyImported/计数兼容，
// 但只有 key+etag 身份才会被 isR2DoneForManifest 认可（裸 key 无法证明内容未变）。
const r2Done = new Set(progress.r2.doneKeys.filter((entry) => typeof entry === "string"));
try {
  if (fs.existsSync(R2_DONE_LOG)) {
    for (const line of fs.readFileSync(R2_DONE_LOG, "utf8").split("\n")) {
      const identity = parseR2DoneLogLine(line);
      if (identity) {
        r2Done.add(identity);
        continue;
      }
      const legacyKey = line.trim();
      // 旧日志是纯 key 行：保留用于“已有进度”判断，但绝不参与 manifest 身份匹配。
      // 以 { 开头但解析失败的行按损坏的新格式处理，不当成 key 使用。
      if (legacyKey && legacyKey[0] !== "{") r2Done.add(legacyKey);
    }
  }
} catch {
  /* ignore */
}

let progressDirty = false;
let lastProgressSave = 0;
function saveProgress(force = false) {
  const now = Date.now();
  if (!force && !progressDirty) return;
  if (!force && now - lastProgressSave < 2500) return;
  progress.updatedAt = new Date().toISOString();
  progress.r2.doneKeys = [...r2Done];
  progress.r2.uploadedCount = progress.r2.doneKeys.length;
  atomicWrite(PROGRESS_PATH, JSON.stringify(progress));
  progressDirty = false;
  lastProgressSave = now;
}

let r2DoneLogFallbackWarned = false;
function markR2Done(key, bytes, etag) {
  const identity = r2ProgressIdentity({ key, etag });
  if (!identity) {
    // 没有 etag 就没有可验证的内容身份：宁可不记，下次重传，绝不把旧对象当新对象完成
    return false;
  }
  if (r2Done.has(identity)) {
    // 旧版可能同时存过同一个 key 的裸 key 记录，已有 etag 身份后清掉，避免计数重复
    r2Done.delete(key);
    return false;
  }
  r2Done.add(identity);
  r2Done.delete(key);
  const addedBytes = Number(bytes);
  progress.r2.uploadedBytes += Number.isFinite(addedBytes) ? addedBytes : 0;
  progressDirty = true;
  const logLine = formatR2DoneLogLine({ key, etag });
  if (logLine) {
    try {
      fs.appendFileSync(R2_DONE_LOG, `${logLine}\n`);
    } catch (err) {
      // 日志写失败时降级落盘 upload-progress.json（首次立即保存并告警，后续按 2.5s 节流），避免断点丢失
      if (!r2DoneLogFallbackWarned) {
        r2DoneLogFallbackWarned = true;
        console.warn(
          `  [WARN] 追加写入 ${R2_DONE_LOG} 失败（${err?.message || err}），将降级为节流写入 upload-progress.json`
        );
        saveProgress(true);
      } else {
        saveProgress(false);
      }
    }
  }
  return true;
}

activeSigintFlush = () => saveProgress(true);

// ---- 前置检查 ----
try {
if (!fs.existsSync(MANIFEST_PATH)) {
  console.error(`[FATAL] 找不到 R2 清单：${MANIFEST_PATH}`);
  console.error("        请先执行：node scripts/upload-to-cloudflare.mjs --export-only");
  process.exit(1);
}
const chunkFiles = sortChunkFileNamesNumeric(
  fs.readdirSync(CHUNK_DIR).filter((f) => /^chunk-\d+\.sql$/.test(f))
);
if (!chunkFiles.length) {
  console.error(`[FATAL] ${CHUNK_DIR} 下没有分片 SQL，请先 --export-only。`);
  process.exit(1);
}
if (!fs.existsSync(WIPE_SQL_PATH)) {
  console.error(`[FATAL] 找不到清空 SQL：${WIPE_SQL_PATH}，请先 --export-only。`);
  process.exit(1);
}

const bundleMetaExists = fs.existsSync(BUNDLE_META_PATH);
const bundleMetaScope = resolveBundleR2WipeScope(
  bundleMetaExists ? fs.readFileSync(BUNDLE_META_PATH, "utf8") : "",
  bundleMetaExists
);
const bundleProfile = bundleMetaScope.profile;
const bundleR2Prefixes = bundleMetaScope.prefixes;

function exitIfInterrupted(stageLabel) {
  if (!interrupted) return;
  saveProgress(true);
  console.warn(`\n[WARN] ${stageLabel}阶段收到中断信号，已安全保存断点进度（${PROGRESS_PATH}），重跑同一命令即可续传。`);
  process.exit(130);
}

const manifest = fs
  .readFileSync(MANIFEST_PATH, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const manifestByKey = new Map(manifest.map((m) => [m.key, m]));

console.log("");
console.log("=".repeat(74));
console.log("Cloudflare 真上云 · 清空线上 + 断点续传");
console.log("=".repeat(74));
console.log(`Bundle 档位：${bundleProfile}${bundleR2Prefixes ? `（R2 仅限前缀：${bundleR2Prefixes.join(", ")}）` : ""}`);
console.log(`D1 分片：${fmtInt(chunkFiles.length)} 个`);
console.log(`R2 对象：${fmtInt(manifest.length)} 个 / ${fmtBytes(manifest.reduce((a, m) => a + m.size, 0))}`);
console.log(`并发：R2 ${HAS_API ? CONCURRENCY : WRANGLER_CONCURRENCY}，模式：${HAS_API ? "Cloudflare REST API" : "wrangler CLI 回退"}`);
console.log(`进度文件：${PROGRESS_PATH}`);
console.log("");

// 步骤 A3 完成后已落盘 progress.wipe.d1Done = true（此时 A2 也已完成或显式跳过），
// 若首个 D1 分片导入中断不应重复触发整库清空。
const shouldWipe = opts.forceWipe || !progress.wipe?.d1Done;
let wipedR2InCurrentRun = false;

// ---- 步骤 A：清空线上 ----
if (shouldWipe) {
  console.log("[步骤 A] 清空线上旧数据");

  // 线上即将整体清空：之前的“已导入/已上传”续传记录全部失效，必须清零，
  // 否则步骤 B 会误跳过已记录分片，导致线上只剩空表。
  progress.targetFingerprint = TARGET_FINGERPRINT;
  progress.accountFingerprint = ACCOUNT_FINGERPRINT;
  progress.d1.chunks = {};
  r2Done.clear();
  progress.r2.uploadedBytes = 0;
  progress.wipe.r2Done = false;
  progress.wipe.d1Done = false;
  progress.wipe.r2Skipped = false;
  try {
    fs.rmSync(R2_DONE_LOG, { force: true });
  } catch {
    /* ignore */
  }
  saveProgress(true);

  // A1. 确保线上 schema 已到最新迁移
  // wrangler 3.x 的 d1 migrations apply 不支持 --yes（严格参数解析会直接拒绝），该版本非交互环境默认确认迁移
  console.log("  A1. wrangler d1 migrations apply --remote ...");
  const mig = await withRetry(
    async () => {
      const r = await runWrangler(["d1", "migrations", "apply", DB_NAME, "--remote"], {
        timeoutMs: 10 * 60 * 1000
      });
      if (r.code !== 0) throw buildWranglerError(r, { interrupted, tailChars: 800 });
      return r;
    },
    { attempts: 2, label: "d1 migrations apply" }
  );
  if (mig.stdout) console.log(`     ${mig.stdout.trim().split("\n").slice(-3).join("\n     ")}`);
  exitIfInterrupted("步骤 A1 迁移");

  // A2. 清空线上 R2 旧对象
  if (!opts.skipR2Wipe) {
    // 防呆：空清单意味着清空线上全部非保护对象后不会补任何替代对象，必须中止。
    if (manifest.length === 0 && !opts.skipR2Wipe) {
      throw new Error(
        "R2 清单为空：清空线上 R2 后不会上传任何替代对象。请重新执行 --export-only 生成清单，" +
          "或显式追加 --skip-r2-wipe。"
      );
    }
    if (!HAS_API) {
      throw new Error(
        "清空线上 R2 需要 CF_ACCOUNT_ID + CF_API_TOKEN：wrangler 3 没有 r2 object list，无法枚举旧对象。\n" +
          "        请配置 API 凭据，或追加 --skip-r2-wipe（旧对象会残留，仅同名 key 被覆盖）。"
      );
    }
    if (!bundleMetaScope.valid && !opts.wipeUnlistedR2Prefixes) {
      throw new Error(
        `bundle-meta.json ${bundleMetaScope.reason === "missing" ? "缺失" : bundleMetaScope.reason === "corrupt" ? "损坏无法解析" : "r2Prefixes 字段无效"}，` +
          `为防止静默降级为整桶清空（误删未列入前缀如 images/），已安全中止。请重跑 --export-only，或确认全桶清空时显式追加 --wipe-unlisted-r2-prefixes。`
      );
    }
    console.log("  A2. 枚举并删除线上 R2 旧对象 ...");
    // 安全保护：当 bundle 仅导出了部分 R2 前缀（--r2-prefixes=...）时，默认只清空这些前缀下的旧对象，
    // 防止在未加 --wipe-unlisted-r2-prefixes 时误删线上其他前缀（例如尚未迁移或保留在主 R2 的 images/）。
    let remoteAll = [];
    if (bundleR2Prefixes && !opts.wipeUnlistedR2Prefixes) {
      console.log(`     已按 bundle 前缀限定清空范围：${bundleR2Prefixes.join(", ")}（未列入前缀保持不动）`);
      for (const p of bundleR2Prefixes) {
        const listed = await listRemoteObjects(`${p}/`);
        remoteAll.push(...listed);
      }
    } else {
      remoteAll = await listRemoteObjects("");
    }
    const remote = remoteAll.filter((obj) => !isPreservedRemoteR2Key(obj?.key));
    const skippedProtected = remoteAll.length - remote.length;
    console.log(
      `     线上现有 ${fmtInt(remoteAll.length)} 个对象，将删除 ${fmtInt(remote.length)} 个` +
        (skippedProtected > 0 ? `（跳过受保护运行态 ${fmtInt(skippedProtected)} 个）` : "") +
        `（并发 ${CONCURRENCY}）...`
    );
    let deleted = 0;
    let deleteFailed = 0;
    await runPool(
      remote,
      CONCURRENCY,
      async (obj) => {
        try {
          await cfApi(
            "DELETE",
            `/accounts/${ACCOUNT_ID}/r2/buckets/${BUCKET_NAME}/objects/${encodeObjectKey(obj.key)}`
          );
          deleted += 1;
        } catch (err) {
          deleteFailed += 1;
          throw err;
        }
        if (deleted % 500 === 0) console.log(`     已删除 ${fmtInt(deleted)} / ${fmtInt(remote.length)}`);
      },
      { shouldStop: () => interrupted }
    );
    exitIfInterrupted("步骤 A2 R2 清空");
    console.log(`     R2 删除完成：${fmtInt(deleted)} 个，失败 ${fmtInt(deleteFailed)} 个`);
    progress.wipe.r2Done = true;
    wipedR2InCurrentRun = true;
    progress.wipe.at = new Date().toISOString();
    saveProgress(true);
  } else {
    console.log("  A2. 已指定 --skip-r2-wipe：跳过清空线上 R2（旧对象可能残留）");
    // 不能把“跳过清空”当成“线上已干净”：否则续传时会把内容已变的同名对象误判为已完成。
    // 续传判定本身也已收紧为 etag 严格一致，但跳过标志仍保持 false，绝不假设线上可信。
    progress.wipe.r2Done = false;
    progress.wipe.r2Skipped = true;
    saveProgress(true);
  }

  // A3. 执行清空 SQL
  console.log("  A3. 执行 0000_wipe_remote_tables.sql ...");
  await withRetry(
    async () => {
      const r = await runWrangler(
        ["d1", "execute", DB_NAME, "--remote", "--file", WIPE_SQL_PATH, "--yes"],
        { timeoutMs: 10 * 60 * 1000 }
      );
      if (r.code !== 0) throw buildWranglerError(r, { interrupted, tailChars: 800 });
      return r;
    },
    { attempts: 2, label: "d1 wipe" }
  );
  progress.wipe.d1Done = true;
  progress.wipe.at = new Date().toISOString();
  saveProgress(true);
  exitIfInterrupted("步骤 A3 D1 清空");
  console.log("  步骤 A 完成。");
} else {
  console.log("[步骤 A] 检测到已有导入进度，跳过清空（如需强制重来请加 --force-wipe）。");
}

// ---- 步骤 B：D1 分片断点续传 ----
console.log("");
console.log("[步骤 B] 导入 D1 分片（断点续传）");
let importedChunks = 0;
let skippedChunks = 0;
for (let i = 0; i < chunkFiles.length; i += 1) {
  if (interrupted) break;
  const name = chunkFiles[i];
  const file = path.join(CHUNK_DIR, name);
  const content = fs.readFileSync(file);
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  const done = progress.d1.chunks[name];
  if (done && done.sha256 === sha256) {
    skippedChunks += 1;
    continue;
  }
  const label = `[${i + 1}/${chunkFiles.length}] ${name}`;
  process.stdout.write(`  ${label} ... `);
  const started = Date.now();
  await withRetry(
    async () => {
      const r = await runWrangler(
        ["d1", "execute", DB_NAME, "--remote", "--file", file, "--yes"],
        { timeoutMs: 15 * 60 * 1000 }
      );
      if (r.code !== 0) {
        throw buildWranglerError(r, { interrupted, tailChars: 800 });
      }
      return r;
    },
    { attempts: 3, label }
  );
  progress.d1.chunks[name] = { sha256, at: new Date().toISOString(), ms: Date.now() - started };
  importedChunks += 1;
  saveProgress(true);
  console.log(`OK（${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
}
console.log(`  D1 完成：新导入 ${fmtInt(importedChunks)} 片，跳过 ${fmtInt(skippedChunks)} 片。`);
exitIfInterrupted("步骤 B D1 导入");

// ---- 步骤 C：R2 对象断点续传 ----
console.log("");
console.log("[步骤 C] 上传 R2 对象（断点续传）");

// 决定是否及如何列举远端 R2 对象：
// - 若本轮步骤 A2 刚完成非跳过清空且无既往进度可复核，则无需再次枚举远端；
// - 确需比对且 bundleR2Prefixes 有效（未传 --wipe-unlisted-r2-prefixes）时，按前缀分批列举，绝不扫描全桶（保护保留在主 R2 的大量 images/）。
const r2ListPlan = planRemoteR2ResumeListing({
  hasApi: HAS_API,
  wipeR2Done: Boolean(progress.wipe.r2Done),
  wipeR2Skipped: Boolean(progress.wipe.r2Skipped),
  wipedR2InCurrentRun,
  hasPriorR2Progress: r2Done.size > 0,
  bundleMetaScope,
  wipeUnlistedR2Prefixes: opts.wipeUnlistedR2Prefixes
});

if (r2ListPlan.action === "skip") {
  if (r2ListPlan.reason === "wiped_in_current_run") {
    console.log("  本轮步骤 A2 已完成 R2 清空且无既往进度可复核，跳过远端对象列表枚举。");
  } else if (r2ListPlan.reason === "invalid_bundle_meta") {
    console.warn("  [WARN] bundle-meta.json 缺失或无效且未指定 --wipe-unlisted-r2-prefixes，跳过全桶枚举（仅信任本地进度文件）。");
  }
} else {
  try {
    console.log(
      r2ListPlan.action === "list_prefixes"
        ? `  按 bundle 前缀列举线上对象清单用于续传比对（${r2ListPlan.prefixes.join(", ")}）...`
        : "  读取线上对象清单用于续传比对 ..."
    );
    const remote = [];
    for (const prefix of r2ListPlan.prefixes) {
      if (interrupted) break;
      const listed = await listRemoteObjects(prefix);
      remote.push(...listed);
    }
    if (!interrupted) {
      let matched = 0;
      for (const obj of remote) {
        const m = manifestByKey.get(obj.key);
        if (m && isR2ObjectResumable(m, obj)) {
          const identity = r2ProgressIdentity(m);
          if (!identity) continue;
          // 只有远端 list 返回的 etag 与 manifest 严格一致，才登记 key+etag 身份；
          // 同时清掉旧版裸 key 记录，避免完成计数重复。
          r2Done.add(identity);
          r2Done.delete(m.key);
          matched += 1;
        }
      }
      progressDirty = true;
      console.log(`  线上已扫描 ${fmtInt(remote.length)} 个对象，其中 ${fmtInt(matched)} 个 etag 与清单一致，将跳过。`);
    }
  } catch (err) {
    if (interrupted || err?.interrupted) throw err;
    console.warn(`  [WARN] 线上对象清单读取失败，改为只信任本地进度文件：${shortErr(err)}`);
  }
}

const todo = manifest.filter((m) => !isR2DoneForManifest(m, r2Done));
const doneForManifest = manifest.length - todo.length;
console.log(`  待上传 ${fmtInt(todo.length)} 个（已完成 ${fmtInt(doneForManifest)} 个）`);
let uploadedCount = 0;
let uploadedBytes = 0;
let lastLog = Date.now();
const uploadStarted = Date.now();
const totalTodoBytes = todo.reduce((a, m) => a + m.size, 0);

async function uploadOne(rec) {
  if (interrupted) return;
  if (!fs.existsSync(rec.blobPath)) {
    throw new Error(`blob 文件不存在：${rec.blobPath}`);
  }
  if (HAS_API) {
    const body = fs.readFileSync(rec.blobPath);
    await cfApi(
      "PUT",
      `/accounts/${ACCOUNT_ID}/r2/buckets/${BUCKET_NAME}/objects/${encodeObjectKey(rec.key)}`,
      { body, contentType: rec.contentType || "application/octet-stream", timeoutMs: 180000 }
    );
  } else {
    // Wrangler 3 的 `r2 object put` 仅提供 `--local` 选项，省略 `--local` 时默认即写入远端 Cloudflare R2（且不支持 `--remote` 参数）。
    const r = await runWrangler(
      [
        "r2",
        "object",
        "put",
        `${BUCKET_NAME}/${rec.key}`,
        "--file",
        rec.blobPath,
        "--content-type",
        rec.contentType || "application/octet-stream"
      ],
      { timeoutMs: 5 * 60 * 1000 }
    );
    if (r.code !== 0) throw buildWranglerError(r, { interrupted, tailChars: 500 });
  }
  markR2Done(rec.key, rec.size, rec.etag);
  uploadedCount += 1;
  uploadedBytes += rec.size;
  if (Date.now() - lastLog > 3000) {
    const pct = todo.length ? ((uploadedCount / todo.length) * 100).toFixed(1) : "100.0";
    const speed = uploadedBytes / Math.max(1, (Date.now() - uploadStarted) / 1000);
    console.log(
      `     ${fmtInt(uploadedCount)} / ${fmtInt(todo.length)}（${pct}%）  ${fmtBytes(uploadedBytes)}  ${fmtBytes(speed)}/s`
    );
    lastLog = Date.now();
    // 步骤 C 已通过 O(1) 追加日志 R2_DONE_LOG 实时落盘每条对象进度，
    // 不在此处每 3s 全量序列化 65MB+ 的 r2Done Set，改为在步骤结束与 SIGINT 时统一 saveProgress(true)。
  }
}

if (todo.length) {
  await runPool(todo, HAS_API ? CONCURRENCY : WRANGLER_CONCURRENCY, uploadOne, {
    shouldStop: () => interrupted
  });
}
saveProgress(true);
exitIfInterrupted("步骤 C R2 上传");
const skippedNow = doneForManifest + Math.max(0, todo.length - uploadedCount);
console.log(
  `  R2 完成：新上传 ${fmtInt(uploadedCount)} 个 / ${fmtBytes(uploadedBytes)}，本轮跳过 ${fmtInt(skippedNow)} 个（含历史已完成）。`
);

console.log("");
console.log("=".repeat(74));
console.log("上云完成");
console.log("=".repeat(74));
console.log(`  总耗时：${fmtDuration((Date.now() - uploadStarted) / 1000 + 0)}（步骤 C 起算）`);
console.log(`  进度文件：${PROGRESS_PATH}`);
console.log("");
console.log("建议线上抽检（只读）：");
console.log(`  cd apps/worker && pnpm exec wrangler d1 execute ${DB_NAME} --remote --command "SELECT COUNT(*) FROM contents"`);
console.log("");
} catch (err) {
  try {
    saveProgress(true);
  } catch {
    /* ignore */
  }
  if (interrupted || err?.interrupted) {
    console.warn(`\n[WARN] 上云阶段收到中断信号，已安全保存断点进度（${PROGRESS_PATH}），重跑同一命令即可续传。`);
    process.exit(130);
  }
  console.error("");
  console.error(`[FATAL] 上云中断：${err?.message || err}`);
  console.error("        已完成的 D1 分片 / R2 对象都记录在 upload-progress.json，修复网络或权限后重跑同一命令即可续传。");
  console.error("        若错误为 D1 每日 10 万行写入限额：等 UTC 0 点额度重置后重跑同一命令即可，已导入分片会自动跳过。");
  process.exit(1);
}
