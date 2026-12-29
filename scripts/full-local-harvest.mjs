#!/usr/bin/env node
/**
 * 本地全量重扒总控脚本（分阶段断点守护，零 Apify 额度消耗）
 *
 * 为什么要单独一个脚本：
 *   local-sync.mjs 面向「日常增量同步 + 云端 Worker」，而全量重扒需要在**全新空白本地
 *   D1/R2** 上把 5 个阶段（关注名录 → 我的回答+文章 → 收藏夹 → 关注答主 → 赞同历史）
 *   一次性跑完，每个阶段都可能耗时几十分钟到几小时，中途风控/断电/重启后必须能接着跑。
 *
 * 用法：
 *   node scripts/full-local-harvest.mjs --init-fresh      # 备份旧 state + 建空表 + 写入 cookie/策略
 *   node scripts/full-local-harvest.mjs                   # 从断点继续未完成的阶段
 *   node scripts/full-local-harvest.mjs --reset-progress  # 重置阶段进度（数据不清空）
 *   node scripts/full-local-harvest.mjs --only=stage3_collections_full
 *   node scripts/full-local-harvest.mjs --from=stage4_following_full
 *   node scripts/full-local-harvest.mjs --cooldown-seconds=600  # 覆盖风控冷却秒数（默认 600，最多 12 轮）
 *   node scripts/full-local-harvest.mjs --repair-comments      # 独立运维入口：补采存量被 v4 截断的评论
 *   node scripts/full-local-harvest.mjs --repair-images       # 独立运维入口：从本地正文重建缺失图片任务并有限批补下
 *
 * 存量评论补采（--repair-comments）：
 *   修复前的 v4 根评论端点对高评论回答假 is_end，存量内容只入库第一页 20 条根评论。
 *   本模式从本地 D1 查出「根评论数明显少于评论总数」的 answer/article：
 *     - 原判定：根评论 * 3 < 评论总数 且 根评论 < 50（根评论数量级明显不足）；
 *     - 截断判定：评论总数 > 20 且 根评论 = 20（正好停在第一页 20 条，是 v4 假 is_end 的签名）。
 *   每 50 条一批交给爬虫 runType=repair-comments 全量重抓（翻到 is_end + 删除对账）。
 *   它不写进度文件、不参与 stage1-5 状态机，默认不运行，必须显式传参触发；
 *   中途被风控打断或进程退出后重跑同一条命令即可，已补齐的内容会因根评论数增长自动从清单消失。
 *
 * 存量图片补采（--repair-images）：
 *   独立入口，转交 scripts/repair-local-images.mjs：只读本地 D1/R2 已有正文，按 Worker
 *   生产图片身份规则重建 image_tasks，再有限批调用本地 Worker /ingest/image-batch。
 *   它不访问知乎正文/评论、不写阶段进度，也不会 upsert 正文或改 content_hash。
 *   --image-batch-size / --image-max-batches / --image-scan-only / --dry-run 原样透传。
 *
 * 风控冷却续跑：
 *   任意阶段返回 partial_risk_controlled（知乎临时风控 40352）时不会直接退出，
 *   而是打印断点信息、休息 --cooldown-seconds（默认 600 秒）后自动续跑同一阶段；
 *   已入库的正文/评论会因 prevCommentCount 或 historyDone / upvotes_cursor 断点
 *   自动 0 请求秒跳过。只有冷却重跑后 0 条新进展且立即再次撞风控，才提示用户
 *   去浏览器完成一次知乎滑块验证。
 *
 * 安全约定（硬性）：
 *   - 脚本只在内存中持有知乎 cookie 与 API_SECRET，绝不打印明文；
 *   - 绝不做任何 --remote / 线上 D1/R2 写操作；线上仅只读拉取一次 /ingest/sync-state；
 *   - .env.local / .dev.vars / INPUT.json 只做按键取值，不输出内容；
 *   - 临时 INPUT.json 与临时 SQL 文件在进程退出前（finally）一律删除。
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WORKER_DIR = path.join(ROOT, "apps", "worker");
const CRAWLER_DIR = path.join(ROOT, "apps", "apify-crawler");
const LOGS_DIR = path.join(ROOT, "logs");
const DATA_DIR = path.join(ROOT, "data");
const RUNTIME_DIR = path.join(DATA_DIR, "harvest-runtime");
const STORAGE_DIR = path.join(RUNTIME_DIR, "storage");
const KV_DEFAULT_DIR = path.join(STORAGE_DIR, "key_value_stores", "default");
const INPUT_JSON_PATH = path.join(KV_DEFAULT_DIR, "INPUT.json");
const PROGRESS_PATH = path.join(LOGS_DIR, "full-harvest-progress.json");
const LOG_PATH = path.join(LOGS_DIR, "full-harvest.log");
const CHILD_LOG_PATH = path.join(LOGS_DIR, "full-harvest-child.log");
const LOCK_PATH = path.join(LOGS_DIR, "full-harvest.lock");
const WRANGLER_STATE_DIR = path.join(WORKER_DIR, ".wrangler", "state");

/** 本地 Worker 固定端口：与 local-sync / 本地开发约定一致 */
const LOCAL_WORKER_URL = "http://127.0.0.1:18787";
const DB_NAME = "zhihu-backup";

/** 用户的黄金全量策略：只有 upvotes 用 hot（2.9 万条赞同基数太大，每篇前 20 热评+内联楼中楼） */
const GOLDEN_POLICY = Object.freeze({
  commentsMyAnswers: "full",
  commentsCollections: "full",
  commentsFollowing: "full",
  commentsUpvotes: "hot",
  followingSensitivity: "standard"
});

const STAGES = [
  {
    id: "stage1_following_list",
    runType: "following-list",
    title: "同步全部关注答主名录",
    note: "写 R2 + D1 关注名录（含 sync_mode / 断点），耗时约 1 分钟"
  },
  {
    id: "stage2_my_answers_articles",
    runType: "answers",
    title: "本人全部回答 + 全部专栏文章",
    note: "不带 --fast：全量正文 + 全部根评论 + 全部楼中楼"
  },
  {
    id: "stage3_collections_full",
    runType: "collections",
    title: "15 个收藏夹全部精华内容",
    note: "不带 --fast：全量正文 + 全部根评论 + 全部楼中楼"
  },
  {
    id: "stage4_following_full",
    runType: "following",
    title: "102 位关注答主最热前 60 篇 + 高危高质内容",
    note: "不带 --fast：全量正文 + 全部根评论 + 全部楼中楼；AI 复核上限已放宽到 500 次"
  },
  {
    id: "stage5_upvotes_all",
    runType: "upvotes",
    title: "全部历史赞同内容",
    note: "每篇前 20 条热评 + 内联楼中楼；风控冷却后自动从 upvotes_cursor 续跑，最多 12 轮"
  }
];

const STAGE_IDS = new Set(STAGES.map(s => s.id));

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const opts = {
  initFresh: false,
  resetProgress: false,
  only: "",
  from: "",
  build: true,
  // 存量评论补采（独立运维入口）：默认关闭，必须显式 --repair-comments 才跑
  repairComments: false,
  repairBatchSize: 50,
  // 单次最多补采多少条（0=不限制）：先小批量试跑、确认风控表现后再全量
  repairMax: 0,
  // 存量图片补采（独立入口，转交 scripts/repair-local-images.mjs）：默认关闭
  repairImages: false,
  imageBatchSize: 20,
  imageMaxBatches: 0,
  imageScanOnly: false,
  dryRun: false,
  // 知乎 40352 滑窗风控冷却：默认休息 10 分钟再自动续跑
  cooldownSeconds: 600,
  waitWorkerSeconds: 120,
  help: false
};

for (const arg of process.argv.slice(2)) {
  if (arg === "--init-fresh" || arg === "--init") opts.initFresh = true;
  else if (arg === "--reset-progress") opts.resetProgress = true;
  else if (arg.startsWith("--only=")) opts.only = arg.slice("--only=".length).trim();
  else if (arg.startsWith("--from=")) opts.from = arg.slice("--from=".length).trim();
  else if (arg === "--skip-build") opts.build = false;
  else if (arg === "--repair-comments") opts.repairComments = true;
  else if (arg.startsWith("--repair-batch-size=")) {
    const n = Number(arg.slice("--repair-batch-size=".length));
    if (Number.isFinite(n) && n > 0) opts.repairBatchSize = Math.trunc(n);
  } else if (arg.startsWith("--repair-max=")) {
    const n = Number(arg.slice("--repair-max=".length));
    if (Number.isFinite(n) && n >= 0) opts.repairMax = Math.trunc(n);
  } else if (arg === "--repair-images") opts.repairImages = true;
  else if (arg.startsWith("--image-batch-size=")) {
    // 透传给 scripts/repair-local-images.mjs（1..100，越界由该脚本收敛）
    const n = Number(arg.slice("--image-batch-size=".length));
    if (Number.isFinite(n) && n > 0) opts.imageBatchSize = Math.trunc(n);
  } else if (arg.startsWith("--image-max-batches=")) {
    const n = Number(arg.slice("--image-max-batches=".length));
    if (Number.isFinite(n) && n >= 0) opts.imageMaxBatches = Math.trunc(n);
  } else if (arg === "--image-scan-only") opts.imageScanOnly = true;
  else if (arg === "--dry-run") opts.dryRun = true;
  else if (arg.startsWith("--cooldown-seconds=")) {
    const n = Number(arg.slice("--cooldown-seconds=".length));
    if (Number.isFinite(n) && n >= 0) opts.cooldownSeconds = Math.trunc(n);
  } else if (arg.startsWith("--rest-seconds=")) {
    // 兼容旧参数：等价于 --cooldown-seconds（赞同阶段旧语义已合并到统一冷却）
    const n = Number(arg.slice("--rest-seconds=".length));
    if (Number.isFinite(n) && n >= 0) opts.cooldownSeconds = Math.trunc(n);
  } else if (arg.startsWith("--wait-worker-seconds=")) {
    const n = Number(arg.slice("--wait-worker-seconds=".length));
    if (Number.isFinite(n) && n >= 0) opts.waitWorkerSeconds = Math.trunc(n);
  } else if (arg === "--help" || arg === "-h") opts.help = true;
  else console.warn(`⚠️ 忽略未知参数: ${arg}`);
}

// ---------------------------------------------------------------------------
// 日志 / 进度文件
// ---------------------------------------------------------------------------
function ensureDirs() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.mkdirSync(KV_DEFAULT_DIR, { recursive: true });
}

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_PATH, line + "\n", "utf8");
  } catch { /* 日志落盘失败不影响抓取 */ }
}

function emptyProgress() {
  const stages = {};
  for (const stage of STAGES) {
    stages[stage.id] = {
      title: stage.title,
      runType: stage.runType,
      note: stage.note,
      status: "pending",
      attempts: 0,
      rounds: [],
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      signal: null,
      statsAfter: null
    };
  }
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    localWorkerUrl: LOCAL_WORKER_URL,
    policy: { ...GOLDEN_POLICY },
    currentStage: null,
    latestStats: null,
    init: null,
    stages
  };
}

function parseProgressText(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || !parsed.stages || typeof parsed.stages !== "object") {
    throw new Error("进度文件结构无效（缺少 stages）");
  }
  const base = emptyProgress();
  for (const stage of STAGES) {
    if (!parsed.stages[stage.id]) parsed.stages[stage.id] = base.stages[stage.id];
  }
  return { ...base, ...parsed, stages: { ...base.stages, ...parsed.stages } };
}

function readFileWithLockRetry(filePath, maxAttempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (err) {
      const code = err?.code || "";
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxAttempts) {
        sleepSync(60 * attempt);
        continue;
      }
      throw err;
    }
  }
}

function readProgress() {
  const bakPath = `${PROGRESS_PATH}.bak`;
  const tryRecoverBak = (reason) => {
    if (!fs.existsSync(bakPath)) return null;
    try {
      const recovered = parseProgressText(readFileWithLockRetry(bakPath));
      console.warn(`⚠️ ${reason}，已从合法备份 ${bakPath} 恢复进度`);
      return recovered;
    } catch (bakErr) {
      console.warn(`⚠️ 尝试从 ${bakPath} 恢复失败（${bakErr?.message || bakErr}），本轮按空进度继续`);
      return null;
    }
  };

  if (!fs.existsSync(PROGRESS_PATH)) {
    return tryRecoverBak("主进度文件缺失") || emptyProgress();
  }
  let text = "";
  try {
    text = readFileWithLockRetry(PROGRESS_PATH);
  } catch (err) {
    const reason = `读取进度文件失败（${err?.code || err?.message || err}）`;
    return tryRecoverBak(reason) || (console.warn(`⚠️ ${reason}，本轮按空进度继续`), emptyProgress());
  }
  try {
    return parseProgressText(text);
  } catch (err) {
    // 解析失败不能直接丢掉旧进度：直接落盘已读出的损坏原文，避免二次读盘撞锁或 TOCTOU
    const backup = `${PROGRESS_PATH}.corrupt-${timestampSlug()}.bak`;
    try {
      fs.writeFileSync(backup, text, "utf8");
      console.warn(`⚠️ 进度文件解析失败（${err?.message || err}），已备份损坏文件到 ${backup}`);
    } catch (copyErr) {
      console.warn(
        `⚠️ 进度文件解析失败（${err?.message || err}），且备份损坏文件失败（${copyErr?.message || copyErr}）`
      );
    }
    return tryRecoverBak("主进度文件损坏") || emptyProgress();
  }
}

/** Windows 上文件被杀毒/索引短暂占用时 rename 会 EPERM/EACCES/EBUSY，同步重试几次 */
function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* 阻塞等待：writeProgress 是同步函数 */ }
}

// 心跳直接复用最近一次写入的 progress 对象，避免读盘失败时用空进度覆盖真实断点
let latestProgress = null;

function writeProgress(progress) {
  latestProgress = progress;
  progress.updatedAt = new Date().toISOString();
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const payload = JSON.stringify(progress, null, 2);
  const tmp = `${PROGRESS_PATH}.${process.pid}.tmp`;
  const bak = `${PROGRESS_PATH}.bak`;
  fs.writeFileSync(tmp, payload, "utf8");
  const maxAttempts = 5;
  const clearBakQuietly = () => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        fs.rmSync(bak, { force: true });
        return;
      } catch (err) {
        const code = err?.code || "";
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxAttempts) {
          sleepSync(60 * attempt);
          continue;
        }
        return;
      }
    }
  };
  const commitBakWithRetry = (bakTmp) => {
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(bakTmp, bak);
        return;
      } catch (err) {
        const code = err?.code || "";
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxAttempts) {
          sleepSync(60 * attempt);
          continue;
        }
        if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
          fs.copyFileSync(bakTmp, bak);
          return;
        }
        throw err;
      }
    }
  };
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tmp, PROGRESS_PATH);
        clearBakQuietly();
        return;
      } catch (err) {
        const code = err?.code || "";
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxAttempts) {
          sleepSync(60 * attempt);
          continue;
        }
        if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
          const bakTmp = `${bak}.${process.pid}.tmp`;
          try {
            if (fs.existsSync(PROGRESS_PATH)) {
              // 单次带锁重试读入并校验有效后再原子落盘 .bak，避免 TOCTOU 或中途中断写坏旧备份
              const prevText = readFileWithLockRetry(PROGRESS_PATH, maxAttempts);
              parseProgressText(prevText);
              fs.writeFileSync(bakTmp, prevText, "utf8");
              commitBakWithRetry(bakTmp);
            }
          } catch { /* ignore */ } finally {
            try {
              if (fs.existsSync(bakTmp)) fs.unlinkSync(bakTmp);
            } catch { /* ignore */ }
          }
          fs.copyFileSync(tmp, PROGRESS_PATH);
          clearBakQuietly();
          return;
        }
        if (attempt >= maxAttempts) throw err;
        sleepSync(50);
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 环境变量（只按键取值，绝不打印内容）
// ---------------------------------------------------------------------------
function readEnvFile(file) {
  const out = new Map();
  if (!fs.existsSync(file)) return out;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!out.has(key) && value) out.set(key, value);
  }
  return out;
}

const envLocal = readEnvFile(path.join(ROOT, ".env.local"));
// .dev.vars 是本地 Worker 自己的密钥文件：只按 key 取值用于本地鉴权，绝不输出
const devVars = readEnvFile(path.join(WORKER_DIR, ".dev.vars"));

const ONLINE_WORKER_URL = String(envLocal.get("WORKER_URL") || process.env.WORKER_URL || "")
  .trim()
  .replace(/\/+$/, "");
const ZHIHU_USERNAME = String(
  envLocal.get("ZHIHU_USERNAME") || process.env.ZHIHU_USERNAME || ""
).trim();

/** 候选密钥：env > .env.local > .dev.vars，按顺序去重（值只在内存中使用） */
function secretCandidates() {
  const list = [
    { value: String(process.env.API_SECRET || "").trim(), source: "env.API_SECRET" },
    { value: String(envLocal.get("API_SECRET") || "").trim(), source: ".env.local" },
    { value: String(devVars.get("API_SECRET") || "").trim(), source: ".dev.vars" }
  ];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item.value || seen.has(item.value)) continue;
    seen.add(item.value);
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------
async function fetchJson(url, init = {}, timeoutMs = 30_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text().catch(() => "");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch { /* 非 JSON（HTML 错误页等） */ }
  return { res, json, text };
}

async function localRequest(pathname, init = {}, secret = "", timeoutMs = 20_000) {
  const headers = { ...(init.headers || {}) };
  if (secret) headers.authorization = `Bearer ${secret}`;
  if (init.body && !headers["content-type"]) headers["content-type"] = "application/json";
  return fetchJson(`${LOCAL_WORKER_URL}${pathname}`, { ...init, headers }, timeoutMs);
}

async function localHealthy() {
  try {
    const { res } = await fetchJson(`${LOCAL_WORKER_URL}/api/health`, {}, 5_000);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForLocalWorker(seconds) {
  const deadline = Date.now() + Math.max(0, seconds) * 1000;
  let announced = false;
  while (Date.now() <= deadline) {
    if (await localHealthy()) return true;
    if (!announced) {
      log(`⏳ 等待本地 Worker 启动（${LOCAL_WORKER_URL}，最多 ${seconds}s）...`);
      announced = true;
    }
    await sleep(3_000);
  }
  return localHealthy();
}

/** 用 /ingest/sync-state 探测哪个候选密钥才是本地 Worker 的 API_SECRET（绝不打日志输出密钥） */
async function resolveLocalSecret() {
  const candidates = secretCandidates();
  if (candidates.length === 0) {
    throw new Error("未找到 API_SECRET：请检查 .env.local / apps/worker/.dev.vars 或环境变量");
  }
  if (!(await localHealthy())) {
    // Worker 没起时无法探测：默认用 .env.local（与 local-sync 一致），等 Worker 起来后再校验
    return candidates[0];
  }
  for (const candidate of candidates) {
    try {
      const { res } = await localRequest("/ingest/sync-state", {}, candidate.value, 10_000);
      if (res.ok) {
        log(`🔑 已校验本地 Worker API_SECRET（来源: ${candidate.source}，值不落日志）`);
        return candidate;
      }
    } catch { /* 尝试下一个候选 */ }
  }
  throw new Error(
    "本地 Worker 拒绝所有候选 API_SECRET（401）。请确认 apps/worker/.dev.vars 与 .env.local 中的 API_SECRET 一致"
  );
}

/** /api/stats 路径；fresh=true 时带 ?fresh=1 绕过 Worker 60 秒缓存（纯函数：供隔离测试） */
function statsPath(fresh = false) {
  return fresh ? "/api/stats?fresh=1" : "/api/stats";
}

/**
 * 解析 /api/stats 响应（纯函数）。
 * 旧版 Worker 没有 total_followed_users 时返回 null（未知），绝不按 0 参与增长判断；
 * 其余既有字段缺失仍按 0 兜底，保持历史兼容。
 */
function parseStatsPayload(json) {
  if (!json || typeof json !== "object") return null;
  const count = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const knownCount = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    contents: count(json.total_contents),
    answers: count(json.total_answers),
    articles: count(json.total_articles),
    comments: count(json.total_comments),
    comments_watermark: knownCount(json.comments_max_rowid),
    collections: count(json.total_collections),
    collection_items: count(json.total_collection_items),
    upvotes: count(json.total_upvotes),
    followed_users: knownCount(json.total_followed_users)
  };
}

async function fetchStats(secret = "", fresh = false) {
  try {
    const { res, json } = await localRequest(statsPath(fresh), {}, secret, 15_000);
    if (!res.ok) return null;
    return parseStatsPayload(json);
  } catch {
    return null;
  }
}

function formatStats(stats) {
  if (!stats) return "统计暂不可用";
  return (
    `内容 ${stats.contents} / 回答 ${stats.answers} / 文章 ${stats.articles} / ` +
    `评论 ${stats.comments} / 收藏夹 ${stats.collections}（条目 ${stats.collection_items}）/ 赞同 ${stats.upvotes}`
  );
}

async function fetchLocalSyncState(secret) {
  const { res, json } = await localRequest("/ingest/sync-state", {}, secret, 15_000);
  if (!res.ok || !json) return null;
  return {
    cookieString: typeof json.cookieString === "string" ? json.cookieString : "",
    zhihuUsername: typeof json.zhihuUsername === "string" ? json.zhihuUsername : "",
    upvotesCursor: typeof json.upvotesCursor === "string" ? json.upvotesCursor : null,
    // 断点续跑的关键状态：history_done / resume_offset / full 模式用户列表。
    // 少了这两项，重启后已完成的答主会被重新扫一遍，full 模式用户的 resumeOffset 也会丢。
    followedProgress:
      json.followedProgress && typeof json.followedProgress === "object" ? json.followedProgress : {},
    fullModeUsers: Array.isArray(json.fullModeUsers)
      ? json.fullModeUsers.filter(token => typeof token === "string" && token)
      : []
  };
}

// ---------------------------------------------------------------------------
// 子进程
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 子进程输出同时落盘（追加）：控制台仍实时输出；silent 子进程可能含凭据，不落盘 */
function appendChildLog(text) {
  if (!text) return;
  try {
    fs.appendFileSync(CHILD_LOG_PATH, text, "utf8");
  } catch { /* 子进程日志落盘失败不影响抓取 */ }
}

let activeChild = null;
let shuttingDown = false;
let signalShutdownPromise = null;

/**
 * 停止当前子进程并等待其退出。
 * 返回 { exited }：只有 close 触发或进程状态已确认结束时 exited 为 true；
 * 强杀后再次核验仍未退出时返回 false，调用方必须保留实例锁。
 */
function stopActiveChild(timeoutMs = 5_000, forceKillWaitMs = 2_000) {
  const childToStop = activeChild;
  if (!childToStop || childToStop.exitCode !== null || childToStop.signalCode !== null) {
    return Promise.resolve({ exited: true });
  }
  return new Promise(resolve => {
    let done = false;
    let forceKillTimer = null;
    const isExited = () => childToStop.exitCode !== null || childToStop.signalCode !== null;
    const finish = exited => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      childToStop.off?.("close", onClose);
      resolve({ exited });
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => {
      if (isExited()) {
        finish(true);
        return;
      }
      try { childToStop.kill("SIGKILL"); } catch { /* ignore */ }
      // 强杀请求可能失败或子进程仍存活：超时后再次核验，如实返回 exited:false
      forceKillTimer = setTimeout(() => finish(isExited()), forceKillWaitMs);
      forceKillTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    childToStop.once?.("close", onClose);
    try {
      childToStop.kill("SIGTERM");
    } catch {
      finish(isExited());
    }
  });
}

function runChild(command, args, { cwd, env, timeoutMs = 0, silent = false, maxCapture = 256 * 1024 } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      // stdin 保持管道：wrangler 交互确认可以直接喂 y
      stdio: ["pipe", "pipe", "pipe"]
    });
    activeChild = child;
    let stdout = "";
    let stderr = "";
    // 长时间抓取会输出海量日志：默认只在内存保留前 256KB（wrangler 校验/错误定位足够），
    // 其余仍实时透传到控制台，避免几小时的全量抓取把脚本内存撑爆。
    // 本地 D1 导出类查询（--json）结果可能有几百 KB，调用方可通过 maxCapture 显式放宽。
    // 另外单独滚动保留最后 128KB，用于识别 main.ts 结束时的 partial_risk_controlled 终态标记
    const MAX_CAPTURE = maxCapture;
    const MAX_TAIL = 128 * 1024;
    let tail = "";
    const pushTail = text => {
      tail = (tail + text).slice(-MAX_TAIL);
    };
    let timer = null;
    let killTimer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          }
        }, 3_000);
        killTimer.unref?.();
      }, timeoutMs);
    }
    child.stdout.on("data", chunk => {
      const text = String(chunk);
      if (stdout.length < MAX_CAPTURE) stdout += text;
      pushTail(text);
      if (!silent) {
        process.stdout.write(text);
        appendChildLog(text);
      }
    });
    child.stderr.on("data", chunk => {
      const text = String(chunk);
      if (stderr.length < MAX_CAPTURE) stderr += text;
      pushTail(text);
      if (!silent) {
        process.stderr.write(text);
        appendChildLog(text);
      }
    });
    child.on("error", err => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (activeChild === child) activeChild = null;
      resolve({ code: 1, signal: null, stdout, stderr: stderr + String(err?.message || err), tail });
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (activeChild === child) activeChild = null;
      resolve({
        code: code !== null ? code : (signal ? 128 : 1),
        signal: signal || null,
        stdout,
        stderr,
        tail
      });
    });
    // wrangler 的确认提示：非交互环境下直接回 y
    try { child.stdin.write("y\n"); child.stdin.end(); } catch { /* ignore */ }
  });
}

function wranglerBin() {
  const candidates = [
    path.join(WORKER_DIR, "node_modules", "wrangler", "bin", "wrangler.js"),
    path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"),
    path.join(ROOT, "node_modules", ".bin", "wrangler")
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return "";
}

async function runWrangler(args, label) {
  const bin = wranglerBin();
  if (!bin) throw new Error("找不到 wrangler：请先在仓库根目录执行 pnpm install");
  log(`🛠️ ${label}...`);
  // 绝对禁止 --remote：所有 wrangler 调用都由本脚本固定带上 --local
  const result = await runChild(process.execPath, [bin, ...args], { cwd: WORKER_DIR });
  if (result.code !== 0) {
    throw new Error(`${label} 失败（退出码 ${result.code}）`);
  }
  log(`✅ ${label} 完成`);
  return result;
}

// ---------------------------------------------------------------------------
// --init-fresh：备份旧 state → 建空表 → 写入真实 cookie 与黄金策略
// ---------------------------------------------------------------------------
function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function backupWranglerState() {
  if (!fs.existsSync(WRANGLER_STATE_DIR)) {
    log("ℹ️ 未发现旧 .wrangler/state（本来就是全新环境），跳过备份");
    return null;
  }
  const backupDir = path.join(DATA_DIR, `backup-wrangler-state-${timestampSlug()}`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    fs.renameSync(WRANGLER_STATE_DIR, backupDir);
  } catch (err) {
    throw new Error(
      `备份旧 .wrangler/state 失败（${err?.code || err?.message || err}）。` +
        "本地 Worker 很可能仍在运行，请先停止 wrangler dev / 本地 Worker 再执行 --init-fresh"
    );
  }
  log(`📦 旧本地 D1/R2 状态已安全移动到备份目录：${backupDir}`);
  return backupDir;
}

async function applyLocalMigrations() {
  // 0000~0004 建空表：显式 --local，绝不允许 --remote
  await runWrangler(
    ["d1", "migrations", "apply", DB_NAME, "--local"],
    "在全新空白本地 D1 上执行 migrations"
  );
}

async function fetchOnlineSyncStateOnce() {
  if (!ONLINE_WORKER_URL) {
    throw new Error("缺少线上 WORKER_URL（.env.local 或环境变量），无法只读拉取知乎 Cookie");
  }
  const candidates = secretCandidates();
  if (candidates.length === 0) {
    throw new Error("缺少 API_SECRET，无法只读拉取线上 /ingest/sync-state");
  }
  log(`🌐 只读拉取线上同步状态（${ONLINE_WORKER_URL}/ingest/sync-state，仅内存传递，不打印明文）...`);
  let lastStatus = 0;
  for (const candidate of candidates) {
    try {
      const { res, json } = await fetchJson(
        `${ONLINE_WORKER_URL}/ingest/sync-state`,
        { headers: { authorization: `Bearer ${candidate.value}`, connection: "close" } },
        45_000
      );
      lastStatus = res.status;
      if (!res.ok || !json) continue;
      const cookieString = typeof json.cookieString === "string" ? json.cookieString : "";
      const zhihuUsername = typeof json.zhihuUsername === "string" ? json.zhihuUsername : "";
      if (!cookieString) continue;
      log(
        `✅ 已读取线上 Cookie（${cookieString.split(";").filter(s => s.trim()).length} 项）` +
          `与用户名 ${zhihuUsername || ZHIHU_USERNAME || "(未提供)"}（值不落日志）`
      );
      return { cookieString, zhihuUsername };
    } catch { /* 尝试下一个候选密钥 */ }
  }
  throw new Error(
    `无法从线上读取同步状态（最后一次 HTTP ${lastStatus || "网络错误"}）：请确认 .env.local 的 WORKER_URL/API_SECRET 有效`
  );
}

function sqlLiteral(value) {
  return `'${String(value ?? "").replace(/\u0000/g, "").replace(/'/g, "''")}'`;
}

/**
 * 把 cookie 与黄金策略直接写进本地全新 D1。
 * cookie 只出现在临时 SQL 文件里，写完立即删除；全程不打印明文。
 * （D1 execute 只打印执行结果，不回显 SQL 内容）
 */
async function writeLocalD1State(cookieString) {
  const bin = wranglerBin();
  if (!bin) throw new Error("找不到 wrangler：请先在仓库根目录执行 pnpm install");
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const sqlPath = path.join(RUNTIME_DIR, `.init-${process.pid}-${Date.now()}.sql`);
  const now = new Date().toISOString();
  const syncConfigJson = JSON.stringify(GOLDEN_POLICY);
  const sql = [
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('zhihu_cookie', ${sqlLiteral(cookieString)}, ${sqlLiteral(now)})`,
    `ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`,
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('sync_config', ${sqlLiteral(syncConfigJson)}, ${sqlLiteral(now)})`,
    `ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`,
    ""
  ].join("\n");
  try {
    fs.writeFileSync(sqlPath, sql, { encoding: "utf8", mode: 0o600 });
    // silent：SQL 文件里含 cookie 明文，wrangler 输出一律不回显到控制台
    const result = await runChild(
      process.execPath,
      [bin, "d1", "execute", DB_NAME, "--local", "--yes", `--file=${sqlPath}`],
      { cwd: WORKER_DIR, silent: true }
    );
    if (result.code !== 0) {
      // 只打印脱敏并限长的 stderr（不含 cookie/z_c0 与完整 SQL），便于定位 migrations 未执行等问题
      let rawDetail = String(result.stderr || "")
        .replace(/cookie:[^\r\n]*/gi, "cookie: [REDACTED]")
        .replace(/authorization:[^\r\n]*/gi, "authorization: [REDACTED]")
        .replace(/\bz_c0=[^;&\s"']+/gi, "z_c0=[REDACTED]")
        .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
      const cookieVal = typeof cookieString === "string" ? cookieString.trim() : "";
      if (cookieVal.length >= 4) {
        rawDetail = rawDetail.split(cookieVal).join("[REDACTED]");
      }
      const detail = rawDetail.replace(/\s+/g, " ").slice(0, 300);
      throw new Error(`写入本地 D1 失败（wrangler 退出码 ${result.code}）${detail ? `: ${detail}` : ""}`);
    }
  } finally {
    try { fs.rmSync(sqlPath, { force: true }); } catch { /* ignore */ }
  }
  // 校验：只打印长度与布尔，不打印内容
  const verify = await runChild(
    process.execPath,
    [
      bin,
      "d1",
      "execute",
      DB_NAME,
      "--local",
      "--yes",
      "--json",
      "--command",
      "SELECT key, length(value) AS len FROM app_settings WHERE key IN ('zhihu_cookie','sync_config')"
    ],
    { cwd: WORKER_DIR, silent: true }
  );
  const text = `${verify.stdout}\n${verify.stderr}`;
  const cookieLen = /"key"\s*:\s*"zhihu_cookie"[\s\S]{0,80}?"len"\s*:\s*(\d+)/.exec(text);
  const cfgLen = /"key"\s*:\s*"sync_config"[\s\S]{0,80}?"len"\s*:\s*(\d+)/.exec(text);
  log(
    `✅ 本地 D1 写入校验：zhihu_cookie ${cookieLen ? `长度 ${cookieLen[1]}` : "已写入"}；` +
      `sync_config ${cfgLen ? `长度 ${cfgLen[1]}` : "已写入"}`
  );
}

/** 本地 Worker 已启动时，通过正式接口再写一次 R2 副本（D1 已由 SQL 写入） */
async function pushPolicyToWorker(secret) {
  try {
    const { res, json } = await localRequest(
      "/api/auth/settings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...GOLDEN_POLICY })
      },
      secret,
      20_000
    );
    if (!res.ok) {
      log(`⚠️ 通过本地 Worker 写入 R2 策略失败（HTTP ${res.status}），D1 策略已生效，可稍后在网页重试`);
      return false;
    }
    const cfg = json?.syncConfig || {};
    log(
      `✅ 黄金策略已同步到本地 D1/R2：` +
        `收藏夹=${cfg.commentsCollections || "?"}、关注=${cfg.commentsFollowing || "?"}、` +
        `我的回答=${cfg.commentsMyAnswers || "?"}、赞同=${cfg.commentsUpvotes || "?"}、` +
        `敏感度=${cfg.followingSensitivity || "?"}`
    );
    return true;
  } catch (err) {
    log(`⚠️ 同步策略到本地 Worker 失败：${err?.message || err}（D1 已直接写入，抓取不受影响）`);
    return false;
  }
}

async function runInitFresh(progress) {
  const initInfo = { startedAt: new Date().toISOString(), backupDir: null, cookieWritten: false };

  // 1. 备份旧 state（移动而非删除，绝不丢用户旧数据）
  initInfo.backupDir = await backupWranglerState();

  // 2. 全新空白本地 D1 执行 0000~0004 建表
  await applyLocalMigrations();

  // 3. 线上只读拉取一次真实 cookie / username（内存传递）
  const remote = await fetchOnlineSyncStateOnce();
  const cookieString = remote.cookieString || String(process.env.ZHIHU_COOKIE || "").trim();
  if (!cookieString) {
    throw new Error("线上 sync-state 未返回 cookieString，且环境变量 ZHIHU_COOKIE 为空");
  }

  // 4. 写入本地全新 D1（cookie + 黄金策略）
  await writeLocalD1State(cookieString);
  initInfo.cookieWritten = true;

  // 5. 若本地 Worker 已经在跑，顺便把策略写进 R2；否则阶段启动前会再补写
  if (await localHealthy()) {
    try {
      const secret = await resolveLocalSecret();
      await pushPolicyToWorker(secret.value);
    } catch { /* 阶段启动前还会再试 */ }
  } else {
    log("ℹ️ 本地 Worker 尚未启动：R2 策略副本将在阶段运行前自动补写");
  }

  initInfo.finishedAt = new Date().toISOString();
  progress.init = initInfo;
  progress.policy = { ...GOLDEN_POLICY };
  // 全新库：所有阶段状态归零
  for (const stage of STAGES) {
    progress.stages[stage.id].status = "pending";
    progress.stages[stage.id].attempts = 0;
    progress.stages[stage.id].rounds = [];
    progress.stages[stage.id].startedAt = null;
    progress.stages[stage.id].finishedAt = null;
    progress.stages[stage.id].exitCode = null;
    progress.stages[stage.id].statsAfter = null;
  }
  progress.currentStage = null;
  writeProgress(progress);

  log("🎯 全新空白本地库初始化完成（旧数据已备份，未删除任何文件）");
}

// ---------------------------------------------------------------------------
// 阶段执行
// ---------------------------------------------------------------------------
// 爬虫终态标记：main.ts 在「部分被风控」「零数据入库失败」等场景会打印这些关键字，
// 而退出码可能仍是 0（只要求有部分数据入库）。必须靠输出识别，
// 否则一个被风控打断的阶段会被误标 completed，重跑时直接跳过、永久漏数据。
const FATAL_RISK_MARKERS = [
  "zhihu_auth_failed",
  "zhihu_request_failed",
  "ingest_failed",
  "crawler_error"
];

/**
 * 判断阶段是否存在未恢复的单条失败/风控（终态应视为未完成）：
 * main.ts 本轮只要有任一条 401/403/429/5xx/风控空页在重试后仍未恢复，
 * 就会打印 partial_risk_controlled 并带上「未恢复请求失败 N 次」。
 * 旧版爬虫（现有 dist）只输出「重试耗尽 是/否」：为兼容仍按该字段兜底。
 */
function isExhaustedPartialRisk(output) {
  const text = String(output || "");
  if (!text.includes("partial_risk_controlled")) return false;
  const unresolved = /未恢复请求失败\s*(\d+)\s*次/.exec(text);
  if (unresolved) return Number(unresolved[1]) > 0;
  return !text.includes("重试耗尽 否");
}

function detectRiskTerminal(output) {
  const text = String(output || "");
  if (FATAL_RISK_MARKERS.some(marker => text.includes(marker))) return true;
  return isExhaustedPartialRisk(text);
}

function detectRiskMarkers(output) {
  const text = String(output || "");
  const hits = FATAL_RISK_MARKERS.filter(marker => text.includes(marker));
  if (isExhaustedPartialRisk(text)) hits.push("partial_risk_controlled(unresolved)");
  return hits;
}

// ---------------------------------------------------------------------------
// 风控冷却续跑
// ---------------------------------------------------------------------------
// 知乎 40352（/account/unhuman）是滑窗风控：实测固定 300ms 楼中楼 + 350ms 根评论
// 连续请求 1 小时就会触发。停 10 分钟让滑窗清零后重跑时，已入库的正文/评论会因为
// prevCommentCount === commentCount（或 historyDone / upvotes_cursor 断点）自动 0 次
// 评论请求秒跳过，直接从上次中断的那一条往后抓——所以临时 partial_risk_controlled
// 不应该直接杀掉整个守护进程，而应冷却后自动续跑。
const MAX_COOLDOWN_ROUNDS = 12;
// 「冷却后立即再撞风控」判定：真正的滑窗风控在重跑后很快再次 40352；
// 若一轮已经认真跑了 5 分钟以上才被打断，说明风控在渐进收紧，值得继续冷却重试
const IMMEDIATE_RISK_MS = 5 * 60 * 1000;
const PARTIAL_RISK_MARKER = "partial_risk_controlled";

function isPartialRisk(code, tail) {
  return code === 0 && isExhaustedPartialRisk(tail);
}

/** 识别知乎 40352 人机验证（响应体摘要被 safeText 截断时，code 或 redirect 任一出现即判定） */
function isUnhumanRisk(tail) {
  return /40352|account\/unhuman|unhuman/i.test(String(tail || ""));
}

/** 本轮正向进展：contents / comments / comments_watermark / collection_items / upvotes / followed_users 任一增长 */
const STATS_PROGRESS_KEYS = ["contents", "comments", "comments_watermark", "collection_items", "upvotes", "followed_users"];

function diffStatsProgress(before, after) {
  if (!after) return { grown: [], comparable: false };
  if (!before) return { grown: ["stats_unavailable_before"], comparable: false };
  const numeric = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
  const grown = [];
  let compared = 0;
  for (const key of STATS_PROGRESS_KEYS) {
    const a = numeric(after[key]);
    const b = numeric(before[key]);
    // 指标未知（旧版 Worker 没有 followed_users / 历史进度缺失）时跳过该指标，
    // 绝不把缺失当成 0，否则会把「未知」误判成 0 增长或负增长。
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    compared += 1;
    const delta = a - b;
    if (delta > 0) grown.push(`${key}+${delta}`);
  }
  return { grown, comparable: compared > 0 };
}

function humanVerificationHint() {
  return (
    "知乎要求浏览器人机验证（40352），请在浏览器打开一次 www.zhihu.com 完成滑块后重跑脚本即可无缝继续" +
    "（已入库的正文与评论会 0 请求秒跳过，从上次断点接着抓）；若滑块后仍失败，请检查知乎 Cookie 是否已过期"
  );
}

function buildCrawlerInput(stage, ctx) {
  return {
    runType: stage.runType,
    // 全量模式绝不带 --fast
    isFast: false,
    apiUrl: LOCAL_WORKER_URL,
    zhihuUsername: ctx.zhihuUsername,
    // 明文凭据（apiSecret / cookieString）不再落盘 INPUT.json：Windows 上 chmod 0o600
    // 不保护 NTFS 继承 ACL，改由 runCrawlerStage / runRepairBatch 通过子进程 env 内存传递
    syncConfig: { ...GOLDEN_POLICY },
    ...(stage.runType === "upvotes" && ctx.upvotesCursor ? { upvotesCursor: ctx.upvotesCursor } : {}),
    ...(stage.runType === "following" && ctx.followedProgress ? { followedProgress: ctx.followedProgress } : {}),
    ...(stage.runType === "following" && Array.isArray(ctx.fullModeUsers) && ctx.fullModeUsers.length > 0
      ? { fullModeUsers: ctx.fullModeUsers }
      : {})
  };
}

async function buildCrawlerOnce() {
  const tscBin = path.join(CRAWLER_DIR, "node_modules", "typescript", "bin", "tsc");
  if (!fs.existsSync(tscBin)) {
    log("⚠️ 找不到本地 typescript，跳过编译（直接使用现有 dist/main.js）");
    return;
  }
  const distMain = path.join(CRAWLER_DIR, "dist", "main.js");
  log("🛠️ 编译 apps/apify-crawler（tsc）...");
  const result = await runChild(process.execPath, [tscBin], { cwd: CRAWLER_DIR });
  if (result.code !== 0) throw new Error(`编译爬虫失败（退出码 ${result.code}）`);
  if (!fs.existsSync(distMain)) throw new Error("编译完成但 dist/main.js 不存在");
  log("✅ 爬虫编译完成");
}

/**
 * 写入 INPUT.json（明文 cookie / apiSecret）：先删旧文件再以 0600 创建，并显式 chmod 兜底，
 * 与 scripts/local-sync.mjs 一致——避免同机其他用户/进程读到明文凭据。
 */
function writeInputJson(payload) {
  fs.mkdirSync(KV_DEFAULT_DIR, { recursive: true });
  fs.rmSync(INPUT_JSON_PATH, { force: true });
  fs.writeFileSync(INPUT_JSON_PATH, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
  // Windows 不支持 POSIX 权限位：chmod 可能抛错，忽略即可（写入时已带 mode）
  try { fs.chmodSync(INPUT_JSON_PATH, 0o600); } catch { /* ignore */ }
}

async function runCrawlerStage(stage, ctx) {
  const payload = buildCrawlerInput(stage, ctx);
  writeInputJson(payload);
  log(
    `🚀 启动阶段 ${stage.id}（runType=${stage.runType}, isFast=false）` +
      (payload.upvotesCursor ? " · 携带 upvotes_cursor 断点续跑" : "")
  );
  try {
    const result = await runChild(process.execPath, ["dist/main.js"], {
      cwd: CRAWLER_DIR,
      env: {
        // 统一注入：本地 Worker 地址 + 本地密钥 + 无限写开关
        WORKER_URL: LOCAL_WORKER_URL,
        API_SECRET: ctx.secret,
        // 明文 cookie 只走环境变量（内存传递），不再写入 INPUT.json
        ZHIHU_COOKIE: ctx.cookieString,
        UNLIMITED_LOCAL_WRITES: "1",
        APIFY_LOCAL_STORAGE_DIR: STORAGE_DIR,
        CRAWLEE_STORAGE_DIR: STORAGE_DIR
      }
    });
    // tail 是最后 128KB 输出：足够识别 ending 处的 partial_risk_controlled 等终态标记
    return { code: result.code, signal: result.signal || null, tail: result.tail };
  } finally {
    // 明文凭据（cookie / apiSecret）随 INPUT.json 立即清除
    try { fs.rmSync(INPUT_JSON_PATH, { force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 存量评论补采（--repair-comments，独立运维入口）
// ---------------------------------------------------------------------------
/**
 * 只读查询本地 D1（固定 --local，绝不允许 --remote）。
 * --json 结果可能几百 KB，单独放宽内存抓取上限，并静默执行（不把大段 JSON 回显到控制台）。
 */
async function queryLocalD1Json(sql, label) {
  const bin = wranglerBin();
  if (!bin) throw new Error("找不到 wrangler：请先在仓库根目录执行 pnpm install");
  const result = await runChild(
    process.execPath,
    [bin, "d1", "execute", DB_NAME, "--local", "--yes", "--json", "--command", sql],
    { cwd: WORKER_DIR, silent: true, maxCapture: 8 * 1024 * 1024 }
  );
  if (result.code !== 0) {
    const detail = String(result.stderr || "").replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`本地 D1 查询失败（${label}，退出码 ${result.code}）${detail ? `: ${detail}` : ""}`);
  }
  const text = String(result.stdout || "");
  const start = text.search(/\[\s*[{[]/);
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error(`本地 D1 查询结果不是 JSON（${label}）`);
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(`本地 D1 查询结果解析失败（${label}）: ${err?.message || err}`);
  }
  // wrangler --json 输出形如 [{ results: [...], success, meta }]，兼容旧版本的扁平数组
  if (!Array.isArray(parsed)) throw new Error(`本地 D1 查询结果结构异常（${label}）`);
  const first = parsed[0];
  if (Array.isArray(first)) return first;
  if (first && Array.isArray(first.results)) return first.results;
  return [];
}

/**
 * 补采候选：根评论数明显少于评论总数，或正好停在第一页 20 条的 answer/article。
 *
 * 两条判定取并集：
 *   1. 原判定（与爬虫 shouldSyncCommentsDeep 一致）：roots * 3 < comment_count 且 roots < 50。
 *      上限 50 保证「根评论本来就多、只是回复占比高」的正常内容不会被反复补采。
 *   2. 首 20 条截断：comment_count > 20 且 roots = 20。v4 根评论端点对高评论回答假 is_end，
 *      结果恰好只入库第一页 20 条根评论，这是该 bug 的精确签名；只认 roots=20 这一个点，
 *      不是 roots<=20 的区间，因此不会顺手把 roots 很少的内容全拉进重抓，
 *      更不会退化成「根评论 < 评论总数就重抓」（回复占比高的内容会反复抓同一批根评论）。
 *      代价：真实只有 20 条根评论、回复很多的内容会在补采后仍留在清单里，
 *      重跑一次的代价是翻到 is_end（请求数远小于全量重抓），可接受。
 */
const REPAIR_CANDIDATE_SQL = [
  "SELECT c.pk AS pk",
  "FROM contents c",
  "LEFT JOIN (",
  "  SELECT content_pk AS cp, COUNT(*) AS roots",
  "  FROM comments",
  "  WHERE parent_comment_id IS NULL AND is_deleted = 0",
  "  GROUP BY content_pk",
  ") r ON r.cp = c.pk",
  "WHERE c.is_deleted = 0",
  "  AND c.source_type IN ('answer', 'article')",
  "  AND c.comment_count > 0",
  "  AND (",
  "    (COALESCE(r.roots, 0) * 3 < c.comment_count AND COALESCE(r.roots, 0) < 50)",
  "    OR (c.comment_count > 20 AND COALESCE(r.roots, 0) = 20)",
  "  )",
  "ORDER BY c.pk"
].join("\n");

async function queryRepairCommentTargets() {
  log("🔎 从本地 D1 查询待补采内容（根评论数 < 评论总数/3 且根评论 < 50，或评论数 > 20 且根评论 = 20）...");
  const rows = await queryLocalD1Json(REPAIR_CANDIDATE_SQL, "补采候选清单");
  const targets = [];
  for (const row of rows) {
    const pk = String(row?.pk || "").trim();
    // 只下发 answer/article 且 id 干净的目标，脏数据不进爬虫子进程
    if (/^(answer|article):\d+$/.test(pk)) targets.push(pk);
  }
  return targets;
}

/** 解析爬虫终态里的「本轮评论补采：成功 X 条 / 跳过 Y 条 / 失败 Z 条」汇总行 */
function parseRepairSummary(tail) {
  const m = /本轮评论补采：成功 (\d+) 条 \/ 跳过 (\d+) 条 \/ 失败 (\d+) 条/.exec(String(tail || ""));
  if (!m) return null;
  return { ok: Number(m[1]), skipped: Number(m[2]), failed: Number(m[3]) };
}

/** 用一批 repairTargets 启动一次爬虫子进程（runType=repair-comments） */
async function runRepairBatch(batch, ctx) {
  const payload = {
    runType: "repair-comments",
    isFast: false,
    apiUrl: LOCAL_WORKER_URL,
    zhihuUsername: ctx.zhihuUsername,
    // 明文凭据不再落盘 INPUT.json（Windows NTFS 继承 ACL 保护不了 chmod 0o600），改走子进程 env
    syncConfig: { ...GOLDEN_POLICY },
    repairTargets: batch
  };
  writeInputJson(payload);
  try {
    const result = await runChild(process.execPath, ["dist/main.js"], {
      cwd: CRAWLER_DIR,
      env: {
        WORKER_URL: LOCAL_WORKER_URL,
        API_SECRET: ctx.secret,
        ZHIHU_COOKIE: ctx.cookieString,
        UNLIMITED_LOCAL_WRITES: "1",
        APIFY_LOCAL_STORAGE_DIR: STORAGE_DIR,
        CRAWLEE_STORAGE_DIR: STORAGE_DIR
      }
    });
    return { code: result.code, tail: result.tail };
  } finally {
    // 明文凭据（cookie / apiSecret）随 INPUT.json 立即清除
    try { fs.rmSync(INPUT_JSON_PATH, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * 存量评论补采主流程：分批下发 → 每批结束检查风控/失败 → 命中即停。
 * 不写 full-harvest-progress.json：补采是独立运维操作，不能污染 stage1-5 的状态机。
 * 重跑同一命令即可续跑——已补齐的内容根评论数增长后会自动从候选清单消失。
 */
async function runRepairCommentsMode(ctx) {
  const allTargets = await queryRepairCommentTargets();
  if (allTargets.length === 0) {
    log("✅ 没有需要补采的内容（所有内容根评论数与评论总数匹配）");
    return true;
  }
  const limit = opts.repairMax > 0 ? Math.min(opts.repairMax, allTargets.length) : allTargets.length;
  const targets = allTargets.slice(0, limit);
  const batchSize = Math.max(1, opts.repairBatchSize);
  const batches = Math.ceil(targets.length / batchSize);
  log(
    `🩹 待补采 ${allTargets.length} 条，本轮处理 ${targets.length} 条，分 ${batches} 批` +
      `（每批 ${batchSize} 条，full 模式重抓根评论+楼中楼）`
  );

  let processed = 0;
  let okTotal = 0;
  let skippedTotal = 0;
  let failedTotal = 0;
  let completed = true;

  for (let i = 0; i < targets.length; i += batchSize) {
    // 信号中断期间不得再开启下一批：否则会与正在收尾的子进程/锁状态打架
    if (shuttingDown) {
      completed = false;
      log("⏹️ 已收到停止信号，不再开启新的补采批次");
      break;
    }
    const batch = targets.slice(i, i + batchSize);
    const batchNo = Math.floor(i / batchSize) + 1;
    log(`🩹 补采批次 ${batchNo}/${batches}：${batch.length} 条`);
    const { code, tail } = await runRepairBatch(batch, ctx);
    const parsed = parseRepairSummary(tail);
    if (parsed) {
      okTotal += parsed.ok;
      skippedTotal += parsed.skipped;
      failedTotal += parsed.failed;
    }
    processed += batch.length;

    // code 2 = 连续失败断路器；partial_risk_controlled 末尾标记 = 被知乎风控中断
    const riskTerminal = code === 2 || detectRiskTerminal(tail);
    if (riskTerminal) {
      completed = false;
      log(
        `⛔ 补采批次 ${batchNo} 被风控/熔断中断（退出码 ${code}），已入库部分保留；` +
          `建议按 ${Math.max(1, Math.round(opts.cooldownSeconds / 60))} 分钟冷却后重跑 --repair-comments，` +
          `剩余目标会自动继续`
      );
      break;
    }
    if (code !== 0) {
      completed = false;
      const markers = detectRiskMarkers(tail);
      log(
        `❌ 补采批次 ${batchNo} 失败（退出码 ${code}${markers.length ? `，命中标记 ${markers.join(" / ")}` : ""}），` +
          `停止后续批次；修复后重跑 --repair-comments 继续`
      );
      break;
    }
    log(
      `✅ 补采批次 ${batchNo} 完成` +
        (parsed ? `（成功 ${parsed.ok} / 跳过 ${parsed.skipped} / 失败 ${parsed.failed}）` : "")
    );
  }

  const remaining = await queryRepairCommentTargets().catch(() => null);
  log("════════════════════════════════════════════════════════");
  log(
    `📊 评论补采结束：下发 ${processed}/${targets.length} 条；` +
      `爬虫汇总 成功 ${okTotal} / 跳过 ${skippedTotal} / 失败 ${failedTotal} 条`
  );
  if (!remaining) {
    log("ℹ️ 本次未能复核剩余待补采数（D1 查询失败，不影响已入库数据）");
  } else if (remaining.length === 0) {
    log("✅ 本地 D1 候选清单已清空：本轮补采内容根评论数均已达到判定阈值");
  } else {
    log(
      `🔁 本地 D1 仍有 ${remaining.length} 条待补采（含本轮失败/未下发的目标），` +
        `重跑 --repair-comments 继续`
    );
  }
  log("════════════════════════════════════════════════════════");
  return completed;
}

/**
 * 存量图片补采（--repair-images）：独立入口，转交 scripts/repair-local-images.mjs。
 * 该子脚本只读本地 D1/R2 已有正文，按 Worker 生产图片身份规则重建 image_tasks，
 * 再有限批调用本地 Worker /ingest/image-batch；不访问知乎正文/评论、不写阶段进度、
 * 不 upsert 正文、不改 content_hash。这里只透传参数并继承退出码。
 */
function runRepairImagesMode() {
  const scriptPath = path.join(__dirname, "repair-local-images.mjs");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`找不到图片补采脚本：${scriptPath}`);
  }
  const args = [
    scriptPath,
    "--repair-images",
    `--image-batch-size=${opts.imageBatchSize}`,
    `--image-max-batches=${opts.imageMaxBatches}`
  ];
  if (opts.imageScanOnly) args.push("--image-scan-only");
  if (opts.dryRun) args.push("--dry-run");
  log("🖼️ 转入独立图片补采入口 scripts/repair-local-images.mjs（只读本地正文，不访问知乎正文/评论）");
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
    child.on("error", err => {
      log(`❌ 启动图片补采脚本失败: ${err?.message || err}`);
      resolve(1);
    });
    child.on("close", code => resolve(code ?? 1));
  });
}

/**
 * 执行单个阶段，遇到知乎临时风控（partial_risk_controlled）时冷却续跑：
 *   1. 本轮相比本轮开始前 /api/stats 有正向进展（contents / comments /
 *      collection_items / upvotes 任一增长）→ 冷却后继续；
 *   2. 没有进展但冷却轮数未超上限 → 也给一次机会继续（风控可能在滑窗尾巴上）；
 *   3. 冷却 10 分钟重跑后仍然 0 条新进展、且很快再次被风控打断
 *      → 判定需要浏览器滑块，暂停退出并打印明确提示；
 *   4. 每个阶段最多自动冷却续跑 MAX_COOLDOWN_ROUNDS 轮。
 */
async function runStageWithCooldown(stage, ctx, progress) {
  const entry = progress.stages[stage.id];
  const isUpvotes = stage.runType === "upvotes";
  entry.status = "running";
  entry.startedAt = entry.startedAt || new Date().toISOString();
  entry.finishedAt = null;
  entry.exitCode = null;
  entry.signal = null;
  progress.currentStage = stage.id;
  writeProgress(progress);
  log(`▶️ 开始 ${stage.id}：${stage.title}（${stage.note}）`);

  // 连续「0 条新进展」的次数：只有冷却后的再次 0 进展才判定需要人工滑块验证
  let zeroGrowthStreak = 0;

  for (let round = 1; round <= MAX_COOLDOWN_ROUNDS; round++) {
    if (shuttingDown) return { ok: false, code: 130 };
    // 赞同阶段与关注阶段每轮都重新读取最新断点（upvotes_cursor / followedProgress），
    // 确保上一轮已完成摸底的关注答主 0 请求秒跳过、赞同从最新游标续跑
    const latestState = await fetchLocalSyncState(ctx.secret).catch(() => null);
    if (latestState) {
      ctx.followedProgress = latestState.followedProgress || undefined;
      ctx.fullModeUsers = Array.isArray(latestState.fullModeUsers) ? latestState.fullModeUsers : [];
      if (latestState.cookieString) ctx.cookieString = latestState.cookieString;
    }
    if (isUpvotes) {
      const cursor = latestState?.upvotesCursor || null;
      ctx.upvotesCursor = cursor || undefined;
      log(
        `🔁 ${stage.id} 第 ${round}/${MAX_COOLDOWN_ROUNDS} 轮 | 起始游标: ` +
          (cursor ? "已保存断点（续跑）" : "无（从最新动态开始）")
      );
    } else if (round > 1) {
      log(`🔁 ${stage.id} 第 ${round}/${MAX_COOLDOWN_ROUNDS} 轮 | 冷却后续跑，已入库条目会自动 0 请求秒跳过`);
    }

    // 本轮开始/结束的统计必须绕过 60s 缓存：否则短阶段会读到同一份缓存，把真实增长误判为 0
    const statsBefore = await fetchStats(ctx.secret, true);
    entry.attempts = (entry.attempts || 0) + 1;
    const roundStartedAt = Date.now();
    const { code, signal, tail } = await runCrawlerStage(stage, ctx);
    const roundMs = Date.now() - roundStartedAt;
    const riskTerminal = detectRiskTerminal(tail);
    const partialRisk = !signal && isPartialRisk(code, tail);
    const statsAfter = await fetchStats(ctx.secret, true);
    // 赞同阶段以 upvotes_cursor 显式读到且清空为完成标准；读取 sync-state 失败时按未知未结算处理
    let syncStateAfterOk = !isUpvotes;
    let remainingCursor = null;
    if (isUpvotes) {
      try {
        const stAfter = await fetchLocalSyncState(ctx.secret);
        if (stAfter !== null) {
          syncStateAfterOk = true;
          remainingCursor = stAfter.upvotesCursor || null;
        }
      } catch {
        syncStateAfterOk = false;
      }
    }
    const { grown, comparable } = diffStatsProgress(statsBefore, statsAfter);

    entry.exitCode = code;
    entry.signal = signal || null;
    entry.riskTerminal = riskTerminal;
    entry.statsAfter = statsAfter;
    progress.latestStats = statsAfter;
    entry.rounds = Array.isArray(entry.rounds) ? entry.rounds : [];
    entry.rounds.push({
      round,
      exitCode: code,
      signal: signal || null,
      riskTerminal,
      partialRisk,
      grewBy: grown,
      durationMs: roundMs,
      cursorBefore: isUpvotes ? (ctx.upvotesCursor ? "saved" : null) : undefined,
      cursorAfter: isUpvotes ? (syncStateAfterOk ? (remainingCursor ? "saved" : null) : "unknown") : null,
      finishedAt: new Date().toISOString(),
      stats: statsAfter
    });
    writeProgress(progress);
    log(
      `📊 ${stage.id} 第 ${round} 轮结束（退出码 ${code}${signal ? `，信号 ${signal}` : ""}${riskTerminal ? "，终态标记 partial" : ""}）| ${formatStats(statsAfter)}` +
        ` | 本轮进展: ${grown.length > 0 ? grown.join(" / ") : "无新增"}`
    );

    // 完成判定：赞同阶段必须「退出码 0 + 无信号中止 + 成功读取 sync-state 且游标已清空」，
    // 所有阶段都必须没有未恢复的单条失败/风控终态标记，否则冷却续跑补抓。
    const cursorSettled = !isUpvotes || (syncStateAfterOk && !remainingCursor);
    if (code === 0 && !signal && cursorSettled && !riskTerminal) {
      entry.status = "completed";
      entry.finishedAt = new Date().toISOString();
      progress.currentStage = null;
      writeProgress(progress);
      log(`✅ 阶段完成 ${stage.id} | ${formatStats(statsAfter)}`);
      return { ok: true, code };
    }

    // 值得冷却续跑的终态：
    //   - 任意阶段：有数据入库但被风控打断（partial_risk_controlled）
    //   - 赞同阶段：沿用既有「风控/异常退出未追平断点就重试」语义
    const riskish = partialRisk || (isUpvotes && (riskTerminal || code === 0));

    if (!riskish) {
      entry.status = code === 0 ? "partial" : "failed";
      entry.finishedAt = new Date().toISOString();
      progress.currentStage = null;
      writeProgress(progress);
      if (code !== 0) {
        log(`❌ 阶段失败 ${stage.id}（退出码 ${code}）| ${formatStats(statsAfter)}`);
      } else {
        log(`⚠️ 阶段异常终态 ${stage.id}（退出码 0 但出现风控/失败标记）| ${formatStats(statsAfter)}`);
      }
      const markers = detectRiskMarkers(tail);
      log(
        `⛔ 该终态不是临时风控冷却能解决的（命中标记: ${markers.join(" / ") || "退出码异常"}），` +
          `已保存断点，请修复后重跑本脚本自动续跑`
      );
      return { ok: false, code };
    }

    // 进展统计：stats 取不到、或赞同断点前移、或纯楼中楼 R2 线程有写入时，均视为有真实进展
    const cursorMoved = isUpvotes && syncStateAfterOk && remainingCursor !== (ctx.upvotesCursor || null);
    const r2ThreadProgressed = /楼中楼线程写入\s*[1-9]\d*\s*次/.test(String(tail || ""));
    if (comparable) {
      if (grown.length > 0 || cursorMoved || r2ThreadProgressed) zeroGrowthStreak = 0;
      else zeroGrowthStreak++;
    } else {
      zeroGrowthStreak = 0;
    }

    const unhuman = isUnhumanRisk(tail);
    const immediate = roundMs < IMMEDIATE_RISK_MS;
    if (zeroGrowthStreak >= 2 && immediate) {
      entry.status = "paused";
      entry.finishedAt = new Date().toISOString();
      progress.currentStage = null;
      writeProgress(progress);
      log(
        `⛔ 阶段 ${stage.id} 冷却后重跑仍 0 条新进展，且在 ${Math.max(1, Math.round(roundMs / 1000))} 秒内` +
          `再次被风控打断（第 ${round}/${MAX_COOLDOWN_ROUNDS} 轮）`
      );
      // 没有抓到任何 40352/unhuman 标记时，不要把「断点空页空转」误报成需要滑块
      log(
        unhuman
          ? `🖐️ ${humanVerificationHint()}`
          : "🖐️ 未检测到 40352 人机验证标记：更可能是断点游标已到末尾未清空（空页空转）或接口软限流；" +
            "请检查 upvotes_cursor 后重跑，无需在浏览器做滑块"
      );
      return { ok: false, code };
    }

    if (round === MAX_COOLDOWN_ROUNDS) {
      entry.status = "failed";
      entry.finishedAt = new Date().toISOString();
      progress.currentStage = null;
      writeProgress(progress);
      log(
        `❌ ${stage.id} 已连续 ${MAX_COOLDOWN_ROUNDS} 轮冷却续跑仍未完成，断点已保存，` +
          `请稍后重跑本脚本自动续跑`
      );
      return { ok: false, code };
    }

    const waitSec = opts.cooldownSeconds;
    const waitMin = Math.max(1, Math.round(waitSec / 60));
    log(
      `⏳ 阶段 ${stage.id} 触发知乎临时风控冷却，已安全入库本批数据，` +
        `休息 ${waitMin} 分钟让知乎滑窗清零后自动续跑（第 ${round}/${MAX_COOLDOWN_ROUNDS} 轮）...`
    );
    if (unhuman) {
      log(`   已识别到 40352 / account/unhuman 人机验证标记；若冷却续跑仍失败，请在浏览器完成一次滑块`);
    }
    await sleep(waitSec * 1000);
  }

  return { ok: false, code: 1 };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
function printHelp() {
  console.log(
    [
      "本地全量重扒总控脚本",
      "",
      "用法：",
      "  node scripts/full-local-harvest.mjs --init-fresh   备份旧 .wrangler/state + 建空表 + 写入 cookie/黄金策略",
      "  node scripts/full-local-harvest.mjs                从断点继续未完成阶段",
      "  node scripts/full-local-harvest.mjs --reset-progress",
      "  node scripts/full-local-harvest.mjs --only=stage4_following_full",
      "  node scripts/full-local-harvest.mjs --from=stage3_collections_full",
      "  node scripts/full-local-harvest.mjs --repair-comments   补采存量被 v4 截断的评论（独立运维入口，不写阶段进度）",
      "  node scripts/full-local-harvest.mjs --repair-images    从本地已有正文重建缺失图片任务并有限批补下（独立运维入口）",
      "",
      "可选参数：",
      "  --skip-build                跳过爬虫编译（直接使用现有 dist/main.js）",
      "  --repair-batch-size=50      补采每批下发的内容条数（默认 50）",
      "  --repair-max=0              单次评论补采最多处理多少条（0=不限制，便于先小批量试跑）",
      "  --image-batch-size=20       图片补采每批领取张数（1..100，默认 20）",
      "  --image-max-batches=0       图片补采最多消费多少批（0=持续消费至队列清空或遇到失败）",
      "  --image-scan-only           图片补采只扫描入队，不调用 /ingest/image-batch",
      "  --dry-run                   图片补采只扫描统计：不写库、不下载",
      `  --cooldown-seconds=600      知乎临时风控（partial_risk_controlled）冷却秒数（默认 600 秒，最多 12 轮）`,
      "  --wait-worker-seconds=120   等待本地 Worker 就绪的秒数（默认 120）",
      "",
      `阶段：`,
      ...STAGES.map(s => `  ${s.id}  ${s.title}`)
    ].join("\n")
  );
}

function selectStages() {
  if (opts.only && !STAGE_IDS.has(opts.only)) {
    throw new Error(`未知 --only=${opts.only}；可用：${[...STAGE_IDS].join(" / ")}`);
  }
  if (opts.from && !STAGE_IDS.has(opts.from)) {
    throw new Error(`未知 --from=${opts.from}；可用：${[...STAGE_IDS].join(" / ")}`);
  }
  if (opts.only) return STAGES.filter(s => s.id === opts.only);
  if (opts.from) {
    const fromIdx = STAGES.findIndex(s => s.id === opts.from);
    return STAGES.slice(fromIdx);
  }
  return STAGES;
}

function resetProgress(progress) {
  for (const stage of STAGES) {
    const entry = progress.stages[stage.id];
    entry.status = "pending";
    entry.attempts = 0;
    entry.rounds = [];
    entry.startedAt = null;
    entry.finishedAt = null;
    entry.exitCode = null;
    entry.signal = null;
    entry.statsAfter = null;
  }
  progress.currentStage = null;
  writeProgress(progress);
}

// ---------------------------------------------------------------------------
// 单实例锁 / 心跳
// ---------------------------------------------------------------------------
let lockAcquired = false;
let instanceLockToken = null;
// 子进程未确认退出时置 true：process.exit() 的清理钩子必须保留实例锁，
// 否则下一次全量会与仍在跑的 crawler 重叠。
let retainLockOnExit = false;

function handleHarvestSignal(sig) {
  if (signalShutdownPromise) return signalShutdownPromise;
  shuttingDown = true;
  signalShutdownPromise = (async () => {
    // 保守默认：只有确认子进程已退出才允许放锁
    let stopResult = { exited: false };
    try {
      stopResult = (await stopActiveChild()) || { exited: false };
    } catch { /* 无法确认退出：按未退出处理，保留锁 */ }
    try {
      fs.rmSync(INPUT_JSON_PATH, { force: true });
    } catch { /* ignore */ }
    try {
      stopHeartbeat();
    } catch { /* ignore */ }
    if (!stopResult.exited) {
      retainLockOnExit = true;
      console.warn(
        `⚠️ 子进程未确认退出：保留实例锁 ${LOCK_PATH}，` +
          `请确认其结束后手动删除该锁再重试，避免两次全量重叠。`
      );
    } else {
      try {
        releaseInstanceLock();
      } catch { /* ignore */ }
    }
    process.exit(sig === "SIGINT" ? 130 : 143);
  })();
  return signalShutdownPromise;
}

/**
 * logs/full-harvest.lock 单实例原子锁（临时文件 + linkSync 原子发布 + token）：
 * - 锁不存在 → 先把完整 JSON 写入同目录临时文件，再 linkSync 原子发布；
 *   并发启动者要么看到完整锁，要么看不到锁，不会读到半截内容（平台不支持硬链接时降级 wx）；
 * - EEXIST 且锁可读、pid 仍存活或状态无法确认 → 打印信息并退出非零；
 * - EEXIST 但锁不可读 / JSON 解析失败 / pid 无效 → 一律视为有效持有锁拒绝启动，绝不自动删锁；
 * - pid 确认已不存在（ESRCH）同样 fail-closed：绝不自动删锁重试（PID 可能已被其它进程复用，
 *   或旧进程仍在收尾；自动删除存在 TOCTOU 窗口，可能与刚启动的另一个全量进程并发抓取），
 *   打印旧 PID、启动时间与完整 LOCK_PATH，提示人工确认无存活进程后手动删除再重试。
 */
function acquireInstanceLock() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const lockJson = token =>
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token }, null, 2);
  const tmpPath = path.join(
    LOGS_DIR,
    `full-harvest.lock.tmp-${process.pid}-${Date.now().toString(36)}`
  );
  const tryPublish = token => {
    fs.writeFileSync(tmpPath, lockJson(token), { encoding: "utf8" });
    try {
      fs.linkSync(tmpPath, LOCK_PATH);
      return true;
    } catch (err) {
      if (err?.code === "EEXIST") throw err;
      if (
        err?.code === "ENOSYS" ||
        err?.code === "ENOTSUP" ||
        err?.code === "EOPNOTSUPP" ||
        err?.code === "EPERM"
      ) {
        // 平台/文件系统不支持硬链接：降级为 wx 原子创建
        // （半截内容风险由“不可读锁一律视为持有”兜底）
        fs.writeFileSync(LOCK_PATH, lockJson(token), { encoding: "utf8", flag: "wx" });
        return true;
      }
      throw err;
    } finally {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    }
  };
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let acquired = false;
  try {
    tryPublish(token);
    acquired = true;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    let holder = null;
    let lockReadable = true;
    try {
      holder = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    } catch {
      lockReadable = false; // 读不到或 JSON 不完整（可能是并发写入中）
    }
    const pid = Number(holder?.pid);
    if (!lockReadable || !Number.isInteger(pid) || pid <= 0) {
      console.error(
        `❌ ${LOCK_PATH} 已存在但无法确认持有者（内容不可读或不完整）：按“锁仍被持有”处理，本次拒绝启动。` +
          `确认没有其他全量进程后请手动删除该锁再重试`
      );
      return false;
    }
    try {
      process.kill(pid, 0);
      console.error(
        `❌ 已有全量采集进程在运行（pid ${pid}，启动于 ${holder?.startedAt || "未知"}）。` +
          `确认其已退出后可删除 ${LOCK_PATH} 再重试`
      );
      return false;
    } catch (killErr) {
      if (killErr?.code !== "ESRCH") {
        console.error(
          `❌ 无法确认锁持有进程（pid ${pid}）是否已退出（${killErr?.code || killErr?.message}），为避免并发抓取本次退出`
        );
        return false;
      }
    }
    // 与 local-sync / download-images-direct / run-comment-repair 统一为 fail-closed：
    // 「PID 不存活」不等于「锁可删」（PID 可能已被其它进程复用，或旧进程仍在收尾），
    // 自动 rmSync + 重试存在 TOCTOU 窗口，可能与刚启动的另一个全量进程并发抓取
    console.error(
      `❌ 锁 ${LOCK_PATH} 记录的进程已不存在（pid ${pid}，启动于 ${holder?.startedAt || "未知"}）。` +
        `为避免并发抓取本次拒绝启动：请确认没有任何全量采集进程在运行后，手动删除 ${LOCK_PATH} 再重试`
    );
    return false;
  }
  if (!acquired) return false;
  instanceLockToken = token;
  lockAcquired = true;

  const cleanup = () => {
    if (!retainLockOnExit) releaseInstanceLock();
  };
  process.once("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    // process.on（而非 once）：等待子进程优雅退出期间收到二次信号时，Node 默认行为会直接强杀本进程，
    // 导致 INPUT.json 明文凭据残留与子进程变孤儿。handleHarvestSignal 内已有
    // signalShutdownPromise 幂等守卫，二次信号只会复用同一个收尾 Promise。
    process.on(sig, () => {
      void handleHarvestSignal(sig);
    });
  }
  return true;
}

function releaseInstanceLock() {
  if (!lockAcquired) return;
  lockAcquired = false;
  const token = instanceLockToken;
  instanceLockToken = null;
  try {
    const holder = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    if (Number(holder?.pid) === process.pid && token && holder?.token === token) {
      fs.rmSync(LOCK_PATH, { force: true });
    }
  } catch { /* 锁已被删除/损坏：无需处理 */ }
}

let heartbeatTimer = null;

/** 每 60 秒刷新 progress.heartbeatAt，便于外部判断全量任务是否还活着 */
function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    if (!latestProgress) return;
    latestProgress.heartbeatAt = new Date().toISOString();
    try {
      writeProgress(latestProgress);
    } catch (err) {
      console.warn(`⚠️ 心跳写入进度失败: ${err?.message || err}`);
    }
  }, 60_000);
  heartbeatTimer.unref();
}

function stopHeartbeat() {
  if (!heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

async function main() {
  if (opts.help) {
    printHelp();
    return;
  }
  // 独立图片补采入口：在拿实例锁之前分流。它不碰知乎、不写阶段进度，
  // 与正在跑的全量阶段互不干扰（image_tasks 的领取本身是乐观锁 CAS）。
  if (opts.repairImages) {
    if (opts.repairComments) {
      log("❌ --repair-comments 与 --repair-images 不能同时使用");
      process.exitCode = 1;
      return;
    }
    process.exitCode = await runRepairImagesMode();
    return;
  }
  if (!acquireInstanceLock()) {
    process.exitCode = 1;
    return;
  }
  process.once("exit", stopHeartbeat);
  startHeartbeat();
  ensureDirs();
  // 启动前先清理上次异常中断可能残留的明文 INPUT.json
  try { fs.rmSync(INPUT_JSON_PATH, { force: true }); } catch { /* ignore */ }
  log("════════════════════════════════════════════════════════");
  log("🧭 本地全量重扒总控启动");
  log(`   本地 Worker: ${LOCAL_WORKER_URL}`);
  log(`   阶段：${selectStages().map(s => s.id).join(" → ")}`);
  log("════════════════════════════════════════════════════════");

  let progress = readProgress();
  latestProgress = progress;
  if (opts.resetProgress) {
    resetProgress(progress);
    log("♻️ 已重置阶段进度（本地数据不清空）");
  }

  // 1. 全新空白库初始化
  if (opts.initFresh) {
    await runInitFresh(progress);
    progress = readProgress();
  }

  // 2. 日常启动幂等补齐本地 D1 迁移：wrangler 对已应用过的迁移 0 副作用（约 1 秒），
  // 确保已有本地库在拉取新代码（如 0005_image_tasks.sql）后无需 --init-fresh 也会自动补表
  await applyLocalMigrations();

  // 3. 等本地 Worker 就绪（migrations / 重启后由主流程负责拉起）
  if (opts.initFresh && !(await localHealthy())) {
    // --init-fresh 允许在 Worker 停机状态下独立完成：初始化已落地，启动 Worker 后重跑即可继续
    log("🎯 初始化已完成；本地 Worker 尚未启动，本次仅完成初始化。");
    log("👉 下一步：启动本地 Worker（http://127.0.0.1:18787）后再次执行本脚本，将自动从 stage1 开始全量抓取。");
    process.exitCode = 0;
    return;
  }
  if (!(await waitForLocalWorker(opts.waitWorkerSeconds))) {
    throw new Error(
      `本地 Worker 未就绪（${LOCAL_WORKER_URL}/api/stats 无响应）。请先执行 ` +
        `"pnpm --filter worker dev" 或现有本地 Worker 启动流程后再重跑本脚本`
    );
  }
  const localSecret = await resolveLocalSecret();

  // 3. 黄金策略补写（init-fresh 时若 Worker 未启动，R2 副本在这里补上；日常重跑也无害）
  await pushPolicyToWorker(localSecret.value);

  // 4. 拉 cookie / username：优先本地 D1（init-fresh 已写入），否则回退线上只读
  let localState = await fetchLocalSyncState(localSecret.value).catch(() => null);
  let cookieString = localState?.cookieString || "";
  let zhihuUsername = localState?.zhihuUsername || ZHIHU_USERNAME;
  if (!cookieString) {
    log("⚠️ 本地 D1 中没有可用 cookie，回退到线上只读拉取一次（仅内存传递）");
    const remote = await fetchOnlineSyncStateOnce();
    cookieString = remote.cookieString;
    zhihuUsername = zhihuUsername || remote.zhihuUsername;
  }
  if (!cookieString) throw new Error("本地与线上都没有可用知乎 Cookie，请先在网页端更新 Cookie");
  if (!zhihuUsername) throw new Error("缺少知乎用户名 ZHIHU_USERNAME（.env.local 或 wrangler.toml）");
  log(`✅ 抓取账号: ${zhihuUsername}（cookie 已在内存中就绪，明文不落日志）`);

  // 5. 编译爬虫（全量重扒前确保 dist 是最新代码，含 full 楼中楼翻页与无限写开关）
  if (opts.build) await buildCrawlerOnce();

  // 6. 按顺序执行阶段（completed 自动跳过；失败即停，重跑自动续）
  const ctx = {
    secret: localSecret.value,
    cookieString,
    zhihuUsername,
    upvotesCursor: localState?.upvotesCursor || undefined,
    // 断点状态必须带到子进程：history_done 的答主秒跳过，full 模式用户从 resumeOffset 续跑
    followedProgress: localState?.followedProgress || undefined,
    fullModeUsers: Array.isArray(localState?.fullModeUsers) ? localState.fullModeUsers : []
  };

  // 5.5 存量评论补采：独立运维入口，只有显式 --repair-comments 才触发。
  // 不写进度文件、不参与 stage1-5 状态机，避免每次全量重扒都重抓几千条存量内容。
  if (opts.repairComments) {
    const ok = await runRepairCommentsMode(ctx);
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const stages = selectStages();
  let failed = false;
  for (const stage of stages) {
    // 信号中断期间不得再开启下一阶段：正在收尾的子进程/实例锁尚未释放
    if (shuttingDown) {
      failed = true;
      log("⏹️ 已收到停止信号，不再开启新的阶段");
      break;
    }
    const entry = progress.stages[stage.id];
    if (entry.status === "completed") {
      log(`⏭️ 跳过已完成阶段 ${stage.id}`);
      continue;
    }
    const result = await runStageWithCooldown(stage, ctx, progress);
    if (!result.ok) {
      failed = true;
      // 断点守护：当前阶段失败就不再往后跑，避免「关注答主/赞同」在数据不完整时被标记完成
      log(`⛔ 阶段 ${stage.id} 未完成，后续阶段暂停。修复后重跑本脚本会自动从这里继续。`);
      break;
    }
  }

  const finalStats = await fetchStats(localSecret.value);
  progress.latestStats = finalStats;
  writeProgress(progress);
  log("════════════════════════════════════════════════════════");
  log(`🏁 本轮结束 | ${formatStats(finalStats)}`);
  log(`📄 进度文件: ${PROGRESS_PATH}`);
  log(`📄 运行日志: ${LOG_PATH}`);
  log("════════════════════════════════════════════════════════");
  process.exitCode = failed ? 1 : 0;
}

main().catch(err => {
  log(`❌ 全量抓取编排失败: ${err?.message || err}`);
  process.exitCode = 1;
});
