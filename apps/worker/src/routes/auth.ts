import { Hono } from "hono";
import { db } from "../db.js";
import {
  isAlwaysBlockedHost,
  isPrivateOrLoopbackHost,
  normalizeHostForSsrf,
  validateOutboundUrl
} from "../utils/ssrf.js";
import { isValidZhihuCursorUrl, normalizeFallbackZc0Cookie } from "../utils/zhihu.js";
import { timingSafeEqualStr } from "../utils/hash.js";
import type { Bindings } from "../types.js";
import {
  DEFAULT_OVERFLOW_THRESHOLD_ROWS,
  DEFAULT_STORAGE_ROLE,
  ExternalTargetsConflictError,
  MAX_EXTERNAL_TARGETS,
  VALID_PROVIDERS,
  VALID_SYNC_SCOPES,
  cancelResponseBodyQuietly,
  getExternalTargetsRaw,
  isObjectStorageProvider,
  isValidS3BucketName,
  maskTargetForClient,
  normalizeExternalEndpointUrl,
  normalizeOverflowThreshold,
  normalizeStorageRole,
  parseCloudflareD1DatabaseId,
  probeExternalTarget,
  readRemoteResponseBody,
  resetExternalWriteCircuitBreakers,
  runWithExternalTargetsCas,
  saveExternalTargetsRaw,
  withTimeoutAbort,
  type ExternalProviderType,
  type ExternalStorageTarget,
  type ExternalSyncScope
} from "../services/external-storage/index.js";
import {
  getSyncConfig,
  normalizeFallbackBaseUrl,
  saveSyncConfig,
  type SyncConfig,
  type SyncConfigPatch
} from "../services/sync-config.js";

export { isPrivateOrLoopbackHost, validateOutboundUrl };
export * from "../services/external-storage/index.js";
export * from "../services/sync-config.js";

export const authRoutes = new Hono<{ Bindings: Bindings }>();

const COOKIE_KEY = "zhihu_cookie";
const WRITE_TOKEN_KEY = "cookie_write_token";
const APIFY_LAST_RUN_TIMEOUT_MS = 8_000;

function isValidCookieString(s: string): boolean {
  return /(?:^|;\s*)z_c0=[^;]+/.test(s);
}

export function isOriginAllowed(c: any, requireHeader = false, originOverride?: string): boolean {
  const origin = originOverride !== undefined ? originOverride : c.req.header("origin");
  if (!origin) return !requireHeader;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
    if (parsedOrigin.origin !== origin) return false;
  } catch {
    return false;
  }
  const allowed = String(c.env?.ALLOWED_ORIGIN || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  for (const item of allowed) {
    try {
      const parsedItem = new URL(item);
      if (parsedItem.origin === parsedOrigin.origin) return true;
      // 仅允许配置为 https://<project>.pages.dev 的单级预览子域名（https://<hash>.<project>.pages.dev）
      if (
        parsedItem.protocol === "https:" &&
        !parsedItem.port &&
        parsedItem.hostname.endsWith(".pages.dev") &&
        parsedOrigin.protocol === "https:" &&
        !parsedOrigin.port
      ) {
        const suffix = `.${parsedItem.hostname}`;
        if (parsedOrigin.hostname.endsWith(suffix)) {
          const subLabel = parsedOrigin.hostname.slice(0, -suffix.length);
          if (/^[a-z0-9-]+$/i.test(subLabel)) return true;
        }
      }
    } catch {
      // ignore malformed ALLOWED_ORIGIN entry
    }
  }
  if (
    (allowed.length === 0 || isLocalDevRequest(c)) &&
    parsedOrigin.protocol === "http:" &&
    (parsedOrigin.hostname === "localhost" || parsedOrigin.hostname === "127.0.0.1")
  ) {
    return true;
  }
  return false;
}

export function isLocalDevRequest(c: any): boolean {
  try {
    const h = new URL(c.req.url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
  } catch {
    return false;
  }
}

export function validateExternalTargetUrl(c: any, rawUrl: string): string | null {
  return validateOutboundUrl(rawUrl, {
    allowLocalLoopback: isLocalDevRequest(c),
    allowHttpPublic: false
  });
}

export type WriteTokenSource = "db" | "env" | "api_secret" | "none";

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

export async function authorizeWrite(c: any): Promise<{ ok: boolean; storageError?: boolean }> {
  const apiSecret = c.env.API_SECRET;
  const auth = c.req.header("authorization") || "";
  if (!auth.startsWith("Bearer ")) return { ok: false };
  if (c.req.header("origin") && !isOriginAllowed(c, true)) return { ok: false };
  if (apiSecret && (await timingSafeEqualStr(auth, `Bearer ${apiSecret}`))) return { ok: true };

  let writeToken = "";
  try {
    writeToken = await getActiveWriteToken(c);
  } catch {
    return { ok: false, storageError: true };
  }
  if (!writeToken) return { ok: false };
  return { ok: await timingSafeEqualStr(auth, `Bearer ${writeToken}`) };
}

export const NO_WRITE_TOKEN_HINT =
  "尚未配置操作密码或 API_SECRET，请先在设置页初始化操作密码";

export async function denyWrite(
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

authRoutes.post("/zhihu-cookie", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "密码错误或未填写操作密码", authRes);

  const body = await c.req.json().catch(() => null) as { cookieString?: unknown } | null;
  const cookieString = typeof body?.cookieString === "string" ? body.cookieString.trim() : "";

  if (!cookieString) return c.json({ error: "cookieString is required" }, 400);
  if (!isValidCookieString(cookieString)) {
    return c.json({ error: "cookie 里没有 z_c0，可能复制不完整或还没登录" }, 400);
  }
  if (cookieString.length > 20000) return c.json({ error: "cookieString too long" }, 400);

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

authRoutes.post("/write-token", async c => {
  if (!isOriginAllowed(c)) return c.json({ error: "Forbidden origin" }, 403);

  const body = await c.req.json().catch(() => null) as {
    currentToken?: unknown;
    newToken?: unknown;
  } | null;
  const currentInput = typeof body?.currentToken === "string" ? body.currentToken.trim() : "";
  const newToken = typeof body?.newToken === "string" ? body.newToken.trim() : "";
  if (newToken.length < 8 || newToken.length > 128) {
    return c.json({ error: "新密码长度需在 8 到 128 个字符之间" }, 400);
  }
  if (!/^[ \x21-\x7E]+$/.test(newToken)) {
    return c.json({ error: "新密码仅支持 ASCII 可见字符（可含空格），请勿包含中文、emoji 或换行" }, 400);
  }

  let activeTokenInfo: { token: string; source: WriteTokenSource };
  try {
    activeTokenInfo = await getActiveWriteTokenInfo(c);
  } catch {
    return c.json({ error: "Auth storage unavailable" }, 503);
  }
  const activeToken = activeTokenInfo.token;
  const auth = c.req.header("authorization") || "";
  const hasApiSecret = Boolean(c.env.API_SECRET && (await timingSafeEqualStr(auth, `Bearer ${c.env.API_SECRET}`)));
  const apiSecretEnv = String(c.env.API_SECRET || "").trim();

  if (!activeToken) {
    if (c.env.READ_AUTH_REQUIRED === "true") {
      return c.json(
        { error: "私有读模式下禁止匿名初始化密码，请先配置环境变量 API_SECRET 或 COOKIE_WRITE_TOKEN 后再修改密码" },
        403
      );
    }
    if (!isOriginAllowed(c, true)) return c.json({ error: "Forbidden origin" }, 403);
  } else {
    // 密码已轮换写入 D1 后，不再允许已淘汰的 COOKIE_WRITE_TOKEN 环境变量反向重置，仅认当前生效口令或运维 API_SECRET
    const matchesCurrent =
      hasApiSecret ||
      (await timingSafeEqualStr(currentInput, activeToken)) ||
      Boolean(apiSecretEnv && (await timingSafeEqualStr(currentInput, apiSecretEnv)));
    if (!matchesCurrent) {
      return c.json({ error: "当前密码不正确，无法修改" }, 401);
    }
  }

  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(WRITE_TOKEN_KEY, newToken, now);

  return c.json({ ok: true, writeTokenRequired: true, updatedAt: now });
});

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
  } catch { /* ignore */ }

  let data: any = null;
  try {
    await withTimeoutAbort(APIFY_LAST_RUN_TIMEOUT_MS, async signal => {
      const res = await fetch(`https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/runs/last`, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "manual",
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
  } catch { /* ignore */ }

  return data;
}

authRoutes.get("/zhihu-status", async c => {
  c.header("Cache-Control", "no-store");
  c.header("Vary", "Authorization");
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
      Boolean(c.env.API_SECRET && (await timingSafeEqualStr(authHeader, `Bearer ${c.env.API_SECRET}`))) ||
      Boolean(activeTokenInfo.token && (await timingSafeEqualStr(authHeader, `Bearer ${activeTokenInfo.token}`)));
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
  const hasFallbackAiKey =
    Boolean(syncConfig.hasFallbackAiKey) || Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
  let upvotesCursor: string | null = null;
  try {
    const cRow = await db.prepare(`SELECT value FROM app_settings WHERE key = 'upvotes_cursor'`).get<{ value: string }>();
    if (isValidZhihuCursorUrl(cRow?.value)) upvotesCursor = cRow.value;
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
    tokenSource: activeTokenInfo.source,
    readAuthRequired: c.env.READ_AUTH_REQUIRED === "true",
    lastRun: await getLastApifyRun(c),
    syncConfig: { ...syncConfig, hasFallbackAiKey },
    upvotesCursor,
    externalTargetsCount
  });
});

authRoutes.post("/verify-token", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误，请重新核对", authRes);
  return c.json({ ok: true });
});

authRoutes.get("/settings", async c => {
  c.header("Cache-Control", "no-store");
  c.header("Vary", "Authorization");
  const syncConfig = await getSyncConfig(c.env.BUCKET);
  const hasFallbackAiKey =
    Boolean(syncConfig.hasFallbackAiKey) || Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
  return c.json({ ok: true, syncConfig: { ...syncConfig, hasFallbackAiKey } });
});

authRoutes.post("/settings", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);

  const body = await c.req.json().catch(() => null) as SyncConfigPatch | null;
  if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);

  if (typeof body.fallbackAiBaseUrl === "string") {
    const trimmedBaseUrl = body.fallbackAiBaseUrl.trim();
    const currentCfg = await getSyncConfig(c.env.BUCKET);
    const existingDbBase = String(currentCfg.fallbackAiBaseUrl || "").trim();
    const envBase = String(c.env.FALLBACK_AI_BASE_URL || "").trim();
    const rawIncomingKey = typeof body.fallbackAiApiKey === "string" ? body.fallbackAiApiKey.trim() : "";
    const originOf = (u: string): string => {
      if (!u) return "";
      try {
        return new URL(u).origin;
      } catch {
        return "";
      }
    };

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
        if (isHardBlocked) return c.json({ error: urlError }, 400);
        const normalizedIncoming = normalizeFallbackBaseUrl(trimmedBaseUrl, "");
        const unchangedLegacy =
          existingDbBase !== "" &&
          (trimmedBaseUrl === existingDbBase ||
            (normalizedIncoming !== "" && normalizedIncoming === existingDbBase));
        if (!unchangedLegacy) return c.json({ error: urlError }, 400);
      }

      // 未显式配置 DB/env baseUrl 时，getFallbackAiConfig 会回落到默认本地网关 http://127.0.0.1:8788/v1；
      // 若此时 DB 已存旧 API Key，修改为其他 Origin 同样属于跨源切换，禁止沿用旧密钥。
      const prevOrigin = originOf(existingDbBase || envBase || "http://127.0.0.1:8788/v1");
      const nextOrigin = parsedUrl ? parsedUrl.origin : "";
      const originChanged = Boolean(nextOrigin && (!prevOrigin || nextOrigin !== prevOrigin));
      const hasExistingDbKey = Boolean(currentCfg.hasFallbackAiKey);
      const hasEnvKey = Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
      if (originChanged && !rawIncomingKey && (hasExistingDbKey || (!existingDbBase && hasEnvKey))) {
        return c.json(
          { error: "修改替补 AI 接口地址（Origin）时禁止沿用旧密钥，请重新填写 API Key 或明确清空" },
          400
        );
      }
    } else if (existingDbBase && currentCfg.hasFallbackAiKey && !rawIncomingKey) {
      const prevOrigin = originOf(existingDbBase);
      const fallbackOrigin = originOf(envBase);
      if (!fallbackOrigin || fallbackOrigin !== prevOrigin) {
        return c.json(
          { error: "清空替补 AI 接口地址时请同时清空或更新已保存的 API Key" },
          400
        );
      }
    }
  }

  let saved: SyncConfig;
  try {
    saved = await saveSyncConfig(c.env.BUCKET, body);
  } catch (err) {
    console.error("saveSyncConfig failed:", err);
    return c.json({ error: "Settings storage unavailable" }, 503);
  }
  const hasFallbackAiKey =
    Boolean(saved.hasFallbackAiKey) || Boolean(String(c.env.FALLBACK_AI_API_KEY || "").trim());
  return c.json({ ok: true, syncConfig: { ...saved, hasFallbackAiKey } });
});

authRoutes.post("/zhihu-cookie/clear", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "密码错误或未填写操作密码", authRes);
  await db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(COOKIE_KEY);
  return c.json({ ok: true });
});

authRoutes.get("/external-targets", async c => {
  c.header("Cache-Control", "no-store");
  c.header("Vary", "Authorization");
  const targets = await getExternalTargetsRaw(c.env.BUCKET);
  return c.json({ targets: targets.map(maskTargetForClient) });
});

function isSameOriginAndProvider(
  existing: ExternalStorageTarget,
  provider: ExternalProviderType,
  endpointUrl: string
): boolean {
  if (existing.provider !== provider) return false;
  const existingEndpoint = normalizeExternalEndpointUrl(existing.provider, existing.endpointUrl);
  const nextEndpoint = normalizeExternalEndpointUrl(provider, endpointUrl);
  try {
    return new URL(existingEndpoint).origin === new URL(nextEndpoint).origin;
  } catch {
    return false;
  }
}

function requiresS3SigV4Credentials(provider: ExternalProviderType): boolean {
  return provider === "backblaze_b2" || provider === "cloudflare_r2" || provider === "tigris";
}

function validateEndpointNoQueryOrHash(endpointUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    return "连接地址必须是合法的 http://、https:// 或 Turso libsql:// URL";
  }
  if (parsed.search || parsed.hash) {
    return "连接地址不允许包含查询参数（?）或锚点（#），请不要在连接地址中携带查询参数或凭据";
  }
  return null;
}

authRoutes.post("/external-targets", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);

  const body = await c.req.json().catch(() => null) as Partial<ExternalStorageTarget> | null;
  if (!body || typeof body !== "object") return c.json({ error: "请求格式错误" }, 400);

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 60) {
    return c.json({ error: "名称必填且长度在 1~60 个字符之间" }, 400);
  }

  const provider = body.provider as ExternalProviderType;
  if (!VALID_PROVIDERS.has(provider)) return c.json({ error: "无效的外部存储类型" }, 400);

  const endpointUrl = normalizeExternalEndpointUrl(provider, typeof body.endpointUrl === "string" ? body.endpointUrl : "");
  if (!endpointUrl || !/^https?:\/\//i.test(endpointUrl)) {
    return c.json({ error: "连接地址必须是合法的 http://、https:// 或 Turso libsql:// URL" }, 400);
  }
  const queryOrHashErr = validateEndpointNoQueryOrHash(endpointUrl);
  if (queryOrHashErr) return c.json({ error: queryOrHashErr }, 400);
  const urlError = validateExternalTargetUrl(c, endpointUrl);
  if (urlError) return c.json({ error: urlError }, 400);

  const databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() || undefined : undefined;
  const hasAccessKeyIdField = body.accessKeyId !== undefined;
  const rawAccessKeyId = isObjectStorageProvider(provider) && typeof body.accessKeyId === "string"
    ? body.accessKeyId.trim() || undefined
    : undefined;
  const hasRegionField = body.region !== undefined;
  const rawRegion = isObjectStorageProvider(provider) && typeof body.region === "string"
    ? body.region.trim() || undefined
    : undefined;
  if (provider === "cloudflare_d1" && !parseCloudflareD1DatabaseId(databaseId)) {
    return c.json({ error: "Cloudflare D1 数据库标识必须为合法的 AccountID/DatabaseID（十六进制或 UUID 格式）" }, 400);
  }
  if (isObjectStorageProvider(provider)) {
    if (!databaseId) {
      return c.json({ error: "对象存储必须填写 Bucket 名称" }, 400);
    }
    if (!isValidS3BucketName(databaseId)) {
      return c.json({ error: "Bucket 名称不合法（仅允许 3~63 位字母、数字、点、连字符或下划线，且禁止包含 ..、/ 或空白）" }, 400);
    }
  }

  const rawAuthToken = typeof body.authToken === "string" ? body.authToken.trim() : undefined;
  const enabled = body.enabled !== false;
  const scopes = Array.isArray(body.syncScopes)
    ? (body.syncScopes.filter((s: any): s is ExternalSyncScope => VALID_SYNC_SCOPES.has(s)) as ExternalSyncScope[])
    : (["contents", "comments"] as ExternalSyncScope[]);
  const syncScopes: ExternalSyncScope[] = scopes.length ? scopes : ["contents", "comments"];
  const requestedId = typeof body.id === "string" ? body.id.trim() : "";
  const generatedId = requestedId ? "" : "ext-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);

  try {
    return await runWithExternalTargetsCas(c.env.BUCKET, async (currentTargets, expectedUpdatedAt, expectedR2Etag, expectedR2UpdatedMs) => {
      const now = new Date().toISOString();
      const targetId = requestedId || generatedId;
      const existingIdx = targetId ? currentTargets.findIndex(t => t.id === targetId) : -1;
      const existingTarget = existingIdx >= 0 ? currentTargets[existingIdx] : undefined;

      const storageRole = normalizeStorageRole(body.storageRole, existingTarget?.storageRole ?? DEFAULT_STORAGE_ROLE);
      if (isObjectStorageProvider(provider) && storageRole === "overflow") {
        return c.json({ error: "对象存储仅支持分流（offload）或镜像（mirror）模式，不支持按评论行数触发的溢出模式（overflow）" }, 400);
      }
      const overflowThresholdRows = normalizeOverflowThreshold(
        body.overflowThresholdRows,
        existingTarget?.overflowThresholdRows ?? DEFAULT_OVERFLOW_THRESHOLD_ROWS
      );

      let savedTarget: ExternalStorageTarget;
      if (existingIdx >= 0) {
        const existing = currentTargets[existingIdx];
        const sameOrigin = isSameOriginAndProvider(existing, provider, endpointUrl);
        if (!sameOrigin && !rawAuthToken && existing.authToken) {
          return c.json({ error: "修改存储类型或连接地址 Origin 时禁止沿用旧密钥，请重新填写访问凭据" }, 400);
        }
        const finalToken = rawAuthToken ? rawAuthToken : (sameOrigin ? existing.authToken : undefined);
        const finalAccessKeyId = isObjectStorageProvider(provider)
          ? (hasAccessKeyIdField ? rawAccessKeyId : (sameOrigin ? existing.accessKeyId : undefined))
          : undefined;
        const finalRegion = isObjectStorageProvider(provider)
          ? (hasRegionField ? rawRegion : (sameOrigin ? existing.region : undefined))
          : undefined;
        if (requiresS3SigV4Credentials(provider) && (!finalAccessKeyId || !finalToken)) {
          return c.json({ error: `${provider} 必须同时填写 Access Key ID 与 Secret Access Key` }, 400);
        }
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
          accessKeyId: finalAccessKeyId,
          region: finalRegion,
          authToken: finalToken,
          updatedAt: now
        };
        currentTargets[existingIdx] = savedTarget;
      } else {
        if (requestedId) {
          return c.json({ error: "目标外部存储源不存在或已被删除，请刷新后重试", conflict: true }, 409);
        }
        if (currentTargets.length >= MAX_EXTERNAL_TARGETS) {
          return c.json({ error: `外部存储目标已达到上限（最多 ${MAX_EXTERNAL_TARGETS} 个）` }, 400);
        }
        const finalAccessKeyId = isObjectStorageProvider(provider) ? rawAccessKeyId : undefined;
        const finalRegion = isObjectStorageProvider(provider) ? rawRegion : undefined;
        if (requiresS3SigV4Credentials(provider) && (!finalAccessKeyId || !rawAuthToken)) {
          return c.json({ error: `${provider} 必须同时填写 Access Key ID 与 Secret Access Key` }, 400);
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
          accessKeyId: finalAccessKeyId,
          region: finalRegion,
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

authRoutes.post("/external-targets/delete", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);

  const body = await c.req.json().catch(() => null) as { id?: string } | null;
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) return c.json({ error: "缺少目标 ID" }, 400);

  try {
    return await runWithExternalTargetsCas(c.env.BUCKET, async (currentTargets, expectedUpdatedAt, expectedR2Etag, expectedR2UpdatedMs) => {
      const remaining = currentTargets.filter(t => t.id !== id);
      await saveExternalTargetsRaw(c.env.BUCKET, remaining, {
        expectedUpdatedAt,
        expectedR2Etag,
        expectedR2UpdatedMs
      });
      resetExternalWriteCircuitBreakers(id);
      return c.json({ ok: true, targets: remaining.map(maskTargetForClient) });
    });
  } catch (err) {
    if (err instanceof ExternalTargetsConflictError) {
      return c.json({ error: err.message, conflict: true }, 409);
    }
    throw err;
  }
});

authRoutes.post("/external-targets/test", async c => {
  const authRes = await authorizeWrite(c);
  if (!authRes.ok) return denyWrite(c, "操作密码错误或未填写，请先在设置页输入操作密码", authRes);

  const body = await c.req.json().catch(() => null) as {
    id?: string;
    provider?: ExternalProviderType;
    endpointUrl?: string;
    databaseId?: string;
    authToken?: string;
  } | null;
  if (!body || typeof body !== "object") return c.json({ error: "请求格式错误" }, 400);

  const currentTargets = await getExternalTargetsRaw(c.env.BUCKET);
  const targetId = typeof body.id === "string" ? body.id.trim() : "";
  const existing = targetId ? currentTargets.find(t => t.id === targetId) : undefined;

  const provider = body.provider || existing?.provider;
  const endpointUrl = normalizeExternalEndpointUrl(
    provider,
    typeof body.endpointUrl === "string" ? body.endpointUrl : existing?.endpointUrl
  );
  const sameOrigin = existing && provider ? isSameOriginAndProvider(existing, provider, endpointUrl) : false;
  const databaseId = typeof body.databaseId === "string"
    ? body.databaseId.trim()
    : (sameOrigin ? (existing?.databaseId || "") : "");
  const accessKeyId = provider && isObjectStorageProvider(provider)
    ? (typeof (body as any).accessKeyId === "string"
      ? (body as any).accessKeyId.trim()
      : (sameOrigin ? (existing?.accessKeyId || "") : ""))
    : "";
  const region = provider && isObjectStorageProvider(provider)
    ? (typeof (body as any).region === "string"
      ? (body as any).region.trim()
      : (sameOrigin ? (existing?.region || "") : ""))
    : "";
  const rawAuthToken = typeof body.authToken === "string" ? body.authToken.trim() : "";

  if (!provider || !VALID_PROVIDERS.has(provider)) {
    return c.json({ ok: false, message: "请选择合法的外部存储类型" }, 400);
  }
  if (!endpointUrl || !/^https?:\/\//i.test(endpointUrl)) {
    return c.json({ ok: false, message: "连接地址必须是合法的 http://、https:// 或 Turso libsql:// URL" }, 400);
  }
  const testQueryOrHashErr = validateEndpointNoQueryOrHash(endpointUrl);
  if (testQueryOrHashErr) {
    return c.json({ ok: false, message: testQueryOrHashErr }, 400);
  }

  if (existing && !sameOrigin && !rawAuthToken && existing.authToken) {
    return c.json({ ok: false, message: "修改存储类型或连接地址 Origin 时禁止沿用旧密钥，请重新填写访问凭据" }, 400);
  }
  const authToken = rawAuthToken ? rawAuthToken : (sameOrigin ? (existing?.authToken || "") : "");

  const urlError = validateExternalTargetUrl(c, endpointUrl);
  if (urlError) return c.json({ ok: false, message: urlError }, 400);

  if (provider === "cloudflare_d1" && !parseCloudflareD1DatabaseId(databaseId)) {
    return c.json({ ok: false, message: "请按 AccountID/DatabaseID 格式填写合法的数据库标识" }, 400);
  }
  if (isObjectStorageProvider(provider)) {
    if (!databaseId) {
      return c.json({ ok: false, message: "请填写 Bucket 名称" }, 400);
    }
    if (!isValidS3BucketName(databaseId)) {
      return c.json({ ok: false, message: "Bucket 名称不合法（仅允许 3~63 位字母、数字、点、连字符或下划线，且禁止包含 ..、/ 或空白）" }, 400);
    }
    if (requiresS3SigV4Credentials(provider) && (!accessKeyId || !authToken)) {
      return c.json({ ok: false, message: `${provider} 必须同时填写 Access Key ID 与 Secret Access Key` }, 400);
    }
  }

  const { ok: testOk, message: safeMsg, latencyMs } = await probeExternalTarget({
    provider,
    endpointUrl,
    databaseId,
    accessKeyId,
    region,
    authToken,
    allowLocalLoopback: isLocalDevRequest(c)
  });

  const now = new Date().toISOString();
  let updatedTarget: ExternalStorageTarget | undefined;
  if (targetId) {
    try {
      updatedTarget = await runWithExternalTargetsCas(c.env.BUCKET, async (latestTargets, expectedUpdatedAt, expectedR2Etag, expectedR2UpdatedMs) => {
        const latestExisting = latestTargets.find(t => t.id === targetId);
        if (!latestExisting) return undefined;
        const latestEndpoint = normalizeExternalEndpointUrl(latestExisting.provider, latestExisting.endpointUrl);
        const sameTestedConfig =
          latestExisting.provider === provider &&
          latestEndpoint === endpointUrl &&
          (latestExisting.databaseId || "") === (databaseId || "") &&
          (latestExisting.accessKeyId || "") === (accessKeyId || "") &&
          (latestExisting.region || "") === (region || "") &&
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
