/**
 * Node / Apify 运行时生命周期管理：
 * - 信号处理（SIGINT / SIGTERM / IPC graceful-shutdown）与浏览器清理
 * - 在途 /ingest 写入排空 + 60 秒不确定写入保锁协议（退出码 131）
 * - D1 限额/连续失败熔断（退出码 2）与凭据脱敏日志
 */

import { Actor } from "apify";
import type { CrawlerStats } from "../core/types.js";
import type { PlaywrightBrowser } from "./playwright-transport.js";

const UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS = 60_000;
const INGEST_ABORT_DRAIN_TIMEOUT_MS = 3_000;
const INGEST_ABORT_CANCEL_GRACE_MS = 1_500;
const BROWSER_CLOSE_TIMEOUT_MS = 1_500;

export class CrawlerLifecycle {
  private readonly apiUrl: string;
  private readonly apiSecret: string;
  private readonly cookieString: string;
  private readonly syncOwnerId: string;
  private readonly stats: CrawlerStats;

  private abortRequested = false;
  private abortSignalHandled = false;
  private syncLockSkippedOnAbort = false;
  private syncLockReleasePromise: Promise<void> | null = null;
  private stopAndReleasePromise: Promise<void> | null = null;
  private lastUncertainIngestWriteAt = 0;

  readonly ingestAbortController = new AbortController();
  private readonly inFlightIngestWrites = new Set<Promise<unknown>>();
  private readonly activeBrowsers = new Set<PlaywrightBrowser>();
  private readonly pendingBrowserLaunches = new Set<Promise<PlaywrightBrowser>>();
  private readonly signalHandler: () => void;
  private readonly ipcMessageHandler: (msg: unknown) => void;

  constructor(opts: {
    apiUrl: string;
    apiSecret: string;
    cookieString: string;
    syncOwnerId: string;
    stats: CrawlerStats;
  }) {
    this.apiUrl = opts.apiUrl.endsWith("/") ? opts.apiUrl.slice(0, -1) : opts.apiUrl;
    this.apiSecret = opts.apiSecret;
    this.cookieString = opts.cookieString;
    this.syncOwnerId = opts.syncOwnerId;
    this.stats = opts.stats;

    this.signalHandler = () => {
      if (this.abortSignalHandled) return;
      this.abortSignalHandled = true;
      void this.stopWorkAndReleaseSyncLock().finally(() => {
        process.exit(this.syncLockSkippedOnAbort ? 131 : 130);
      });
    };

    this.ipcMessageHandler = (msg: unknown) => {
      if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "graceful-shutdown") {
        this.signalHandler();
      }
    };

    if (typeof Actor.on === "function") {
      Actor.on("aborting", async () => {
        await this.stopWorkAndReleaseSyncLock();
      });
    }
    process.on("SIGINT", this.signalHandler);
    process.on("SIGTERM", this.signalHandler);
    process.on("message", this.ipcMessageHandler);
  }

  isAbortRequested(): boolean {
    return this.abortRequested;
  }

  isLockRetained(): boolean {
    if (!this.syncOwnerId) return false;
    return (
      this.syncLockSkippedOnAbort ||
      (this.lastUncertainIngestWriteAt > 0 &&
        Date.now() - this.lastUncertainIngestWriteAt < UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS)
    );
  }

  markSyncLockLost(): void {
    this.syncLockSkippedOnAbort = true;
  }

  markUncertainIngestWrite(): void {
    this.lastUncertainIngestWriteAt = Date.now();
    if (this.abortRequested) this.syncLockSkippedOnAbort = true;
  }

  trackWrite(p: Promise<unknown>): void {
    this.inFlightIngestWrites.add(p);
  }

  untrackWrite(p: Promise<unknown>): void {
    this.inFlightIngestWrites.delete(p);
  }

  trackBrowser(b: PlaywrightBrowser): void {
    this.activeBrowsers.add(b);
  }

  untrackBrowser(b: PlaywrightBrowser): void {
    this.activeBrowsers.delete(b);
  }

  trackPendingLaunch(p: Promise<PlaywrightBrowser>): void {
    this.pendingBrowserLaunches.add(p);
  }

  untrackPendingLaunch(p: Promise<PlaywrightBrowser>): void {
    this.pendingBrowserLaunches.delete(p);
  }

  sanitizeError = (err: unknown): string => {
    const raw =
      err instanceof Error
        ? err.message
        : err && typeof err === "object" && "message" in err
          ? String((err as { message?: unknown }).message ?? "")
          : String(err ?? "");
    let redacted = raw
      .replace(/cookie:[^\r\n]*/gi, "cookie: [REDACTED]")
      .replace(/authorization:[^\r\n]*/gi, "authorization: [REDACTED]")
      .replace(/\bz_c0=[^;&\s"']+/gi, "z_c0=[REDACTED]")
      .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
    const secretVal = this.apiSecret.trim();
    if (secretVal.length >= 4) redacted = redacted.split(secretVal).join("[REDACTED]");
    const cookieVal = this.cookieString.trim();
    if (cookieVal.length >= 4) redacted = redacted.split(cookieVal).join("[REDACTED]");
    return redacted.slice(0, 500);
  };

  private async closeActiveBrowsers(timeoutMs = BROWSER_CLOSE_TIMEOUT_MS): Promise<void> {
    const closePromises: Promise<unknown>[] = [];
    for (const b of Array.from(this.activeBrowsers)) {
      closePromises.push(Promise.resolve().then(() => b.close()).catch(() => {}));
    }
    for (const p of Array.from(this.pendingBrowserLaunches)) {
      closePromises.push(p.then(b => b.close().catch(() => {})).catch(() => {}));
    }
    if (closePromises.length === 0) return;
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        Promise.allSettled(closePromises),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private waitForInFlightIngestWrites(timeoutMs: number): Promise<void> {
    if (this.inFlightIngestWrites.size === 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      const drain = () => {
        if (this.inFlightIngestWrites.size === 0) {
          finish();
          return;
        }
        void Promise.allSettled(Array.from(this.inFlightIngestWrites)).then(() => {
          if (this.inFlightIngestWrites.size === 0) finish();
          else if (!done) drain();
        });
      };
      drain();
    });
  }

  async releaseSyncLockBeforeExit(opts?: { status?: "success" | "error"; message?: string }): Promise<void> {
    if (!this.syncOwnerId || this.syncLockSkippedOnAbort) return;
    if (
      this.lastUncertainIngestWriteAt > 0 &&
      Date.now() - this.lastUncertainIngestWriteAt < UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS
    ) {
      this.syncLockSkippedOnAbort = true;
      console.warn("⚠️ 最近 60 秒内存在不确定写入，跳过提前释放云端锁（交由 15 分钟租约过期）");
      return;
    }
    if (!this.syncLockReleasePromise) {
      this.syncLockReleasePromise = (async () => {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (this.apiSecret) headers["authorization"] = `Bearer ${this.apiSecret}`;
        const payload: { ownerId: string; status?: "success" | "error"; message?: string } = {
          ownerId: this.syncOwnerId
        };
        if (opts?.status) payload.status = opts.status;
        if (typeof opts?.message === "string" && opts.message.trim()) {
          payload.message = opts.message.trim().slice(0, 500);
        }
        try {
          await fetch(`${this.apiUrl}/ingest/sync-lock/release`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000)
          });
        } catch {
          // ignore
        }
      })();
    }
    await this.syncLockReleasePromise;
  }

  async stopWorkAndReleaseSyncLock(): Promise<void> {
    if (!this.stopAndReleasePromise) {
      this.stopAndReleasePromise = (async () => {
        this.abortRequested = true;
        this.stats.circuitBroken = true;
        const browserClosePromise = this.closeActiveBrowsers(BROWSER_CLOSE_TIMEOUT_MS);
        let forcedAbort = false;
        if (this.inFlightIngestWrites.size > 0) {
          await this.waitForInFlightIngestWrites(INGEST_ABORT_DRAIN_TIMEOUT_MS);
        }
        if (this.inFlightIngestWrites.size > 0) {
          forcedAbort = true;
          this.syncLockSkippedOnAbort = true;
          this.ingestAbortController.abort();
          await this.waitForInFlightIngestWrites(INGEST_ABORT_CANCEL_GRACE_MS);
        }
        if (
          this.lastUncertainIngestWriteAt > 0 &&
          Date.now() - this.lastUncertainIngestWriteAt < UNCERTAIN_INGEST_WRITE_LOCK_HOLD_MS
        ) {
          this.syncLockSkippedOnAbort = true;
        }
        if (!forcedAbort && this.inFlightIngestWrites.size === 0 && !this.syncLockSkippedOnAbort) {
          await this.releaseSyncLockBeforeExit({ status: "error", message: "sync aborted before completion" });
        } else {
          this.syncLockSkippedOnAbort = true;
        }
        await browserClosePromise;
      })();
    }
    await this.stopAndReleasePromise;
  }

  cleanupSignalListeners(): void {
    process.off("SIGINT", this.signalHandler);
    process.off("SIGTERM", this.signalHandler);
    process.off("message", this.ipcMessageHandler);
  }

  async handleAbortExitBeforeExit(): Promise<void> {
    if (!this.abortRequested) return;
    await this.stopWorkAndReleaseSyncLock();
    if (this.abortSignalHandled) {
      await new Promise(() => {});
    } else {
      this.cleanupSignalListeners();
      const code = this.syncLockSkippedOnAbort ? 131 : 0;
      await Actor.exit({ exitCode: code });
      process.exit(code);
    }
  }

  async exitRetainingSyncLock(statusMessage?: string): Promise<void> {
    this.cleanupSignalListeners();
    await Actor.exit({ exitCode: 131, ...(statusMessage ? { statusMessage } : {}) });
    process.exit(131);
  }
}
