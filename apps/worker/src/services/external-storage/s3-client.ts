import { validateOutboundUrl } from "../../utils/ssrf.js";
import {
  cancelResponseBodyQuietly,
  readRemoteResponseBody,
  redactSecret,
  resolveEffectiveAllowLocalLoopback
} from "./http-utils.js";
import {
  isObjectStorageProvider,
  normalizeExternalEndpointUrl,
  type ExternalStorageTarget,
  type ExternalTargetUrlPolicy
} from "./types.js";

const S3_REQUEST_TIMEOUT_MS = 15_000;
const textEncoder = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return toHex(digest);
}

async function hmacSha256(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? textEncoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, textEncoder.encode(data));
  return new Uint8Array(sig);
}

/** RFC 3986 strict URI encoding required by AWS SigV4 */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Path(pathname: string): string {
  return pathname
    .split("/")
    .map(seg => {
      if (!seg) return "";
      // 先还原已编码段再按 RFC 3986 统一重编，避免双重编码
      try {
        return encodeRfc3986(decodeURIComponent(seg));
      } catch {
        return encodeRfc3986(seg);
      }
    })
    .join("/");
}

function buildCanonicalQuery(url: URL): string {
  const entries: Array<[string, string]> = [];
  url.searchParams.forEach((v, k) => {
    entries.push([encodeRfc3986(k), encodeRfc3986(v)]);
  });
  entries.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yyyy = date.getUTCFullYear();
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  const dateStamp = `${yyyy}${mm}${dd}`;
  return { amzDate: `${dateStamp}T${hh}${mi}${ss}Z`, dateStamp };
}

/** 按厂商与 Endpoint 自动推断 S3 Region（Backblaze B2 从主机名提取，R2/Tigris 用 auto） */
export function resolveS3Region(target: Pick<ExternalStorageTarget, "provider" | "endpointUrl" | "region">): string {
  const explicit = String(target.region || "").trim();
  if (explicit) return explicit;
  const endpoint = normalizeExternalEndpointUrl(target.provider, target.endpointUrl);
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    // Backblaze B2 S3 endpoint: s3.us-west-004.backblazeb2.com / s3.eu-central-003.backblazeb2.com
    const b2Match = host.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/);
    if (b2Match?.[1]) return b2Match[1];
    if (host.endsWith(".r2.cloudflarestorage.com") || host.endsWith(".tigris.dev")) {
      return "auto";
    }
  } catch { /* ignore */ }
  if (target.provider === "cloudflare_r2" || target.provider === "tigris") return "auto";
  return "us-east-1";
}

const VALID_S3_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/i;

/** 严格校验 S3 Bucket 名（3~63 位字母/数字/._-，禁止 ..、/、\ 与空白） */
export function isValidS3BucketName(raw: string | undefined): boolean {
  const name = String(raw || "").trim();
  if (!name || name === "." || name === "..") return false;
  if (name.includes("..") || name.includes("/") || name.includes("\\") || /\s/.test(name)) return false;
  return VALID_S3_BUCKET_RE.test(name);
}

/** 构造 path-style S3 对象/桶 URL：兼容 Cloudflare R2、Backblaze B2、Tigris、MinIO */
export function buildS3Url(
  target: Pick<ExternalStorageTarget, "provider" | "endpointUrl" | "databaseId">,
  objectKey?: string
): string | null {
  const rawEndpoint = normalizeExternalEndpointUrl(target.provider, target.endpointUrl);
  if (!rawEndpoint) return null;
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(rawEndpoint);
  } catch {
    return null;
  }
  if (parsedEndpoint.protocol !== "https:" && parsedEndpoint.protocol !== "http:") return null;
  if (parsedEndpoint.search || parsedEndpoint.hash || parsedEndpoint.username || parsedEndpoint.password) return null;
  const endpoint = parsedEndpoint.toString().replace(/\/+$/, "");

  const bucketName = String(target.databaseId || "").trim();
  if (!isValidS3BucketName(bucketName)) return null;
  if (objectKey === undefined) return `${endpoint}/${encodeRfc3986(bucketName)}`;

  const cleanKey = objectKey.replace(/^\/+/, "");
  if (!cleanKey) return null;
  const segments = cleanKey.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === "..")) return null;
  const encodedKey = segments.map(encodeRfc3986).join("/");
  return `${endpoint}/${encodeRfc3986(bucketName)}/${encodedKey}`;
}

/**
 * 零依赖 AWS SigV4 请求签名（基于标准 Web Crypto API）：
 * 使用 UNSIGNED-PAYLOAD 支持大文件流式上传，兼容 Cloudflare R2、Backblaze B2、Tigris、MinIO。
 */
export async function signS3Request(opts: {
  method: string;
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  headers?: Record<string, string>;
  now?: Date;
}): Promise<Headers> {
  const parsed = new URL(opts.url);
  const method = opts.method.toUpperCase();
  const { amzDate, dateStamp } = formatAmzDate(opts.now ?? new Date());
  const payloadHash = "UNSIGNED-PAYLOAD";

  const outHeaders = new Headers(opts.headers);
  outHeaders.set("x-amz-date", amzDate);
  outHeaders.set("x-amz-content-sha256", payloadHash);

  // AWS SigV4 要求签名 host 及全部 x-amz-* 请求头（按小写头名字典序排列）
  const canonicalHeadersMap: Array<[string, string]> = [["host", parsed.host]];
  outHeaders.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-amz-")) {
      canonicalHeadersMap.push([lower, value.trim().replace(/\s+/g, " ")]);
    }
  });
  canonicalHeadersMap.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonicalHeaders = canonicalHeadersMap.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = canonicalHeadersMap.map(([k]) => k).join(";");

  const canonicalRequest = [
    method,
    encodeS3Path(parsed.pathname),
    buildCanonicalQuery(parsed),
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join("\n");

  const credentialScope = `${dateStamp}/${opts.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest)
  ].join("\n");

  const kDate = await hmacSha256(`AWS4${opts.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, opts.region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  outHeaders.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  );
  return outHeaders;
}

async function buildS3AuthHeaders(
  target: ExternalStorageTarget,
  method: string,
  url: string,
  extraHeaders?: Record<string, string>
): Promise<Headers> {
  const accessKeyId = String(target.accessKeyId || "").trim();
  const secretAccessKey = String(target.authToken || "").trim();
  if (accessKeyId && secretAccessKey) {
    return await signS3Request({
      method,
      url,
      accessKeyId,
      secretAccessKey,
      region: resolveS3Region(target),
      headers: extraHeaders
    });
  }
  // 仅旧版 s3_r2 允许缺少 accessKeyId 时兼容回退 Bearer Token（自定义 HTTP 网关）
  if (target.provider === "s3_r2") {
    const headers = new Headers(extraHeaders);
    if (secretAccessKey) {
      headers.set("Authorization", `Bearer ${secretAccessKey}`);
    }
    return headers;
  }
  throw new Error(`${target.provider} 必须同时配置 Access Key ID 与 Secret Access Key`);
}

function createScopedTimeout(timeoutMs: number, outerSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal?.aborted) {
    controller.abort(outerSignal.reason);
  } else {
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }
  };
}

export async function headExternalObject(
  target: ExternalStorageTarget,
  objectKey: string,
  policy?: ExternalTargetUrlPolicy,
  outerSignal?: AbortSignal,
  timeoutMs: number = S3_REQUEST_TIMEOUT_MS
): Promise<boolean> {
  if (!isObjectStorageProvider(target.provider)) return false;
  const url = buildS3Url(target, objectKey);
  if (!url) return false;
  if (validateOutboundUrl(url, { allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy), allowHttpPublic: false })) {
    return false;
  }
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : S3_REQUEST_TIMEOUT_MS;
  const { signal, cleanup } = createScopedTimeout(effectiveTimeout, outerSignal);
  try {
    const headers = await buildS3AuthHeaders(target, "HEAD", url);
    const res = await fetch(url, { method: "HEAD", redirect: "manual", headers, signal });
    await cancelResponseBodyQuietly(res);
    return res.ok;
  } catch {
    return false;
  } finally {
    cleanup();
  }
}

export async function getExternalObject(
  target: ExternalStorageTarget,
  objectKey: string,
  policy?: ExternalTargetUrlPolicy,
  outerSignal?: AbortSignal,
  opts?: { throwOnError?: boolean }
): Promise<{ body: ReadableStream | null; contentType: string; etag: string | null } | null> {
  if (!isObjectStorageProvider(target.provider)) return null;
  const url = buildS3Url(target, objectKey);
  if (!url) return null;
  if (validateOutboundUrl(url, { allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy), allowHttpPublic: false })) {
    return null;
  }
  const { signal, cleanup } = createScopedTimeout(S3_REQUEST_TIMEOUT_MS, outerSignal);
  let handedOffToStream = false;
  try {
    const headers = await buildS3AuthHeaders(target, "GET", url);
    const res = await fetch(url, { method: "GET", redirect: "manual", headers, signal });
    if (!res.ok) {
      await cancelResponseBodyQuietly(res);
      if (opts?.throwOnError && res.status !== 404 && res.status !== 410) {
        throw new Error(`external object HTTP ${res.status}`);
      }
      return null;
    }
    const rawBody = res.body;
    if (!rawBody) {
      return {
        body: null,
        contentType: res.headers.get("content-type") || "",
        etag: res.headers.get("etag")
      };
    }

    const reader = rawBody.getReader();
    let cleaned = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const finishCleanup = () => {
      if (cleaned) return;
      cleaned = true;
      signal.removeEventListener("abort", onSignalAbort);
      cleanup();
    };
    const onSignalAbort = () => {
      const reason = signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      finishCleanup();
      reader.cancel(reason).catch(() => {});
      try {
        streamController?.error(reason);
      } catch { /* stream may already be closed or errored */ }
    };
    if (signal.aborted) {
      finishCleanup();
      reader.cancel(signal.reason).catch(() => {});
      return null;
    }
    signal.addEventListener("abort", onSignalAbort, { once: true });

    const wrappedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      async pull(controller) {
        if (signal.aborted) {
          const reason = signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
          finishCleanup();
          reader.cancel(reason).catch(() => {});
          controller.error(reason);
          return;
        }
        try {
          const { done, value } = await reader.read();
          if (cleaned || signal.aborted) return;
          if (done) {
            finishCleanup();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          if (cleaned) return;
          finishCleanup();
          reader.cancel(err).catch(() => {});
          controller.error(err);
        }
      },
      async cancel(reason) {
        finishCleanup();
        await reader.cancel(reason).catch(() => {});
      }
    });

    handedOffToStream = true;
    return {
      body: wrappedBody,
      contentType: res.headers.get("content-type") || "",
      etag: res.headers.get("etag")
    };
  } catch (err) {
    if (opts?.throwOnError) throw err;
    return null;
  } finally {
    if (!handedOffToStream) cleanup();
  }
}

export async function getExternalObjectText(
  target: ExternalStorageTarget,
  objectKey: string,
  policy?: ExternalTargetUrlPolicy,
  outerSignal?: AbortSignal,
  opts?: { timeoutMs?: number; throwOnTransportError?: boolean }
): Promise<string | null> {
  if (!isObjectStorageProvider(target.provider)) return null;
  const url = buildS3Url(target, objectKey);
  if (!url) return null;
  if (validateOutboundUrl(url, { allowLocalLoopback: resolveEffectiveAllowLocalLoopback(policy), allowHttpPublic: false })) {
    return null;
  }
  const timeoutMs = typeof opts?.timeoutMs === "number" && opts.timeoutMs > 0
    ? Math.min(S3_REQUEST_TIMEOUT_MS, opts.timeoutMs)
    : S3_REQUEST_TIMEOUT_MS;
  const { signal, cleanup } = createScopedTimeout(timeoutMs, outerSignal);
  try {
    const headers = await buildS3AuthHeaders(target, "GET", url);
    const res = await fetch(url, { method: "GET", redirect: "manual", headers, signal });
    if (!res.ok) {
      await cancelResponseBodyQuietly(res);
      if (opts?.throwOnTransportError && res.status >= 500) {
        throw new Error(`对象存储 GET HTTP ${res.status}`);
      }
      return null;
    }
    const text = await readRemoteResponseBody(res, signal, () => res.text());
    return text.length > 0 ? text : null;
  } catch (err) {
    if (opts?.throwOnTransportError) throw err;
    return null;
  } finally {
    cleanup();
  }
}

export async function putExternalObject(
  target: ExternalStorageTarget,
  objectKey: string,
  body: string | Uint8Array | ReadableStream,
  opts: {
    contentType?: string;
    contentLength?: number;
    policy?: ExternalTargetUrlPolicy;
    signal?: AbortSignal;
  } = {}
): Promise<void> {
  if (!isObjectStorageProvider(target.provider)) {
    throw new Error(`外部存储类型 ${target.provider} 不支持对象存储写入`);
  }
  const url = buildS3Url(target, objectKey);
  if (!url) throw new Error("对象存储需要填写有效的 Endpoint 与 Bucket 名称");
  const urlErr = validateOutboundUrl(url, {
    allowLocalLoopback: resolveEffectiveAllowLocalLoopback(opts.policy),
    allowHttpPublic: false
  });
  if (urlErr) throw new Error(`外部对象存储地址不安全，已拦截：${urlErr}`);

  const extraHeaders: Record<string, string> = {};
  if (opts.contentType) extraHeaders["Content-Type"] = opts.contentType;
  if (typeof opts.contentLength === "number" && opts.contentLength > 0) {
    extraHeaders["Content-Length"] = String(opts.contentLength);
  }

  const { signal, cleanup } = createScopedTimeout(S3_REQUEST_TIMEOUT_MS, opts.signal);
  try {
    const headers = await buildS3AuthHeaders(target, "PUT", url, extraHeaders);
    const res = await fetch(url, {
      method: "PUT",
      redirect: "manual",
      headers,
      body: body as BodyInit,
      signal
    });
    if (!res.ok) {
      const errText = await readRemoteResponseBody(res, signal, () => res.text()).catch(() => "");
      const safeErr = redactSecret(redactSecret(errText, target.authToken), target.accessKeyId).slice(0, 140);
      throw new Error(`对象存储 PUT 失败 HTTP ${res.status}${safeErr ? `: ${safeErr}` : ""}`);
    }
    await cancelResponseBodyQuietly(res);
  } finally {
    cleanup();
  }
}

/** 幂等删除外部 S3/R2/B2/Tigris 对象（404 视为已清理成功） */
export async function deleteExternalObject(
  target: ExternalStorageTarget,
  objectKey: string,
  opts: {
    policy?: ExternalTargetUrlPolicy;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}
): Promise<void> {
  if (!isObjectStorageProvider(target.provider)) {
    throw new Error(`外部存储类型 ${target.provider} 不支持对象存储删除`);
  }
  const url = buildS3Url(target, objectKey);
  if (!url) throw new Error("对象存储需要填写有效的 Endpoint 与 Bucket 名称");
  const urlErr = validateOutboundUrl(url, {
    allowLocalLoopback: resolveEffectiveAllowLocalLoopback(opts.policy),
    allowHttpPublic: false
  });
  if (urlErr) throw new Error(`外部对象存储地址不安全，已拦截：${urlErr}`);

  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : S3_REQUEST_TIMEOUT_MS;
  const { signal, cleanup } = createScopedTimeout(timeoutMs, opts.signal);
  try {
    const headers = await buildS3AuthHeaders(target, "DELETE", url);
    const res = await fetch(url, {
      method: "DELETE",
      redirect: "manual",
      headers,
      signal
    });
    if (!res.ok && res.status !== 404) {
      const errText = await readRemoteResponseBody(res, signal, () => res.text()).catch(() => "");
      const safeErr = redactSecret(redactSecret(errText, target.authToken), target.accessKeyId).slice(0, 140);
      throw new Error(`对象存储 DELETE 失败 HTTP ${res.status}${safeErr ? `: ${safeErr}` : ""}`);
    }
    await cancelResponseBodyQuietly(res);
  } finally {
    cleanup();
  }
}

/** 真实校验 Bucket 是否可访问与凭据是否有效（S3 ListObjectsV2 max-keys=1） */
export async function probeExternalObjectBucket(
  target: ExternalStorageTarget,
  allowLocalLoopback = false
): Promise<{ ok: boolean; message: string }> {
  const baseUrl = buildS3Url(target);
  if (!baseUrl) {
    return { ok: false, message: "请填写有效的 S3 Endpoint 和 Bucket 名称" };
  }
  const listUrl = `${baseUrl}?list-type=2&max-keys=1`;
  const urlErr = validateOutboundUrl(listUrl, { allowLocalLoopback, allowHttpPublic: false });
  if (urlErr) return { ok: false, message: urlErr };

  const { signal, cleanup } = createScopedTimeout(8_000);
  try {
    const headers = await buildS3AuthHeaders(target, "GET", listUrl);
    const res = await fetch(listUrl, { method: "GET", redirect: "manual", headers, signal });
    const text = await readRemoteResponseBody(res, signal, () => res.text()).catch(err => {
      if (signal.aborted) throw err;
      return "";
    });
    if (res.ok) {
      const region = resolveS3Region(target);
      return { ok: true, message: `Bucket 连通且鉴权通过（Region: ${region}）` };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        message: `鉴权失败 (HTTP ${res.status})：请检查 Access Key ID、Secret Access Key 或该密钥对 Bucket 的读写权限`
      };
    }
    if (res.status === 404) {
      return { ok: false, message: `Bucket 不存在或 Endpoint 不匹配 (HTTP 404)` };
    }
    const safeSnippet = redactSecret(redactSecret(text, target.authToken), target.accessKeyId).slice(0, 120);
    return {
      ok: false,
      message: `对象存储返回 HTTP ${res.status}${safeSnippet ? `: ${safeSnippet}` : ""}`
    };
  } catch (err: any) {
    return {
      ok: false,
      message: err?.name === "AbortError" ? "连接超时 (8s)" : `网络异常: ${err?.message || "连接失败"}`
    };
  } finally {
    cleanup();
  }
}
