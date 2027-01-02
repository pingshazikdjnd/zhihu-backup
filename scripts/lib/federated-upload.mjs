/**
 * 联邦上云与多 D1 分片辅助模块（零第三方依赖，仅用 Node 内置 crypto/fs/path）
 *
 * 支撑开源版的两种免费上云路线：
 *   1. 纯 Cloudflare 多 D1 分片：将 comments + comment_threads 按 content_pk 聚合切分为多个 ≤ maxShardMb 的分片目录，
 *      每个分片自带与 apps/worker/src/services/external-storage/remote-sql.ts 严格对齐的建表 SQL。
 *   2. 多云免费拼装：
 *      - 评论直传 Turso（Hrana /v2/pipeline 批量写入 + 按 rowid/targetKey 隔离断点续传）；
 *      - 图片/对象直传 Backblaze B2 / 外部 Cloudflare R2 / Tigris / 通用 S3（AWS4-HMAC-SHA256 UNSIGNED-PAYLOAD + 分桶断点续传）。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** 与 apps/worker/src/services/external-storage/remote-sql.ts 逐表一致的外部库 Schema */
export const REMOTE_SHARD_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  content_pk TEXT NOT NULL,
  parent_comment_id TEXT,
  author_name TEXT,
  author_avatar TEXT,
  be_replied TEXT,
  content_md TEXT,
  img_url TEXT,
  time_text TEXT,
  location TEXT,
  likes INTEGER NOT NULL DEFAULT 0,
  is_author INTEGER NOT NULL DEFAULT 0,
  is_top INTEGER NOT NULL DEFAULT 0,
  is_featured INTEGER NOT NULL DEFAULT 0,
  comment_hash TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  is_collapsed INTEGER NOT NULL DEFAULT 0,
  is_reviewing INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  child_count INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_parent_nonnull ON comments(parent_comment_id) WHERE parent_comment_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_rank ON comments(content_pk, parent_comment_id, is_deleted, is_top DESC, is_featured DESC, likes DESC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_rank_v2 ON comments(content_pk, parent_comment_id, is_top DESC, likes DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_live_rank ON comments(content_pk, parent_comment_id, is_deleted, is_top DESC, likes DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS comment_threads (
  root_id TEXT PRIMARY KEY,
  content_pk TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  child_count INTEGER NOT NULL DEFAULT 0,
  is_complete INTEGER NOT NULL DEFAULT 0,
  thread_hash TEXT NOT NULL DEFAULT '',
  incoming_hash TEXT NOT NULL DEFAULT '',
  preview_json TEXT NOT NULL DEFAULT '[]',
  synced_at TEXT NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comment_threads_content ON comment_threads(content_pk)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comment_threads_incomplete ON comment_threads(content_pk, is_complete, root_id)`,
  `CREATE TABLE IF NOT EXISTS child_comment_blobs (
  root_id TEXT PRIMARY KEY,
  content_pk TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_child_comment_blobs_content ON child_comment_blobs(content_pk)`,
  `CREATE TABLE IF NOT EXISTS content_blobs (
  pk TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  content_html TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS content_blob_versions (
  pk TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_html TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (pk, content_hash)
)`
];

export const CORE_D1_TABLES = [
  "contents",
  "image_tasks",
  "content_versions",
  "collections",
  "collection_items",
  "collection_snapshots",
  "upvotes",
  "followed_users",
  "change_events",
  "app_settings",
  "sync_runs"
];

export const COMMENT_D1_TABLES = ["comments", "comment_versions", "comment_threads"];

/**
 * 估算 SQLite 实际占盘系数（基于真实 UTF-8 字节量 + B-tree 页与 4 个复合索引，按实测 1.74GB D1 校准）
 */
const SHARD_SQLITE_OVERHEAD_FACTOR = 1.6;
const SHARD_ROW_FIXED_BYTES = 240;
const D1_HARD_LIMIT_WARNING_BYTES = 480 * 1024 * 1024;
const MAX_TURSO_PIPELINE_BYTES = 1_500_000;
export const MAX_FREE_CF_SHARDS = 9;

export function interruptibleSleep(ms, shouldStop = () => false, subscribeWake = null) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay === 0 || shouldStop()) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let pollTimer = null;
    let unsubscribe = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      if (typeof unsubscribe === "function") {
        try {
          unsubscribe();
        } catch {
          /* ignore */
        }
      }
      resolve();
    };
    timer = setTimeout(finish, delay);
    if (typeof subscribeWake === "function") {
      unsubscribe = subscribeWake(finish);
    }
    // 兜底短轮询（≤50ms）：即使调用方仅通过布尔标志触发停止，也能提前唤醒
    pollTimer = setInterval(() => {
      if (shouldStop()) finish();
    }, Math.min(50, delay));
    if (shouldStop()) finish();
  });
}

export async function withRetry(
  fn,
  {
    attempts = 3,
    label = "operation",
    baseDelayMs = 1200,
    shouldStop = () => false,
    subscribeWake = null
  } = {}
) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (shouldStop()) {
      const stopErr = new Error(`${label} 已收到中断信号，停止执行`);
      stopErr.fatal = true;
      stopErr.interrupted = true;
      throw lastErr || stopErr;
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (shouldStop()) {
        if (err && typeof err === "object") {
          err.fatal = true;
          err.interrupted = true;
        }
        break;
      }
      if (err?.fatal || err?.interrupted) break;
      if (attempt >= attempts) break;
      const expDelay = baseDelayMs * 2 ** (attempt - 1);
      const retryAfterMs = Number(err?.retryAfterMs);
      const delay = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : expDelay;
      const short = String(err?.message || err).replace(/\s+/g, " ").slice(0, 300);
      console.warn(`  [RETRY] ${label} 第 ${attempt} 次失败：${short}；${Math.max(1, Math.round(delay / 1000))} 秒后重试`);
      await interruptibleSleep(delay, shouldStop, subscribeWake);
      if (shouldStop()) {
        if (lastErr && typeof lastErr === "object") {
          lastErr.fatal = true;
          lastErr.interrupted = true;
        }
        break;
      }
    }
  }
  throw lastErr;
}

export function buildWranglerError(result, { interrupted = false, tailChars = 800 } = {}) {
  const isSigint = Boolean(interrupted || result?.interrupted || result?.signal === "SIGINT");
  if (isSigint) {
    const err = new Error(`wrangler 收到中断信号 (${result?.signal || "SIGINT"})，中止重试`);
    err.fatal = true;
    err.interrupted = true;
    return err;
  }
  const tail = String(result?.stderr || result?.stdout || "").slice(-tailChars);
  return new Error(`wrangler 退出码 ${result?.code}：${tail}`);
}

export function readJsonProgressFile(filePath, { resetFlag, label = "断点进度文件" } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${label}损坏无法解析（${filePath}）：${msg}。` +
        (resetFlag ? `请删除该文件或追加 ${resetFlag} 重置进度。` : "请删除该文件后重试。")
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `${label}格式无效（${filePath}）：期望 JSON 对象。` +
        (resetFlag ? `请删除该文件或追加 ${resetFlag} 重置进度。` : "请删除该文件后重试。")
    );
  }
  return parsed;
}

export function readWranglerD1DatabaseId(wranglerTomlPath, dbName = "zhihu-backup") {
  if (!wranglerTomlPath || !fs.existsSync(wranglerTomlPath)) return "";
  let raw = "";
  try {
    raw = fs.readFileSync(wranglerTomlPath, "utf8");
  } catch {
    return "";
  }
  const targetName = String(dbName || "").trim();
  const blocks = [];
  let current = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^\[\[\s*d1_databases\s*\]\]/.test(line)) {
      current = { name: "", id: "" };
      blocks.push(current);
      continue;
    }
    if (line.startsWith("[")) {
      current = null;
      continue;
    }
    if (!current) continue;
    const nameMatch = /^database_name\s*=\s*["']([^"']+)["']/.exec(line);
    if (nameMatch) {
      current.name = nameMatch[1].trim();
      continue;
    }
    const idMatch = /^database_id\s*=\s*["']([^"']+)["']/.exec(line);
    if (idMatch) {
      current.id = idMatch[1].trim();
    }
  }
  const matched = blocks.find(b => b.name === targetName && b.id);
  return matched ? matched.id : "";
}

export function computeCloudAccountFingerprint(accountId = "") {
  const a = String(accountId || "").trim();
  if (!a) return "";
  return crypto.createHash("sha256").update(a).digest("hex").slice(0, 16);
}

export function computeCloudTargetFingerprint({ dbName = "", dbId = "", bucketName = "" } = {}) {
  const d = String(dbName || "").trim();
  const id = String(dbId || "").trim();
  const b = String(bucketName || "").trim();
  if (!d && !id && !b) return "";
  return crypto.createHash("sha256").update(`${d}|${id}|${b}`).digest("hex").slice(0, 16);
}

export function loadCloudUploadProgress({
  progressPath,
  forceWipe = false,
  targetFingerprint = "",
  accountId = ""
} = {}) {
  const currentFp = String(targetFingerprint || "").trim();
  const currentAccFp = computeCloudAccountFingerprint(accountId);
  const fresh = () => ({
    version: 1,
    startedAt: new Date().toISOString(),
    updatedAt: null,
    targetFingerprint: currentFp,
    accountFingerprint: currentAccFp,
    wipe: { r2Done: false, d1Done: false, r2Skipped: false, at: null },
    d1: { chunks: {} },
    r2: { doneKeys: [], uploadedCount: 0, uploadedBytes: 0 }
  });

  if (forceWipe || !fs.existsSync(progressPath)) {
    return fresh();
  }

  // 进度文件已存在但损坏/截断/结构不合法时必须 fail-closed 中止，绝不可静默回退为空状态——
  // 否则 shouldWipe 会误判 d1Done=false 触发远端全量清空，或误跳过目标校验！
  const p = readJsonProgressFile(progressPath, {
    resetFlag: "--force-wipe",
    label: "上云断点进度文件"
  });

  if (!p.wipe || typeof p.wipe !== "object" || Array.isArray(p.wipe) || typeof p.wipe.d1Done !== "boolean") {
    throw new Error(
      `上云断点进度文件缺少合法的 wipe.d1Done 布尔状态（${progressPath}），拒绝推断清空/续传状态。` +
        "请删除该文件或追加 --force-wipe 重新清空并上云。"
    );
  }
  if (p.wipe.r2Done !== undefined && typeof p.wipe.r2Done !== "boolean") {
    throw new Error(
      `上云断点进度文件 wipe.r2Done 非布尔值（${progressPath}）。请删除该文件或追加 --force-wipe 重置进度。`
    );
  }
  if (p.wipe.r2Skipped !== undefined && typeof p.wipe.r2Skipped !== "boolean") {
    throw new Error(
      `上云断点进度文件 wipe.r2Skipped 非布尔值（${progressPath}）。请删除该文件或追加 --force-wipe 重置进度。`
    );
  }
  if (
    p.d1 !== undefined &&
    (!p.d1 ||
      typeof p.d1 !== "object" ||
      Array.isArray(p.d1) ||
      (p.d1.chunks !== undefined && (!p.d1.chunks || typeof p.d1.chunks !== "object" || Array.isArray(p.d1.chunks))))
  ) {
    throw new Error(
      `上云断点进度文件 d1.chunks 格式无效（${progressPath}）。请删除该文件或追加 --force-wipe 重置进度。`
    );
  }
  if (
    p.r2 !== undefined &&
    (!p.r2 ||
      typeof p.r2 !== "object" ||
      Array.isArray(p.r2) ||
      (p.r2.doneKeys !== undefined && !Array.isArray(p.r2.doneKeys)))
  ) {
    throw new Error(
      `上云断点进度文件 r2.doneKeys 格式无效（${progressPath}）。请删除该文件或追加 --force-wipe 重置进度。`
    );
  }

  const savedFp = typeof p.targetFingerprint === "string" ? p.targetFingerprint.trim() : "";
  if (currentFp && savedFp && savedFp !== currentFp) {
    throw new Error(
      `上云断点进度文件（${progressPath}）绑定了不同的 Cloudflare 目标库/桶，拒绝跨目标续传。` +
        "请确认 wrangler.toml 数据库配置，或追加 --force-wipe 重新清空并上云。"
    );
  }
  const savedAccFp = typeof p.accountFingerprint === "string" ? p.accountFingerprint.trim() : "";
  if (currentAccFp && savedAccFp && savedAccFp !== currentAccFp) {
    throw new Error(
      `上云断点进度文件（${progressPath}）绑定了不同的 Cloudflare 账号，拒绝跨账号续传。` +
        "请确认 CF_ACCOUNT_ID 环境变量，或追加 --force-wipe 重新清空并上云。"
    );
  }

  const chunks = p.d1?.chunks && typeof p.d1.chunks === "object" ? { ...p.d1.chunks } : {};
  const doneKeys = Array.isArray(p.r2?.doneKeys) ? p.r2.doneKeys : [];
  if (p.wipe.d1Done === true && !savedFp && currentFp && Object.keys(chunks).length === 0 && doneKeys.length === 0) {
    throw new Error(
      `上云断点进度文件（${progressPath}）记录了 d1Done=true 但未绑定目标账号且尚无任何导入进度，` +
        "无法确认与当前 Cloudflare 目标一致，已中止。请追加 --force-wipe 重新清空并上云。"
    );
  }

  return {
    version: 1,
    startedAt: typeof p.startedAt === "string" && p.startedAt ? p.startedAt : new Date().toISOString(),
    updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : null,
    targetFingerprint: savedFp || currentFp,
    accountFingerprint: savedAccFp || currentAccFp,
    wipe: {
      r2Done: Boolean(p.wipe.r2Done),
      d1Done: p.wipe.d1Done,
      r2Skipped: Boolean(p.wipe.r2Skipped),
      at: typeof p.wipe.at === "string" ? p.wipe.at : null
    },
    d1: { chunks },
    r2: {
      doneKeys,
      uploadedCount: Number(p.r2?.uploadedCount) || 0,
      uploadedBytes: Number(p.r2?.uploadedBytes) || 0
    }
  };
}

export function resolveSkipDoneImageTasksOption({ skipDoneFlag = false, includeDoneFlag = false, profile = "full" } = {}) {
  if (skipDoneFlag && includeDoneFlag) {
    throw new Error("--skip-done-image-tasks 与 --include-done-image-tasks 不能同时使用。");
  }
  if (includeDoneFlag) return false;
  if (skipDoneFlag) return true;
  return profile !== "full";
}

export function planRemoteR2ResumeListing({
  hasApi,
  wipeR2Done,
  wipeR2Skipped,
  wipedR2InCurrentRun = false,
  hasPriorR2Progress = false,
  bundleMetaScope,
  wipeUnlistedR2Prefixes = false
}) {
  if (!hasApi || !wipeR2Done || wipeR2Skipped) {
    return { action: "skip", reason: "no_api_or_wipe_unverified", prefixes: [] };
  }
  if (wipedR2InCurrentRun && !hasPriorR2Progress) {
    return { action: "skip", reason: "wiped_in_current_run", prefixes: [] };
  }
  if (!bundleMetaScope?.valid && !wipeUnlistedR2Prefixes) {
    return { action: "skip", reason: "invalid_bundle_meta", prefixes: [] };
  }
  const prefixes = Array.isArray(bundleMetaScope?.prefixes) ? bundleMetaScope.prefixes : null;
  if (prefixes && prefixes.length > 0 && !wipeUnlistedR2Prefixes) {
    return { action: "list_prefixes", reason: "scoped_prefixes", prefixes: prefixes.map(p => `${p}/`) };
  }
  return { action: "list_all", reason: "full_bucket", prefixes: [""] };
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) {
    const val = String(s || "").trim();
    if (val && val.length >= 4) {
      out = out.split(val).join("***");
    }
  }
  return out;
}

function parseRetryAfterHeaderMs(res) {
  const raw = res?.headers?.get?.("retry-after");
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
  const dt = Date.parse(raw);
  if (Number.isFinite(dt)) return Math.max(0, Math.min(dt - Date.now(), 60_000));
  return 0;
}

export function normalizeEtagStrict(raw) {
  if (raw === null || raw === undefined) return "";
  const s = String(raw).trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "").trim();
  return s;
}

// ---------------------------------------------------------------------------
// 出站上传端点 SSRF 防护（与 apps/worker/src/utils/ssrf.ts 同语义，零外部依赖）
// ---------------------------------------------------------------------------
const ALWAYS_BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "100.100.100.200",
  "fd00:ec2::254",
  "::ffff:a9fe:a9fe",
  "::ffff:169.254.169.254",
  "::ffff:6464:64c8",
  "::ffff:100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata"
]);

const INTERNAL_HOST_SUFFIXES = [".localhost", ".internal", ".local", ".home.arpa", ".localdomain"];

function normalizeHostForSsrf(host) {
  const raw = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!raw) return "";
  if (!raw.includes(":") && !/[\s/?#@]/.test(raw)) {
    try {
      const canonical = new URL(`http://${raw}`).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      if (canonical) return canonical;
    } catch {
      // keep raw
    }
  }
  return raw;
}

function parseIpv4Octets(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function parseIpv6Groups(rawHost) {
  const stripped = normalizeHostForSsrf(rawHost).split("%")[0];
  if (!stripped || !stripped.includes(":")) return null;

  let ipv6Part = stripped;
  let embeddedV4Groups = [];
  const lastColon = stripped.lastIndexOf(":");
  const tail = stripped.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    embeddedV4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    ipv6Part = stripped.slice(0, lastColon);
    if (ipv6Part.endsWith(":")) {
      if (!ipv6Part.endsWith("::")) ipv6Part += ":";
    } else if (!ipv6Part) {
      return null;
    }
  }

  const dblParts = ipv6Part.split("::");
  if (dblParts.length > 2) return null;

  const parseHexList = seg => {
    if (!seg) return [];
    const parts = seg.split(":");
    const out = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  if (dblParts.length === 2) {
    const left = parseHexList(dblParts[0]);
    const right = parseHexList(dblParts[1]);
    if (!left || !right) return null;
    const totalExplicit = left.length + right.length + embeddedV4Groups.length;
    if (totalExplicit >= 8) return null;
    const zeros = new Array(8 - totalExplicit).fill(0);
    return [...left, ...zeros, ...right, ...embeddedV4Groups];
  }

  const groups = parseHexList(ipv6Part);
  if (!groups) return null;
  const full = [...groups, ...embeddedV4Groups];
  return full.length === 8 ? full : null;
}

function isAlwaysBlockedIpv4(a, b, c, d) {
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function isAlwaysBlockedHost(host) {
  const h = normalizeHostForSsrf(host);
  if (!h) return true;
  if (ALWAYS_BLOCKED_HOSTS.has(h)) return true;

  if (h.includes(":")) {
    const groups = parseIpv6Groups(h);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x0254) {
      return true;
    }
    if (g0 >= 0xfe80 && g0 <= 0xfebf) return true;
    const isV4Compat = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
    const isV4Mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
    const isV4Translated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
    const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
    if (isV4Compat || isV4Mapped || isV4Translated || isNat64) {
      const a = (g6 >> 8) & 0xff;
      const b = g6 & 0xff;
      const c = (g7 >> 8) & 0xff;
      const d = g7 & 0xff;
      if (a === 127 || isAlwaysBlockedIpv4(a, b, c, d)) return true;
    }
    if (g0 === 0x2002) {
      const a = (g1 >> 8) & 0xff;
      const b = g1 & 0xff;
      const c = (g2 >> 8) & 0xff;
      const d = g2 & 0xff;
      if (a === 127 || isAlwaysBlockedIpv4(a, b, c, d)) return true;
    }
    return false;
  }

  const ipv4 = parseIpv4Octets(h);
  if (ipv4) {
    return isAlwaysBlockedIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }
  return false;
}

function isPrivateOrLoopbackHost(host) {
  const h = normalizeHostForSsrf(host);
  if (!h) return true;
  if (h === "localhost" || INTERNAL_HOST_SUFFIXES.some(suffix => h.endsWith(suffix))) return true;
  if (isAlwaysBlockedHost(h)) return true;

  if (h.includes(":")) {
    const groups = parseIpv6Groups(h);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5] = groups;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return true;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
    if (g0 >= 0xfc00 && g0 <= 0xfdff) return true;
    if (g0 >= 0xfe80 && g0 <= 0xfebf) return true;
    if (g0 >= 0xfec0 && g0 <= 0xfeff) return true;
    if (g0 >= 0xff00 && g0 <= 0xffff) return true;
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
    if (g0 === 0x2002) return true;
    if (g0 === 0x2001 && g1 === 0) return true;
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    return false;
  }

  const ipv4 = parseIpv4Octets(h);
  if (!ipv4) {
    if (!h.includes(".")) return true;
    return false;
  }
  const [a, b, c] = ipv4;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * 严格校验并归一化外部上传端点 URL（fail-closed：仅允许公网 https://，禁止内嵌凭据、内网/回环/元数据/单标签与保留后缀）。
 */
export function validateUploadEndpointUrl(rawUrl, { label = "上传端点", allowLibsql = false } = {}) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error(`无效的 ${label} URL 格式`);
  }
  const candidate = allowLibsql ? trimmed.replace(/^libsql:\/\//i, "https://") : trimmed;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`无效的 ${label} URL 格式`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} URL 不能包含内嵌账号或密码`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} 仅允许使用 https:// 协议`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${label} URL 不能包含查询参数或锚点`);
  }
  const host = normalizeHostForSsrf(parsed.hostname);
  if (!host) {
    throw new Error(`无效的 ${label} URL 格式`);
  }
  if (isAlwaysBlockedHost(host)) {
    throw new Error(`${label} 不允许访问云元数据、链路本地或 IPv6 回环地址`);
  }
  if (isPrivateOrLoopbackHost(host)) {
    throw new Error(`${label} 不允许访问内网、回环、单标签或保留地址`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

export function normalizeTursoTargetKey(rawUrl) {
  return validateUploadEndpointUrl(rawUrl, { label: "Turso", allowLibsql: true });
}

export function resolveS3DoneLogPath(bundleDir, endpointUrl, bucket) {
  let normalized = String(endpointUrl || "").trim().replace(/\/+$/, "");
  try {
    const u = new URL(normalized);
    normalized = `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    /* keep raw */
  }
  const cleanBucket = String(bucket || "").trim().replace(/^\/+|\/+$/g, "");
  const fp = crypto.createHash("sha256").update(`${normalized}|${cleanBucket}`).digest("hex").slice(0, 12);
  return path.join(bundleDir, `s3-done-${fp}.log`);
}

/**
 * 规划纯 Cloudflare 多 D1 评论分片：按 content_pk 聚合装箱，确保同一篇回答/文章的评论
 * 尽量落在同一个 D1 分片内（网页翻评论只查 1 个分片，省子请求与延迟）。
 * 使用 length(CAST(col AS BLOB)) 精确统计 UTF-8 字节数（中文 3 字节/字），避免低估导致冲破 500MB。
 */
export function planCommentShards(d1, { maxShardMb = 360 } = {}) {
  const maxBytes = Math.max(20, Number(maxShardMb) || 360) * 1024 * 1024;
  const hasComments = !!d1
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='comments'")
    .get();
  if (!hasComments) return [];
  const hasThreads = !!d1
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='comment_threads'")
    .get();

  // 使用 NOT INDEXED 强制线性顺序扫描表页，避免 SQLite 按 content_pk 索引做数百万次随机回表拖慢大库预检
  const commentStats = d1
    .prepare(
      `SELECT content_pk, COUNT(*) AS cnt,
              COALESCE(SUM(
                COALESCE(length(CAST(content_md AS BLOB)), 0) + COALESCE(length(CAST(author_name AS BLOB)), 0) +
                COALESCE(length(CAST(author_avatar AS BLOB)), 0) + COALESCE(length(CAST(img_url AS BLOB)), 0) +
                COALESCE(length(CAST(time_text AS BLOB)), 0) + COALESCE(length(CAST(location AS BLOB)), 0)
              ), 0) AS raw_bytes
       FROM comments NOT INDEXED
       GROUP BY content_pk`
    )
    .all();

  const threadByPk = new Map();
  if (hasThreads) {
    const threadStats = d1
      .prepare(
        `SELECT content_pk, COUNT(*) AS cnt,
                COALESCE(SUM(
                  COALESCE(length(CAST(preview_json AS BLOB)), 0) + COALESCE(length(CAST(r2_key AS BLOB)), 0)
                ), 0) AS raw_bytes
         FROM comment_threads NOT INDEXED
         GROUP BY content_pk`
      )
      .all();
    for (const row of threadStats) {
      threadByPk.set(row.content_pk, { cnt: Number(row.cnt) || 0, rawBytes: Number(row.raw_bytes) || 0 });
    }
  }

  const allPks = new Map();
  for (const row of commentStats) {
    const t = threadByPk.get(row.content_pk) || { cnt: 0, rawBytes: 0 };
    const commentRows = Number(row.cnt) || 0;
    const threadRows = t.cnt;
    const rawBytes = (Number(row.raw_bytes) || 0) + t.rawBytes;
    const estSqliteBytes = Math.round(
      rawBytes * SHARD_SQLITE_OVERHEAD_FACTOR + (commentRows + threadRows) * SHARD_ROW_FIXED_BYTES
    );
    allPks.set(row.content_pk, {
      contentPk: row.content_pk,
      commentRows,
      threadRows,
      rawBytes,
      estSqliteBytes
    });
  }
  for (const [pk, t] of threadByPk.entries()) {
    if (allPks.has(pk)) continue;
    const estSqliteBytes = Math.round(t.rawBytes * SHARD_SQLITE_OVERHEAD_FACTOR + t.cnt * SHARD_ROW_FIXED_BYTES);
    allPks.set(pk, {
      contentPk: pk,
      commentRows: 0,
      threadRows: t.cnt,
      rawBytes: t.rawBytes,
      estSqliteBytes
    });
  }

  // First-Fit Decreasing (FFD)：按预估 SQLite 体积降序装箱，优先填入首个仍能容纳的既有分片以最大化填充率、减少碎片分片
  const groups = Array.from(allPks.values()).sort(
    (a, b) => b.estSqliteBytes - a.estSqliteBytes || (a.contentPk < b.contentPk ? -1 : a.contentPk > b.contentPk ? 1 : 0)
  );
  if (!groups.length) return [];

  const shards = [];
  const openShard = () => {
    const s = {
      index: shards.length + 1,
      name: `shard-${String(shards.length + 1).padStart(2, "0")}`,
      contentPks: [],
      commentRows: 0,
      threadRows: 0,
      estimatedSqliteBytes: 0,
      oversized: false
    };
    shards.push(s);
    return s;
  };

  for (const g of groups) {
    let target = shards.find(s => s.estimatedSqliteBytes + g.estSqliteBytes <= maxBytes) || null;
    if (!target) {
      target = openShard();
    }
    target.contentPks.push(g.contentPk);
    target.commentRows += g.commentRows;
    target.threadRows += g.threadRows;
    target.estimatedSqliteBytes += g.estSqliteBytes;
    if (target.estimatedSqliteBytes > maxBytes || target.estimatedSqliteBytes > D1_HARD_LIMIT_WARNING_BYTES) {
      target.oversized = true;
    }
  }

  return shards;
}

/**
 * 导出纯 Cloudflare 多 D1 评论分片目录（O(1) 增量字节计数，无 O(N^2) 字符串重扫）：
 *   data/cf-upload-bundle/d1-shards/shard-01/0000_schema.sql
 *   data/cf-upload-bundle/d1-shards/shard-01/chunk-0001.sql ...
 */
export function exportCommentShards({
  d1,
  shardRootDir,
  shardPlans,
  chunkRows,
  chunkBytes,
  maxStatementBytes,
  maxSingleRowHardBytes,
  sqlLiteral,
  quoteIdent,
  tableInfo,
  atomicWrite
}) {
  fs.rmSync(shardRootDir, { recursive: true, force: true });
  fs.mkdirSync(shardRootDir, { recursive: true });

  const commentCols = tableInfo(d1, "comments").map(c => c.name);
  const threadCols = tableInfo(d1, "comment_threads").map(c => c.name);
  const allowedCommentCols = new Set([
    "id", "content_pk", "parent_comment_id", "author_name", "author_avatar", "be_replied",
    "content_md", "img_url", "time_text", "location", "likes", "is_author", "is_top",
    "is_featured", "comment_hash", "first_seen_at", "last_seen_at", "is_deleted",
    "is_collapsed", "is_reviewing", "deleted_at", "child_count"
  ]);
  const allowedThreadCols = new Set([
    "root_id", "content_pk", "r2_key", "child_count", "is_complete",
    "thread_hash", "incoming_hash", "preview_json", "synced_at"
  ]);
  const exportCommentCols = commentCols.filter(c => allowedCommentCols.has(c));
  const exportThreadCols = threadCols.filter(c => allowedThreadCols.has(c));

  const pkToShard = new Map();
  for (const plan of shardPlans) {
    for (const pk of plan.contentPks) pkToShard.set(pk, plan.index);
  }

  const writers = new Map();
  const shardSummaries = new Map();

  for (const plan of shardPlans) {
    const dir = path.join(shardRootDir, plan.name);
    fs.mkdirSync(dir, { recursive: true });
    const schemaFile = path.join(dir, "0000_schema.sql");
    const schemaSql =
      `-- generated by scripts/upload-to-cloudflare.mjs (cf-sharded)\n` +
      `-- ${plan.name}: ${plan.contentPks.length} contents, ${plan.commentRows} comments, ${plan.threadRows} threads\n\n` +
      REMOTE_SHARD_SCHEMA_STATEMENTS.map(s => `${s};`).join("\n\n") +
      "\n";
    fs.writeFileSync(schemaFile, schemaSql, "utf8");

    const summary = {
      index: plan.index,
      name: plan.name,
      dir,
      schemaFile,
      contentCount: plan.contentPks.length,
      commentRows: 0,
      threadRows: 0,
      estimatedSqliteBytes: plan.estimatedSqliteBytes,
      oversized: Boolean(plan.oversized),
      chunks: []
    };
    shardSummaries.set(plan.index, summary);

    let chunkSeq = 0;
    const makeTableWriter = (table, cols) => {
      const columnSql = cols.map(quoteIdent).join(", ");
      const prefix = `INSERT OR REPLACE INTO ${quoteIdent(table)} (${columnSql}) VALUES\n  `;
      const prefixBytes = Buffer.byteLength(prefix);
      const sepBytes = 4; // ",\n  "
      let lines = [];
      let curChunkRows = 0;
      let flushedBytes = 0;
      let stmtParts = [];
      let stmtBodyBytes = 0;

      const flushStmt = () => {
        if (!stmtParts.length) return;
        lines.push(`${prefix}${stmtParts.join(",\n  ")};`);
        flushedBytes += prefixBytes + stmtBodyBytes + 2; // ";" + "\n"
        stmtParts = [];
        stmtBodyBytes = 0;
      };
      const flushChunk = () => {
        flushStmt();
        if (!curChunkRows) return;
        chunkSeq += 1;
        const name = `chunk-${String(chunkSeq).padStart(4, "0")}.sql`;
        const file = path.join(dir, name);
        const content =
          `-- generated by scripts/upload-to-cloudflare.mjs (cf-sharded ${plan.name})\n` +
          `-- table=${table} rows=${curChunkRows}\n` +
          lines.join("\n") +
          "\n";
        fs.writeFileSync(file, content, "utf8");
        const bytes = Buffer.byteLength(content);
        const sha256 = crypto.createHash("sha256").update(content).digest("hex");
        summary.chunks.push({ name, file, table, rows: curChunkRows, bytes, sha256 });
        lines = [];
        curChunkRows = 0;
        flushedBytes = 0;
      };
      return {
        addRow(valuesSql) {
          const rowSql = `(${valuesSql})`;
          const rowBytes = Buffer.byteLength(rowSql);
          const singleBytes = prefixBytes + rowBytes + 1;
          if (singleBytes > maxSingleRowHardBytes) {
            throw new Error(`分片 ${plan.name} 表 ${table} 存在单行 INSERT 超过 D1 100 KB 上限的记录（${singleBytes} B）`);
          }
          const nextStmtBodyBytes = stmtParts.length ? stmtBodyBytes + sepBytes + rowBytes : rowBytes;
          const nextStmtTotalBytes = prefixBytes + nextStmtBodyBytes + 1;

          if (stmtParts.length > 0 && (nextStmtTotalBytes > maxStatementBytes || stmtParts.length >= 500)) {
            flushStmt();
          }
          const stmtAfterFlushBytes = prefixBytes + (stmtParts.length ? stmtBodyBytes + sepBytes + rowBytes : rowBytes) + 1;
          if (curChunkRows > 0 && (curChunkRows >= chunkRows || flushedBytes + stmtAfterFlushBytes > chunkBytes)) {
            flushChunk();
          }
          stmtBodyBytes = stmtParts.length ? stmtBodyBytes + sepBytes + rowBytes : rowBytes;
          stmtParts.push(rowSql);
          curChunkRows += 1;
          if (curChunkRows === 1 && prefixBytes + stmtBodyBytes + 1 > chunkBytes) flushChunk();
        },
        finish: flushChunk
      };
    };

    writers.set(plan.index, {
      comments: exportCommentCols.length ? makeTableWriter("comments", exportCommentCols) : null,
      threads: exportThreadCols.length ? makeTableWriter("comment_threads", exportThreadCols) : null
    });
  }

  if (exportCommentCols.length > 0) {
    const selectSql = `SELECT ${exportCommentCols.map(quoteIdent).join(", ")} FROM comments ORDER BY rowid`;
    for (const row of d1.prepare(selectSql).iterate()) {
      const idx = pkToShard.get(row.content_pk);
      if (!idx) continue;
      const w = writers.get(idx)?.comments;
      if (!w) continue;
      w.addRow(exportCommentCols.map(c => sqlLiteral(row[c])).join(", "));
      shardSummaries.get(idx).commentRows += 1;
    }
    for (const w of writers.values()) w.comments?.finish();
  }

  if (exportThreadCols.length > 0) {
    const selectSql = `SELECT ${exportThreadCols.map(quoteIdent).join(", ")} FROM comment_threads ORDER BY rowid`;
    for (const row of d1.prepare(selectSql).iterate()) {
      const idx = pkToShard.get(row.content_pk);
      if (!idx) continue;
      const w = writers.get(idx)?.threads;
      if (!w) continue;
      w.addRow(exportThreadCols.map(c => sqlLiteral(row[c])).join(", "));
      shardSummaries.get(idx).threadRows += 1;
    }
    for (const w of writers.values()) w.threads?.finish();
  }

  const summaries = Array.from(shardSummaries.values()).sort((a, b) => a.index - b.index);
  const exceedsFreeShardLimit = summaries.length > MAX_FREE_CF_SHARDS;
  if (exceedsFreeShardLimit) {
    console.warn(
      `  [WARN] 规划评论分片数已达 ${summaries.length} 个（连同 1 个主库共需 ${summaries.length + 1} 个 D1），` +
        `已超出 Cloudflare 免费计划同账号 10 个 D1 数据库上限（最多 ${MAX_FREE_CF_SHARDS} 个评论分片）。` +
        `建议增大 --max-shard-mb（最高 480），或改用 --profile=federated（Turso 5 GB 单库）。`
    );
  }
  const metaPath = path.join(shardRootDir, "shards-meta.json");
  atomicWrite(
    metaPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        shardCount: summaries.length,
        maxFreeShardCount: MAX_FREE_CF_SHARDS,
        exceedsFreeShardLimit,
        shards: summaries.map(s => ({
          index: s.index,
          name: s.name,
          contentCount: s.contentCount,
          commentRows: s.commentRows,
          threadRows: s.threadRows,
          chunkCount: s.chunks.length,
          estimatedSqliteBytes: s.estimatedSqliteBytes,
          oversized: s.oversized
        }))
      },
      null,
      2
    )
  );
  return { metaPath, shards: summaries, exceedsFreeShardLimit };
}

// ---------------------------------------------------------------------------
// S3 兼容对象存储直传（Backblaze B2 / 外部 Cloudflare R2 / Tigris / 通用 S3）
// 签名算法与 apps/worker/src/services/external-storage/s3-client.ts 逐字节一致
// ---------------------------------------------------------------------------
function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(pathname) {
  return pathname
    .split("/")
    .map(seg => {
      if (!seg) return "";
      try {
        return encodeRfc3986(decodeURIComponent(seg));
      } catch {
        return encodeRfc3986(seg);
      }
    })
    .join("/");
}

function buildCanonicalQuery(url) {
  const entries = [];
  url.searchParams.forEach((v, k) => entries.push([encodeRfc3986(k), encodeRfc3986(v)]));
  entries.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

export function resolveS3RegionNode(endpointUrl, explicitRegion = "") {
  const explicit = String(explicitRegion || "").trim();
  if (explicit) return explicit;
  try {
    const host = new URL(endpointUrl).hostname.toLowerCase();
    const b2 = host.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/);
    if (b2?.[1]) return b2[1];
    if (host.endsWith(".r2.cloudflarestorage.com") || host.endsWith(".tigris.dev")) return "auto";
  } catch {
    /* ignore */
  }
  return "us-east-1";
}

export function buildS3ObjectUrlNode(endpointUrl, bucket, objectKey) {
  const rawEndpoint = String(endpointUrl || "").trim();
  const cleanBucket = String(bucket || "").trim().replace(/^\/+|\/+$/g, "");
  if (!rawEndpoint || !cleanBucket) throw new Error("缺少 S3_ENDPOINT 或 S3_BUCKET");
  if (cleanBucket === "." || cleanBucket === ".." || cleanBucket.includes("..") || cleanBucket.includes("/") || cleanBucket.includes("\\") || /\s/.test(cleanBucket)) {
    throw new Error("无效的 S3_BUCKET 名称");
  }
  const base = validateUploadEndpointUrl(rawEndpoint, { label: "S3 endpoint" });
  const cleanKey = String(objectKey || "").replace(/^\/+/, "");
  const segments = cleanKey.split("/");
  if (!cleanKey || segments.some(seg => !seg || seg === "." || seg === "..")) {
    throw new Error("无效的 S3 对象键");
  }
  const encodedKey = segments.map(encodeRfc3986).join("/");
  const builtUrl = `${base}/${encodeRfc3986(cleanBucket)}/${encodedKey}`;
  validateUploadEndpointUrl(builtUrl, { label: "S3 请求" });
  return builtUrl;
}

export function signS3RequestNode({ method, url, accessKeyId, secretAccessKey, region, headers = {}, now = new Date() }) {
  const parsed = new URL(url);
  const pad = n => String(n).padStart(2, "0");
  const dateStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const payloadHash = "UNSIGNED-PAYLOAD";

  // 使用标准 Headers 归一化头名大小写，与 Worker 侧 s3-client.ts 逐字节对齐，避免重复 x-amz-* 键
  const hdrs = new Headers(headers);
  hdrs.set("x-amz-date", amzDate);
  hdrs.set("x-amz-content-sha256", payloadHash);

  const canonicalList = [["host", parsed.host]];
  hdrs.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (lower.startsWith("x-amz-")) {
      canonicalList.push([lower, String(v).trim().replace(/\s+/g, " ")]);
    }
  });
  canonicalList.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonicalHeaders = canonicalList.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = canonicalList.map(([k]) => k).join(";");

  const canonicalRequest = [
    method.toUpperCase(),
    encodeS3Path(parsed.pathname),
    buildCanonicalQuery(parsed),
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join("\n");

  const hashHex = crypto.createHash("sha256").update(canonicalRequest).digest("hex");
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, hashHex].join("\n");

  const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");

  hdrs.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  );
  const outHeaders = {};
  hdrs.forEach((v, k) => {
    outHeaders[k] = v;
  });
  return outHeaders;
}

export async function uploadManifestToS3({
  manifest,
  prefixes,
  endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
  region,
  concurrency = 12,
  doneLogPath,
  runPool,
  withRetry,
  fmtInt,
  fmtBytes,
  isInterrupted = () => false
}) {
  const safeEndpoint = validateUploadEndpointUrl(endpoint, { label: "S3 endpoint" });
  const effectiveRegion = resolveS3RegionNode(safeEndpoint, region);
  const prefixSet = new Set((prefixes || ["images"]).map(p => String(p).trim().replace(/\/+$/, "")).filter(Boolean));
  const selected = manifest.filter(m => {
    const p = String(m.key || "").split("/")[0] || "";
    return prefixSet.size === 0 || prefixSet.has(p);
  });

  const latestEtagByKey = new Map();
  let needsLeadingNewline = false;
  if (fs.existsSync(doneLogPath)) {
    const stat = fs.statSync(doneLogPath);
    if (stat.size > 0) {
      const fdCheck = fs.openSync(doneLogPath, "r");
      try {
        const lastByte = Buffer.alloc(1);
        fs.readSync(fdCheck, lastByte, 0, 1, stat.size - 1);
        needsLeadingNewline = lastByte[0] !== 0x0a;
      } finally {
        fs.closeSync(fdCheck);
      }
    }
    for (const line of fs.readFileSync(doneLogPath, "utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const tabIdx = t.lastIndexOf("\t");
      if (tabIdx <= 0) continue;
      const key = t.slice(0, tabIdx);
      const etag = normalizeEtagStrict(t.slice(tabIdx + 1));
      if (key && etag) latestEtagByKey.set(key, etag);
    }
  }
  const todo = selected.filter(m => {
    const etag = normalizeEtagStrict(m.etag);
    // 严格要求非空 etag 且仅对比该 key 最近一次成功上传的 ETag，防止 A -> B -> A 回滚误跳过
    return !etag || latestEtagByKey.get(m.key) !== etag;
  });
  console.log("");
  console.log("=".repeat(74));
  console.log(`S3 兼容对象存储直传（${bucket} · Region: ${effectiveRegion}）`);
  console.log("=".repeat(74));
  console.log(`  筛选前缀：${[...prefixSet].join(", ") || "(全部)"}`);
  console.log(`  进度文件：${doneLogPath}`);
  console.log(`  对象总数：${fmtInt(selected.length)} 个，已完成 ${fmtInt(selected.length - todo.length)} 个，待传 ${fmtInt(todo.length)} 个`);
  if (!todo.length) return { uploaded: 0, skipped: selected.length, bytes: 0 };

  let uploaded = 0;
  let bytes = 0;
  let lastLog = Date.now();
  const started = Date.now();
  const doneFd = fs.openSync(doneLogPath, "a");
  if (needsLeadingNewline) {
    fs.writeSync(doneFd, "\n");
  }

  try {
    await runPool(todo, concurrency, async rec => {
      if (isInterrupted()) return;
      if (!fs.existsSync(rec.blobPath)) throw new Error(`blob 不存在：${rec.blobPath}`);
      const body = fs.readFileSync(rec.blobPath);
      const url = buildS3ObjectUrlNode(safeEndpoint, bucket, rec.key);
      validateUploadEndpointUrl(url, { label: "S3 请求" });
      await withRetry(
        async () => {
          const headers = signS3RequestNode({
            method: "PUT",
            url,
            accessKeyId,
            secretAccessKey,
            region: effectiveRegion,
            headers: {
              "Content-Type": rec.contentType || "application/octet-stream",
              "Content-Length": String(body.byteLength)
            }
          });
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 120_000);
          try {
            const res = await fetch(url, {
              method: "PUT",
              redirect: "manual",
              headers,
              body,
              signal: controller.signal
            });
            if (!res.ok) {
              const txt = await res.text().catch(() => "");
              const safeTxt = redactSecrets(txt.slice(0, 180), [accessKeyId, secretAccessKey]);
              const err = new Error(`S3 PUT ${res.status}: ${safeTxt}`);
              if ((res.status >= 300 && res.status < 400) || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408)) {
                err.fatal = true;
              }
              const retryMs = parseRetryAfterHeaderMs(res);
              if (retryMs > 0) err.retryAfterMs = retryMs;
              throw err;
            }
            // 释放/取消响应体，避免 Node undici 561k 次 PUT 连接池泄露
            await res.body?.cancel?.().catch(() => {});
          } finally {
            clearTimeout(timer);
          }
        },
        { attempts: 4, label: `S3 PUT ${rec.key}`, shouldStop: isInterrupted }
      );
      const etag = normalizeEtagStrict(rec.etag);
      if (etag) {
        fs.writeSync(doneFd, `${rec.key}\t${etag}\n`);
        latestEtagByKey.set(rec.key, etag);
      }
      uploaded += 1;
      bytes += body.byteLength;
      if (Date.now() - lastLog > 3000) {
        const pct = ((uploaded / todo.length) * 100).toFixed(1);
        const speed = bytes / Math.max(1, (Date.now() - started) / 1000);
        console.log(`  ${fmtInt(uploaded)} / ${fmtInt(todo.length)}（${pct}%）  ${fmtBytes(bytes)}  ${fmtBytes(speed)}/s`);
        lastLog = Date.now();
      }
    }, { shouldStop: isInterrupted });
  } finally {
    try {
      fs.closeSync(doneFd);
    } catch {
      /* ignore */
    }
  }

  console.log(`  S3 上传完成：新传 ${fmtInt(uploaded)} 个 / ${fmtBytes(bytes)}`);
  return { uploaded, skipped: selected.length - todo.length, bytes };
}

// ---------------------------------------------------------------------------
// Turso (LibSQL) Hrana /v2/pipeline 批量直传评论（按 targetKey + rowid 断点续传 + 体积限流）
// ---------------------------------------------------------------------------
export function toTursoArg(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "bigint") return { type: "integer", value: v.toString() };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { type: "null" };
    return Number.isSafeInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  }
  if (typeof v === "boolean") return { type: "integer", value: v ? "1" : "0" };
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return { type: "blob", base64: Buffer.from(v).toString("base64") };
  }
  return { type: "text", value: String(v) };
}

export async function execTursoPipeline(baseUrl, authToken, statements, timeoutMs = 45_000) {
  const normalized = validateUploadEndpointUrl(baseUrl, { label: "Turso", allowLibsql: true });
  const url = validateUploadEndpointUrl(`${normalized}/v2/pipeline`, { label: "Turso pipeline" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
      },
      body: JSON.stringify({
        requests: [
          ...statements.map(s => ({
            type: "execute",
            stmt: { sql: s.sql, args: (s.params || []).map(toTursoArg) }
          })),
          { type: "close" }
        ]
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error(`Turso HTTP ${res.status}: ${redactSecrets(txt.slice(0, 180), [authToken])}`);
      if ((res.status >= 300 && res.status < 400) || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408)) {
        err.fatal = true;
      }
      const retryMs = parseRetryAfterHeaderMs(res);
      if (retryMs > 0) err.retryAfterMs = retryMs;
      throw err;
    }
    const json = await res.json();
    const results = Array.isArray(json?.results) ? json.results : [];
    for (let i = 0; i < statements.length; i++) {
      const r = results[i];
      if (!r || r.type === "error") {
        const msg = redactSecrets(JSON.stringify(r?.error || r || "missing").slice(0, 180), [authToken]);
        throw new Error(`Turso SQL 错误[${i}]: ${msg}`);
      }
    }
    return results;
  } finally {
    clearTimeout(timer);
  }
}

function estimateStatementBytes(stmt) {
  let total = Buffer.byteLength(stmt.sql || "") + 64;
  for (const p of stmt.params || []) {
    if (p === null || p === undefined) total += 16;
    else if (typeof p === "string") total += Buffer.byteLength(p) + 24;
    else if (p instanceof Uint8Array || Buffer.isBuffer(p)) total += Math.ceil(p.byteLength * 1.4) + 24;
    else total += 32;
  }
  return total;
}

/** 并发工作池：支持 shouldStop 钩子在中断后立即停止领取新任务 */
export async function runPool(items, concurrency, handler, { shouldStop } = {}) {
  let next = 0;
  let aborted = null;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (true) {
      if (aborted || (shouldStop && shouldStop())) return;
      const i = next;
      next += 1;
      if (i >= items.length) return;
      try {
        await handler(items[i], i);
      } catch (err) {
        aborted = aborted || err;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (aborted) throw aborted;
}

/** 校验 bundle-meta.json 决定 A2 清空 R2 的安全范围（缺失/损坏/无效 r2Prefixes 时 fail-closed） */
export function resolveBundleR2WipeScope(metaRawText, metaExists) {
  if (!metaExists) {
    return { valid: false, reason: "missing", profile: "full", prefixes: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(metaRawText || ""));
  } catch {
    return { valid: false, reason: "corrupt", profile: "full", prefixes: null };
  }
  if (!parsed || typeof parsed !== "object") {
    return { valid: false, reason: "corrupt", profile: "full", prefixes: null };
  }
  const profile = typeof parsed.profile === "string" && parsed.profile ? parsed.profile : "full";
  if (parsed.r2Prefixes === null) {
    return { valid: true, reason: "ok", profile, prefixes: null };
  }
  if (
    Array.isArray(parsed.r2Prefixes) &&
    parsed.r2Prefixes.length > 0 &&
    parsed.r2Prefixes.every(p => typeof p === "string" && p.trim().length > 0 && !p.includes("/"))
  ) {
    return { valid: true, reason: "ok", profile, prefixes: parsed.r2Prefixes.map(p => p.trim()) };
  }
  return { valid: false, reason: "invalid_r2_prefixes", profile, prefixes: null };
}

/** 校验并绑定纯 CF D1 分片进度文件的数据库身份（targetDb / accountId / databaseUuid） */
export function validateAndBindShardProgress(progress, { targetDb, accountId = null, databaseUuid = null } = {}) {
  if (!progress || typeof progress !== "object") {
    return { targetDb, accountId: accountId || null, databaseUuid: databaseUuid || null, schemaDone: false, chunks: {} };
  }
  if (progress.targetDb && progress.targetDb !== targetDb) {
    throw new Error(
      `分片进度文件目标库冲突：记录为 ${progress.targetDb}，当前为 ${targetDb}。` +
        `请改用正确的 --target-db，或追加 --reset-shard-progress 重置进度。`
    );
  }
  if (accountId && progress.accountId && progress.accountId !== accountId) {
    throw new Error(
      `分片进度文件账号不匹配：记录为 ${progress.accountId}，当前账号为 ${accountId}。` +
        `请核对目标账号，或追加 --reset-shard-progress 重置进度。`
    );
  }
  if (databaseUuid && progress.databaseUuid && progress.databaseUuid !== databaseUuid) {
    throw new Error(
      `分片进度文件目标 D1 UUID 不匹配（同名库已被重建或切换）：记录为 ${progress.databaseUuid}，当前为 ${databaseUuid}。` +
        `若确认要导入该新库，请追加 --reset-shard-progress 重置进度。`
    );
  }
  return {
    ...progress,
    targetDb,
    ...(accountId || progress.accountId ? { accountId: accountId || progress.accountId } : {}),
    ...(databaseUuid || progress.databaseUuid ? { databaseUuid: databaseUuid || progress.databaseUuid } : {}),
    chunks: progress.chunks && typeof progress.chunks === "object" ? progress.chunks : {}
  };
}

/** 计算 Turso 直传用的轻量本地源快照指纹（绑定 rowid/时间水位与可选 R2 childcomments 计数/体积） */
export function computeTursoSourceFingerprint({ d1, r2 = null, d1Path = "", includeChildBlobs = false }) {
  const safeOne = sql => {
    try {
      return d1.prepare(sql).get() || null;
    } catch {
      return null;
    }
  };
  const cStats = safeOne(
    `SELECT COUNT(*) AS c, COALESCE(MAX(rowid), 0) AS maxRowid, COALESCE(MAX(last_seen_at), '') AS maxSeen, COALESCE(MAX(deleted_at), '') AS maxDeleted FROM comments`
  );
  const tStats = safeOne(
    `SELECT COUNT(*) AS c, COALESCE(MAX(rowid), 0) AS maxRowid, COALESCE(MAX(synced_at), '') AS maxSynced FROM comment_threads`
  );
  let blobStats = null;
  if (includeChildBlobs && r2) {
    try {
      const colNames = new Set(
        r2.prepare(`PRAGMA table_info(_mf_objects)`).all().map(c => String(c.name || "").toLowerCase())
      );
      if (colNames.has("key") && colNames.has("blob_id") && colNames.has("size")) {
        const optionalCols = ["etag", "version", "uploaded"].filter(col => colNames.has(col));
        const selectCols = ["key", "blob_id", "size", ...optionalCols];
        const hasher = crypto.createHash("sha256");
        let count = 0;
        let totalBytes = 0;
        const stmt = r2.prepare(
          `SELECT ${selectCols.join(", ")} FROM _mf_objects WHERE key LIKE 'childcomments/%.json' ORDER BY key ASC`
        );
        for (const row of stmt.iterate()) {
          count += 1;
          const sz = Number(row.size ?? 0);
          if (Number.isFinite(sz)) totalBytes += sz;
          hasher.update(
            JSON.stringify([
              String(row.key ?? ""),
              String(row.blob_id ?? ""),
              row.size ?? null,
              ...optionalCols.map(col => row[col] ?? null)
            ])
          );
          hasher.update("\n");
        }
        blobStats = {
          c: count,
          totalBytes,
          identityDigest: hasher.digest("hex").slice(0, 24)
        };
      }
    } catch {
      blobStats = null;
    }
  }
  const payload = {
    v: 1,
    d1Path: d1Path ? path.resolve(d1Path) : "",
    includeChildBlobs: Boolean(includeChildBlobs),
    comments: cStats
      ? {
          c: Number(cStats.c || 0),
          maxRowid: Number(cStats.maxRowid || 0),
          maxSeen: String(cStats.maxSeen || ""),
          maxDeleted: String(cStats.maxDeleted || "")
        }
      : null,
    threads: tStats
      ? {
          c: Number(tStats.c || 0),
          maxRowid: Number(tStats.maxRowid || 0),
          maxSynced: String(tStats.maxSynced || "")
        }
      : null,
    blobs: blobStats
      ? {
          c: Number(blobStats.c || 0),
          totalBytes: Number(blobStats.totalBytes || 0),
          identityDigest: String(blobStats.identityDigest || "")
        }
      : null
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

function extractValidSnapshotUpdatedAt(rawValue) {
  if (typeof rawValue !== "string") return "";
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  let normalized = trimmed.replace(" ", "T");
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)) normalized = `${normalized}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? trimmed : "";
}

export async function uploadCommentsToTurso({
  d1,
  r2,
  r2BlobDir,
  d1Path = "",
  tursoUrl,
  authToken,
  includeChildBlobs = false,
  allowMissingBlobs = false,
  resetProgress = false,
  batchRows = 200,
  progressPath,
  atomicWrite,
  withRetry,
  fmtInt,
  tableInfo,
  quoteIdent,
  isInterrupted
}) {
  if (!tursoUrl || !authToken) {
    throw new Error("直传 Turso 需要配置环境变量 TURSO_URL 和 TURSO_AUTH_TOKEN");
  }
  const targetKey = validateUploadEndpointUrl(tursoUrl, { label: "Turso", allowLibsql: true });
  const sourceFingerprint = computeTursoSourceFingerprint({ d1, r2, d1Path, includeChildBlobs });
  if (resetProgress && fs.existsSync(progressPath)) {
    fs.rmSync(progressPath, { force: true });
  }
  let progress;
  if (fs.existsSync(progressPath)) {
    progress = readJsonProgressFile(progressPath, {
      resetFlag: "--reset-turso-progress",
      label: "Turso 断点进度文件"
    });
    if (progress.targetKey && progress.targetKey !== targetKey) {
      throw new Error(
        `Turso 断点文件目标库不匹配：进度记录为 ${progress.targetKey}，当前 TURSO_URL 为 ${targetKey}。` +
          `若确认要同步到新库，请先删除 ${progressPath} 后重试。`
      );
    }
    const hasExistingWork =
      Boolean(progress.schemaDone) ||
      Number(progress.commentsLastRowid || 0) > 0 ||
      Number(progress.threadsLastRowid || 0) > 0 ||
      Boolean(progress.childBlobsLastKey);
    if (
      (progress.sourceFingerprint && progress.sourceFingerprint !== sourceFingerprint) ||
      (!progress.sourceFingerprint && hasExistingWork)
    ) {
      throw new Error(
        `Turso 断点与当前源本地快照指纹不一致（记录 ${progress.sourceFingerprint || "无指纹"}，当前 ${sourceFingerprint}）。` +
          `本地数据库可能已发生新增/删除/重抓，继续按旧断点续传会漏传数据；请追加 --reset-turso-progress 或删除 ${progressPath} 后全量重传。`
      );
    }
    progress.targetKey = targetKey;
    progress.sourceFingerprint = sourceFingerprint;
  } else {
    progress = {
      targetKey,
      sourceFingerprint,
      commentsLastRowid: 0,
      threadsLastRowid: 0,
      childBlobsLastKey: "",
      schemaDone: false
    };
  }

  console.log("");
  console.log("=".repeat(74));
  console.log(`Turso (LibSQL) 评论与楼中楼直传（${targetKey}）`);
  console.log("=".repeat(74));

  if (!progress.schemaDone) {
    console.log("  1) 初始化 Turso 远程表结构与索引...");
    await withRetry(
      () => execTursoPipeline(tursoUrl, authToken, REMOTE_SHARD_SCHEMA_STATEMENTS.map(sql => ({ sql }))),
      { attempts: 3, label: "Turso schema init", shouldStop: isInterrupted }
    );
    let existingRemoteCols = null;
    try {
      const pragmaRes = await withRetry(
        () => execTursoPipeline(tursoUrl, authToken, [{ sql: `PRAGMA table_info(comments)` }]),
        { attempts: 3, label: "Turso pragma comments", shouldStop: isInterrupted }
      );
      const resObj = pragmaRes?.[0]?.response?.result;
      const cols = Array.isArray(resObj?.cols) ? resObj.cols : [];
      const rows = Array.isArray(resObj?.rows) ? resObj.rows : null;
      if (rows && rows.length > 0) {
        const nameIdx = cols.findIndex(c => String(c?.name || "").toLowerCase() === "name");
        const colPos = nameIdx >= 0 ? nameIdx : 1;
        existingRemoteCols = new Set(rows.map(r => String(r?.[colPos]?.value ?? "")).filter(Boolean));
      }
    } catch (err) {
      if (isInterrupted() || err?.fatal || err?.interrupted) throw err;
      existingRemoteCols = null;
    }
    for (const { col, sql } of [
      { col: "is_collapsed", sql: `ALTER TABLE comments ADD COLUMN is_collapsed INTEGER NOT NULL DEFAULT 0` },
      { col: "is_reviewing", sql: `ALTER TABLE comments ADD COLUMN is_reviewing INTEGER NOT NULL DEFAULT 0` }
    ]) {
      if (existingRemoteCols && existingRemoteCols.has(col)) continue;
      await withRetry(
        async () => {
          try {
            await execTursoPipeline(tursoUrl, authToken, [{ sql }]);
          } catch (err) {
            if (/duplicate column/i.test(String(err?.message || err))) return;
            throw err;
          }
        },
        { attempts: 3, label: `Turso alter ${col}`, shouldStop: isInterrupted }
      );
    }
    progress.schemaDone = true;
    atomicWrite(progressPath, JSON.stringify(progress, null, 2));
  }

  const streamTable = async (table, allowedCols, progressKey) => {
    const existingCols = tableInfo(d1, table).map(c => c.name).filter(c => allowedCols.has(c));
    if (!existingCols.length) return 0;
    const totalRow = d1.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)} WHERE rowid > ?`).get(progress[progressKey] || 0);
    const total = Number(totalRow?.c || 0);
    console.log(`  2) 同步 ${table}：待传 ${fmtInt(total)} 行（从 rowid > ${progress[progressKey] || 0} 续传）`);
    if (total === 0) return 0;

    const colSql = existingCols.map(quoteIdent).join(", ");
    const placeholders = `(${existingCols.map(() => "?").join(", ")})`;
    const rowsPerStmt = Math.max(1, Math.floor(88 / existingCols.length));

    let sent = 0;
    let lastLog = Date.now();
    const started = Date.now();
    const selectStmt = d1.prepare(
      `SELECT rowid AS __rowid, ${colSql} FROM ${quoteIdent(table)} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`
    );

    while (!isInterrupted()) {
      const rows = selectStmt.all(progress[progressKey] || 0, batchRows);
      if (!rows.length) break;

      // 按 1.5MB 字节上限拆分 Hrana pipeline，防止热帖大行导致请求体超限或超时
      let idx = 0;
      while (idx < rows.length && !isInterrupted()) {
        const stmts = [];
        let batchBytes = 0;
        let lastRowid = progress[progressKey] || 0;
        let batchRowCount = 0;

        while (idx < rows.length) {
          const chunk = rows.slice(idx, idx + rowsPerStmt);
          const valsSql = new Array(chunk.length).fill(placeholders).join(", ");
          const params = [];
          for (const r of chunk) {
            for (const c of existingCols) params.push(r[c] ?? null);
          }
          const stmt = {
            sql: `INSERT OR REPLACE INTO ${quoteIdent(table)} (${colSql}) VALUES ${valsSql}`,
            params
          };
          const stmtBytes = estimateStatementBytes(stmt);
          if (stmts.length > 0 && batchBytes + stmtBytes > MAX_TURSO_PIPELINE_BYTES) {
            break;
          }
          stmts.push(stmt);
          batchBytes += stmtBytes;
          lastRowid = chunk[chunk.length - 1].__rowid;
          batchRowCount += chunk.length;
          idx += chunk.length;
        }

        if (stmts.length) {
          await withRetry(() => execTursoPipeline(tursoUrl, authToken, stmts), {
            attempts: 4,
            label: `Turso ${table} batch`,
            shouldStop: isInterrupted
          });
          progress[progressKey] = lastRowid;
          atomicWrite(progressPath, JSON.stringify(progress, null, 2));
          sent += batchRowCount;
        }
      }

      if (Date.now() - lastLog > 3000 || sent >= total) {
        const rate = sent / Math.max(1, (Date.now() - started) / 1000);
        console.log(`     ${table}: ${fmtInt(sent)} / ${fmtInt(total)}（${Math.round(rate)} 行/秒）`);
        lastLog = Date.now();
      }
    }
    return sent;
  };

  const commentAllowed = new Set([
    "id", "content_pk", "parent_comment_id", "author_name", "author_avatar", "be_replied",
    "content_md", "img_url", "time_text", "location", "likes", "is_author", "is_top",
    "is_featured", "comment_hash", "first_seen_at", "last_seen_at", "is_deleted",
    "is_collapsed", "is_reviewing", "deleted_at", "child_count"
  ]);
  const threadAllowed = new Set([
    "root_id", "content_pk", "r2_key", "child_count", "is_complete",
    "thread_hash", "incoming_hash", "preview_json", "synced_at"
  ]);

  const sentComments = await streamTable("comments", commentAllowed, "commentsLastRowid");
  const sentThreads = isInterrupted() ? 0 : await streamTable("comment_threads", threadAllowed, "threadsLastRowid");

  let sentBlobs = 0;
  if (includeChildBlobs && !isInterrupted()) {
    if (!r2) {
      throw new Error("指定了 --turso-include-child-blobs 但找不到本地 R2 SQLite，无法读取 childcomments/*.json");
    }
    const threadMetaStmt = d1.prepare(`SELECT content_pk, is_complete FROM comment_threads WHERE root_id = ?`);
    const rootPkStmt = d1.prepare(`SELECT content_pk FROM comments WHERE id = ?`);
    const totalBlobs = Number(
      r2.prepare(`SELECT COUNT(*) AS c FROM _mf_objects WHERE key LIKE 'childcomments/%.json' AND key > ?`).get(progress.childBlobsLastKey || "")?.c || 0
    );
    console.log(`  3) 同步 child_comment_blobs：待传 ${fmtInt(totalBlobs)} 个楼中楼 JSON`);
    const pageStmt = r2.prepare(
      `SELECT key, blob_id, size FROM _mf_objects WHERE key LIKE 'childcomments/%.json' AND key > ? ORDER BY key ASC LIMIT 200`
    );

    let missingCount = 0;
    while (!isInterrupted()) {
      const pageRows = pageStmt.all(progress.childBlobsLastKey || "");
      if (!pageRows.length) break;

      let idx = 0;
      while (idx < pageRows.length && !isInterrupted()) {
        const stmts = [];
        let batchBytes = 0;
        let lastKey = progress.childBlobsLastKey || "";

        while (idx < pageRows.length) {
          const obj = pageRows[idx];
          const rootId = String(obj.key).slice("childcomments/".length, -".json".length);
          const blobId = String(obj.blob_id || "").trim();
          const blobFile = blobId ? path.join(r2BlobDir, blobId) : "";
          let st = null;
          try {
            st = blobFile ? fs.statSync(blobFile) : null;
          } catch {
            st = null;
          }
          const expectedSize = obj.size == null ? null : Number(obj.size);
          const sizeBad = expectedSize !== null && (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || !st || st.size !== expectedSize);
          if (!rootId || !st || !st.isFile() || sizeBad) {
            missingCount += 1;
            if (!allowMissingBlobs) {
              throw new Error(`楼中楼 blob 缺失或损坏：${obj.key}（如需跳过请显式加 --allow-missing-blobs）`);
            }
            lastKey = obj.key;
            idx += 1;
            continue;
          }
          const payloadJson = fs.readFileSync(blobFile, "utf8");
          let parsedPayload = null;
          try {
            parsedPayload = JSON.parse(payloadJson);
          } catch {
            missingCount += 1;
            if (!allowMissingBlobs) {
              throw new Error(`楼中楼 JSON 损坏无法解析：${obj.key}（如需跳过请显式加 --allow-missing-blobs）`);
            }
            lastKey = obj.key;
            idx += 1;
            continue;
          }
          const tMeta = threadMetaStmt.get(rootId);
          const contentPk = tMeta?.content_pk || rootPkStmt.get(rootId)?.content_pk || "";
          const complete = tMeta
            ? (Number(tMeta.is_complete) === 1 || Number(tMeta.is_complete) === 2 ? 1 : parsedPayload?.complete === true ? 1 : 0)
            : (parsedPayload?.complete === true ? 1 : 0);
          const snapshotUpdatedAt = extractValidSnapshotUpdatedAt(parsedPayload?.updatedAt);
          const stmt = {
            sql: `INSERT OR REPLACE INTO child_comment_blobs (root_id, content_pk, payload_json, complete, updated_at) VALUES (?, ?, ?, ?, ?)`,
            params: [rootId, contentPk, payloadJson, complete, snapshotUpdatedAt]
          };
          const stmtBytes = estimateStatementBytes(stmt);
          if (stmts.length > 0 && (stmts.length >= 40 || batchBytes + stmtBytes > MAX_TURSO_PIPELINE_BYTES)) {
            break;
          }
          stmts.push(stmt);
          batchBytes += stmtBytes;
          lastKey = obj.key;
          idx += 1;
        }

        if (stmts.length) {
          await withRetry(() => execTursoPipeline(tursoUrl, authToken, stmts), {
            attempts: 4,
            label: "Turso child_comment_blobs batch",
            shouldStop: isInterrupted
          });
          sentBlobs += stmts.length;
        }
        if (lastKey && lastKey !== progress.childBlobsLastKey) {
          progress.childBlobsLastKey = lastKey;
          atomicWrite(progressPath, JSON.stringify(progress, null, 2));
        }
      }
      if (sentBlobs > 0 && (sentBlobs % 400 === 0 || sentBlobs >= totalBlobs)) {
        console.log(`     child_comment_blobs: ${fmtInt(sentBlobs)} / ${fmtInt(totalBlobs)}`);
      }
    }
    if (missingCount > 0) {
      console.warn(`  [WARN] 已跳过 ${fmtInt(missingCount)} 个缺失或损坏的楼中楼 blob（--allow-missing-blobs）`);
    }
  }

  console.log(`  Turso 直传完成：comments ${fmtInt(sentComments)} 行，comment_threads ${fmtInt(sentThreads)} 行` +
    (includeChildBlobs ? `，child_comment_blobs ${fmtInt(sentBlobs)} 个` : "（楼中楼保留在主 R2 透明回读）"));
  return { sentComments, sentThreads, sentBlobs };
}

/**
 * 统一构造 --dry-run JSON 与控制台文本后续命令，完整保留用户显式传入的过滤/分片/同步开关。
 */
export function buildDryRunFollowUpCommands(opts, explicit = {}) {
  const exportParts = ["node scripts/upload-to-cloudflare.mjs --export-only"];
  if (opts.profile && opts.profile !== "full") {
    exportParts.push(`--profile=${opts.profile}`);
  }
  if (opts.profile === "cf-sharded" || explicit.maxShardMb) {
    exportParts.push(`--max-shard-mb=${opts.maxShardMb}`);
  }
  if (Array.isArray(opts.r2Prefixes) && opts.r2Prefixes.length > 0) {
    exportParts.push(`--r2-prefixes=${opts.r2Prefixes.join(",")}`);
  } else if (opts.profile === "federated") {
    exportParts.push("--r2-prefixes=html,childcomments");
  }
  if (opts.includeDoneFlag) {
    exportParts.push("--include-done-image-tasks");
  } else if (opts.skipDoneFlag) {
    exportParts.push("--skip-done-image-tasks");
  }
  if (explicit.chunkRows) exportParts.push(`--chunk-rows=${opts.chunkRows}`);
  if (explicit.chunkMb) exportParts.push(`--chunk-mb=${opts.chunkMb}`);
  if (opts.allowMissingBlobs) exportParts.push("--allow-missing-blobs");

  const executeParts = ["node scripts/upload-to-cloudflare.mjs --execute-remote --confirm-wipe-remote"];
  if (opts.skipR2Wipe) executeParts.push("--skip-r2-wipe");
  if (opts.wipeUnlistedR2Prefixes) executeParts.push("--wipe-unlisted-r2-prefixes");
  if (explicit.concurrency) executeParts.push(`--concurrency=${opts.concurrency}`);

  const shardParts = ["node scripts/upload-to-cloudflare.mjs --execute-shard=1 --target-db=zhihu-comments-1"];
  if (explicit.concurrency) shardParts.push(`--concurrency=${opts.concurrency}`);

  const tursoParts = ["node scripts/upload-to-cloudflare.mjs --upload-turso"];
  if (opts.tursoIncludeChildBlobs) tursoParts.push("--turso-include-child-blobs");
  if (opts.tursoIncludeChildBlobs && opts.allowMissingBlobs) tursoParts.push("--allow-missing-blobs");
  if (explicit.tursoBatchRows) tursoParts.push(`--turso-batch-rows=${opts.tursoBatchRows}`);

  const s3Prefixes = Array.isArray(opts.s3Prefixes) && opts.s3Prefixes.length > 0 ? opts.s3Prefixes : ["images"];
  const s3Parts = [`node scripts/upload-to-cloudflare.mjs --upload-s3 --s3-prefixes=${s3Prefixes.join(",")}`];
  if (explicit.concurrency) s3Parts.push(`--concurrency=${opts.concurrency}`);
  if (opts.allowMissingBlobs) s3Parts.push("--allow-missing-blobs");

  const exportCmd = exportParts.join(" ");
  const executeRemoteCmd = executeParts.join(" ");
  const executeShardCmd = shardParts.join(" ");
  const uploadTursoCmd = tursoParts.join(" ");
  const uploadS3Cmd = s3Parts.join(" ");

  const commands =
    opts.profile === "cf-sharded"
      ? [exportCmd, executeRemoteCmd, executeShardCmd]
      : opts.profile === "federated"
      ? [exportCmd, executeRemoteCmd, uploadTursoCmd, uploadS3Cmd]
      : [exportCmd, executeRemoteCmd];

  return {
    exportCmd,
    executeRemoteCmd,
    executeShardCmd,
    uploadTursoCmd,
    uploadS3Cmd,
    commands
  };
}
