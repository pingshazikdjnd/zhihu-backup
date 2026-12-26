import { AsyncLocalStorage } from "node:async_hooks";
import { validateOutboundUrl } from "../../utils/ssrf.js";
import type {
  ExternalProviderType,
  ExternalStorageTarget,
  ExternalTargetUrlPolicy,
  RemoteSqlOptions,
  RemoteSqlResult,
  RemoteSqlStatement
} from "./types.js";

export const localDevContext = new AsyncLocalStorage<boolean>();

export function resolveEffectiveAllowLocalLoopback(policy?: ExternalTargetUrlPolicy): boolean {
  if (typeof policy?.allowLocalLoopback === "boolean") return policy.allowLocalLoopback;
  return Boolean(localDevContext.getStore());
}

export function parseCloudflareD1DatabaseId(
  databaseId: string | undefined
): { accId: string; dbId: string } | null {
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

/**
 * 归一化外部存储 Endpoint：
 * - Turso 控制台默认给出 `libsql://xxx.turso.io`，Hrana HTTP `/v2/pipeline` 需走 `https://`；
 * - 跨账号 Cloudflare D1 留空时默认 `https://api.cloudflare.com`。
 */
export function normalizeExternalEndpointUrl(
  provider: ExternalProviderType | undefined,
  rawUrl: string | undefined
): string {
  const trimmed = String(rawUrl || "").trim();
  if (provider === "cloudflare_d1" && !trimmed) return "https://api.cloudflare.com";
  if (provider === "turso" && /^libsql:\/\//i.test(trimmed)) {
    return trimmed.replace(/^libsql:\/\//i, "https://");
  }
  return trimmed;
}

export function validateExternalTargetEndpoint(
  target: ExternalStorageTarget,
  policy?: ExternalTargetUrlPolicy
): string | null {
  const rawUrl = normalizeExternalEndpointUrl(target?.provider, target?.endpointUrl);
  if (!rawUrl) return "外部库连接地址为空";
  return validateOutboundUrl(rawUrl, {
    allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy),
    allowHttpPublic: false
  });
}

const DEFAULT_REMOTE_SQL_TIMEOUT_MS = 10_000;
const S3_OFFLOAD_TIMEOUT_MS = 9_000;

function remoteAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason) return new Error(reason);
  return new Error("外部库 SQL 请求已中止");
}

export async function withTimeoutAbort<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function cancelResponseBodyQuietly(res: Response | null | undefined): Promise<void> {
  try {
    await res?.body?.cancel?.();
  } catch { /* ignore */ }
}

export async function readRemoteResponseBody<T>(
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
    res.body?.cancel().catch(() => {});
    if (signal.aborted) throw remoteAbortError(signal.reason);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function toTursoArg(p: unknown) {
  if (p === null || p === undefined) return { type: "null" };
  if (typeof p === "number") {
    return Number.isInteger(p)
      ? { type: "integer", value: String(p) }
      : { type: "float", value: p };
  }
  if (typeof p === "boolean") return { type: "integer", value: p ? "1" : "0" };
  if (p instanceof Uint8Array) {
    let binary = "";
    for (const byte of p) binary += String.fromCharCode(byte);
    return { type: "blob", base64: btoa(binary) };
  }
  return { type: "text", value: String(p) };
}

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

async function executeTursoBatch(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  signal: AbortSignal,
  allowLocalLoopback = false
): Promise<RemoteSqlResult[]> {
  const normalizedBase = normalizeExternalEndpointUrl("turso", target.endpointUrl).replace(/\/+$/, "");
  const url = `${normalizedBase}/v2/pipeline`;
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

export async function executeRemoteSqlBatch(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  opts: RemoteSqlOptions = {}
): Promise<RemoteSqlResult[]> {
  if (!statements.length) return [];
  const endpointErr = validateExternalTargetEndpoint(target, opts);
  if (endpointErr) throw new Error(`外部库连接地址不安全，已拦截：${endpointErr}`);
  const allowLocalLoopback = resolveEffectiveAllowLocalLoopback(opts);
  if (opts.signal?.aborted) throw remoteAbortError(opts.signal.reason);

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

export async function executeRemoteSql(
  target: ExternalStorageTarget,
  sql: string,
  params: unknown[] = [],
  opts: RemoteSqlOptions = {}
): Promise<RemoteSqlResult> {
  const results = await executeRemoteSqlBatch(target, [{ sql, params }], opts);
  return results[0] ?? { rows: [], changes: 0 };
}

const initializedSchemaTargets = new Set<string>();
const missingVersionedContentTableTargets = new Set<string>();
let remoteSchemaCacheGeneration = 0;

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
  // 根评论热度排序复合索引：避免 Turso/外部 D1 在翻页时全扫该篇所有评论（大幅降低 Turso 月度 row reads 消耗）
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_rank ON comments(content_pk, parent_comment_id, is_deleted, is_top DESC, is_featured DESC, likes DESC, id ASC);`,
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
  `CREATE INDEX IF NOT EXISTS idx_ext_comment_threads_incomplete ON comment_threads(content_pk, is_complete, root_id);`,
  `CREATE TABLE IF NOT EXISTS child_comment_blobs (
    root_id TEXT PRIMARY KEY,
    content_pk TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ext_child_comment_blobs_content ON child_comment_blobs(content_pk);`,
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

export async function ensureRemoteCommentSchema(
  target: ExternalStorageTarget,
  policy?: ExternalTargetUrlPolicy
): Promise<void> {
  if (target.provider !== "turso" && target.provider !== "cloudflare_d1") return;
  const endpointErr = validateExternalTargetEndpoint(target, policy);
  if (endpointErr) throw new Error(`外部库连接地址不安全，已拦截：${endpointErr}`);
  const key = remoteSchemaCacheKey(target);
  if (initializedSchemaTargets.has(key)) return;
  await executeRemoteSqlBatch(
    target,
    REMOTE_SCHEMA_STATEMENTS.map(sql => ({ sql })),
    policy
  );
  initializedSchemaTargets.add(key);
  missingVersionedContentTableTargets.delete(key);
  remoteSchemaCacheGeneration += 1;
}

export function resetRemoteSchemaCache(): void {
  initializedSchemaTargets.clear();
  missingVersionedContentTableTargets.clear();
  remoteSchemaCacheGeneration += 1;
}

function s3OffloadBase(target: ExternalStorageTarget): string | null {
  const bucketName = (target.databaseId || "").trim().replace(/^\/+|\/+$/g, "");
  if (!bucketName) return null;
  return `${target.endpointUrl.replace(/\/+$/, "")}/${encodeURIComponent(bucketName)}`;
}

/** 统一处理 content_blob_versions -> content_blobs -> 跨 isolate 重探的三段式查询 */
async function queryVersionedWithLegacyFallback<T>(
  target: ExternalStorageTarget,
  policy: ExternalTargetUrlPolicy | undefined,
  versionedQuery: { sql: string; params: unknown[] },
  legacyQuery: { sql: string; params: unknown[] },
  extract: (rows: Record<string, any>[]) => T | null
): Promise<T | null> {
  const schemaKey = remoteSchemaCacheKey(target);
  const skippedVersioned = missingVersionedContentTableTargets.has(schemaKey);

  if (!skippedVersioned) {
    const schemaGen = remoteSchemaCacheGeneration;
    try {
      const res = await executeRemoteSql(target, versionedQuery.sql, versionedQuery.params, policy);
      const val = extract(res.rows);
      if (val !== null) return val;
    } catch (err) {
      if (isNoSuchTableError(err)) markVersionedContentTableMissing(schemaKey, schemaGen);
    }
  }

  try {
    const res = await executeRemoteSql(target, legacyQuery.sql, legacyQuery.params, policy);
    const val = extract(res.rows);
    if (val !== null) return val;
  } catch { /* fallback to re-probe if versioned was skipped */ }

  if (skippedVersioned) {
    const reProbeGen = remoteSchemaCacheGeneration;
    try {
      const res = await executeRemoteSql(target, versionedQuery.sql, versionedQuery.params, policy);
      missingVersionedContentTableTargets.delete(schemaKey);
      remoteSchemaCacheGeneration += 1;
      return extract(res.rows);
    } catch (err) {
      if (isNoSuchTableError(err)) markVersionedContentTableMissing(schemaKey, reProbeGen);
    }
  }

  return null;
}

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

  const hit = await queryVersionedWithLegacyFallback<boolean>(
    target,
    policy,
    { sql: `SELECT 1 AS hit FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`, params: [pk, hash] },
    { sql: `SELECT 1 AS hit FROM content_blobs WHERE pk = ? AND content_hash = ? LIMIT 1`, params: [pk, hash] },
    rows => (rows.length > 0 ? true : null)
  );
  return hit === true;
}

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

  const extractHtml = (rows: Record<string, any>[]) => {
    const html = rows[0]?.content_html;
    return typeof html === "string" && html ? html : null;
  };

  if (hash) {
    return queryVersionedWithLegacyFallback(
      target,
      policy,
      { sql: `SELECT content_html FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`, params: [pk, hash] },
      { sql: `SELECT content_html FROM content_blobs WHERE pk = ? AND (content_hash = ? OR content_hash IS NULL OR content_hash = '') LIMIT 1`, params: [pk, hash] },
      extractHtml
    );
  }
  return queryVersionedWithLegacyFallback(
    target,
    policy,
    { sql: `SELECT content_html FROM content_blob_versions WHERE pk = ? ORDER BY updated_at DESC LIMIT 1`, params: [pk] },
    { sql: `SELECT content_html FROM content_blobs WHERE pk = ? LIMIT 1`, params: [pk] },
    extractHtml
  );
}
