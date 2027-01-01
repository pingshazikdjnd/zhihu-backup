import { AsyncLocalStorage } from "node:async_hooks";
import type { ExternalTargetUrlPolicy } from "./types.js";

export const localDevContext = new AsyncLocalStorage<boolean>();

export function resolveEffectiveAllowLocalLoopback(policy?: ExternalTargetUrlPolicy): boolean {
  if (typeof policy?.allowLocalLoopback === "boolean") return policy.allowLocalLoopback;
  return Boolean(localDevContext.getStore());
}

export function remoteAbortError(reason: unknown): Error {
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

/** 脱敏上游错误文本，防止凭据/密钥在异常或日志中回显（先脱敏再由调用方截断） */
export function redactSecret(text: string, secret?: string | null): string {
  if (!text) return text;
  let out = text;
  const s = typeof secret === "string" ? secret.trim() : "";
  if (s) {
    // 必须先替换完整凭据及其 URL 编码变体，再跑通用 Bearer 正则兜底：
    // 否则含特殊字符的凭据（如 abcdefgh!longsecret...）会被 Bearer 正则先截断前缀，
    // 导致后续精确匹配失效并明文泄露剩余片段。
    out = out.split(s).join("***");
    const encoded = encodeURIComponent(s);
    if (encoded !== s) {
      // 同时匹配大小写百分号十六进制转义（如 %2f / %2F），防止上游小写转义绕过脱敏
      const pattern = encoded
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/%[0-9A-Fa-f]{2}/g, hex => {
          const p1 = /[A-Fa-f]/.test(hex[1]) ? `[${hex[1].toUpperCase()}${hex[1].toLowerCase()}]` : hex[1];
          const p2 = /[A-Fa-f]/.test(hex[2]) ? `[${hex[2].toUpperCase()}${hex[2].toLowerCase()}]` : hex[2];
          return `%${p1}${p2}`;
        });
      out = out.replace(new RegExp(pattern, "g"), "***");
    }
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer ***");
  return out;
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
