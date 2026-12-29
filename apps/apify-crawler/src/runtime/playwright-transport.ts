/**
 * Playwright + zhihu-fetch 宿主传输层适配器（仅在 Node/Apify 环境使用）。
 * 实现 core/types.ts 的 ZhihuTransport 接口；未来浏览器扩展可平替为 chrome.runtime/fetch 适配器。
 */

import { chromium } from "playwright";
import type { CrawlerStats, ZhihuGetJsonOptions, ZhihuTransport } from "../core/types.js";
import { createZhihuJson } from "../zhihu-fetch.js";

export type PlaywrightBrowser = Awaited<ReturnType<typeof chromium.launch>>;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

export function parseZhihuCookies(cookieString: string): Array<{ name: string; value: string; domain: string; path: string }> {
  const cookies: Array<{ name: string; value: string; domain: string; path: string }> = [];
  if (cookieString) {
    const pairs = cookieString.split(";").map(s => s.trim()).filter(Boolean);
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (
        /[\x00-\x1f\x7f]/.test(value) ||
        name.startsWith("__Host-") ||
        name.startsWith("__Secure-") ||
        name === "BEC"
      ) {
        continue;
      }
      cookies.push({ name, value, domain: ".zhihu.com", path: "/" });
    }
  }
  if (cookies.length === 0) {
    throw new Error("cookieString 里没有可用的知乎 cookie（解析结果为空）");
  }
  return cookies;
}

export async function createPlaywrightZhihuTransport(opts: {
  cookieString: string;
  stats: CrawlerStats;
  isAbortRequested: () => boolean;
  onBrowserCreated?: (browser: PlaywrightBrowser) => void;
  onBrowserClosed?: (browser: PlaywrightBrowser) => void;
  onLaunchPending?: (promise: Promise<PlaywrightBrowser>) => void;
  onLaunchSettled?: (promise: Promise<PlaywrightBrowser>) => void;
}): Promise<ZhihuTransport> {
  if (opts.isAbortRequested()) {
    throw new Error("browser_launch_aborted: crawler is shutting down");
  }
  // 先校验并解析 Cookie，避免空/脏 Cookie 导致已启动的 Chromium 进程泄漏
  const parsedCookies = parseZhihuCookies(opts.cookieString);

  const launchPromise = chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"]
  });
  opts.onLaunchPending?.(launchPromise);
  let browser: PlaywrightBrowser;
  try {
    browser = await launchPromise;
  } finally {
    opts.onLaunchSettled?.(launchPromise);
  }

  if (opts.isAbortRequested()) {
    await browser.close().catch(() => {});
    throw new Error("browser_launch_aborted: crawler is shutting down");
  }
  opts.onBrowserCreated?.(browser);

  let context: Awaited<ReturnType<PlaywrightBrowser["newContext"]>>;
  try {
    context = await browser.newContext({
      userAgent: BROWSER_USER_AGENT,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: {
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "sec-ch-ua": '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"'
      }
    });
    if (typeof (context as any).addInitScript === "function") {
      await (context as any).addInitScript(() => {
        const nav = (globalThis as { navigator?: object }).navigator;
        if (nav) {
          Object.defineProperty(nav, "webdriver", { get: () => undefined });
        }
      });
    }
    await context.addCookies(parsedCookies);
  } catch (err) {
    opts.onBrowserClosed?.(browser);
    await browser.close().catch(() => {});
    throw err;
  }

  const zhihuJson = createZhihuJson(opts.stats);
  let closed = false;

  return {
    getJson(url: string, getOpts?: ZhihuGetJsonOptions) {
      return zhihuJson(context, url, getOpts);
    },
    async close() {
      if (closed) return;
      closed = true;
      opts.onBrowserClosed?.(browser);
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  };
}
