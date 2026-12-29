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

/** 脱敏上游错误文本，防止凭据/密钥在异常或日志中回显 */
export function redactSecret(text: string, secret?: string | null): string {
  const s = typeof secret === "string" ? secret.trim() : "";
  if (!s || !text) return text;
  return text.split(s).join("***");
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
