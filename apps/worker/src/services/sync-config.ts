import { db } from "../db.js";
import { withKeyLock } from "./lock.js";
import type { Bindings } from "../types.js";

const SYNC_CONFIG_KEY = "sync_config";
let lastSyncConfigWriteMs = 0;
const R2_SYNC_CONFIG_KEY = "meta/sync_config.json";
const FALLBACK_AI_KEY_KEY = "fallback_ai_api_key";
const DEFAULT_FALLBACK_AI_MODEL = "deepseek-v4.1-flash";
const DEFAULT_FALLBACK_AI_BASE_URL = "http://127.0.0.1:8788/v1";

export type CommentSyncMode = "full" | "hot" | "none";
export type ImageQuality = "original" | "high" | "compressed";
export type UpvotesIncrementalDays = 0 | 30;

export const DEFAULT_IMAGE_QUALITY: ImageQuality = "original";
export const DEFAULT_UPVOTES_INCREMENTAL_DAYS: UpvotesIncrementalDays = 0;
const VALID_IMAGE_QUALITIES = new Set<ImageQuality>(["original", "high", "compressed"]);

export function normalizeUpvotesIncrementalDays(
  value: unknown,
  fallback: UpvotesIncrementalDays = DEFAULT_UPVOTES_INCREMENTAL_DAYS
): UpvotesIncrementalDays {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return fallback;
  }
  const n = Number(value);
  if (n === 30) return 30;
  if (n === 0) return 0;
  return fallback;
}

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
  imageQuality: ImageQuality;
  upvotesIncrementalDays: UpvotesIncrementalDays;
  fallbackAiBaseUrl?: string;
  fallbackAiModel?: string;
  fallbackAiModelExplicit?: boolean;
  hasFallbackAiKey?: boolean;
  updatedAt?: string | null;
};

export type SyncConfigPatch = Partial<SyncConfig> & {
  fallbackAiApiKey?: string;
};

export type FallbackAiConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  source: "db" | "env" | "none";
};

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  commentsMyAnswers: "full",
  commentsCollections: "full",
  commentsUpvotes: "hot",
  commentsFollowing: "hot",
  followingSensitivity: "standard",
  preferredAiModel: "@cf/qwen/qwen3-30b-a3b-fp8",
  imageQuality: DEFAULT_IMAGE_QUALITY,
  upvotesIncrementalDays: DEFAULT_UPVOTES_INCREMENTAL_DAYS,
  fallbackAiBaseUrl: "",
  fallbackAiModel: "",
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

export function normalizeFallbackBaseUrl(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const raw = value.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return fallback;
    if (url.username || url.password) return fallback;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

function normalizeFallbackModel(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback || DEFAULT_FALLBACK_AI_MODEL;
  return raw.slice(0, 120);
}

function normalizeOptionalFallbackModel(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 120) : "";
}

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
  let fallbackApiKey = "";
  try {
    const rows = await db
      .prepare(`SELECT key, value FROM app_settings WHERE key IN (?, ?)`)
      .all<{ key: string; value: string }>(SYNC_CONFIG_KEY, FALLBACK_AI_KEY_KEY);
    for (const row of rows) {
      if (row.key === SYNC_CONFIG_KEY && row.value) {
        try { d1Cfg = JSON.parse(row.value); } catch { /* ignore */ }
      } else if (row.key === FALLBACK_AI_KEY_KEY && typeof row.value === "string") {
        fallbackApiKey = row.value.trim();
      }
    }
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

  const rawFallbackModel = normalizeOptionalFallbackModel(merged.fallbackAiModel);
  const normalizedFallbackModel =
    rawFallbackModel === DEFAULT_FALLBACK_AI_MODEL && merged.fallbackAiModelExplicit !== true
      ? ""
      : rawFallbackModel;

  return {
    commentsMyAnswers: VALID_COMMENT_MODES.has(merged.commentsMyAnswers as CommentSyncMode) ? (merged.commentsMyAnswers as CommentSyncMode) : "full",
    commentsCollections: VALID_COMMENT_MODES.has(merged.commentsCollections as CommentSyncMode) ? (merged.commentsCollections as CommentSyncMode) : "full",
    commentsUpvotes: VALID_COMMENT_MODES.has(merged.commentsUpvotes as CommentSyncMode) ? (merged.commentsUpvotes as CommentSyncMode) : "hot",
    commentsFollowing: VALID_COMMENT_MODES.has(merged.commentsFollowing as CommentSyncMode) ? (merged.commentsFollowing as CommentSyncMode) : "hot",
    followingSensitivity: VALID_SENSITIVITY.has(merged.followingSensitivity) ? merged.followingSensitivity : "standard",
    preferredAiModel: VALID_AI_MODELS.has(merged.preferredAiModel) ? merged.preferredAiModel : "@cf/qwen/qwen3-30b-a3b-fp8",
    imageQuality: normalizeImageQuality(merged.imageQuality),
    upvotesIncrementalDays: normalizeUpvotesIncrementalDays(merged.upvotesIncrementalDays),
    fallbackAiBaseUrl: normalizeFallbackBaseUrl(merged.fallbackAiBaseUrl, ""),
    fallbackAiModel: normalizedFallbackModel,
    ...(typeof merged.fallbackAiModelExplicit === "boolean"
      ? { fallbackAiModelExplicit: merged.fallbackAiModelExplicit }
      : {}),
    hasFallbackAiKey: fallbackApiKey !== "",
    updatedAt: merged.updatedAt || null
  };
}

function urlOriginSafe(raw: string): string {
  if (!raw) return "";
  try {
    return new URL(raw).origin;
  } catch {
    return "";
  }
}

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
  // 严禁将环境变量 FALLBACK_AI_API_KEY 跨源发送到用户自定义的另一个 fallbackAiBaseUrl
  const canUseEnvKey =
    !dbBase || (Boolean(envBase) && urlOriginSafe(dbBase) !== "" && urlOriginSafe(dbBase) === urlOriginSafe(envBase));
  const apiKey = dbKey || (canUseEnvKey ? envKey : "");
  const rawDbModel = normalizeOptionalFallbackModel(cfg?.fallbackAiModel);
  const isLegacyDefaultModel =
    rawDbModel === DEFAULT_FALLBACK_AI_MODEL && cfg?.fallbackAiModelExplicit !== true;
  const dbModel = isLegacyDefaultModel ? "" : rawDbModel;
  const model = normalizeFallbackModel(dbModel, envModel || DEFAULT_FALLBACK_AI_MODEL);
  return {
    baseUrl,
    apiKey,
    model,
    source: dbBase || dbKey ? "db" : envBase || envKey ? "env" : "none"
  };
}

export async function saveSyncConfig(bucket: any, patch: SyncConfigPatch): Promise<SyncConfig> {
  return await withKeyLock(SYNC_CONFIG_KEY, async () => {
    const current = await getSyncConfig(bucket);
    const prevMs = current.updatedAt ? Date.parse(current.updatedAt) : 0;
    const writeMs = Math.max(Date.now(), lastSyncConfigWriteMs + 1, Number.isFinite(prevMs) ? prevMs + 1 : 0);
    lastSyncConfigWriteMs = writeMs;
    const now = new Date(writeMs).toISOString();
    const hasFallbackModelPatch = patch.fallbackAiModel !== undefined;
    const nextFallbackModel = hasFallbackModelPatch
      ? normalizeOptionalFallbackModel(patch.fallbackAiModel)
      : normalizeOptionalFallbackModel(current.fallbackAiModel);
    const nextFallbackModelExplicit = hasFallbackModelPatch
      ? Boolean(nextFallbackModel)
      : current.fallbackAiModelExplicit;
    const next: SyncConfig = {
      commentsMyAnswers: VALID_COMMENT_MODES.has(patch.commentsMyAnswers as CommentSyncMode) ? (patch.commentsMyAnswers as CommentSyncMode) : current.commentsMyAnswers,
      commentsCollections: VALID_COMMENT_MODES.has(patch.commentsCollections as CommentSyncMode) ? (patch.commentsCollections as CommentSyncMode) : current.commentsCollections,
      commentsUpvotes: VALID_COMMENT_MODES.has(patch.commentsUpvotes as CommentSyncMode) ? (patch.commentsUpvotes as CommentSyncMode) : current.commentsUpvotes,
      commentsFollowing: VALID_COMMENT_MODES.has(patch.commentsFollowing as CommentSyncMode) ? (patch.commentsFollowing as CommentSyncMode) : current.commentsFollowing,
      followingSensitivity: VALID_SENSITIVITY.has(patch.followingSensitivity as string) ? (patch.followingSensitivity as any) : current.followingSensitivity,
      preferredAiModel: VALID_AI_MODELS.has(patch.preferredAiModel as string) ? (patch.preferredAiModel as string) : current.preferredAiModel,
      imageQuality: normalizeImageQuality(patch.imageQuality, current.imageQuality),
      upvotesIncrementalDays: normalizeUpvotesIncrementalDays(patch.upvotesIncrementalDays, current.upvotesIncrementalDays),
      fallbackAiBaseUrl: normalizeFallbackBaseUrl(patch.fallbackAiBaseUrl, current.fallbackAiBaseUrl || ""),
      fallbackAiModel: nextFallbackModel,
      ...(nextFallbackModelExplicit !== undefined
        ? { fallbackAiModelExplicit: nextFallbackModelExplicit }
        : {}),
      updatedAt: now
    };

    const rawKey = typeof patch.fallbackAiApiKey === "string" ? patch.fallbackAiApiKey.trim() : "";
    const hasKeyMutation = rawKey === "__CLEAR__" || rawKey.length > 0;
    const nextPayload = JSON.stringify(next);

    const d1Stmts: any[] = [];
    if (rawKey === "__CLEAR__") {
      d1Stmts.push(db.prepare(`DELETE FROM app_settings WHERE key = ?`).raw(FALLBACK_AI_KEY_KEY));
    } else if (rawKey) {
      d1Stmts.push(
        db.prepare(`
          INSERT INTO app_settings (key, value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).raw(FALLBACK_AI_KEY_KEY, rawKey, now)
      );
    }
    d1Stmts.push(
      db.prepare(`
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).raw(SYNC_CONFIG_KEY, nextPayload, now)
    );

    let d1Ok = false;
    let d1Err: unknown = null;
    try {
      await db.batch(d1Stmts);
      d1Ok = true;
    } catch (err) {
      d1Err = err;
      if (hasKeyMutation) {
        console.error("saveSyncConfig atomic D1 batch failed:", err);
        throw new Error(rawKey === "__CLEAR__" ? "清除替补 AI 密钥失败" : "保存替补 AI 密钥失败");
      }
    }

    let r2Ok = false;
    let r2Err: unknown = null;
    if (bucket) {
      try {
        await bucket.put(R2_SYNC_CONFIG_KEY, nextPayload, {
          httpMetadata: { contentType: "application/json; charset=utf-8" }
        });
        r2Ok = true;
      } catch (err) {
        r2Err = err;
      }
    }

    if (!d1Ok && !r2Ok) {
      throw d1Err instanceof Error ? d1Err : (r2Err instanceof Error ? r2Err : new Error("Settings storage unavailable"));
    }

    const savedKey = rawKey === "__CLEAR__"
      ? ""
      : (rawKey ? rawKey : await readFallbackAiApiKey());
    return { ...next, hasFallbackAiKey: Boolean(savedKey) };
  });
}
