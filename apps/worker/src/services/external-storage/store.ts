import { db, requestScopeContext } from "../../db.js";
import { withKeyLock } from "../lock.js";
import {
  DEFAULT_STORAGE_ROLE,
  EXTERNAL_TARGETS_KEY,
  ExternalTargetsConflictError,
  MAX_EXTERNAL_TARGETS,
  R2_EXTERNAL_TARGETS_KEY,
  VALID_PROVIDERS,
  VALID_SYNC_SCOPES,
  isObjectStorageProvider,
  normalizeOverflowThreshold,
  normalizeStorageRole,
  type ExternalStorageTarget,
  type ExternalSyncScope,
  type ExternalTargetUrlPolicy
} from "./types.js";
import { validateExternalTargetEndpoint } from "./remote-sql.js";

const EXTERNAL_TARGETS_CACHE_TTL_MS = 60_000;
const EXTERNAL_TARGETS_LOCK_KEY = "external_storage_targets";
const EXTERNAL_TARGETS_MAX_CAS_RETRIES = 2;
const MAIN_COMMENT_COUNT_TTL_MS = 5 * 60_000;
const MAIN_COMMENT_COUNT_R2_REUSE_MS = 6 * 60 * 60_000;
const MAIN_COMMENT_COUNT_ERROR_COOLDOWN_MS = 60_000;
const R2_STATS_CACHE_KEY = "meta/stats_cache.json";
const EXTERNAL_WRITE_QUARANTINE_MS = 10 * 60_000;
const EXTERNAL_WRITE_FULL_ERROR_THRESHOLD = 2;
const EXTERNAL_WRITE_FAILURE_THRESHOLD = 3;
const QUOTA_OR_FULL_ERROR_RE =
  /quota|exceeded|sqlite_full|disk\s+full|database\s+is\s+full|storage\s+limit|max.*size|read-only|readonly|insufficient\s+storage|\b(?:402|413|507)\b/i;

type WriteCircuitEntry = {
  consecutiveFailures: number;
  fullErrorCount: number;
  quarantinedUntil: number;
  updatedAt: string;
};

const writeCircuitState = new Map<string, WriteCircuitEntry>();

let cachedExternalTargets: {
  at: number;
  list: ExternalStorageTarget[];
  d1UpdatedAt: string | null;
  r2Etag: string | null | undefined;
  r2UpdatedMs: number;
  configVersion: string;
  hasBucket: boolean;
} | null = null;
let lastExternalTargetsWriteMs = 0;
let targetsCacheGeneration = 0;
let cachedMainCommentCount: { at: number; count: number; configVersion: string } | null = null;
let mainCommentCountErrorCooldownUntil = 0;

export function hasWarmExternalTargetsCache(): boolean {
  return Boolean(cachedExternalTargets && Date.now() - cachedExternalTargets.at < EXTERNAL_TARGETS_CACHE_TTL_MS);
}

export function invalidateExternalTargetsCache(): void {
  cachedExternalTargets = null;
  targetsCacheGeneration += 1;
}

export function isQuotaOrFullWriteError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return QUOTA_OR_FULL_ERROR_RE.test(msg);
}

export function isExternalWriteQuarantined(
  target: Pick<ExternalStorageTarget, "id" | "updatedAt"> | string,
  nowMs = Date.now()
): boolean {
  const targetId = typeof target === "string" ? target : target.id;
  const targetUpdatedAt = typeof target === "string" ? undefined : target.updatedAt;
  const entry = writeCircuitState.get(targetId);
  if (!entry) return false;
  if (targetUpdatedAt !== undefined && entry.updatedAt !== targetUpdatedAt) {
    // 配置经编辑/启用/切换后 updatedAt 发生变化，立即解除旧熔断
    writeCircuitState.delete(targetId);
    return false;
  }
  if (entry.quarantinedUntil <= 0) return false;
  if (nowMs >= entry.quarantinedUntil) {
    // 冷却窗口结束：允许一次半开试探，清零 quarantinedUntil 但保留计数直到成功才彻底恢复
    entry.quarantinedUntil = 0;
    return false;
  }
  return true;
}

export function recordExternalWriteSuccess(target: Pick<ExternalStorageTarget, "id"> | string): void {
  const targetId = typeof target === "string" ? target : target.id;
  writeCircuitState.delete(targetId);
}

export function recordExternalWriteFailure(
  target: Pick<ExternalStorageTarget, "id" | "updatedAt"> | string,
  err: unknown,
  nowMs = Date.now()
): boolean {
  const targetId = typeof target === "string" ? target : target.id;
  const targetUpdatedAt = typeof target === "string" ? "" : target.updatedAt;
  const prev = writeCircuitState.get(targetId);
  const effectivePrev =
    prev && (targetUpdatedAt === "" || prev.updatedAt === targetUpdatedAt)
      ? prev
      : { consecutiveFailures: 0, fullErrorCount: 0, quarantinedUntil: 0, updatedAt: targetUpdatedAt };
  const isFull = isQuotaOrFullWriteError(err);
  const consecutiveFailures = effectivePrev.consecutiveFailures + 1;
  const fullErrorCount = isFull ? effectivePrev.fullErrorCount + 1 : effectivePrev.fullErrorCount;
  const shouldTrip =
    fullErrorCount >= EXTERNAL_WRITE_FULL_ERROR_THRESHOLD ||
    consecutiveFailures >= EXTERNAL_WRITE_FAILURE_THRESHOLD;
  const quarantinedUntil = shouldTrip ? nowMs + EXTERNAL_WRITE_QUARANTINE_MS : effectivePrev.quarantinedUntil;
  writeCircuitState.set(targetId, {
    consecutiveFailures,
    fullErrorCount,
    quarantinedUntil,
    updatedAt: targetUpdatedAt
  });
  return shouldTrip;
}

export function resetExternalWriteCircuitBreakers(targetId?: string): void {
  if (targetId) writeCircuitState.delete(targetId);
  else writeCircuitState.clear();
}

export function invalidateMainCommentCountCache(): void {
  cachedMainCommentCount = null;
  mainCommentCountErrorCooldownUntil = 0;
}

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

function readR2ObjectEtag(obj: any): string | undefined {
  if (!obj) return undefined;
  if (typeof obj.etag === "string" && obj.etag) return obj.etag;
  if (typeof obj.httpEtag === "string") {
    const stripped = obj.httpEtag.trim().replace(/^"+|"+$/g, "");
    if (stripped) return stripped;
  }
  return undefined;
}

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

export async function readExternalTargetsWithVersion(
  bucket?: any
): Promise<{
  targets: ExternalStorageTarget[];
  d1UpdatedAt: string | null;
  r2Etag: string | null | undefined;
  r2UpdatedMs: number;
  d1ReadErr?: unknown;
  r2ReadErr?: unknown;
  r2Corrupt: boolean;
  configVersion: string;
}> {
  if (
    cachedExternalTargets &&
    Date.now() - cachedExternalTargets.at < EXTERNAL_TARGETS_CACHE_TTL_MS &&
    (!bucket || cachedExternalTargets.hasBucket)
  ) {
    return {
      targets: cloneTargets(cachedExternalTargets.list),
      d1UpdatedAt: cachedExternalTargets.d1UpdatedAt,
      r2Etag: cachedExternalTargets.r2Etag,
      r2UpdatedMs: cachedExternalTargets.r2UpdatedMs,
      d1ReadErr: null,
      r2ReadErr: null,
      r2Corrupt: false,
      configVersion: cachedExternalTargets.configVersion
    };
  }
  // 仅在当前请求作用域（requestScopeContext）内合并并发读，严禁模块级跨请求共享未决 D1/R2 I/O Promise
  // （Cloudflare Workers IoContext 隔离：不同 HTTP 请求各持有独立 Map，绝不互相连坐或触发跨请求 I/O 崩溃）。
  const readGen = targetsCacheGeneration;
  const reqScope = requestScopeContext.getStore();
  type InFlightEntry = {
    gen: number;
    bucket: unknown;
    promise: Promise<{
      targets: ExternalStorageTarget[];
      d1UpdatedAt: string | null;
      r2Etag: string | null | undefined;
      r2UpdatedMs: number;
      d1ReadErr?: unknown;
      r2ReadErr?: unknown;
      r2Corrupt: boolean;
      configVersion: string;
    }>;
  };
  const IN_FLIGHT_KEY = "external_targets_in_flight_read";
  const existingInFlight = reqScope?.get(IN_FLIGHT_KEY) as InFlightEntry | undefined;
  if (existingInFlight && existingInFlight.gen === readGen && existingInFlight.bucket === bucket) {
    const shared = await existingInFlight.promise;
    return { ...shared, targets: cloneTargets(shared.targets) };
  }

  const readPromise = (async () => {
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
    let r2Etag: string | null | undefined;
    let r2ReadErr: unknown = null;
    let r2Corrupt = false;
    if (bucket) {
      try {
        const obj = await bucket.get(R2_EXTERNAL_TARGETS_KEY);
        if (obj) {
          r2Etag = readR2ObjectEtag(obj);
          const rawText = await obj.text();
          try {
            const parsed = JSON.parse(rawText);
            if (Array.isArray(parsed)) {
              r2Targets = parsed;
              r2UpdatedMs = resolveTargetsUpdatedMs(
                parsed,
                obj.customMetadata?.updatedAt ?? obj.uploaded
              );
            } else {
              r2Corrupt = true;
            }
          } catch (parseErr) {
            if (parseErr instanceof SyntaxError) {
              // R2 对象体 JSON 损坏：保留已读 etag 且不标记为 IO 故障，允许 CAS 覆写自愈
              r2Corrupt = true;
              console.warn("[external-targets] R2 targets JSON corrupted; preserving etag for CAS recovery:", parseErr.message);
            } else {
              throw parseErr;
            }
          }
        } else {
          r2Etag = null;
        }
      } catch (err) {
        r2Etag = undefined;
        r2ReadErr = err;
      }
    }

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
        storageRole: normalizeStorageRole(raw.storageRole),
        overflowThresholdRows: normalizeOverflowThreshold(raw.overflowThresholdRows),
        endpointUrl: String(raw.endpointUrl || "").trim(),
        databaseId: raw.databaseId ? String(raw.databaseId).trim() : undefined,
        accessKeyId: raw.accessKeyId ? String(raw.accessKeyId).trim() : undefined,
        region: raw.region ? String(raw.region).trim() : undefined,
        authToken: raw.authToken ? String(raw.authToken).trim() : undefined,
        createdAt: raw.createdAt || new Date().toISOString(),
        updatedAt: raw.updatedAt || new Date().toISOString(),
        lastTestAt: raw.lastTestAt ?? null,
        lastTestOk: raw.lastTestOk ?? null,
        lastTestMsg: raw.lastTestMsg ?? null
      });
      if (cleaned.length >= MAX_EXTERNAL_TARGETS) break;
    }

    const allReadsFailed = Boolean(d1ReadErr) && (!bucket || Boolean(r2ReadErr));
    const anyReadFailed = Boolean(d1ReadErr) || Boolean(r2ReadErr);
    const configVersion = computeExternalTargetsVersion(cleaned, d1UpdatedAt, r2Etag);
    if (!anyReadFailed && !r2Corrupt && readGen === targetsCacheGeneration) {
      cachedExternalTargets = {
        at: Date.now(),
        list: cloneTargets(cleaned),
        d1UpdatedAt,
        r2Etag,
        r2UpdatedMs,
        configVersion,
        hasBucket: Boolean(bucket)
      };
    }
    return {
      targets: allReadsFailed ? [] : cleaned,
      d1UpdatedAt,
      r2Etag,
      r2UpdatedMs,
      d1ReadErr,
      r2ReadErr,
      r2Corrupt,
      configVersion
    };
  })();

  if (reqScope) {
    reqScope.set(IN_FLIGHT_KEY, { gen: readGen, bucket, promise: readPromise });
  }
  try {
    const res = await readPromise;
    return { ...res, targets: cloneTargets(res.targets) };
  } finally {
    const current = reqScope?.get(IN_FLIGHT_KEY) as InFlightEntry | undefined;
    if (current?.promise === readPromise) {
      reqScope?.delete(IN_FLIGHT_KEY);
    }
  }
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
  const saved = targets.slice(0, MAX_EXTERNAL_TARGETS);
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

  if (hasExpectedR2Etag && typeof bucket.head === "function") {
    let headObj: any;
    let headChecked = false;
    try {
      headObj = await bucket.head(R2_EXTERNAL_TARGETS_KEY);
      headChecked = true;
    } catch { /* ignore */ }
    if (headChecked) {
      const currentR2Etag = headObj ? readR2ObjectEtag(headObj) : null;
      const etagMismatch = opts!.expectedR2Etag === null
        ? headObj !== null
        : (currentR2Etag !== undefined && currentR2Etag !== opts!.expectedR2Etag);
      if (etagMismatch) {
        invalidateExternalTargetsCache();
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
    if (d1Changes === 0) d1Conflict = true;
  } catch (err) {
    d1Err = err;
  }

  if (d1Err === null && d1Conflict) {
    invalidateExternalTargetsCache();
    throw new ExternalTargetsConflictError();
  }

  let r2Ok = false;
  let r2Err: unknown = null;
  let r2Conflict = false;
  let nextR2Etag: string | undefined;
  if (bucket) {
    if (d1Err !== null && hasExpected && opts?.expectedR2Etag === undefined) {
      invalidateExternalTargetsCache();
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
        } catch { /* ignore */ }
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
      invalidateExternalTargetsCache();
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
    invalidateExternalTargetsCache();
    throw new ExternalTargetsConflictError();
  }
  if (d1Err && (!bucket || !r2Ok)) {
    invalidateExternalTargetsCache();
    throw d1Err instanceof Error ? d1Err : (r2Err instanceof Error ? r2Err : new Error("保存外部存储目标失败"));
  }

  invalidateMainCommentCountCache();
  if (bucket && !r2Ok && r2Err !== null) {
    console.warn("[external-targets] R2 mirror write failed after D1 write:", r2Err);
    invalidateExternalTargetsCache();
    return;
  }
  const savedD1UpdatedAt = d1Err ? (opts?.expectedUpdatedAt ?? null) : now;
  targetsCacheGeneration += 1;
  cachedExternalTargets = {
    at: Date.now(),
    list: cloneTargets(saved),
    d1UpdatedAt: savedD1UpdatedAt,
    r2Etag: nextR2Etag,
    r2UpdatedMs: r2Ok ? writeMs : expectedR2Ms,
    configVersion: computeExternalTargetsVersion(saved, savedD1UpdatedAt, nextR2Etag),
    hasBucket: Boolean(bucket)
  };
}

export async function runWithExternalTargetsCas<T>(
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

      const unconfirmedR2 = Boolean(
        bucket && (r2ReadErr !== null || (attempt > 0 && sawR2Etag && r2Etag === undefined))
      );
      if (unconfirmedR2) {
        invalidateExternalTargetsCache();
        if (d1ReadErr !== null) {
          throw d1ReadErr instanceof Error ? d1ReadErr : new Error("保存外部存储目标失败");
        }
        if (attempt < EXTERNAL_TARGETS_MAX_CAS_RETRIES) continue;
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

async function readCommentCountFromR2StatsSnapshot(bucket: any): Promise<number | null> {
  if (!bucket) return null;
  try {
    const obj = await bucket.get(R2_STATS_CACHE_KEY);
    if (!obj) return null;
    const parsed = JSON.parse(await obj.text()) as {
      data?: { main_total_comments?: unknown; total_comments?: unknown; comments_counted_at?: unknown };
    };
    const rawMain = parsed?.data?.main_total_comments;
    const total = Number(
      rawMain !== undefined && rawMain !== null && rawMain !== ""
        ? rawMain
        : parsed?.data?.total_comments
    );
    const countedAt = Number(parsed?.data?.comments_counted_at);
    const ageMs = Date.now() - countedAt;
    if (
      Number.isFinite(total) &&
      total >= 0 &&
      Number.isFinite(countedAt) &&
      ageMs >= -60_000 &&
      ageMs < MAIN_COMMENT_COUNT_R2_REUSE_MS
    ) {
      return total;
    }
  } catch { /* ignore */ }
  return null;
}

async function getMainCommentRowCount(bucket: any, configVersion = ""): Promise<number> {
  const now = Date.now();
  if (
    cachedMainCommentCount &&
    cachedMainCommentCount.configVersion === configVersion &&
    now - cachedMainCommentCount.at < MAIN_COMMENT_COUNT_TTL_MS
  ) {
    return cachedMainCommentCount.count;
  }
  if (now < mainCommentCountErrorCooldownUntil) {
    return cachedMainCommentCount?.count ?? Number.MAX_SAFE_INTEGER;
  }

  // 冷启动优先复用 meta/stats_cache.json 6 小时内的评论计数，避免并发触发 280 万行全表 COUNT(*)
  const snapshotCount = await readCommentCountFromR2StatsSnapshot(bucket);
  if (snapshotCount !== null) {
    cachedMainCommentCount = { at: now, count: snapshotCount, configVersion };
    mainCommentCountErrorCooldownUntil = 0;
    return snapshotCount;
  }

  try {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM comments`).get<{ n: number }>();
    const count = Number(row?.n ?? 0) || 0;
    cachedMainCommentCount = { at: Date.now(), count, configVersion };
    mainCommentCountErrorCooldownUntil = 0;
    return count;
  } catch {
    mainCommentCountErrorCooldownUntil = Date.now() + MAIN_COMMENT_COUNT_ERROR_COOLDOWN_MS;
    // 瞬时超时时保留上次已知行数；冷启动无缓存时 fail-safe 返回 MAX_SAFE_INTEGER 维持溢出保护，避免持续雪崩打垮主 D1
    return cachedMainCommentCount?.count ?? Number.MAX_SAFE_INTEGER;
  }
}

export function supportsSyncOffload(target: ExternalStorageTarget, scope: ExternalSyncScope): boolean {
  const sqlite = target.provider === "turso" || target.provider === "cloudflare_d1";
  const objStore = isObjectStorageProvider(target.provider);
  if (scope === "images") return objStore;
  if (scope === "contents") return sqlite || objStore;
  return scope === "comments" ? sqlite : false;
}

export async function resolveActiveOffloadTargets(
  bucket: any,
  scope: ExternalSyncScope,
  policy?: ExternalTargetUrlPolicy,
  opts?: { excludeQuarantined?: boolean }
): Promise<ExternalStorageTarget[]> {
  const { targets, configVersion } = await readExternalTargetsWithVersion(bucket).catch(() => ({
    targets: [] as ExternalStorageTarget[],
    configVersion: ""
  }));
  const active: ExternalStorageTarget[] = [];
  let cachedMainCount: number | null = null;
  for (const target of targets) {
    if (!target.enabled) continue;
    if (!Array.isArray(target.syncScopes) || !target.syncScopes.includes(scope)) continue;
    if (!supportsSyncOffload(target, scope)) continue;
    if (opts?.excludeQuarantined && isExternalWriteQuarantined(target)) continue;
    const endpointErr = validateExternalTargetEndpoint(target, policy);
    if (endpointErr) {
      console.warn(`[external-offload] skip unsafe target ${target.name || target.id}: ${endpointErr}`);
      continue;
    }
    const role = target.storageRole || DEFAULT_STORAGE_ROLE;
    if (role === "offload") {
      active.push(target);
      continue;
    }
    if (role === "mirror" || role === "archive") continue;
    // 图片或对象存储不按主 D1 评论行数驱动 overflow，避免图片路径误打 comments COUNT(*)
    if (scope === "images" || isObjectStorageProvider(target.provider)) continue;
    const threshold = normalizeOverflowThreshold(target.overflowThresholdRows);
    if (cachedMainCount === null) {
      cachedMainCount = await getMainCommentRowCount(bucket, configVersion);
    }
    if (cachedMainCount >= threshold) active.push(target);
  }
  return active;
}

export async function resolveActiveOffloadTarget(
  bucket: any,
  scope: ExternalSyncScope,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget | null> {
  const active = await resolveActiveOffloadTargets(bucket, scope, policy);
  return active[0] ?? null;
}

/**
 * 可读目标排序：活跃写入库（offload/overflow）优先于已满只读归档（archive），
 * 活跃库保持添加正序与写入顺延顺序一致；归档库按最新添加倒序优先，避免旧归档分片遮蔽新分片。
 */
function sortReadableTargets(targets: ExternalStorageTarget[]): ExternalStorageTarget[] {
  const rank = (role: string | undefined): number => {
    if (role === "offload" || role === "overflow" || !role) return 0;
    if (role === "archive") return 1;
    return 2;
  };
  return targets
    .map((target, index) => ({ target, index, r: rank(target.storageRole) }))
    .sort((a, b) => {
      if (a.r !== b.r) return a.r - b.r;
      return a.r === 0 ? a.index - b.index : b.index - a.index;
    })
    .map(item => item.target);
}

function filterReadableCommentOffloadTargets(
  targets: ExternalStorageTarget[],
  policy?: ExternalTargetUrlPolicy
): ExternalStorageTarget[] {
  return sortReadableTargets(
    targets.filter(t =>
      t.enabled &&
      Array.isArray(t.syncScopes) &&
      t.syncScopes.includes("comments") &&
      (t.provider === "turso" || t.provider === "cloudflare_d1") &&
      (t.storageRole || DEFAULT_STORAGE_ROLE) !== "mirror" &&
      !validateExternalTargetEndpoint(t, policy)
    )
  );
}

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
      partialFailure: anyReadFailed || Boolean(result.r2Corrupt)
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

function filterReadableContentOffloadTargets(
  targets: ExternalStorageTarget[],
  policy?: ExternalTargetUrlPolicy
): ExternalStorageTarget[] {
  return sortReadableTargets(
    targets.filter(t =>
      t.enabled &&
      Array.isArray(t.syncScopes) &&
      t.syncScopes.includes("contents") &&
      (t.provider === "turso" || t.provider === "cloudflare_d1" || isObjectStorageProvider(t.provider)) &&
      (t.storageRole || DEFAULT_STORAGE_ROLE) !== "mirror" &&
      !validateExternalTargetEndpoint(t, policy)
    )
  );
}

export async function listReadableContentOffloadTargetsWithStatus(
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
      targets: filterReadableContentOffloadTargets(result.targets, policy),
      failed: false,
      partialFailure: anyReadFailed || Boolean(result.r2Corrupt)
    };
  } catch {
    return { targets: [], failed: true, partialFailure: true };
  }
}

export async function listReadableContentOffloadTargets(
  bucket: any,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget[]> {
  const { targets } = await listReadableContentOffloadTargetsWithStatus(bucket, policy);
  return targets;
}

/** 列出所有可读的外部对象存储图片目标及发现状态（供 /api/images/* 决定是否可安全写入 404 负缓存） */
export async function listReadableImageOffloadTargetsWithStatus(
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
      targets: sortReadableTargets(
        result.targets.filter(t =>
          t.enabled &&
          Array.isArray(t.syncScopes) &&
          t.syncScopes.includes("images") &&
          isObjectStorageProvider(t.provider) &&
          !validateExternalTargetEndpoint(t, policy)
        )
      ),
      failed: false,
      partialFailure: anyReadFailed || Boolean(result.r2Corrupt)
    };
  } catch {
    return { targets: [], failed: true, partialFailure: true };
  }
}

/** 列出所有可读的外部对象存储图片目标（供 /api/images/* 在主 R2 未命中时透明回读） */
export async function listReadableImageOffloadTargets(
  bucket: any,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget[]> {
  const { targets } = await listReadableImageOffloadTargetsWithStatus(bucket, policy);
  return targets;
}

/** 列出启用了图片镜像双写的外部对象存储目标 */
export async function listImageMirrorTargets(
  bucket: any,
  policy?: ExternalTargetUrlPolicy
): Promise<ExternalStorageTarget[]> {
  const targets = await getExternalTargetsRaw(bucket).catch(() => [] as ExternalStorageTarget[]);
  return targets.filter(t =>
    t.enabled &&
    Array.isArray(t.syncScopes) &&
    t.syncScopes.includes("images") &&
    isObjectStorageProvider(t.provider) &&
    (t.storageRole || DEFAULT_STORAGE_ROLE) === "mirror" &&
    !validateExternalTargetEndpoint(t, policy)
  );
}
