import { AsyncLocalStorage } from "node:async_hooks";
import { Hono } from "hono";
import { db } from "../db.js";
import { withKeyLock } from "../services/lock.js";
import {
  isAlwaysBlockedHost,
  isPrivateOrLoopbackHost,
  normalizeHostForSsrf,
  validateOutboundUrl
} from "../utils/ssrf.js";
import { normalizeFallbackZc0Cookie } from "../utils/zhihu.js";
import type { Bindings } from "../types.js";

export { isPrivateOrLoopbackHost, validateOutboundUrl };

export const authRoutes = new Hono<{ Bindings: Bindings }>();

const COOKIE_KEY = "zhihu_cookie";
const WRITE_TOKEN_KEY = "cookie_write_token";
const SYNC_CONFIG_KEY = "sync_config";
const R2_SYNC_CONFIG_KEY = "meta/sync_config.json";
// 反代 DeepSeek（OpenAI 兼容接口）的 API Key 单独存 app_settings：
// 绝不写进 sync_config JSON / R2、绝不出现在任何 GET 响应里，前端只知道「有没有配」。
const FALLBACK_AI_KEY_KEY = "fallback_ai_api_key";
const DEFAULT_FALLBACK_AI_MODEL = "deepseek-v4.1-flash";
// 本地 Worker 默认把请求打到同机反代；云端未显式配置公网 https 地址时由 recommend.ts 拒绝直连回环地址
const DEFAULT_FALLBACK_AI_BASE_URL = "http://127.0.0.1:8788/v1";
export const EXTERNAL_TARGETS_KEY = "external_storage_targets";
export const R2_EXTERNAL_TARGETS_KEY = "meta/external_storage_targets.json";

export type ExternalProviderType = "turso" | "cloudflare_d1" | "supabase" | "s3_r2" | "webhook";
export type ExternalSyncScope = "contents" | "comments" | "collections" | "upvotes";

/**
 * 外部库的工作模式（决定它到底是「扩容」还是「备份」）：
 * - offload  ：直接分流扩容。勾选的数据只写外部库，主 D1 / 主 R2 零写入，网页读取时透明回源。
 * - overflow ：主库满额溢出。主 D1 评论行数达到 overflowThresholdRows 后自动切换成 offload。
 * - mirror   ：双写灾备。主库照写，同时异步复制一份到外部库（不省主库空间，只防丢）。
 */
export type ExternalStorageRole = "offload" | "overflow" | "mirror";

export const DEFAULT_STORAGE_ROLE: ExternalStorageRole = "offload";
/** 150 万条评论行 ≈ 3.5GB D1 水位（D1 免费额度 5GB，留 1.5GB 给正文/元数据/索引） */
export const DEFAULT_OVERFLOW_THRESHOLD_ROWS = 1_500_000;
const MAX_OVERFLOW_THRESHOLD_ROWS = 1_000_000_000;

export type ExternalStorageTarget = {
  id: string;
  name: string;
  provider: ExternalProviderType;
  enabled: boolean;
  syncScopes: ExternalSyncScope[];
  /** 默认 offload（直接分流扩容），老配置没有该字段时按扩容处理 */
  storageRole: ExternalStorageRole;
  /** overflow 模式的触发水位：主 D1 comments 行数达到该值后开始向外部库分流 */
  overflowThresholdRows: number;
  endpointUrl: string;        // Turso HTTP URL / Supabase URL / S3 Endpoint / Webhook URL / CF API URL
  databaseId?: string;        // CF AccountId:DatabaseId 或 Bucket 名称或表前缀
  authToken?: string;         // 仅在服务端内部存储，GET 返回前端时必须脱敏！
  createdAt: string;
  updatedAt: string;
  lastTestAt?: string | null;
  lastTestOk?: boolean | null;
  lastTestMsg?: string | null;
};

export type ClientExternalStorageTarget = Omit<ExternalStorageTarget, "authToken"> & {
  hasToken: boolean;
  maskedToken: string;
};

const VALID_PROVIDERS = new Set<ExternalProviderType>([
  "turso",
  "cloudflare_d1",
  "supabase",
  "s3_r2",
  "webhook"
]);
const VALID_SYNC_SCOPES = new Set<ExternalSyncScope>([
  "contents",
  "comments",
  "collections",
  "upvotes"
]);
const VALID_STORAGE_ROLES = new Set<ExternalStorageRole>(["offload", "overflow", "mirror"]);

function normalizeStorageRole(value: unknown, fallback: ExternalStorageRole = DEFAULT_STORAGE_ROLE): ExternalStorageRole {
  return VALID_STORAGE_ROLES.has(value as ExternalStorageRole) ? (value as ExternalStorageRole) : fallback;
}

function normalizeOverflowThreshold(value: unknown, fallback = DEFAULT_OVERFLOW_THRESHOLD_ROWS): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(Math.max(Math.trunc(num), 1), MAX_OVERFLOW_THRESHOLD_ROWS);
}

export function maskTargetForClient(t: ExternalStorageTarget): ClientExternalStorageTarget {
  const { authToken, ...rest } = t;
  const token = authToken || "";
  return {
    ...rest,
    hasToken: Boolean(token),
    maskedToken: token ? (token.length > 6 ? "••••••••" + token.slice(-4) : "••••••••") : ""
  };
}

// 外部存储目标在 99% 的情况下是空的，而 /ingest/* 每收一条内容都要判断一次。
// 没有缓存时每条内容都要打一次 D1 SELECT（D1 为空时还要再打一次 R2 GET），
// 爬虫连续入库几百条就是几百次无意义的读放大。这里做 isolate 内存 60 秒缓存，
// 写接口保存/删除/测试后立即刷新，保证配置变更在本 isolate 内即时生效。
const EXTERNAL_TARGETS_CACHE_TTL_MS = 60_000;
const EXTERNAL_TARGETS_LOCK_KEY = "external_storage_targets";
const EXTERNAL_TARGETS_MAX_CAS_RETRIES = 2;
let cachedExternalTargets: {
  at: number;
  list: ExternalStorageTarget[];
  d1UpdatedAt: string | null;
  /** R2 对象版本；null=对象尚不存在，undefined=无法取得版本（读取失败/未传 bucket） */
  r2Etag: string | null | undefined;
  /** 本次读取或最近一次写入确认的 R2 快照时间戳（ms） */
  r2UpdatedMs: number;
  /** 配置内容指纹：用于让 overflow 行数缓存与「当前生效目标」严格同版本 */
  configVersion: string;
} | null = null;
let lastExternalTargetsWriteMs = 0;

export class ExternalTargetsConflictError extends Error {
  readonly code = "CONFLICT";
  constructor(message = "外部存储配置已被并发修改，请刷新后重试") {
    super(message);
    this.name = "ExternalTargetsConflictError";
  }
}

export function invalidateExternalTargetsCache(): void {
  cachedExternalTargets = null;
}

/** 深拷贝一层：调用方修改返回数组/对象时不能污染内存缓存。 */
function cloneTargets(list: ExternalStorageTarget[]): ExternalStorageTarget[] {
  return list.map(t => ({ ...t, syncScopes: [...t.syncScopes] }));
}

function parseIsoMs(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function resolveTargetsUpdatedMs(list: any[], explicitUpdatedAt?: unknown): number {
  let maxMs = explicitUpdatedAt instanceof Date
    ? (Number.isFinite(explicitUpdatedAt.getTime()) ? explicitUpdatedAt.getTime() : 0)
    : parseIsoMs(explicitUpdatedAt);
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    maxMs = Math.max(
      maxMs,
      parseIsoMs(item.updatedAt),
      parseIsoMs(item.lastTestAt),
      parseIsoMs(item.createdAt)
    );
  }
  return maxMs;
}

/** R2 对象原生 ETag：优先 etag，其次去掉 httpEtag 的引号；无法取得时返回 undefined */
function readR2ObjectEtag(obj: any): string | undefined {
  if (!obj) return undefined;
  if (typeof obj.etag === "string" && obj.etag) return obj.etag;
  if (typeof obj.httpEtag === "string") {
    const stripped = obj.httpEtag.trim().replace(/^"+|"+$/g, "");
    if (stripped) return stripped;
  }
  return undefined;
}

/**
 * 外部目标配置的确定性版本号。
 * 只要任何一个影响「实际写入目标」的字段变化（storageRole / overflowThresholdRows /
 * syncScopes / enabled / 配置更新时间），或 D1/R2 版本标记变化，版本号就会变化；
 * 配置完全没变时版本号稳定，让 overflow 行数缓存可以安全跨 isolate 复用。
 */
function computeExternalTargetsVersion(
  targets: ExternalStorageTarget[],
  d1UpdatedAt: string | null,
  r2Etag: string | null | undefined
): string {
  const fingerprint = targets
    .map(
      t =>
        `${t.id}:${t.enabled ? 1 : 0}:${t.storageRole}:${t.overflowThresholdRows}:${t.syncScopes.join(",")}:${t.updatedAt}`
    )
    .join("|");
  return `${d1UpdatedAt ?? ""}|${r2Etag ?? ""}|${fingerprint}`;
}

async function readExternalTargetsWithVersion(
  bucket?: any
): Promise<{
  targets: ExternalStorageTarget[];
  d1UpdatedAt: string | null;
  r2Etag: string | null | undefined;
  r2UpdatedMs: number;
  d1ReadErr?: unknown;
  r2ReadErr?: unknown;
  configVersion: string;
}> {
  if (cachedExternalTargets && Date.now() - cachedExternalTargets.at < EXTERNAL_TARGETS_CACHE_TTL_MS) {
    return {
      targets: cloneTargets(cachedExternalTargets.list),
      d1UpdatedAt: cachedExternalTargets.d1UpdatedAt,
      r2Etag: cachedExternalTargets.r2Etag,
      r2UpdatedMs: cachedExternalTargets.r2UpdatedMs,
      configVersion: cachedExternalTargets.configVersion
    };
  }

  let d1Targets: any[] | null = null;
  let d1UpdatedMs = 0;
  let d1UpdatedAt: string | null = null;
  let d1ReadErr: unknown = null;
  try {
    const row = await db.prepare(
      `SELECT value, updated_at FROM app_settings WHERE key = ?`
    ).get<{ value: string; updated_at?: string | null }>(EXTERNAL_TARGETS_KEY);
    if (row) {
      d1UpdatedAt = typeof row.updated_at === "string" ? row.updated_at : null;
    }
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        d1Targets = parsed;
        d1UpdatedMs = resolveTargetsUpdatedMs(parsed, row.updated_at);
      }
    }
  } catch (err) {
    d1ReadErr = err;
  }

  let r2Targets: any[] | null = null;
  let r2UpdatedMs = 0;
  // R2 CAS 版本：对象不存在为 null；读取失败/拿不到 ETag 为 undefined（禁止降级或重放盲写）
  let r2Etag: string | null | undefined;
  let r2ReadErr: unknown = null;
  if (bucket) {
    try {
      const obj = await bucket.get(R2_EXTERNAL_TARGETS_KEY);
      if (obj) {
        r2Etag = readR2ObjectEtag(obj);
        const parsed = JSON.parse(await obj.text());
        if (Array.isArray(parsed)) {
          r2Targets = parsed;
          r2UpdatedMs = resolveTargetsUpdatedMs(
            parsed,
            obj.customMetadata?.updatedAt ?? obj.uploaded
          );
        }
      } else {
        r2Etag = null;
      }
    } catch (err) {
      // 读失败时保持 undefined 并记录错误：写路径必须拒绝在未确认 R2 版本时盲写 D1/R2
      r2Etag = undefined;
      r2ReadErr = err;
    }
  }

  // 同时读取 D1 与 R2 并按最新 updatedAt 择新：D1 满额降级只写入 R2 后缓存过期时不会静默回滚到旧 D1 值
  let targets: any[] = [];
  if (d1Targets && r2Targets) {
    targets = r2UpdatedMs > d1UpdatedMs ? r2Targets : d1Targets;
  } else {
    targets = d1Targets ?? r2Targets ?? [];
  }

  if (!Array.isArray(targets)) targets = [];

  const cleaned: ExternalStorageTarget[] = [];
  for (const raw of targets) {
    if (!raw || typeof raw !== "object" || !raw.id || !raw.name) continue;
    if (!VALID_PROVIDERS.has(raw.provider)) continue;
    const scopes: ExternalSyncScope[] = Array.isArray(raw.syncScopes)
      ? raw.syncScopes.filter((s: any): s is ExternalSyncScope => VALID_SYNC_SCOPES.has(s))
      : ["contents", "comments"];
    cleaned.push({
      id: String(raw.id),
      name: String(raw.name).trim().slice(0, 60),
      provider: raw.provider,
      enabled: Boolean(raw.enabled),
      syncScopes: scopes.length ? scopes : ["contents", "comments"],
      // 老配置没有 storageRole：默认按「直接分流扩容」处理，才能真正帮主 D1/R2 省空间
      storageRole: normalizeStorageRole(raw.storageRole),
      overflowThresholdRows: normalizeOverflowThreshold(raw.overflowThresholdRows),
      endpointUrl: String(raw.endpointUrl || "").trim(),
      databaseId: raw.databaseId ? String(raw.databaseId).trim() : undefined,
      authToken: raw.authToken ? String(raw.authToken).trim() : undefined,
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: raw.updatedAt || new Date().toISOString(),
      lastTestAt: raw.lastTestAt ?? null,
      lastTestOk: raw.lastTestOk ?? null,
      lastTestMsg: raw.lastTestMsg ?? null
    });
    if (cleaned.length >= 10) break;
  }

  // allReadsFailed 只用于「本次请求该返回什么」：双源全失败时返回空列表，
  // 单边失败时仍返回可读那一边的结果（listReadableCommentOffloadTargetsWithStatus
  // 依此判断是否降级），这部分行为保持不变。
  const allReadsFailed = Boolean(d1ReadErr) && (!bucket || Boolean(r2ReadErr));
  // 写缓存必须更严格：只有参与读取的配置源（D1 与 R2）全部成功才更新 cachedExternalTargets。
  // 任何单边读取失败都不写缓存——否则「D1 瞬时失败 + R2 无该配置对象」（或反过来）
  // 会把空快照 / 残缺降级快照毒化整整 60 秒 TTL，把唯一存在的外部目标藏起来。
  const anyReadFailed = Boolean(d1ReadErr) || Boolean(r2ReadErr);
  const configVersion = computeExternalTargetsVersion(cleaned, d1UpdatedAt, r2Etag);
  if (!anyReadFailed) {
    cachedExternalTargets = {
      at: Date.now(),
      list: cloneTargets(cleaned),
      d1UpdatedAt,
      r2Etag,
      r2UpdatedMs,
      configVersion
    };
  }
  return {
    targets: allReadsFailed ? [] : cleaned,
    d1UpdatedAt,
    r2Etag,
    r2UpdatedMs,
    d1ReadErr,
    r2ReadErr,
    configVersion
  };
}

export async function getExternalTargetsRaw(bucket?: any): Promise<ExternalStorageTarget[]> {
  const { targets } = await readExternalTargetsWithVersion(bucket);
  return targets;
}

export async function saveExternalTargetsRaw(
  bucket: any,
  targets: ExternalStorageTarget[],
  opts?: { expectedUpdatedAt?: string | null; expectedR2Etag?: string | null; expectedR2UpdatedMs?: number }
): Promise<void> {
  const saved = targets.slice(0, 10);
  const payload = JSON.stringify(saved);
  const expectedMs = parseIsoMs(opts?.expectedUpdatedAt);
  const rawExpectedR2Ms = Number(opts?.expectedR2UpdatedMs ?? cachedExternalTargets?.r2UpdatedMs ?? 0);
  const expectedR2Ms = Number.isFinite(rawExpectedR2Ms) && rawExpectedR2Ms > 0 ? Math.trunc(rawExpectedR2Ms) : 0;
  const writeMs = Math.max(
    Date.now(),
    lastExternalTargetsWriteMs + 1,
    resolveTargetsUpdatedMs(saved),
    expectedMs + 1,
    expectedR2Ms + 1
  );
  lastExternalTargetsWriteMs = writeMs;
  const now = new Date(writeMs).toISOString();
  const hasExpected = Boolean(opts && "expectedUpdatedAt" in opts);
  const hasExpectedR2Etag = Boolean(bucket && hasExpected && opts?.expectedR2Etag !== undefined);

  // 写 D1 前预检 R2 ETag：避免 D1 已提交而 R2 并发冲突导致的重复创建或双写分叉
  if (hasExpectedR2Etag && typeof bucket.head === "function") {
    let headObj: any;
    let headChecked = false;
    try {
      headObj = await bucket.head(R2_EXTERNAL_TARGETS_KEY);
      headChecked = true;
    } catch {
      // R2 head 异常不阻断 D1 主写，交由后续 R2 写入/降级逻辑处理
    }
    if (headChecked) {
      const currentR2Etag = headObj ? readR2ObjectEtag(headObj) : null;
      const etagMismatch = opts!.expectedR2Etag === null
        ? headObj !== null
        : (currentR2Etag !== undefined && currentR2Etag !== opts!.expectedR2Etag);
      if (etagMismatch) {
        cachedExternalTargets = null;
        throw new ExternalTargetsConflictError();
      }
    }
  }

  let d1Err: unknown = null;
  let d1Conflict = false;
  try {
    let d1Res: any;
    if (hasExpected) {
      if (opts!.expectedUpdatedAt === null) {
        d1Res = await db.prepare(`
          INSERT OR IGNORE INTO app_settings (key, value, updated_at)
          VALUES (?, ?, ?)
        `).run(EXTERNAL_TARGETS_KEY, payload, now);
      } else {
        d1Res = await db.prepare(`
          UPDATE app_settings
          SET value = ?, updated_at = ?
          WHERE key = ? AND updated_at = ?
        `).run(payload, now, EXTERNAL_TARGETS_KEY, opts!.expectedUpdatedAt);
      }
    } else {
      d1Res = await db.prepare(`
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE excluded.updated_at >= app_settings.updated_at
      `).run(EXTERNAL_TARGETS_KEY, payload, now);
    }
    const d1Changes = d1Res?.meta?.changes ?? d1Res?.changes;
    if (d1Changes === 0) {
      d1Conflict = true;
    }
  } catch (err) {
    d1Err = err;
  }

  if (d1Err === null && d1Conflict) {
    // D1 CAS 未命中：拒绝覆盖 R2，清空本地缓存并显式抛出冲突错误
    cachedExternalTargets = null;
    throw new ExternalTargetsConflictError();
  }

  let r2Ok = false;
  let r2Err: unknown = null;
  let r2Conflict = false;
  let nextR2Etag: string | undefined;
  if (bucket) {
    // 无论 D1 是否成功，只要读取拿到了预期 R2 ETag 就启用 onlyIf CAS，
    // 防止 D1 故障恢复瞬间盲写覆盖另一 isolate 降级写入 R2 的并发变更；
    // D1 失败降级写 R2 且无有效 ETag 时拒绝盲写。
    if (d1Err !== null && hasExpected && opts?.expectedR2Etag === undefined) {
      cachedExternalTargets = null;
      throw d1Err instanceof Error ? d1Err : new Error("保存外部存储目标失败");
    }
    const putOptions: any = {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { updatedAt: now }
    };
    if (hasExpectedR2Etag) {
      putOptions.onlyIf = opts!.expectedR2Etag === null
        ? { etagDoesNotMatch: "*" }
        : { etagMatches: opts!.expectedR2Etag };
    }
    for (let r2Attempt = 0; r2Attempt < 2; r2Attempt++) {
      try {
        const putRes = await bucket.put(R2_EXTERNAL_TARGETS_KEY, payload, putOptions);
        // 真实 R2 在 onlyIf 不满足时返回 null；必须严格 === null，兼容未返回对象的简单 mock
        if (putRes === null) {
          r2Conflict = true;
          break;
        }
        r2Ok = true;
        r2Err = null;
        nextR2Etag = typeof putRes?.etag === "string" && putRes.etag ? putRes.etag : undefined;
        break;
      } catch (err) {
        r2Err = err;
      }
    }
  }
  if (r2Conflict && d1Err === null && bucket) {
    // D1 CAS 已提交成功的窄窗口内发生 R2 ETag 失配：
    // 由于所有写入口（新建/编辑已固定 targetId、删除按 id、探测按 targetId）均幂等，
    // 仅当确认远端 R2 时间戳 <= writeMs 时尝试按最新 ETag 条件回写追平 D1；
    // 若远端 R2 更新（latestR2Ms > writeMs）、无有效 ETag、retryPut 仍返回 null 或无法读取确认版本，
    // 一律抛 ExternalTargetsConflictError 交由 runWithExternalTargetsCas 在最新快照上重放（耗尽则 409）。
    let reconciled = false;
    let confirmedR2NotNewer = false;
    let reconcileConflict = false;
    let reconcileErr: unknown = null;
    try {
      const latestObj = await bucket.get(R2_EXTERNAL_TARGETS_KEY);
      if (!latestObj) {
        confirmedR2NotNewer = true;
        const retryPut = await bucket.put(R2_EXTERNAL_TARGETS_KEY, payload, {
          httpMetadata: { contentType: "application/json; charset=utf-8" },
          customMetadata: { updatedAt: now },
          onlyIf: { etagDoesNotMatch: "*" }
        });
        if (retryPut !== null) {
          r2Ok = true;
          reconciled = true;
          nextR2Etag = typeof retryPut?.etag === "string" && retryPut.etag ? retryPut.etag : undefined;
        } else {
          reconcileConflict = true;
        }
      } else {
        const latestEtag = readR2ObjectEtag(latestObj);
        let latestTargets: any[] = [];
        try {
          const parsed = JSON.parse(await latestObj.text());
          if (Array.isArray(parsed)) latestTargets = parsed;
        } catch {
          // 解析异常时回退到对象 metadata 时间戳
        }
        const latestR2Ms = resolveTargetsUpdatedMs(
          latestTargets,
          latestObj.customMetadata?.updatedAt ?? latestObj.uploaded
        );
        if (latestR2Ms <= writeMs && latestEtag) {
          confirmedR2NotNewer = true;
          const retryPut = await bucket.put(R2_EXTERNAL_TARGETS_KEY, payload, {
            httpMetadata: { contentType: "application/json; charset=utf-8" },
            customMetadata: { updatedAt: now },
            onlyIf: { etagMatches: latestEtag }
          });
          if (retryPut !== null) {
            r2Ok = true;
            reconciled = true;
            nextR2Etag = typeof retryPut?.etag === "string" && retryPut.etag ? retryPut.etag : undefined;
          } else {
            reconcileConflict = true;
          }
        } else {
          reconcileConflict = true;
        }
      }
    } catch (err) {
      reconcileErr = err;
    }
    if (!reconciled) {
      invalidateMainCommentCountCache();
      cachedExternalTargets = null;
      if (reconcileConflict || !confirmedR2NotNewer) {
        throw new ExternalTargetsConflictError();
      }
      console.warn(
        "[external-targets] R2 reconcile write failed after D1 commit (D1 is newer):",
        reconcileErr
      );
      return;
    }
    r2Conflict = false;
  }
  if (r2Conflict) {
    // D1 失败降级写 R2 冲突：绝不能被下面的 catch/错误分支吞掉，交给 runWithExternalTargetsCas 重读重试或最终 409
    cachedExternalTargets = null;
    throw new ExternalTargetsConflictError();
  }
  if (d1Err && (!bucket || !r2Ok)) {
    cachedExternalTargets = null;
    throw d1Err instanceof Error ? d1Err : (r2Err instanceof Error ? r2Err : new Error("保存外部存储目标失败"));
  }
  // 配置切换会改变「当前实际写入库」（offload ↔ overflow / 阈值调整），
  // 主库评论行数缓存必须一起失效，否则 resolveActiveOffloadTarget 会在 5 分钟 TTL 内
  // 继续用旧行数判断，导致 hasIncompleteLiveRoot 认错实际写入目标。
  invalidateMainCommentCountCache();
  if (bucket && !r2Ok && r2Err !== null) {
    console.warn("[external-targets] R2 mirror write failed after D1 write:", r2Err);
    cachedExternalTargets = null;
    return;
  }
  const savedD1UpdatedAt = d1Err ? (opts?.expectedUpdatedAt ?? null) : now;
  cachedExternalTargets = {
    at: Date.now(),
    list: cloneTargets(saved),
    d1UpdatedAt: savedD1UpdatedAt,
    r2Etag: nextR2Etag,
    r2UpdatedMs: r2Ok ? writeMs : expectedR2Ms,
    configVersion: computeExternalTargetsVersion(saved, savedD1UpdatedAt, nextR2Etag)
  };
}

async function runWithExternalTargetsCas<T>(
  bucket: any,
  fn: (
    currentTargets: ExternalStorageTarget[],
    expectedUpdatedAt: string | null,
    expectedR2Etag: string | null | undefined,
    expectedR2UpdatedMs: number
  ) => Promise<T>
): Promise<T> {
  return await withKeyLock(EXTERNAL_TARGETS_LOCK_KEY, async () => {
    let sawR2Etag = false;
    for (let attempt = 0; attempt <= EXTERNAL_TARGETS_MAX_CAS_RETRIES; attempt++) {
      invalidateExternalTargetsCache();
      const { targets, d1UpdatedAt, r2Etag, r2UpdatedMs, d1ReadErr, r2ReadErr } =
        await readExternalTargetsWithVersion(bucket);
      if (r2Etag !== undefined) sawR2Etag = true;

      // 配置了 R2 bucket 但本轮无法确认 R2 版本（R2 读取失败，或重放时意外丢失 ETag）：
      // 绝不能仅凭 D1 快照继续写 D1 并跳过 onlyIf 盲写 R2，否则会覆盖另一 isolate 降级写入 R2 的较新配置。
      const unconfirmedR2 = Boolean(bucket && (r2ReadErr !== null || (attempt > 0 && sawR2Etag && r2Etag === undefined)));
      if (unconfirmedR2) {
        cachedExternalTargets = null;
        if (d1ReadErr !== null) {
          throw d1ReadErr instanceof Error ? d1ReadErr : new Error("保存外部存储目标失败");
        }
        if (attempt < EXTERNAL_TARGETS_MAX_CAS_RETRIES) {
          continue;
        }
        throw r2ReadErr instanceof Error
          ? r2ReadErr
          : new Error("无法确认 R2 外部存储目标版本，已中止保存以避免覆盖并发变更");
      }

      try {
        return await fn(targets, d1UpdatedAt, r2Etag, r2UpdatedMs);
      } catch (err) {
        if (err instanceof ExternalTargetsConflictError && attempt < EXTERNAL_TARGETS_MAX_CAS_RETRIES) {
          continue;
        }
        throw err;
      }
    }
    throw new ExternalTargetsConflictError();
  });
}

// ---------------------------------------------------------------------------
// 远程 SQLite 执行器（Turso LibSQL / 跨账号 Cloudflare D1）
//
// 分流扩容的核心：评论、楼中楼 JSON、正文 HTML 都可以直接写进外部 SQLite 兼容库。
// 只要外部库能执行远程 SQL，就能扮演「主 D1 / 主 R2」的替身，网页读取时透明回源。
// ---------------------------------------------------------------------------

export type RemoteSqlResult = { rows: Record<string, any>[]; changes: number };
export type RemoteSqlStatement = { sql: string; params?: unknown[] };

/** Turso v2 pipeline 的参数编码：整数/浮点/文本/NULL 四种标量 */
function toTursoArg(p: unknown) {
  if (p === null || p === undefined) return { type: "null" };
  if (typeof p === "number") {
    return Number.isInteger(p)
      ? { type: "integer", value: String(p) }
      : { type: "float", value: p };
  }
  if (typeof p === "boolean") return { type: "integer", value: p ? "1" : "0" };
  if (p instanceof Uint8Array) {
    // 本项目只存文本，真遇到二进制按 base64 blob 传，避免静默丢字段
    let binary = "";
    for (const byte of p) binary += String.fromCharCode(byte);
    return { type: "blob", base64: btoa(binary) };
  }
  return { type: "text", value: String(p) };
}

/** Turso 返回的单元格 → JS 标量（integer/float 转 Number，null 转 null，其余转 String） */
function fromTursoCell(cell: any): any {
  if (cell === null || cell === undefined) return null;
  if (typeof cell !== "object") return cell;
  switch (cell.type) {
    case "null":
      return null;
    case "integer":
    case "float": {
      const num = Number(cell.value);
      return Number.isFinite(num) ? num : 0;
    }
    case "blob":
      return cell.base64 ?? null;
    default:
      return cell.value === undefined || cell.value === null ? null : String(cell.value);
  }
}

/** 单个 Turso pipeline 结果项 → { rows, changes } */
function parseTursoExecuteResult(first: any, index: number): RemoteSqlResult {
  if (!first) throw new Error(`Turso 返回缺少 results[${index}]`);
  if (first.type === "error") {
    throw new Error(`Turso SQL 错误: ${JSON.stringify(first.error ?? first).slice(0, 180)}`);
  }
  const result = first.response?.result ?? {};
  const cols: Array<{ name?: string }> = Array.isArray(result.cols) ? result.cols : [];
  const rawRows: any[][] = Array.isArray(result.rows) ? result.rows : [];
  const rows = rawRows.map(cells => {
    const row: Record<string, any> = {};
    for (let i = 0; i < cols.length; i++) {
      row[cols[i]?.name ?? String(i)] = fromTursoCell(Array.isArray(cells) ? cells[i] : undefined);
    }
    return row;
  });
  return { rows, changes: Number(result.affected_row_count ?? 0) || 0 };
}

export function parseCloudflareD1DatabaseId(databaseId: string | undefined): { accId: string; dbId: string } | null {
  const raw = (databaseId || "").trim();
  if (!raw) return null;
  const parts = raw.includes("/") ? raw.split("/") : raw.split(":");
  if (parts.length !== 2) return null;
  const accId = parts[0]?.trim();
  const dbId = parts[1]?.trim();
  if (!accId || !dbId) return null;
  if (!/^[a-f0-9-]{8,64}$/i.test(accId) || !/^[a-f0-9-]{8,64}$/i.test(dbId)) return null;
  return { accId, dbId };
}

/** 外部库 SQL 调用的可选超时 / 取消控制 */
export type ExternalTargetUrlPolicy = {
  /** 是否允许本机回环地址（仅本地开发联调显式开启，默认 false） */
  allowLocalLoopback?: boolean;
};

/**
 * 请求级本地开发标记上下文（与 dbContext 同构）。
 * 由 Worker 入口按 isLocalDevRequest(c) 注入，缺省为 false（fail-closed）；
 * 显式传入 policy.allowLocalLoopback 时优先使用显式值。
 */
export const localDevContext = new AsyncLocalStorage<boolean>();

export function resolveEffectiveAllowLocalLoopback(policy?: ExternalTargetUrlPolicy): boolean {
  if (typeof policy?.allowLocalLoopback === "boolean") return policy.allowLocalLoopback;
  return Boolean(localDevContext.getStore());
}

/**
 * 运行时校验外部存储目标地址（与保存/测试/镜像转发保持同一 SSRF + HTTPS 策略）：
 * - 公网地址必须使用 https://（禁止明文发送 Bearer 凭据）；
 * - 内网/回环地址默认拦截，仅本地开发请求显式传 allowLocalLoopback: true（或命中 localDevContext）时放行 127.0.0.1 / localhost。
 */
export function validateExternalTargetEndpoint(
  target: ExternalStorageTarget,
  policy?: ExternalTargetUrlPolicy
): string | null {
  const rawUrl =
    target?.provider === "cloudflare_d1"
      ? target.endpointUrl || "https://api.cloudflare.com"
      : target?.endpointUrl || "";
  if (!rawUrl) return "外部库连接地址为空";
  return validateOutboundUrl(rawUrl, {
    allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy),
    allowHttpPublic: false
  });
}

export type RemoteSqlOptions = {
  /** 整次调用超时毫秒数，默认 10_000ms */
  timeoutMs?: number;
  /** 外部取消信号，可与 timeoutMs 叠加 */
  signal?: AbortSignal;
  /** 是否允许本机回环地址（仅本地开发联调显式开启，默认 false） */
  allowLocalLoopback?: boolean;
};

const DEFAULT_REMOTE_SQL_TIMEOUT_MS = 10_000;

/** 把任意 abort reason 归一为 Error，保证调用方能看到明确的中止原因 */
function remoteAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason) return new Error(reason);
  return new Error("外部库 SQL 请求已中止");
}

/**
 * 读取响应体时保持取消能力。
 * fetch 的 signal 只保证「响应头返回前」reject：服务端先回 200 再卡住 body 时，
 * res.json() / res.text() 会一直挂着，必须在这里与 abort 事件 race，
 * 并在中止时立刻取消底层流，避免连接处于半开状态持续占用。
 */
async function readRemoteResponseBody<T>(
  res: Response,
  signal: AbortSignal,
  read: () => Promise<T>
): Promise<T> {
  if (signal.aborted) {
    await res.body?.cancel().catch(() => {});
    throw remoteAbortError(signal.reason);
  }
  let rejectAbort: ((err: Error) => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort?.(remoteAbortError(signal.reason));
  signal.addEventListener("abort", onAbort, { once: true });
  const readPromise = read();
  readPromise.catch(() => {});
  try {
    return await Promise.race([readPromise, aborted]);
  } catch (err) {
    // 超时/中止/解析失败：尽力取消底层流；中止场景统一抛出可读的超时错误
    res.body?.cancel().catch(() => {});
    if (signal.aborted) throw remoteAbortError(signal.reason);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function executeTursoBatch(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  signal: AbortSignal,
  allowLocalLoopback = false
): Promise<RemoteSqlResult[]> {
  const url = `${target.endpointUrl.replace(/\/+$/, "")}/v2/pipeline`;
  const urlErr = validateOutboundUrl(url, { allowLocalLoopback, allowHttpPublic: false });
  if (urlErr) throw new Error(`Turso 请求地址不安全，已拦截：${urlErr}`);
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      ...(target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {})
    },
    body: JSON.stringify({
      requests: [
        ...statements.map(stmt => ({
          type: "execute",
          stmt: { sql: stmt.sql, args: (stmt.params ?? []).map(toTursoArg) }
        })),
        { type: "close" }
      ]
    }),
    signal
  });
  if (!res.ok) {
    let text = "";
    try {
      text = await readRemoteResponseBody(res, signal, () => res.text());
    } catch (err) {
      if (signal.aborted) throw err;
    }
    throw new Error(`Turso ${res.status}: ${text.slice(0, 180)}`);
  }
  let json: any = null;
  try {
    json = await readRemoteResponseBody(res, signal, () => res.json());
  } catch (err) {
    if (signal.aborted) throw err;
  }
  const results = Array.isArray(json?.results) ? json.results : [];
  // 每条 execute 都按序对应一个 result；close 的 result 在最后
  return statements.map((_, i) => parseTursoExecuteResult(results[i], i));
}

async function executeD1Statement(
  target: ExternalStorageTarget,
  sql: string,
  params: unknown[],
  signal: AbortSignal,
  allowLocalLoopback = false
): Promise<RemoteSqlResult> {
  const ids = parseCloudflareD1DatabaseId(target.databaseId);
  if (!ids) throw new Error("跨账号 D1 需要按 AccountID/DatabaseID 填写数据库标识");
  // endpointUrl 默认 https://api.cloudflare.com；本地 mock 可传自定义 API 根地址
  const base = (target.endpointUrl || "https://api.cloudflare.com")
    .replace(/\/+$/, "")
    .replace(/\/client\/v4$/i, "");
  const url = `${base}/client/v4/accounts/${encodeURIComponent(ids.accId)}/d1/database/${encodeURIComponent(ids.dbId)}/query`;
  const urlErr = validateOutboundUrl(url, { allowLocalLoopback, allowHttpPublic: false });
  if (urlErr) throw new Error(`Cloudflare D1 请求地址不安全，已拦截：${urlErr}`);
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      ...(target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {})
    },
    body: JSON.stringify({ sql, params: params.map(p => (p === undefined ? null : p)) }),
    signal
  });
  if (!res.ok) {
    let text = "";
    try {
      text = await readRemoteResponseBody(res, signal, () => res.text());
    } catch (err) {
      if (signal.aborted) throw err;
    }
    throw new Error(`Cloudflare D1 ${res.status}: ${text.slice(0, 180)}`);
  }
  let json: any = null;
  try {
    json = await readRemoteResponseBody(res, signal, () => res.json());
  } catch (err) {
    if (signal.aborted) throw err;
  }
  if (json?.success === false) {
    throw new Error(`Cloudflare D1 错误: ${JSON.stringify(json?.errors || json).slice(0, 180)}`);
  }
  const first = json?.result?.[0];
  const rows = Array.isArray(first?.results) ? (first.results as Record<string, any>[]) : [];
  return { rows, changes: Number(first?.meta?.changes ?? 0) || 0 };
}

/**
 * 在外部 SQLite 兼容云库上按序执行多条 SQL。
 * - turso：一次 /v2/pipeline 里挂多个 execute request（20 根评论只占 1 个 Workers 子请求）
 * - cloudflare_d1：REST /query 一次只接受一条语句，只能逐条串行
 */
export async function executeRemoteSqlBatch(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  opts: RemoteSqlOptions = {}
): Promise<RemoteSqlResult[]> {
  if (!statements.length) return [];
  const endpointErr = validateExternalTargetEndpoint(target, opts);
  if (endpointErr) throw new Error(`外部库连接地址不安全，已拦截：${endpointErr}`);
  const allowLocalLoopback = resolveEffectiveAllowLocalLoopback(opts);

  // 外部已取消：立刻中止，绝不再发起网络请求
  if (opts.signal?.aborted) throw remoteAbortError(opts.signal.reason);

  // 整批共享同一个超时预算：cloudflare_d1 需要逐条串行，不能被放大成 N × timeout
  const timeoutMs =
    typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_REMOTE_SQL_TIMEOUT_MS;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error(`外部库 SQL 超时（${timeoutMs}ms，${target.name || target.id}）`));
  }, timeoutMs);

  try {
    if (target.provider === "turso") {
      return await executeTursoBatch(target, statements, controller.signal, allowLocalLoopback);
    }
    if (target.provider === "cloudflare_d1") {
      const results: RemoteSqlResult[] = [];
      for (const statement of statements) {
        if (controller.signal.aborted) throw remoteAbortError(controller.signal.reason);
        results.push(
          await executeD1Statement(
            target,
            statement.sql,
            statement.params ?? [],
            controller.signal,
            allowLocalLoopback
          )
        );
      }
      return results;
    }
    throw new Error(`外部存储类型 ${target.provider} 不支持远程 SQL`);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * 在外部 SQLite 兼容云库上执行一条 SQL。
 * 任何 HTTP/协议错误都抛出，调用方决定降级（回写主库或跳过）。
 */
export async function executeRemoteSql(
  target: ExternalStorageTarget,
  sql: string,
  params: unknown[] = [],
  opts: RemoteSqlOptions = {}
): Promise<RemoteSqlResult> {
  const results = await executeRemoteSqlBatch(target, [{ sql, params }], opts);
  return results[0] ?? { rows: [], changes: 0 };
}

// 每个 target（isolate 生命周期内）只建一次表：CREATE TABLE IF NOT EXISTS 也是网络往返
const initializedSchemaTargets = new Set<string>();

/** 远程库表结构（与主 D1 comments / comment_threads 同构，另加楼中楼 JSON 与正文 HTML 大对象表） */
const REMOTE_SCHEMA_STATEMENTS: string[] = [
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
    deleted_at TEXT,
    child_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_content ON comments(content_pk);`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_parent ON comments(parent_comment_id);`,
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
  `CREATE INDEX IF NOT EXISTS idx_ext_comment_threads_content ON comment_threads(content_pk);`,
  // 楼中楼整份 JSON 存外部 SQL 库：主 R2 的 childcomments/* 也就不必再写
  `CREATE TABLE IF NOT EXISTS child_comment_blobs (
    root_id TEXT PRIMARY KEY,
    content_pk TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ext_child_comment_blobs_content ON child_comment_blobs(content_pk);`,
  // 正文大体积 HTML 存外部库：主 R2 的 html/* 也就不必再写（旧表保留只读兼容）
  `CREATE TABLE IF NOT EXISTS content_blobs (
    pk TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    content_html TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // 按 (pk, content_hash) 版本化存储正文 HTML：避免新版本先写外部库后 D1 upsert 失败覆写旧版本
  `CREATE TABLE IF NOT EXISTS content_blob_versions (
    pk TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    content_html TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (pk, content_hash)
  )`
];

const missingVersionedContentTableTargets = new Set<string>();
let remoteSchemaCacheGeneration = 0;

function remoteSchemaCacheKey(target: ExternalStorageTarget): string {
  return `${target.id}|${target.provider}|${target.endpointUrl}|${target.databaseId ?? ""}`;
}

function isNoSuchTableError(err: unknown): boolean {
  return /no such table/i.test(err instanceof Error ? err.message : String(err ?? ""));
}

function markVersionedContentTableMissing(schemaKey: string, capturedGeneration: number): void {
  if (capturedGeneration === remoteSchemaCacheGeneration && !initializedSchemaTargets.has(schemaKey)) {
    missingVersionedContentTableTargets.add(schemaKey);
  }
}

/**
 * 远程库建表（幂等）。每个 target 在一个 isolate 生命周期内只跑一次。
 * 建表失败会抛出且不记入缓存：下一批数据会自动重试，绝不会在没表时静默丢数据。
 */
export async function ensureRemoteCommentSchema(
  target: ExternalStorageTarget,
  policy?: ExternalTargetUrlPolicy
): Promise<void> {
  if (target.provider !== "turso" && target.provider !== "cloudflare_d1") return;
  const endpointErr = validateExternalTargetEndpoint(target, policy);
  if (endpointErr) throw new Error(`外部库连接地址不安全，已拦截：${endpointErr}`);
  const key = remoteSchemaCacheKey(target);
  if (initializedSchemaTargets.has(key)) return;
  // Turso 一次 pipeline 完成全部建表（1 个子请求）；D1 REST 内部会按条串行
  await executeRemoteSqlBatch(
    target,
    REMOTE_SCHEMA_STATEMENTS.map(sql => ({ sql })),
    policy
  );
  initializedSchemaTargets.add(key);
  missingVersionedContentTableTargets.delete(key);
  remoteSchemaCacheGeneration += 1;
}

/** 测试/配置切换用：清空「已建表」缓存 */
export function resetRemoteSchemaCache(): void {
  initializedSchemaTargets.clear();
  missingVersionedContentTableTargets.clear();
  remoteSchemaCacheGeneration += 1;
}

// 主 D1 评论行数：overflow 水位判断用。每条 /ingest 都 COUNT(*) 太贵，缓存 5 分钟。
// 缓存必须与「外部目标配置版本」绑定：其他 isolate 在 60 秒后可能读到新配置
// （切换 storageRole / 调整 overflowThresholdRows），此时旧行数判断已不再可信，
// 必须立即按新版本重查；配置完全没变时继续复用 5 分钟缓存，避免无意义 COUNT(*)。
const MAIN_COMMENT_COUNT_TTL_MS = 5 * 60_000;
let cachedMainCommentCount: { at: number; count: number; configVersion: string } | null = null;

export function invalidateMainCommentCountCache(): void {
  cachedMainCommentCount = null;
}

async function getMainCommentRowCount(configVersion = ""): Promise<number> {
  if (
    cachedMainCommentCount &&
    cachedMainCommentCount.configVersion === configVersion &&
    Date.now() - cachedMainCommentCount.at < MAIN_COMMENT_COUNT_TTL_MS
  ) {
    return cachedMainCommentCount.count;
  }
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM comments`).get<{ n: number }>();
    const count = Number(row?.n ?? 0) || 0;
    cachedMainCommentCount = { at: Date.now(), count, configVersion };
    return count;
  } catch {
    // 读不到就按「未达水位」处理：宁可继续写主库，也不能误判后把数据写进没配置好的外部库
    return 0;
  }
}

/** 该 provider 是否能真正承接同步分流（决定 /ingest 是否还要异步镜像转发） */
export function supportsSyncOffload(target: ExternalStorageTarget, scope: ExternalSyncScope): boolean {
  const sqlite = target.provider === "turso" || target.provider === "cloudflare_d1";
  if (scope === "contents") return sqlite || target.provider === "s3_r2";
  return scope === "comments" ? sqlite : false;
}

/**
 * 选出当前生效的「分流扩容」目标（写路径用）。
 * - offload  ：直接命中
 * - overflow ：主 D1 comments 行数达到阈值后才命中
 * - mirror   ：不参与分流（只做异步双写灾备）
 * 多个目标同时命中时取配置顺序里的第一个，避免同一份数据被拆到两个库。
 */
export async function resolveActiveOffloadTarget(
  bucket: any,
  scope: ExternalSyncScope,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget | null> {
  // 一次性拿到目标列表与配置版本：overflow 行数缓存必须与该版本严格对应，
  // 否则其他 isolate 更新配置后，本 isolate 会在行数缓存 5 分钟 TTL 内用旧行数
  // 选错实际写入目标（hasIncompleteLiveRoot 随之误判权威库）。
  const { targets, configVersion } = await readExternalTargetsWithVersion(bucket).catch(() => ({
    targets: [] as ExternalStorageTarget[],
    configVersion: ""
  }));
  for (const target of targets) {
    if (!target.enabled) continue;
    if (!Array.isArray(target.syncScopes) || !target.syncScopes.includes(scope)) continue;
    if (!supportsSyncOffload(target, scope)) continue;
    const endpointErr = validateExternalTargetEndpoint(target, policy);
    if (endpointErr) {
      console.warn(`[external-offload] skip unsafe target ${target.name || target.id}: ${endpointErr}`);
      continue;
    }
    const role = target.storageRole || DEFAULT_STORAGE_ROLE;
    if (role === "offload") return target;
    if (role === "mirror") continue;
    const threshold = normalizeOverflowThreshold(target.overflowThresholdRows);
    if ((await getMainCommentRowCount(configVersion)) >= threshold) return target;
  }
  return null;
}

/**
 * 可透明回读评论的外部库列表（读路径用）。
 * offload 与 overflow 都可能持有评论数据，读接口必须按顺序逐个回源查找。
 */
function filterReadableCommentOffloadTargets(
  targets: ExternalStorageTarget[],
  policy?: ExternalTargetUrlPolicy
): ExternalStorageTarget[] {
  return targets.filter(t =>
    t.enabled &&
    Array.isArray(t.syncScopes) &&
    t.syncScopes.includes("comments") &&
    (t.provider === "turso" || t.provider === "cloudflare_d1") &&
    (t.storageRole || DEFAULT_STORAGE_ROLE) !== "mirror" &&
    !validateExternalTargetEndpoint(t, policy)
  );
}

/**
 * 与 listReadableCommentOffloadTargets 同源，但把「配置读取整体失败」的真实状态透出来。
 * D1 与 R2 同时读取失败（或未预期异常）时返回 failed: true，调用方据此降级，
 * 而不是把「读不到配置」误当成「没有外部库」。
 * partialFailure 额外透出「只有部分配置源读取失败」：此时仍能拿到另一边的目标列表，
 * 但列表可能残缺，调用方应按降级处理（failed 语义保持不变，既有契约不受影响）。
 */
export async function listReadableCommentOffloadTargetsWithStatus(
  bucket: any,
  policy?: ExternalTargetUrlPolicy
): Promise<{ targets: ExternalStorageTarget[]; failed: boolean; partialFailure: boolean }> {
  try {
    const result = await readExternalTargetsWithVersion(bucket);
    const allReadsFailed = Boolean(result.d1ReadErr) && (!bucket || Boolean(result.r2ReadErr));
    const anyReadFailed = Boolean(result.d1ReadErr) || Boolean(result.r2ReadErr);
    if (allReadsFailed) {
      return { targets: [], failed: true, partialFailure: true };
    }
    return {
      targets: filterReadableCommentOffloadTargets(result.targets, policy),
      failed: false,
      partialFailure: anyReadFailed
    };
  } catch {
    return { targets: [], failed: true, partialFailure: true };
  }
}

export async function listReadableCommentOffloadTargets(
  bucket: any,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget[]> {
  const { targets } = await listReadableCommentOffloadTargetsWithStatus(bucket, policy);
  return targets;
}

/** 可透明回读正文的外部库列表（读路径用） */
export async function listReadableContentOffloadTargets(
  bucket: any,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget[]> {
  const targets = await getExternalTargetsRaw(bucket).catch(() => [] as ExternalStorageTarget[]);
  return targets.filter(t =>
    t.enabled &&
    Array.isArray(t.syncScopes) &&
    t.syncScopes.includes("contents") &&
    (t.provider === "turso" || t.provider === "cloudflare_d1" || t.provider === "s3_r2") &&
    (t.storageRole || DEFAULT_STORAGE_ROLE) !== "mirror" &&
    !validateExternalTargetEndpoint(t, policy)
  );
}

const S3_OFFLOAD_TIMEOUT_MS = 9_000;
const APIFY_LAST_RUN_TIMEOUT_MS = 8_000;

async function withTimeoutAbort<T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** 取消未消费或已部分读取的响应体，防止连接泄露（兼容不含 body 的测试 mock） */
async function cancelResponseBodyQuietly(res: Response | null | undefined): Promise<void> {
  try {
    await res?.body?.cancel?.();
  } catch { /* ignore */ }
}

// S3 兼容对象存储：path-style key，写入与读取必须用同一套编码
function s3OffloadBase(target: ExternalStorageTarget): string | null {
  const bucketName = (target.databaseId || "").trim().replace(/^\/+|\/+$/g, "");
  if (!bucketName) return null;
  return `${target.endpointUrl.replace(/\/+$/, "")}/${encodeURIComponent(bucketName)}`;
}

/** 检测外部扩容库是否已存在同 (pk, hash) 正文，避免未变更内容重同步产生写放大 */
export async function hasOffloadedContentHtml(
  target: ExternalStorageTarget,
  pk: string,
  hash: string,
  policy?: ExternalTargetUrlPolicy
): Promise<boolean> {
  if (validateExternalTargetEndpoint(target, policy)) return false;
  if (target.provider === "s3_r2") {
    const base = s3OffloadBase(target);
    if (!base) return false;
    const objectUrl = `${base}/html/${encodeURIComponent(pk)}/${encodeURIComponent(hash || "latest")}`;
    if (
      validateOutboundUrl(objectUrl, {
        allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy),
        allowHttpPublic: false
      })
    ) {
      return false;
    }
    return withTimeoutAbort(S3_OFFLOAD_TIMEOUT_MS, async signal => {
      const res = await fetch(objectUrl, {
        method: "HEAD",
        redirect: "manual",
        headers: target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {},
        signal
      }).catch(() => null);
      const ok = Boolean(res?.ok);
      await cancelResponseBodyQuietly(res);
      return ok;
    });
  }
  const schemaKey = remoteSchemaCacheKey(target);
  const skippedVersioned = missingVersionedContentTableTargets.has(schemaKey);
  if (!skippedVersioned) {
    const schemaGen = remoteSchemaCacheGeneration;
    try {
      const versioned = await executeRemoteSql(
        target,
        `SELECT 1 AS hit FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`,
        [pk, hash],
        policy
      );
      if (versioned.rows.length > 0) return true;
    } catch (err) {
      if (isNoSuchTableError(err)) {
        markVersionedContentTableMissing(schemaKey, schemaGen);
      }
      // 新表尚未初始化时继续回退检查旧表
    }
  }
  try {
    const legacy = await executeRemoteSql(
      target,
      `SELECT 1 AS hit FROM content_blobs WHERE pk = ? AND content_hash = ? LIMIT 1`,
      [pk, hash],
      policy
    );
    if (legacy.rows.length > 0) return true;
  } catch {
    // 旧表不可用时，若跳过了版本表仍允许下面重探一次
  }
  if (skippedVersioned) {
    // 跨 isolate 自愈：其他 isolate 可能已建表并写入新 hash，旧表未命中时重探一次版本表
    const reProbeGen = remoteSchemaCacheGeneration;
    try {
      const versioned = await executeRemoteSql(
        target,
        `SELECT 1 AS hit FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`,
        [pk, hash],
        policy
      );
      missingVersionedContentTableTargets.delete(schemaKey);
      remoteSchemaCacheGeneration += 1;
      return versioned.rows.length > 0;
    } catch (err) {
      if (isNoSuchTableError(err)) {
        markVersionedContentTableMissing(schemaKey, reProbeGen);
      }
    }
  }
  return false;
}

/** 正文 HTML 写入外部库（SQLite 兼容库的 content_blob_versions 或 S3 兼容对象存储） */
export async function putOffloadedContentHtml(
  target: ExternalStorageTarget,
  pk: string,
  hash: string,
  html: string,
  policy?: ExternalTargetUrlPolicy
): Promise<void> {
  const endpointErr = validateExternalTargetEndpoint(target, policy);
  if (endpointErr) throw new Error(`外部存储地址不安全，已拦截：${endpointErr}`);
  if (target.provider === "s3_r2") {
    const base = s3OffloadBase(target);
    if (!base) throw new Error("S3 兼容存储需要填写 Bucket 名称");
    const objectUrl = `${base}/html/${encodeURIComponent(pk)}/${encodeURIComponent(hash || "latest")}`;
    const urlErr = validateOutboundUrl(objectUrl, {
      allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy),
      allowHttpPublic: false
    });
    if (urlErr) throw new Error(`S3 存储地址不安全，已拦截：${urlErr}`);
    await withTimeoutAbort(S3_OFFLOAD_TIMEOUT_MS, async signal => {
      const res = await fetch(objectUrl, {
        method: "PUT",
        redirect: "manual",
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          ...(target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {})
        },
        body: html,
        signal
      });
      await cancelResponseBodyQuietly(res);
      if (!res.ok) throw new Error(`S3 PUT ${res.status}`);
    });
    return;
  }
  await executeRemoteSql(
    target,
    `INSERT OR REPLACE INTO content_blob_versions (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`,
    [pk, hash, html, new Date().toISOString()],
    policy
  );
  missingVersionedContentTableTargets.delete(remoteSchemaCacheKey(target));
  remoteSchemaCacheGeneration += 1;
}

/** 正文 HTML 从外部库读回；未命中返回 null（调用方继续回落 md/ 或空正文） */
export async function readOffloadedContentHtml(
  target: ExternalStorageTarget,
  pk: string,
  hash?: string,
  policy?: ExternalTargetUrlPolicy
): Promise<string | null> {
  if (validateExternalTargetEndpoint(target, policy)) return null;
  if (target.provider === "s3_r2") {
    const base = s3OffloadBase(target);
    if (!base) return null;
    const candidates = hash
      ? [`${base}/html/${encodeURIComponent(pk)}/${encodeURIComponent(hash)}`, `${base}/html/${encodeURIComponent(pk)}`]
      : [`${base}/html/${encodeURIComponent(pk)}`];
    for (const objectUrl of candidates) {
      if (
        validateOutboundUrl(objectUrl, {
          allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy),
          allowHttpPublic: false
        })
      ) {
        continue;
      }
      const text = await withTimeoutAbort(S3_OFFLOAD_TIMEOUT_MS, async signal => {
        const res = await fetch(objectUrl, {
          redirect: "manual",
          headers: target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {},
          signal
        }).catch(() => null);
        if (!res) return "";
        if (!res.ok) {
          await cancelResponseBodyQuietly(res);
          return "";
        }
        return await readRemoteResponseBody(res, signal, () => res.text()).catch(() => "");
      });
      if (text) return text;
    }
    return null;
  }
  const schemaKey = remoteSchemaCacheKey(target);
  const skippedVersioned = missingVersionedContentTableTargets.has(schemaKey);
  if (hash) {
    if (!skippedVersioned) {
      const schemaGen = remoteSchemaCacheGeneration;
      try {
        const versioned = await executeRemoteSql(
          target,
          `SELECT content_html FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`,
          [pk, hash],
          policy
        );
        const html = versioned.rows[0]?.content_html;
        if (typeof html === "string" && html) return html;
      } catch (err) {
        if (isNoSuchTableError(err)) {
          markVersionedContentTableMissing(schemaKey, schemaGen);
        }
        // 旧库无 content_blob_versions 时安全回退旧表
      }
    }
    try {
      const legacy = await executeRemoteSql(
        target,
        `SELECT content_html FROM content_blobs WHERE pk = ? AND (content_hash = ? OR content_hash IS NULL OR content_hash = '') LIMIT 1`,
        [pk, hash],
        policy
      );
      const html = legacy.rows[0]?.content_html;
      if (typeof html === "string" && html) return html;
    } catch {
      // 旧表不可用时，若跳过了版本表仍允许下面重探一次
    }
    if (skippedVersioned) {
      const reProbeGen = remoteSchemaCacheGeneration;
      try {
        const versioned = await executeRemoteSql(
          target,
          `SELECT content_html FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`,
          [pk, hash],
          policy
        );
        missingVersionedContentTableTargets.delete(schemaKey);
        remoteSchemaCacheGeneration += 1;
        const html = versioned.rows[0]?.content_html;
        return typeof html === "string" && html ? html : null;
      } catch (err) {
        if (isNoSuchTableError(err)) {
          markVersionedContentTableMissing(schemaKey, reProbeGen);
        }
      }
    }
    return null;
  }
  if (!skippedVersioned) {
    const schemaGen = remoteSchemaCacheGeneration;
    try {
      const versioned = await executeRemoteSql(
        target,
        `SELECT content_html FROM content_blob_versions WHERE pk = ? ORDER BY updated_at DESC LIMIT 1`,
        [pk],
        policy
      );
      const html = versioned.rows[0]?.content_html;
      if (typeof html === "string" && html) return html;
    } catch (err) {
      if (isNoSuchTableError(err)) {
        markVersionedContentTableMissing(schemaKey, schemaGen);
      }
      // 旧库无 content_blob_versions 时安全回退旧表
    }
  }
  try {
    const legacy = await executeRemoteSql(
      target,
      `SELECT content_html FROM content_blobs WHERE pk = ? LIMIT 1`,
      [pk],
      policy
    );
    const html = legacy.rows[0]?.content_html;
    if (typeof html === "string" && html) return html;
  } catch {
    // 旧表不可用时，若跳过了版本表仍允许下面重探一次
  }
  if (skippedVersioned) {
    const reProbeGen = remoteSchemaCacheGeneration;
    try {
      const versioned = await executeRemoteSql(
        target,
        `SELECT content_html FROM content_blob_versions WHERE pk = ? ORDER BY updated_at DESC LIMIT 1`,
        [pk],
        policy
      );
      missingVersionedContentTableTargets.delete(schemaKey);
      remoteSchemaCacheGeneration += 1;
      const html = versioned.rows[0]?.content_html;
      return typeof html === "string" && html ? html : null;
    } catch (err) {
      if (isNoSuchTableError(err)) {
        markVersionedContentTableMissing(schemaKey, reProbeGen);
      }
    }
  }
  return null;
}

export type CommentSyncMode = "full" | "hot" | "none";

/**
 * 正文图片备份质量：
 * - original   ：原图字节，最大备份完整度（默认）
 * - high       ：抓知乎图床 _1440w 官方尺寸版本，视觉接近无损
 * - compressed ：抓知乎图床 _720w 官方尺寸版本，体积明显更省
 * 注意这是「取图床的官方压缩版本」，不是 Worker 内重新编码：
 * Workers / miniflare 没有 Canvas 或原生图像 API，纯 JS 编解码会打爆 CPU 与内存。
 */
export type ImageQuality = "original" | "high" | "compressed";

export const DEFAULT_IMAGE_QUALITY: ImageQuality = "original";
const VALID_IMAGE_QUALITIES = new Set<ImageQuality>(["original", "high", "compressed"]);

/** 归一化图片质量设置：非法/缺省值一律回退原图，避免脏配置让入库图片处理异常 */
export function normalizeImageQuality(
  value: unknown,
  fallback: ImageQuality = DEFAULT_IMAGE_QUALITY
): ImageQuality {
  return VALID_IMAGE_QUALITIES.has(value as ImageQuality) ? (value as ImageQuality) : fallback;
}

export type SyncConfig = {
  commentsMyAnswers: CommentSyncMode;
  commentsCollections: CommentSyncMode;
  commentsUpvotes: CommentSyncMode;
  commentsFollowing: CommentSyncMode;
  followingSensitivity: "strict" | "standard" | "relaxed";
  preferredAiModel: string;
  /** 正文图片备份质量，默认 original（原图） */
  imageQuality: ImageQuality;
  /** Workers AI 额度耗尽/不可用时的替补引擎 Base URL（OpenAI 兼容），空串=未配置 */
  fallbackAiBaseUrl?: string;
  /** 替补引擎模型名，默认 deepseek-v4.1-flash */
  fallbackAiModel?: string;
  /** 只读标记：替补引擎 Key 是否已保存（明文 Key 永不回传前端） */
  hasFallbackAiKey?: boolean;
  updatedAt?: string | null;
};

/** 写入用 patch：fallbackAiApiKey 只写不读（保存后只回 hasFallbackAiKey） */
export type SyncConfigPatch = Partial<SyncConfig> & {
  /** 非空=保存；"__CLEAR__"=清空；留空=保留原值 */
  fallbackAiApiKey?: string;
};

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  commentsMyAnswers: "full",
  // 收藏内容按用户要求默认全量抓评论；赞同基数太大（2.9 万条），默认只抓热门前 20 条 + 楼中楼
  commentsCollections: "full",
  commentsUpvotes: "hot",
  commentsFollowing: "hot",
  followingSensitivity: "standard",
  preferredAiModel: "@cf/qwen/qwen3-30b-a3b-fp8",
  imageQuality: DEFAULT_IMAGE_QUALITY,
  fallbackAiBaseUrl: "",
  fallbackAiModel: DEFAULT_FALLBACK_AI_MODEL,
  hasFallbackAiKey: false,
  updatedAt: null
};

const VALID_COMMENT_MODES = new Set<CommentSyncMode>(["full", "hot", "none"]);
const VALID_SENSITIVITY = new Set(["strict", "standard", "relaxed"]);
const VALID_AI_MODELS = new Set([
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "@cf/zai-org/glm-5.3-flash",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
]);

/** 替补引擎 Base URL 归一：只接受 http/https，去掉尾斜杠；非法值回退原值 */
function normalizeFallbackBaseUrl(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const raw = value.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return fallback;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

/** 替补引擎模型名归一：trim + 截断，空则默认 deepseek-v4.1-flash */
function normalizeFallbackModel(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback || DEFAULT_FALLBACK_AI_MODEL;
  return raw.slice(0, 120);
}

/** 读取替补引擎 Key（仅服务端内部使用，任何 GET 接口都不得回传明文） */
async function readFallbackAiApiKey(): Promise<string> {
  try {
    const row = await db.prepare(
      `SELECT value FROM app_settings WHERE key = ?`
    ).get<{ value: string }>(FALLBACK_AI_KEY_KEY);
    return typeof row?.value === "string" ? row.value.trim() : "";
  } catch {
    return "";
  }
}

export async function getSyncConfig(bucket: any): Promise<SyncConfig> {
  let r2Cfg: Partial<SyncConfig> | null = null;
  if (bucket) {
    try {
      const obj = await bucket.get(R2_SYNC_CONFIG_KEY);
      if (obj) r2Cfg = JSON.parse(await obj.text());
    } catch { /* ignore */ }
  }
  let d1Cfg: Partial<SyncConfig> | null = null;
  try {
    const row = await db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get<{ value: string }>(SYNC_CONFIG_KEY);
    if (row?.value) d1Cfg = JSON.parse(row.value);
  } catch { /* ignore */ }

  const r2Ts = r2Cfg?.updatedAt ? Date.parse(String(r2Cfg.updatedAt)) : NaN;
  const d1Ts = d1Cfg?.updatedAt ? Date.parse(String(d1Cfg.updatedAt)) : NaN;
  const preferD1 =
    d1Cfg &&
    (!r2Cfg ||
      (Number.isFinite(d1Ts) && (!Number.isFinite(r2Ts) || d1Ts >= r2Ts)));
  const merged = preferD1
    ? { ...DEFAULT_SYNC_CONFIG, ...(r2Cfg || {}), ...(d1Cfg || {}) }
    : { ...DEFAULT_SYNC_CONFIG, ...(d1Cfg || {}), ...(r2Cfg || {}) };
  return {
    commentsMyAnswers: VALID_COMMENT_MODES.has(merged.commentsMyAnswers as CommentSyncMode) ? (merged.commentsMyAnswers as CommentSyncMode) : "full",
    commentsCollections: VALID_COMMENT_MODES.has(merged.commentsCollections as CommentSyncMode) ? (merged.commentsCollections as CommentSyncMode) : "full",
    commentsUpvotes: VALID_COMMENT_MODES.has(merged.commentsUpvotes as CommentSyncMode) ? (merged.commentsUpvotes as CommentSyncMode) : "hot",
    commentsFollowing: VALID_COMMENT_MODES.has(merged.commentsFollowing as CommentSyncMode) ? (merged.commentsFollowing as CommentSyncMode) : "hot",
    followingSensitivity: VALID_SENSITIVITY.has(merged.followingSensitivity) ? merged.followingSensitivity : "standard",
    preferredAiModel: VALID_AI_MODELS.has(merged.preferredAiModel) ? merged.preferredAiModel : "@cf/qwen/qwen3-30b-a3b-fp8",
    imageQuality: normalizeImageQuality(merged.imageQuality),
    fallbackAiBaseUrl: normalizeFallbackBaseUrl(merged.fallbackAiBaseUrl, ""),
    fallbackAiModel: normalizeFallbackModel(merged.fallbackAiModel, DEFAULT_FALLBACK_AI_MODEL),
    // 只暴露布尔标记：明文 Key 只存在 app_settings.fallback_ai_api_key 与 env secret 中
    hasFallbackAiKey: (await readFallbackAiApiKey()) !== "",
    updatedAt: merged.updatedAt || null
  };
}

/**
 * 替补 AI 引擎（OpenAI 兼容）的运行时配置。
 * 优先级：网页保存的 D1/R2 配置 > 环境变量 > 默认值（本机 127.0.0.1:8788 反代）。
 * 注意：baseUrl 是否允许直连由 services/recommend.ts 的 resolveFallbackEndpoint 再做 SSRF 校验。
 */
export type FallbackAiConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** db=网页设置，env=环境变量，none=都没配（仍使用本地默认地址，仅本地可用） */
  source: "db" | "env" | "none";
};

export async function getFallbackAiConfig(env: Bindings): Promise<FallbackAiConfig> {
  let cfg: SyncConfig | null = null;
  try {
    cfg = await getSyncConfig(env.BUCKET);
  } catch {
    cfg = null;
  }
  const dbKey = await readFallbackAiApiKey();
  const envBase = String(env.FALLBACK_AI_BASE_URL || "").trim();
  const envKey = String(env.FALLBACK_AI_API_KEY || "").trim();
  const envModel = String(env.FALLBACK_AI_MODEL || "").trim();
  const dbBase = String(cfg?.fallbackAiBaseUrl || "").trim();
  const baseUrl = (dbBase || envBase || DEFAULT_FALLBACK_AI_BASE_URL).replace(/\/+$/, "");
  const apiKey = dbKey || envKey;
  const dbModel =
    cfg?.fallbackAiModel && cfg.fallbackAiModel !== DEFAULT_FALLBACK_AI_MODEL
      ? cfg.fallbackAiModel
      : "";
  const model = normalizeFallbackModel(dbModel, envModel || DEFAULT_FALLBACK_AI_MODEL);
  return {
    baseUrl,
    apiKey,
    model,
    source: dbBase || dbKey ? "db" : envBase || envKey ? "env" : "none"
  };
}

export async function saveSyncConfig(bucket: any, patch: SyncConfigPatch): Promise<SyncConfig> {
  const current = await getSyncConfig(bucket);
  const now = new Date().toISOString();
  const next: SyncConfig = {
    commentsMyAnswers: VALID_COMMENT_MODES.has(patch.commentsMyAnswers as CommentSyncMode) ? (patch.commentsMyAnswers as CommentSyncMode) : current.commentsMyAnswers,
    commentsCollections: VALID_COMMENT_MODES.has(patch.commentsCollections as CommentSyncMode) ? (patch.commentsCollections as CommentSyncMode) : current.commentsCollections,
    commentsUpvotes: VALID_COMMENT_MODES.has(patch.commentsUpvotes as CommentSyncMode) ? (patch.commentsUpvotes as CommentSyncMode) : current.commentsUpvotes,
    commentsFollowing: VALID_COMMENT_MODES.has(patch.commentsFollowing as CommentSyncMode) ? (patch.commentsFollowing as CommentSyncMode) : current.commentsFollowing,
    followingSensitivity: VALID_SENSITIVITY.has(patch.followingSensitivity as string) ? (patch.followingSensitivity as any) : current.followingSensitivity,
    preferredAiModel: VALID_AI_MODELS.has(patch.preferredAiModel as string) ? (patch.preferredAiModel as string) : current.preferredAiModel,
    imageQuality: normalizeImageQuality(patch.imageQuality, current.imageQuality),
    fallbackAiBaseUrl: normalizeFallbackBaseUrl(patch.fallbackAiBaseUrl, current.fallbackAiBaseUrl || ""),
    fallbackAiModel: normalizeFallbackModel(patch.fallbackAiModel, current.fallbackAiModel || DEFAULT_FALLBACK_AI_MODEL),
    updatedAt: now
  };

  // 替补引擎 Key：非空=保存，__CLEAR__=清空，留空=保留原值（前端只提交「有变化」的密钥）
  const rawKey = typeof patch.fallbackAiApiKey === "string" ? patch.fallbackAiApiKey.trim() : "";
  if (rawKey === "__CLEAR__") {
    try {
      await db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(FALLBACK_AI_KEY_KEY);
    } catch (err) {
      throw new Error(`清除替补 AI 密钥失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (rawKey) {
    try {
      await db.prepare(`
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(FALLBACK_AI_KEY_KEY, rawKey, now);
    } catch (err) {
      throw new Error(`保存替补 AI 密钥失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let r2Ok = false;
  let r2Err: unknown = null;
  if (bucket) {
    try {
      await bucket.put(R2_SYNC_CONFIG_KEY, JSON.stringify(next), {
        httpMetadata: { contentType: "application/json; charset=utf-8" }
      });
      r2Ok = true;
    } catch (err) {
      r2Err = err;
    }
  }
  try {
    await db.prepare(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(SYNC_CONFIG_KEY, JSON.stringify(next), now);
  } catch (err) {
    // D1 每日写入限额满时，仅当 R2 已成功持久化才放行；无 bucket 或 R2 也失败时显式报错
    if (!bucket || !r2Ok) {
      throw err instanceof Error ? err : (r2Err instanceof Error ? r2Err : new Error("Settings storage unavailable"));
    }
  }

  const savedKey = rawKey && rawKey !== "__CLEAR__" ? rawKey : await readFallbackAiApiKey();
  return { ...next, hasFallbackAiKey: Boolean(savedKey) };
}

function isValidCookieString(s: string): boolean {
  // 至少要带登录态 z_c0，否则存进去也是无效的
  return /(?:^|;\s*)z_c0=[^;]+/.test(s);
}

export function isOriginAllowed(c: any, requireHeader = false): boolean {
  const origin = c.req.header("origin");
  if (!origin) return !requireHeader;
  const allowed = String(c.env.ALLOWED_ORIGIN || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) {
    return true;
  }
  for (const item of allowed) {
    if (item.startsWith("https://") && item.endsWith(".pages.dev")) {
      const host = item.slice("https://".length);
      if (origin.startsWith("https://") && origin.endsWith(`.${host}`)) return true;
    }
  }
  // 仅当未配置 ALLOWED_ORIGIN 或本身是本地开发请求时，才放行 localhost / 127.0.0.1 Origin
  if ((allowed.length === 0 || isLocalDevRequest(c)) && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return true;
  }
  return false;
}

// ---------- 外部存储目标与出站请求 SSRF 防护 ----------

/**
 * 当前请求是否来自本地开发（浏览器/脚本直连 localhost 或 127.0.0.1）。
 * 生产环境（Pages/worker 域名）返回 false，此时内网地址一律拦截；
 * 本地联调 Webhook 或自建 mock Turso / mock OpenAI 时仅放行 127.0.0.1 / localhost。
 */
export function isLocalDevRequest(c: any): boolean {
  try {
    const h = new URL(c.req.url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
  } catch {
    return false;
  }
}

/** 校验外部存储目标 URL，返回错误文案；合法返回 null。 */
export function validateExternalTargetUrl(c: any, rawUrl: string): string | null {
  return validateOutboundUrl(rawUrl, {
    allowLocalLoopback: isLocalDevRequest(c),
    allowHttpPublic: false
  });
}

/**
 * 读取当前生效的凭据页写入口令：
 * 优先读 D1 app_settings 中的在线设置值，回退到环境变量 COOKIE_WRITE_TOKEN，
 * 最后回退到 API_SECRET —— 只要部署配了 API_SECRET，写接口就天然是 fail-closed，
 * 不存在「口令为空、裸奔放行」的窗口。用户在网页输入 API_SECRET 也能直接操作。
 */
export type WriteTokenSource = "db" | "env" | "api_secret" | "none";

/**
 * 逐层探测当前生效的写口令及其来源：
 * db（网页设置的 D1 密码）> env（COOKIE_WRITE_TOKEN）> api_secret（API_SECRET 兜底）> none。
 * 前端需要 tokenSource 区分「用户设过独立密码」和「只是拿 API_SECRET 兜底」。
 */
export async function getActiveWriteTokenInfo(
  c: any
): Promise<{ token: string; source: WriteTokenSource }> {
  try {
    const row = await db.prepare(
      `SELECT value FROM app_settings WHERE key = ?`
    ).get<{ value: string }>(WRITE_TOKEN_KEY);
    if (row?.value && row.value.trim()) {
      return { token: row.value.trim(), source: "db" };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 仅兼容尚未跑迁移建表的冷启动状态；真实 D1 故障一律 fail-closed，绝不复活可能已被替换的 env 旧口令
    if (!/no such table/i.test(msg)) {
      throw new Error("Auth storage unavailable");
    }
  }
  const envToken = String(c.env.COOKIE_WRITE_TOKEN || "").trim();
  if (envToken) return { token: envToken, source: "env" };
  const apiSecret = String(c.env.API_SECRET || "").trim();
  if (apiSecret) return { token: apiSecret, source: "api_secret" };
  return { token: "", source: "none" };
}

export async function getActiveWriteToken(c: any): Promise<string> {
  return (await getActiveWriteTokenInfo(c)).token;
}

/**
 * 写入鉴权（fail-closed）：
 * - 必须携带 `Authorization: Bearer <token>`，不存在「仅 Origin 免密」分支；
 * - 带了 Origin 就必须命中白名单（CLI 无 Origin 时凭口令即可）；
 * - 依次接受 API_SECRET / 写入口令（D1 在线设置 > COOKIE_WRITE_TOKEN > API_SECRET）；
 * - 连 API_SECRET 都没配的空环境或 D1 不可用且无 env 兜底时直接拒绝，绝不默认放行。
 */
export async function authorizeWrite(c: any): Promise<{ ok: boolean; storageError?: boolean }> {
  const apiSecret = c.env.API_SECRET;
  const auth = c.req.header("authorization") || "";

  if (!auth.startsWith("Bearer ")) return { ok: false };

  // 带了 Origin 才校验白名单；无 Origin 的脚本/CLI 仍可用 Bearer 调用
  if (c.req.header("origin") && !isOriginAllowed(c, true)) return { ok: false };

  if (apiSecret && auth === `Bearer ${apiSecret}`) return { ok: true };

  let writeToken = "";
  try {
    writeToken = await getActiveWriteToken(c);
  } catch {
    // 首次授权读取就失败了：调用方必须能区分「存储故障（503）」与「口令不对（401）」。
    // 不能再靠第二次读取去推断，否则第二次恰好成功就会把存储故障误报成 401。
    return { ok: false, storageError: true };
  }
  if (!writeToken) return { ok: false };

  return { ok: auth === `Bearer ${writeToken}` };
}

export const NO_WRITE_TOKEN_HINT =
  "尚未配置操作密码或 API_SECRET，请先在设置页初始化操作密码";

/**
 * 写鉴权失败的统一响应：纯本地空环境（D1 / COOKIE_WRITE_TOKEN / API_SECRET 都没配）时
 * 给出「先去设置页初始化操作密码」的可操作提示，而不是含糊的「密码错误」。
 *
 * 传入 authRes 时优先按首次授权读取的失败原因判定：storageError 直接 503，
 * 不再靠第二次读取推断（首次失败、二次成功时旧实现会把存储故障误报成 401）。
 */
async function denyWrite(
  c: any,
  fallback: string,
  authRes?: { ok: boolean; storageError?: boolean }
) {
  if (authRes?.storageError) {
    return c.json({ error: "Auth storage unavailable" }, 503);
  }
  try {
    const token = await getActiveWriteToken(c);
    return c.json({ error: token ? fallback : NO_WRITE_TOKEN_HINT, needToken: true }, 401);
  } catch {
    return c.json({ error: "Auth storage unavailable" }, 503);
  }
}

/**
 * 保存 cookie。
 */
authRoutes.post("/zhihu-cookie", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "密码错误或未填写操作密码", authRes);
  }

  const body = await c.req.json().catch(() => null) as { cookieString?: unknown } | null;
  const cookieString = typeof body?.cookieString === "string" ? body.cookieString.trim() : "";

  if (!cookieString) {
    return c.json({ error: "cookieString is required" }, 400);
  }
  if (!isValidCookieString(cookieString)) {
    return c.json({ error: "cookie 里没有 z_c0，可能复制不完整或还没登录" }, 400);
  }
  if (cookieString.length > 20000) {
    return c.json({ error: "cookieString too long" }, 400);
  }

  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(COOKIE_KEY, cookieString, now);

  return c.json({
    ok: true,
    updatedAt: now,
    cookieCount: cookieString.split(";").filter(s => s.trim()).length
  });
});

/**
 * 在线设置或修改凭据页操作密码（口令）。
 * - 当前已有口令（D1 / COOKIE_WRITE_TOKEN / API_SECRET 任一）时，必须先校验 currentToken 正确才允许修改；
 * - 环境变量 COOKIE_WRITE_TOKEN 与 API_SECRET 均可作为应急恢复主钥，永远不锁死；
 * - 极端空环境（三者都没配）首次设置时仍需来自白名单网页，防止外部脚本抢设管理员密码。
 */
authRoutes.post("/write-token", async c => {
  if (!isOriginAllowed(c)) {
    return c.json({ error: "Forbidden origin" }, 403);
  }

  const body = await c.req.json().catch(() => null) as {
    currentToken?: unknown;
    newToken?: unknown;
  } | null;

  const currentInput = typeof body?.currentToken === "string" ? body.currentToken.trim() : "";
  const newToken = typeof body?.newToken === "string" ? body.newToken.trim() : "";

  if (newToken.length < 8 || newToken.length > 128) {
    return c.json({ error: "新密码长度需在 8 到 128 个字符之间" }, 400);
  }

  let activeToken = "";
  try {
    activeToken = await getActiveWriteToken(c);
  } catch {
    return c.json({ error: "Auth storage unavailable" }, 503);
  }
  const auth = c.req.header("authorization") || "";
  const hasApiSecret = Boolean(c.env.API_SECRET && auth === `Bearer ${c.env.API_SECRET}`);
  // 环境变量口令作为应急恢复主钥：D1 里的口令被写坏/忘记时可从 env 恢复
  const envToken = String(c.env.COOKIE_WRITE_TOKEN || "").trim();
  const apiSecretEnv = String(c.env.API_SECRET || "").trim();

  if (!activeToken) {
    // 纵深防线：私有读模式下禁止匿名初始化，必须先通过环境变量配置引导密钥后再改密
    if (c.env.READ_AUTH_REQUIRED === "true") {
      return c.json(
        { error: "私有读模式下禁止匿名初始化密码，请先配置环境变量 API_SECRET 或 COOKIE_WRITE_TOKEN 后再修改密码" },
        403
      );
    }
    // 纯本地 / 空环境首次初始化：三者都没配，此时不存在任何可校验的旧口令，
    // 只信任白名单网页（浏览器必带 Origin）直接设置初始操作密码，
    // 防止外部无头脚本抢设管理员密码。
    if (!isOriginAllowed(c, true)) {
      return c.json({ error: "Forbidden origin" }, 403);
    }
  } else if (
    !hasApiSecret &&
    currentInput !== activeToken &&
    !(envToken && currentInput === envToken) &&
    !(apiSecretEnv && currentInput === apiSecretEnv)
  ) {
    return c.json({ error: "当前密码不正确，无法修改" }, 401);
  }

  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(WRITE_TOKEN_KEY, newToken, now);

  return c.json({ ok: true, writeTokenRequired: true, updatedAt: now });
});

/**
 * 查 Apify 最后一次 run 的状态，带 60 秒 D1 缓存。
 */
async function getLastApifyRun(c: any) {
  const token = c.env.APIFY_TOKEN;
  const actorId = c.env.APIFY_ACTOR_ID;
  if (!token || !actorId) return null;

  const CACHE_KEY = "apify_last_run";
  const CACHE_MS = 60_000;
  const NEG_CACHE_MS = 30_000;

  try {
    const row = await db.prepare(
      `SELECT value, updated_at FROM app_settings WHERE key = ?`
    ).get(CACHE_KEY) as any;
    if (row?.value && row?.updated_at) {
      const age = Date.now() - Date.parse(row.updated_at);
      if (Number.isFinite(age) && age >= 0) {
        const cached = JSON.parse(row.value);
        if (cached && cached.__negCache === true) {
          if (age < NEG_CACHE_MS) return null;
        } else if (age < CACHE_MS) {
          return cached;
        }
      }
    }
  } catch {
    // 表还没建，忽略缓存
  }

  let data: any = null;
  try {
    // token 放 Authorization 头：URL query 会出现在 Apify 的错误回显里，进而被写进 sync_runs.message
    await withTimeoutAbort(APIFY_LAST_RUN_TIMEOUT_MS, async signal => {
      const res = await fetch(`https://api.apify.com/v2/acts/${actorId}/runs/last`, {
        headers: { authorization: `Bearer ${token}` },
        signal
      });
      if (res.ok) {
        const j = await readRemoteResponseBody(res, signal, () => res.json()) as any;
        data = {
          status: j.data?.status ?? null,
          startedAt: j.data?.startedAt ?? null,
          finishedAt: j.data?.finishedAt ?? null,
          message: j.data?.statusMessage ?? null
        };
      } else {
        await cancelResponseBodyQuietly(res);
      }
    });
  } catch (e) {
    console.error("query apify last run failed", e);
  }

  try {
    const cachePayload = data ? JSON.stringify(data) : JSON.stringify({ __negCache: true });
    await db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(CACHE_KEY, cachePayload, new Date().toISOString());
  } catch {
    // 缓存写失败不影响主流程
  }

  return data;
}

/**
 * 登录状态。永远不返回 cookie 明文与密码明文。
 */
authRoutes.get("/zhihu-status", async c => {
  let row: { value: string; updated_at: string } | null = null;
  try {
    row = await db.prepare(
      `SELECT value, updated_at FROM app_settings WHERE key = ?`
    ).get(COOKIE_KEY) as any;
  } catch (e) {
    console.error("read app_settings failed (migration applied?):", e);
  }

  const envCookie = (c.env.ZHIHU_COOKIE_STRING || "").trim() || normalizeFallbackZc0Cookie(c.env.ZHIHU_COOKIE_Z_C0);
  const value = row?.value || envCookie;
  const source = row?.value ? "db" : (envCookie ? "env" : "none");

  const updatedAt = row?.updated_at ?? null;
  let ageHours: number | null = null;
  if (updatedAt) {
    const t = Date.parse(updatedAt);
    if (!Number.isNaN(t)) ageHours = Math.round((Date.now() - t) / 3600_000);
  }

  let activeTokenInfo: { token: string; source: WriteTokenSource };
  try {
    activeTokenInfo = await getActiveWriteTokenInfo(c);
  } catch (e) {
    console.error("read write token failed (migration applied?):", e);
    return c.json({ error: "Auth storage unavailable" }, 503);
  }

  if (c.env.READ_AUTH_REQUIRED === "true") {
    const authHeader = c.req.header("authorization") || "";
    const hasValidBearer =
      (Boolean(c.env.API_SECRET) && authHeader === `Bearer ${c.env.API_SECRET}`) ||
      (Boolean(activeTokenInfo.token) && authHeader === `Bearer ${activeTokenInfo.token}`);
    if (!hasValidBearer) {
      return c.json({
        hasCookie: !!value,
        hasZC0: isValidCookieString(value),
        writeTokenRequired: Boolean(activeTokenInfo.token),
        tokenSource: activeTokenInfo.source,
        readAuthRequired: true
      });
    }
  }

  const syncConfig = await getSyncConfig(c.env.BUCKET);
  // 环境变量注入的 Key 同样算「已配置」，但明文永不回传：只暴露 hasFallbackAiKey
  const hasFallbackAiKey =
    Boolean(syncConfig.hasFallbackAiKey) || Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
  let upvotesCursor: string | null = null;
  try {
    const cRow = await db.prepare(`SELECT value FROM app_settings WHERE key = 'upvotes_cursor'`).get<{ value: string }>();
    if (cRow?.value) upvotesCursor = cRow.value;
  } catch { /* ignore */ }

  const externalTargets = await getExternalTargetsRaw(c.env.BUCKET).catch(() => []);
  const externalTargetsCount = externalTargets.filter(t => t.enabled).length;

  return c.json({
    hasCookie: !!value,
    source,
    updatedAt,
    ageHours,
    cookieCount: value ? value.split(";").filter(s => s.trim()).length : 0,
    hasZC0: isValidCookieString(value),
    writeTokenRequired: Boolean(activeTokenInfo.token),
    // 当前生效的写口令来源：db=网页设的独立密码，env=COOKIE_WRITE_TOKEN，
    // api_secret=还没单独设密码、暂用 API_SECRET 兜底，none=纯本地空环境
    tokenSource: activeTokenInfo.source,
    // 读接口是否也要求 Bearer（默认关闭，保持前端直接可用）
    readAuthRequired: c.env.READ_AUTH_REQUIRED === "true",
    lastRun: await getLastApifyRun(c),
    syncConfig: { ...syncConfig, hasFallbackAiKey },
    upvotesCursor,
    externalTargetsCount
  });
});

/**
 * 验证管理员操作密码是否有效（只读校验，不写入也不返回任何密钥）
 */
authRoutes.post("/verify-token", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "操作密码错误，请重新核对", authRes);
  }
  return c.json({ ok: true });
});

/**
 * 读取与更新全局同步与评论抓取策略设置
 */
authRoutes.get("/settings", async c => {
  const syncConfig = await getSyncConfig(c.env.BUCKET);
  const hasFallbackAiKey =
    Boolean(syncConfig.hasFallbackAiKey) || Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
  return c.json({ ok: true, syncConfig: { ...syncConfig, hasFallbackAiKey } });
});

authRoutes.post("/settings", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);
  }
  const body = await c.req.json().catch(() => null) as SyncConfigPatch | null;
  if (!body || typeof body !== "object") {
    return c.json({ error: "invalid body" }, 400);
  }
  if (typeof body.fallbackAiBaseUrl === "string") {
    const trimmedBaseUrl = body.fallbackAiBaseUrl.trim();
    if (trimmedBaseUrl) {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(trimmedBaseUrl);
      } catch {
        parsedUrl = null;
      }
      const host = parsedUrl ? normalizeHostForSsrf(parsedUrl.hostname) : "";
      const isHardBlocked =
        !parsedUrl ||
        (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
        Boolean(parsedUrl.username || parsedUrl.password) ||
        !host ||
        isAlwaysBlockedHost(host);

      const urlError = validateOutboundUrl(trimmedBaseUrl, {
        allowLocalLoopback: isLocalDevRequest(c),
        allowHttpPublic: false
      });
      if (urlError) {
        if (isHardBlocked) {
          return c.json({ error: urlError }, 400);
        }
        // 老配置里可能存有历史回环或 HTTP 地址；若本次请求未修改该字段（例如旧前端全量携带保存其他设置），
        // 则放行无关设置保存（运行时 resolveFallbackEndpoint 仍按当前环境做 SSRF 拦截）
        const currentCfg = await getSyncConfig(c.env.BUCKET);
        const existingBaseUrl = String(currentCfg.fallbackAiBaseUrl || "").trim();
        const normalizedIncoming = normalizeFallbackBaseUrl(trimmedBaseUrl, "");
        const unchangedLegacy =
          existingBaseUrl !== "" &&
          (trimmedBaseUrl === existingBaseUrl ||
            (normalizedIncoming !== "" && normalizedIncoming === existingBaseUrl));
        if (!unchangedLegacy) {
          return c.json({ error: urlError }, 400);
        }
      }
    }
  }
  let saved: SyncConfig;
  try {
    saved = await saveSyncConfig(c.env.BUCKET, body);
  } catch (err) {
    console.error("saveSyncConfig failed:", err);
    return c.json({ error: err instanceof Error ? err.message : "Settings storage unavailable" }, 503);
  }
  const hasFallbackAiKey =
    Boolean(saved.hasFallbackAiKey) || Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
  // 响应永不包含 fallbackAiApiKey 明文，只有 hasFallbackAiKey 标记
  return c.json({ ok: true, syncConfig: { ...saved, hasFallbackAiKey } });
});

/**
 * 清除 D1 里存的 cookie（env 里的不受影响）。
 */
authRoutes.post("/zhihu-cookie/clear", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "密码错误或未填写操作密码", authRes);
  }
  await db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(COOKIE_KEY);
  return c.json({ ok: true });
});

/**
 * 外部存储与多云数据库扩展列表
 */
authRoutes.get("/external-targets", async c => {
  const targets = await getExternalTargetsRaw(c.env.BUCKET);
  return c.json({ targets: targets.map(maskTargetForClient) });
});

/**
 * 新增或编辑外部存储目标
 */
authRoutes.post("/external-targets", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);
  }

  const body = await c.req.json().catch(() => null) as Partial<ExternalStorageTarget> | null;
  if (!body || typeof body !== "object") {
    return c.json({ error: "请求格式错误" }, 400);
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 60) {
    return c.json({ error: "名称必填且长度在 1~60 个字符之间" }, 400);
  }

  const provider = body.provider as ExternalProviderType;
  if (!VALID_PROVIDERS.has(provider)) {
    return c.json({ error: "无效的外部存储类型" }, 400);
  }

  let endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl.trim() : "";
  if (provider === "cloudflare_d1" && !endpointUrl) {
    endpointUrl = "https://api.cloudflare.com";
  }

  if (!endpointUrl || (!endpointUrl.startsWith("http://") && !endpointUrl.startsWith("https://"))) {
    return c.json({ error: "连接地址必须是合法的 http:// 或 https:// URL" }, 400);
  }
  // 保存时也做 SSRF 校验：否则可以先存一个元数据地址，再靠每次 /ingest 转发去打内网
  const urlError = validateExternalTargetUrl(c, endpointUrl);
  if (urlError) {
    return c.json({ error: urlError }, 400);
  }

  const databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() : undefined;
  if (provider === "cloudflare_d1" && !parseCloudflareD1DatabaseId(databaseId)) {
    return c.json({ error: "Cloudflare D1 数据库标识必须为合法的 AccountID/DatabaseID（十六进制或 UUID 格式）" }, 400);
  }
  const rawAuthToken = typeof body.authToken === "string" ? body.authToken.trim() : undefined;
  const enabled = body.enabled !== false;
  const scopes = Array.isArray(body.syncScopes)
    ? (body.syncScopes.filter((s: any): s is ExternalSyncScope => VALID_SYNC_SCOPES.has(s)) as ExternalSyncScope[])
    : (["contents", "comments"] as ExternalSyncScope[]);
  const syncScopes: ExternalSyncScope[] = scopes.length ? scopes : ["contents", "comments"];

  const requestedId = typeof body.id === "string" ? body.id.trim() : "";
  const generatedId = requestedId
    ? ""
    : "ext-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);

  try {
    return await runWithExternalTargetsCas(c.env.BUCKET, async (currentTargets, expectedUpdatedAt, expectedR2Etag, expectedR2UpdatedMs) => {
      const now = new Date().toISOString();

      const targetId = requestedId || generatedId;
      const existingIdx = targetId ? currentTargets.findIndex(t => t.id === targetId) : -1;
      const existingTarget = existingIdx >= 0 ? currentTargets[existingIdx] : undefined;

      // 老前端（未传 storageRole）编辑时保留原值；新建时默认直接分流扩容
      const storageRole = normalizeStorageRole(
        body.storageRole,
        existingTarget?.storageRole ?? DEFAULT_STORAGE_ROLE
      );
      const overflowThresholdRows = normalizeOverflowThreshold(
        body.overflowThresholdRows,
        existingTarget?.overflowThresholdRows ?? DEFAULT_OVERFLOW_THRESHOLD_ROWS
      );

      let savedTarget: ExternalStorageTarget;

      if (existingIdx >= 0) {
        const existing = currentTargets[existingIdx];
        const existingEndpoint = existing.endpointUrl || (existing.provider === "cloudflare_d1" ? "https://api.cloudflare.com" : "");
        let sameOriginAndProvider = existing.provider === provider;
        if (sameOriginAndProvider) {
          try {
            sameOriginAndProvider = new URL(existingEndpoint).origin === new URL(endpointUrl).origin;
          } catch {
            sameOriginAndProvider = false;
          }
        }
        if (!sameOriginAndProvider && !rawAuthToken && existing.authToken) {
          return c.json({ error: "修改存储类型或连接地址 Origin 时禁止沿用旧密钥，请重新填写访问凭据" }, 400);
        }
        // 仅当 provider 与规范化 origin 均未改变且未提供新密钥时保留 existing.authToken，严禁跨地址继承
        const finalToken = rawAuthToken ? rawAuthToken : (sameOriginAndProvider ? existing.authToken : undefined);
        savedTarget = {
          ...existing,
          name,
          provider,
          enabled,
          syncScopes,
          storageRole,
          overflowThresholdRows,
          endpointUrl,
          databaseId,
          authToken: finalToken,
          updatedAt: now
        };
        currentTargets[existingIdx] = savedTarget;
      } else {
        // 带 requestedId 却找不到目标：并发删除后前端仍拿旧 id 提交编辑，绝不能静默新建一条复活的配置
        if (requestedId) {
          return c.json({ error: "目标外部存储源不存在或已被删除，请刷新后重试", conflict: true }, 409);
        }
        if (currentTargets.length >= 10) {
          return c.json({ error: "外部存储目标已达到上限（最多 10 个）" }, 400);
        }
        savedTarget = {
          id: generatedId,
          name,
          provider,
          enabled,
          syncScopes,
          storageRole,
          overflowThresholdRows,
          endpointUrl,
          databaseId,
          authToken: rawAuthToken || undefined,
          createdAt: now,
          updatedAt: now,
          lastTestAt: null,
          lastTestOk: null,
          lastTestMsg: null
        };
        currentTargets.push(savedTarget);
      }

      await saveExternalTargetsRaw(c.env.BUCKET, currentTargets, {
        expectedUpdatedAt,
        expectedR2Etag,
        expectedR2UpdatedMs
      });

      return c.json({
        ok: true,
        target: maskTargetForClient(savedTarget),
        targets: currentTargets.map(maskTargetForClient)
      });
    });
  } catch (err) {
    if (err instanceof ExternalTargetsConflictError) {
      return c.json({ error: err.message, conflict: true }, 409);
    }
    throw err;
  }
});

/**
 * 删除外部存储目标
 */
authRoutes.post("/external-targets/delete", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);
  }

  const body = await c.req.json().catch(() => null) as { id?: string } | null;
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) {
    return c.json({ error: "缺少目标 ID" }, 400);
  }

  try {
    return await runWithExternalTargetsCas(c.env.BUCKET, async (currentTargets, expectedUpdatedAt, expectedR2Etag, expectedR2UpdatedMs) => {
      const remaining = currentTargets.filter(t => t.id !== id);
      await saveExternalTargetsRaw(c.env.BUCKET, remaining, {
        expectedUpdatedAt,
        expectedR2Etag,
        expectedR2UpdatedMs
      });

      return c.json({
        ok: true,
        targets: remaining.map(maskTargetForClient)
      });
    });
  } catch (err) {
    if (err instanceof ExternalTargetsConflictError) {
      return c.json({ error: err.message, conflict: true }, 409);
    }
    throw err;
  }
});

/**
 * 真实连通性探测
 */
authRoutes.post("/external-targets/test", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) {
    return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);
  }

  const body = await c.req.json().catch(() => null) as {
    id?: string;
    provider?: ExternalProviderType;
    endpointUrl?: string;
    databaseId?: string;
    authToken?: string;
  } | null;

  if (!body || typeof body !== "object") {
    return c.json({ error: "请求格式错误" }, 400);
  }

  const currentTargets = await getExternalTargetsRaw(c.env.BUCKET);
  let targetId = typeof body.id === "string" ? body.id.trim() : "";
  const existing = targetId ? currentTargets.find(t => t.id === targetId) : undefined;

  let provider = body.provider || existing?.provider;
  let endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl.trim() : (existing?.endpointUrl || "");
  let databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() : (existing?.databaseId || "");
  const rawAuthToken = typeof body.authToken === "string" ? body.authToken.trim() : "";

  if (provider === "cloudflare_d1" && !endpointUrl) {
    endpointUrl = "https://api.cloudflare.com";
  }

  if (!provider || !VALID_PROVIDERS.has(provider)) {
    return c.json({ ok: false, message: "请选择合法的外部存储类型" }, 400);
  }
  if (!endpointUrl || (!endpointUrl.startsWith("http://") && !endpointUrl.startsWith("https://"))) {
    return c.json({ ok: false, message: "连接地址必须是合法的 http:// 或 https:// URL" }, 400);
  }

  let sameOriginAndProvider = Boolean(existing && existing.provider === provider);
  if (sameOriginAndProvider && existing) {
    const existingEndpoint = existing.endpointUrl || (existing.provider === "cloudflare_d1" ? "https://api.cloudflare.com" : "");
    try {
      sameOriginAndProvider = new URL(existingEndpoint).origin === new URL(endpointUrl).origin;
    } catch {
      sameOriginAndProvider = false;
    }
  }
  if (existing && !sameOriginAndProvider && !rawAuthToken && existing.authToken) {
    return c.json({ ok: false, message: "修改存储类型或连接地址 Origin 时禁止沿用旧密钥，请重新填写访问凭据" }, 400);
  }
  const authToken = rawAuthToken
    ? rawAuthToken
    : (sameOriginAndProvider ? (existing?.authToken || "") : "");

  // SSRF 防护：生产环境拦截内网/回环地址与云元数据地址；本地开发允许 127.0.0.1 联调 mock 服务
  const urlError = validateExternalTargetUrl(c, endpointUrl);
  if (urlError) {
    return c.json({ ok: false, message: urlError }, 400);
  }

  const d1Ids = provider === "cloudflare_d1" ? parseCloudflareD1DatabaseId(databaseId) : null;
  if (provider === "cloudflare_d1" && !d1Ids) {
    return c.json({ ok: false, message: "请按 AccountID/DatabaseID 格式填写合法的数据库标识" }, 400);
  }

  const startTime = Date.now();
  let testOk = false;
  let testMsg = "";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    if (provider === "turso") {
      const pingUrl = `${endpointUrl.replace(/\/+$/, "")}/v2/pipeline`;
      const res = await fetch(pingUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify({
          requests: [
            { type: "execute", stmt: { sql: "SELECT 1" } },
            { type: "close" }
          ]
        }),
        signal: controller.signal
      });
      if (res.ok) {
        let json: any = null;
        try {
          json = await readRemoteResponseBody(res, controller.signal, () => res.json());
        } catch (err) {
          if (controller.signal.aborted) throw err;
        }
        await cancelResponseBodyQuietly(res);
        const sqlErr = Array.isArray(json?.results) ? json.results.find((r: any) => r?.type === "error") : null;
        if (sqlErr) {
          testOk = false;
          testMsg = `Turso SQL 错误: ${JSON.stringify(sqlErr.error ?? sqlErr).slice(0, 120)}`;
        } else {
          testOk = true;
          testMsg = `Turso HTTP 探测成功 (${res.status} OK)`;
        }
      } else {
        let text = "";
        try {
          text = await readRemoteResponseBody(res, controller.signal, () => res.text());
        } catch (err) {
          if (controller.signal.aborted) throw err;
        }
        await cancelResponseBodyQuietly(res);
        testOk = false;
        testMsg = `Turso 响应异常: ${res.status} ${text.slice(0, 100)}`;
      }
    } else if (provider === "cloudflare_d1") {
      const { accId, dbId } = d1Ids!;
      const d1Base = (endpointUrl || "https://api.cloudflare.com")
        .replace(/\/+$/, "")
        .replace(/\/client\/v4$/i, "");
      const d1Url = `${d1Base}/client/v4/accounts/${encodeURIComponent(accId)}/d1/database/${encodeURIComponent(dbId)}/query`;
      const res = await fetch(d1Url, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify({ sql: "SELECT 1" }),
        signal: controller.signal
      });
      if (res.ok) {
        let json: any = null;
        try {
          json = await readRemoteResponseBody(res, controller.signal, () => res.json());
        } catch (err) {
          if (controller.signal.aborted) throw err;
        }
        await cancelResponseBodyQuietly(res);
        if (json?.success !== false) {
          testOk = true;
          testMsg = `Cloudflare D1 探测成功 (${res.status} OK)`;
        } else {
          testOk = false;
          testMsg = `Cloudflare D1 错误: ${JSON.stringify(json?.errors || json).slice(0, 120)}`;
        }
      } else {
        let text = "";
        try {
          text = await readRemoteResponseBody(res, controller.signal, () => res.text());
        } catch (err) {
          if (controller.signal.aborted) throw err;
        }
        await cancelResponseBodyQuietly(res);
        testOk = false;
        testMsg = `Cloudflare API 响应异常: ${res.status} ${text.slice(0, 100)}`;
      }
    } else if (provider === "supabase") {
      const supaUrl = `${endpointUrl.replace(/\/+$/, "")}/rest/v1/`;
      const res = await fetch(supaUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          ...(authToken ? { apikey: authToken, Authorization: `Bearer ${authToken}` } : {})
        },
        signal: controller.signal
      });
      if (res.ok) {
        await cancelResponseBodyQuietly(res);
        testOk = true;
        testMsg = `Supabase REST API 探测成功 (${res.status} OK)`;
      } else {
        let text = "";
        try {
          text = await readRemoteResponseBody(res, controller.signal, () => res.text());
        } catch (err) {
          if (controller.signal.aborted) throw err;
        }
        await cancelResponseBodyQuietly(res);
        testOk = false;
        testMsg = `Supabase 响应异常: ${res.status} ${text.slice(0, 100)}`;
      }
    } else {
      // s3_r2 或 webhook
      const reqHeaders: Record<string, string> = {};
      if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;

      let res = await fetch(endpointUrl, {
        method: "GET",
        redirect: "manual",
        headers: reqHeaders,
        signal: controller.signal
      }).catch(err => {
        if (controller.signal.aborted) throw err;
        return null;
      });

      if (!res) {
        // 重试 HEAD
        res = await fetch(endpointUrl, {
          method: "HEAD",
          redirect: "manual",
          headers: reqHeaders,
          signal: controller.signal
        }).catch(err => {
          if (controller.signal.aborted) throw err;
          return null;
        });
      }

      if (res && res.ok) {
        testOk = true;
        testMsg = `HTTP 连通成功 (响应码 ${res.status})`;
      } else if (res && res.status >= 300 && res.status < 400) {
        testOk = false;
        testMsg = `目标返回重定向 (HTTP ${res.status})，出于安全策略已禁止自动跟随`;
      } else if (res && res.status < 500) {
        testOk = false;
        testMsg = `目标返回客户端错误 (HTTP ${res.status})`;
      } else if (res) {
        testOk = false;
        testMsg = `目标返回服务器错误 (HTTP ${res.status})`;
      } else {
        testOk = false;
        testMsg = "无法连接到目标服务，请检查网络或地址";
      }
      await cancelResponseBodyQuietly(res);
    }
  } catch (err: any) {
    testOk = false;
    testMsg = (controller.signal.aborted || err?.name === "AbortError")
      ? "连接超时（>8秒）"
      : `连接失败: ${String(err?.message || err).slice(0, 100)}`;
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Date.now() - startTime;
  const now = new Date().toISOString();
  // 目标服务的错误响应可能回显 Authorization；落库和返回前端前统一脱敏 token
  const safeMsg = authToken ? testMsg.split(authToken).join("***") : testMsg;

  let updatedTarget: ExternalStorageTarget | undefined;
  if (targetId) {
    try {
      updatedTarget = await runWithExternalTargetsCas(c.env.BUCKET, async (latestTargets, expectedUpdatedAt, expectedR2Etag, expectedR2UpdatedMs) => {
        const latestExisting = latestTargets.find(t => t.id === targetId);
        // 若探测期间该目标已被删除，跳过写回、不复活已删目标
        if (!latestExisting) return undefined;
        // 探测结果只属于本次实际探测的连接配置：探测期间并发改了 provider/endpointUrl/databaseId/authToken
        // （或前端用未保存的草稿配置点「先测试连接」）时跳过写回，绝不给新配置贴上旧探测结果
        const latestEndpoint =
          latestExisting.endpointUrl ||
          (latestExisting.provider === "cloudflare_d1" ? "https://api.cloudflare.com" : "");
        const sameTestedConfig =
          latestExisting.provider === provider &&
          latestEndpoint === endpointUrl &&
          (latestExisting.databaseId || "") === (databaseId || "") &&
          (latestExisting.authToken || "") === (authToken || "");
        if (!sameTestedConfig) return undefined;
        latestExisting.lastTestAt = now;
        latestExisting.lastTestOk = testOk;
        latestExisting.lastTestMsg = `${safeMsg} (${latencyMs}ms)`;
        await saveExternalTargetsRaw(c.env.BUCKET, latestTargets, {
          expectedUpdatedAt,
          expectedR2Etag,
          expectedR2UpdatedMs
        });
        return latestExisting;
      });
    } catch (err) {
      if (err instanceof ExternalTargetsConflictError) {
        return c.json({ error: err.message, conflict: true }, 409);
      }
      throw err;
    }
  }

  return c.json({
    ok: testOk,
    latencyMs,
    message: safeMsg,
    target: updatedTarget ? maskTargetForClient(updatedTarget) : undefined
  });
});
