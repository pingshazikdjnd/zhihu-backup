import { validateOutboundUrl } from "../../utils/ssrf.js";
import {
  cancelResponseBodyQuietly,
  localDevContext,
  readRemoteResponseBody,
  redactSecret,
  remoteAbortError,
  resolveEffectiveAllowLocalLoopback,
  withTimeoutAbort
} from "./http-utils.js";
import {
  isObjectStorageProvider,
  normalizeExternalEndpointUrl,
  type ExternalStorageTarget,
  type ExternalTargetUrlPolicy,
  type RemoteSqlOptions,
  type RemoteSqlResult,
  type RemoteSqlStatement
} from "./types.js";
import {
  getExternalObjectText,
  headExternalObject,
  putExternalObject
} from "./s3-client.js";

export {
  cancelResponseBodyQuietly,
  localDevContext,
  normalizeExternalEndpointUrl,
  readRemoteResponseBody,
  redactSecret,
  resolveEffectiveAllowLocalLoopback,
  withTimeoutAbort
};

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
const REMOTE_SCHEMA_TIMEOUT_MS = 25_000;
const D1_DEFAULT_READ_CONCURRENCY = 4;
const D1_MAX_BATCH_CONCURRENCY = 6;
const READ_ONLY_SQL_RE = /^\s*(?:SELECT|PRAGMA|WITH\b[\s\S]*?\bSELECT)\b/i;

function toTursoArg(p: unknown) {
  if (p === null || p === undefined) return { type: "null" };
  if (typeof p === "bigint") return { type: "integer", value: p.toString() };
  if (typeof p === "number") {
    if (!Number.isFinite(p)) return { type: "null" };
    return Number.isSafeInteger(p)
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

function parseTursoExecuteResult(first: any, index: number, secret?: string): RemoteSqlResult {
  if (!first) throw new Error(`Turso 返回缺少 results[${index}]`);
  if (first.type === "error") {
    throw new Error(`Turso SQL 错误: ${redactSecret(JSON.stringify(first.error ?? first), secret).slice(0, 180)}`);
  }
  if (
    first.type !== "ok" ||
    !first.response ||
    typeof first.response !== "object" ||
    first.response.type !== "execute" ||
    !first.response.result ||
    typeof first.response.result !== "object"
  ) {
    throw new Error(
      `Turso 响应帧格式异常 (results[${index}].type=${String(first.type ?? "unknown")}): ${redactSecret(JSON.stringify(first), secret).slice(0, 180)}`
    );
  }
  const result = first.response.result;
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
    throw new Error(`Turso ${res.status}: ${redactSecret(text, target.authToken).slice(0, 180)}`);
  }
  let json: any = null;
  try {
    json = await readRemoteResponseBody(res, signal, () => res.json());
  } catch (err) {
    if (signal.aborted) throw err;
  }
  const results = Array.isArray(json?.results) ? json.results : [];
  return statements.map((_, i) => parseTursoExecuteResult(results[i], i, target.authToken));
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
  const base = normalizeExternalEndpointUrl("cloudflare_d1", target.endpointUrl)
    .replace(/\/+$/, "")
    .replace(/\/client\/v4$/i, "");
  const url = `${base}/client/v4/accounts/${encodeURIComponent(ids.accId)}/d1/database/${encodeURIComponent(ids.dbId)}/query`;
  const urlErr = validateOutboundUrl(url, { allowLocalLoopback, allowHttpPublic: false });
  if (urlErr) throw new Error(`Cloudflare D1 请求地址不安全，已拦截：${urlErr}`);
  const payload = params.length > 0
    ? { sql, params: params.map(p => (p === undefined ? null : p)) }
    : { sql };
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      ...(target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {})
    },
    body: JSON.stringify(payload),
    signal
  });
  if (!res.ok) {
    let text = "";
    try {
      text = await readRemoteResponseBody(res, signal, () => res.text());
    } catch (err) {
      if (signal.aborted) throw err;
    }
    throw new Error(`Cloudflare D1 ${res.status}: ${redactSecret(text, target.authToken).slice(0, 180)}`);
  }
  let json: any = null;
  try {
    json = await readRemoteResponseBody(res, signal, () => res.json());
  } catch (err) {
    if (signal.aborted) throw err;
  }
  if (!json || typeof json !== "object" || json.success !== true || !Array.isArray(json.result)) {
    throw new Error(
      `Cloudflare D1 错误: ${redactSecret(JSON.stringify(json?.errors || json || "invalid JSON response"), target.authToken).slice(0, 180)}`
    );
  }
  const first = json.result[0];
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
      const requestedConcurrency =
        typeof opts.concurrency === "number" && Number.isFinite(opts.concurrency)
          ? Math.min(Math.max(Math.trunc(opts.concurrency), 1), D1_MAX_BATCH_CONCURRENCY)
          : 0;
      const allReadOnly = statements.length > 1 && statements.every(s => READ_ONLY_SQL_RE.test(s.sql));
      const poolSize = requestedConcurrency > 0
        ? Math.min(requestedConcurrency, statements.length)
        : allReadOnly
        ? Math.min(D1_DEFAULT_READ_CONCURRENCY, statements.length)
        : 1;
      if (poolSize <= 1) {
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
      const results = new Array<RemoteSqlResult>(statements.length);
      let nextIdx = 0;
      let firstError: unknown = null;
      const workers = Array.from({ length: poolSize }, async () => {
        while (true) {
          if (firstError !== null || controller.signal.aborted) return;
          const idx = nextIdx++;
          if (idx >= statements.length) return;
          const statement = statements[idx];
          try {
            results[idx] = await executeD1Statement(
              target,
              statement.sql,
              statement.params ?? [],
              controller.signal,
              allowLocalLoopback
            );
          } catch (err) {
            if (firstError === null) {
              firstError = err;
              controller.abort(err);
            }
            return;
          }
        }
      });
      await Promise.all(workers);
      if (firstError !== null) throw firstError;
      if (controller.signal.aborted) throw remoteAbortError(controller.signal.reason);
      return results;
    }
    throw new Error(`外部存储类型 ${target.provider} 不支持远程 SQL`);
  } catch (err) {
    if (isNoSuchTableError(err)) {
      initializedSchemaTargets.delete(remoteSchemaCacheKey(target));
    }
    throw err;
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
    is_collapsed INTEGER NOT NULL DEFAULT 0,
    is_reviewing INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT,
    child_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_parent_nonnull ON comments(parent_comment_id) WHERE parent_comment_id IS NOT NULL;`,
  // 根评论热度排序复合索引：精确匹配 ORDER BY is_top DESC, likes DESC, id DESC，
  // 避免 Turso/外部 D1 在翻页时全扫该篇所有评论产生 TEMP B-TREE（大幅降低 Turso 月度 row reads 消耗）
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_rank ON comments(content_pk, parent_comment_id, is_deleted, is_top DESC, is_featured DESC, likes DESC, id ASC);`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_rank_v2 ON comments(content_pk, parent_comment_id, is_top DESC, likes DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_ext_comments_root_live_rank ON comments(content_pk, parent_comment_id, is_deleted, is_top DESC, likes DESC, id DESC);`,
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

export function isNoSuchTableError(err: unknown): boolean {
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
  const schemaSqlList = [`PRAGMA table_info(comments)`, ...REMOTE_SCHEMA_STATEMENTS];
  const statements: RemoteSqlStatement[] = target.provider === "cloudflare_d1"
    ? [{ sql: schemaSqlList.map(s => s.trim().replace(/;+$/, "")).join(";\n") + ";" }]
    : schemaSqlList.map(sql => ({ sql }));
  const schemaResults = await executeRemoteSqlBatch(target, statements, {
    ...policy,
    timeoutMs: REMOTE_SCHEMA_TIMEOUT_MS
  });
  // PRAGMA table_info(comments) 位于语句 0：
  // - 全新库返回 0 行（紧随其后的 CREATE TABLE 已自带 is_collapsed / is_reviewing），无需额外 ALTER；
  // - 既有现代库已含两列，无需额外 ALTER；
  // - 仅既有旧库（已有列但缺 is_collapsed / is_reviewing）按需幂等补列，消除每次冷启动的 2 次串行 HTTP 往返。
  const existingCols = new Set(
    (schemaResults[0]?.rows ?? [])
      .map(row => String(row?.name ?? "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (existingCols.size > 0) {
    const alterSpecs: Array<{ col: string; sql: string }> = [
      { col: "is_collapsed", sql: `ALTER TABLE comments ADD COLUMN is_collapsed INTEGER NOT NULL DEFAULT 0` },
      { col: "is_reviewing", sql: `ALTER TABLE comments ADD COLUMN is_reviewing INTEGER NOT NULL DEFAULT 0` }
    ];
    for (const spec of alterSpecs) {
      if (existingCols.has(spec.col)) continue;
      try {
        await executeRemoteSql(target, spec.sql, [], policy);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        if (!/duplicate column/i.test(msg)) throw err;
      }
    }
  }
  initializedSchemaTargets.add(key);
  missingVersionedContentTableTargets.delete(key);
  remoteSchemaCacheGeneration += 1;
}

/** 远程 SQL 写入带 no such table 自愈：表重建后清缓存、重建 schema 并重试一次 */
export async function executeRemoteSqlWriteWithSchemaRecovery(
  target: ExternalStorageTarget,
  statements: RemoteSqlStatement[],
  opts: RemoteSqlOptions = {}
): Promise<RemoteSqlResult[]> {
  try {
    return await executeRemoteSqlBatch(target, statements, opts);
  } catch (err) {
    if (!isNoSuchTableError(err)) throw err;
    initializedSchemaTargets.delete(remoteSchemaCacheKey(target));
    await ensureRemoteCommentSchema(target, opts);
    return await executeRemoteSqlBatch(target, statements, opts);
  }
}

export function resetRemoteSchemaCache(): void {
  initializedSchemaTargets.clear();
  missingVersionedContentTableTargets.clear();
  remoteSchemaCacheGeneration += 1;
}

/** 统一处理 content_blob_versions -> content_blobs -> 跨 isolate 重探的三段式查询 */
async function queryVersionedWithLegacyFallback<T>(
  target: ExternalStorageTarget,
  sqlOpts: RemoteSqlOptions & { throwOnTransportError?: boolean },
  versionedQuery: { sql: string; params: unknown[] },
  legacyQuery: { sql: string; params: unknown[] },
  extract: (rows: Record<string, any>[]) => T | null
): Promise<T | null> {
  const schemaKey = remoteSchemaCacheKey(target);
  const skippedVersioned = missingVersionedContentTableTargets.has(schemaKey);
  const deadline =
    typeof sqlOpts.timeoutMs === "number" && sqlOpts.timeoutMs > 0
      ? Date.now() + sqlOpts.timeoutMs
      : null;
  const nextStepOpts = (): (RemoteSqlOptions & { throwOnTransportError?: boolean }) | null => {
    if (deadline === null) return sqlOpts;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (sqlOpts.throwOnTransportError) {
        throw new Error(`外部库 SQL 超时（${target.name || target.id}）`);
      }
      return null;
    }
    return { ...sqlOpts, timeoutMs: remaining };
  };

  if (!skippedVersioned) {
    const stepOpts = nextStepOpts();
    if (!stepOpts) return null;
    const schemaGen = remoteSchemaCacheGeneration;
    try {
      const res = await executeRemoteSql(target, versionedQuery.sql, versionedQuery.params, stepOpts);
      const val = extract(res.rows);
      if (val !== null) return val;
    } catch (err) {
      if (isNoSuchTableError(err)) {
        markVersionedContentTableMissing(schemaKey, schemaGen);
      } else {
        // 非缺表错误（超时 / 网络 / 5xx）直接中止：禁止对同一故障目标再发第二条 SQL
        if (sqlOpts.throwOnTransportError) throw err;
        return null;
      }
    }
  }

  {
    const stepOpts = nextStepOpts();
    if (!stepOpts) return null;
    try {
      const res = await executeRemoteSql(target, legacyQuery.sql, legacyQuery.params, stepOpts);
      const val = extract(res.rows);
      if (val !== null) return val;
    } catch (err) {
      if (!isNoSuchTableError(err)) {
        if (sqlOpts.throwOnTransportError) throw err;
        return null;
      }
    }
  }

  if (skippedVersioned) {
    const stepOpts = nextStepOpts();
    if (!stepOpts) return null;
    const reProbeGen = remoteSchemaCacheGeneration;
    try {
      const res = await executeRemoteSql(target, versionedQuery.sql, versionedQuery.params, stepOpts);
      missingVersionedContentTableTargets.delete(schemaKey);
      remoteSchemaCacheGeneration += 1;
      return extract(res.rows);
    } catch (err) {
      if (isNoSuchTableError(err)) {
        markVersionedContentTableMissing(schemaKey, reProbeGen);
      } else if (sqlOpts.throwOnTransportError) {
        throw err;
      }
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
  if (isObjectStorageProvider(target.provider)) {
    return await headExternalObject(target, `html/${pk}/${hash || "latest"}`, policy);
  }

  const hit = await queryVersionedWithLegacyFallback<boolean>(
    target,
    policy ?? {},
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
  if (isObjectStorageProvider(target.provider)) {
    await putExternalObject(target, `html/${pk}/${hash || "latest"}`, html, {
      contentType: "text/html; charset=utf-8",
      policy
    });
    return;
  }
  await executeRemoteSqlWriteWithSchemaRecovery(
    target,
    [
      {
        sql: `INSERT OR REPLACE INTO content_blob_versions (pk, content_hash, content_html, updated_at) VALUES (?, ?, ?, ?)`,
        params: [pk, hash, html, new Date().toISOString()]
      }
    ],
    policy
  );
  missingVersionedContentTableTargets.delete(remoteSchemaCacheKey(target));
  remoteSchemaCacheGeneration += 1;
}

export async function readOffloadedContentHtml(
  target: ExternalStorageTarget,
  pk: string,
  hash?: string,
  policy?: ExternalTargetUrlPolicy,
  opts?: { allowLegacyFallback?: boolean; exactHashOnly?: boolean; timeoutMs?: number; throwOnTransportError?: boolean }
): Promise<string | null> {
  if (validateExternalTargetEndpoint(target, policy)) return null;
  const allowLegacyFallback = opts?.exactHashOnly ? false : Boolean(opts?.allowLegacyFallback);
  const deadline =
    typeof opts?.timeoutMs === "number" && opts.timeoutMs > 0
      ? Date.now() + opts.timeoutMs
      : null;
  if (isObjectStorageProvider(target.provider)) {
    const candidates = hash
      ? (allowLegacyFallback ? [`html/${pk}/${hash}`, `html/${pk}`] : [`html/${pk}/${hash}`])
      : [`html/${pk}/latest`, `html/${pk}`];
    for (const key of candidates) {
      const remaining = deadline !== null ? deadline - Date.now() : opts?.timeoutMs;
      if (typeof remaining === "number" && remaining <= 0) break;
      const text = await getExternalObjectText(target, key, policy, undefined, {
        timeoutMs: remaining,
        throwOnTransportError: opts?.throwOnTransportError
      });
      if (text) return text;
    }
    return null;
  }

  const sqlOpts: RemoteSqlOptions & { throwOnTransportError?: boolean } = {
    ...(policy ?? {}),
    ...(typeof opts?.timeoutMs === "number" && opts.timeoutMs > 0 ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts?.throwOnTransportError ? { throwOnTransportError: true } : {})
  };
  const extractHtml = (rows: Record<string, any>[]) => {
    const html = rows[0]?.content_html;
    return typeof html === "string" && html ? html : null;
  };

  if (hash) {
    const legacySql = allowLegacyFallback
      ? `SELECT content_html FROM content_blobs WHERE pk = ? AND (content_hash = ? OR content_hash IS NULL OR content_hash = '') LIMIT 1`
      : `SELECT content_html FROM content_blobs WHERE pk = ? AND content_hash = ? LIMIT 1`;
    return queryVersionedWithLegacyFallback(
      target,
      sqlOpts,
      { sql: `SELECT content_html FROM content_blob_versions WHERE pk = ? AND content_hash = ? LIMIT 1`, params: [pk, hash] },
      { sql: legacySql, params: [pk, hash] },
      extractHtml
    );
  }
  return queryVersionedWithLegacyFallback(
    target,
    sqlOpts,
    { sql: `SELECT content_html FROM content_blob_versions WHERE pk = ? ORDER BY updated_at DESC LIMIT 1`, params: [pk] },
    { sql: `SELECT content_html FROM content_blobs WHERE pk = ? LIMIT 1`, params: [pk] },
    extractHtml
  );
}
