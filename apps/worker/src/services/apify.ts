import type { Bindings } from "../types.js";
import { getFollowedUsersMap } from "./following.js";
import { listCommentRefreshQueue } from "./refresh-queue.js";
import { getSyncConfig } from "../routes/auth.js";
import { isValidZhihuCursorUrl, normalizeFallbackZc0Cookie } from "../utils/zhihu.js";
import { readRemoteResponseBody, withTimeoutAbort } from "./external-storage/http-utils.js";

const APIFY_TRIGGER_TIMEOUT_MS = 15_000;

/**
 * 取知乎 cookie：优先用扫码登录存进 D1 的那份，回落到环境变量。
 * 这样换了 cookie 不用重新 deploy。
 */
async function readZhihuCookie(env: Bindings): Promise<string> {
  try {
    const row = await env.DB.prepare(
      `SELECT value FROM app_settings WHERE key = ?`
    ).bind("zhihu_cookie").first() as any;
    if (row?.value) return row.value;
  } catch (e) {
    // migration 0001 未 apply 时会走到这里，静默回落到 env
    console.error("read zhihu_cookie from D1 failed:", e);
  }
  return (env.ZHIHU_COOKIE_STRING || "").trim() || normalizeFallbackZc0Cookie(env.ZHIHU_COOKIE_Z_C0);
}

export type TriggerResult = { ok: boolean; runId?: string; error?: string };

/**
 * 触发一次 Apify Actor run。
 * 所有前置校验集中在这里，避免"缺配置 → Actor 全 401 → 却记成功"的静默失败。
 */
function redactApifySensitiveText(
  raw: string,
  secrets: Array<string | undefined | null>
): string {
  let out = raw || "";
  for (const secret of secrets) {
    const trimmed = typeof secret === "string" ? secret.trim() : "";
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out
    .replace(/(z_c0=)[^;\s"'&]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/("(?:apiSecret|cookieString|authorization)"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
}

export async function triggerApifyRun(
  env: Bindings,
  runType: string,
  isFast: boolean,
  opts: { syncOwnerId?: string } = {}
): Promise<TriggerResult> {
  // API_SECRET 缺失时必须提前拒绝：否则 Actor 拿不到 apiSecret，
  // 回传全部 503，而 sync_runs 还会记成功。
  if (!env.API_SECRET) {
    return { ok: false, error: "API_SECRET not configured" };
  }
  if (!env.APIFY_TOKEN || !env.APIFY_ACTOR_ID) {
    return { ok: false, error: "APIFY_TOKEN / APIFY_ACTOR_ID not configured" };
  }

  const cookieStr = await readZhihuCookie(env);
  if (!cookieStr) {
    return { ok: false, error: "知乎 cookie 未配置：请先扫码登录" };
  }

  const apiUrl = env.WORKER_URL;
  if (!apiUrl || apiUrl.includes("example.workers.dev")) {
    // host.docker.internal 在云端 Actor 里不可达，必须是真实公网地址
    return { ok: false, error: "WORKER_URL is not configured with a public workers.dev URL" };
  }

  // 占位符/空值会让三段抓取全部 404 并静默空跑（run 显示成功、零数据入库）
  const zhihuUser = env.ZHIHU_USERNAME || "";
  if (!zhihuUser || zhihuUser === "your_zhihu_token") {
    return { ok: false, error: "ZHIHU_USERNAME is not configured" };
  }

  // 赞同段断点游标：有存量的断点时注入 input，爬虫跳过已入库的新增段
  // 直接从断点补历史（每页翻完会经 /ingest/sync-state 推进游标）
  let upvotesCursor: string | null = null;
  try {
    const row = await env.DB.prepare(
      `SELECT value FROM app_settings WHERE key = 'upvotes_cursor'`
    ).first() as any;
    if (isValidZhihuCursorUrl(row?.value)) {
      upvotesCursor = row.value;
    }
  } catch {
    // app_settings 不存在（migration 未 apply）时无断点可用
  }

  let fullModeUsers: string[] = [];
  let syncConfig: any = undefined;
  // 每位关注答主的断点进度：不注入的话爬虫每轮都从头发翻，
  // 历史段重复抓取既拖慢同步也白烧写入额度
  const followedProgress: Record<string, { resumeOffset: number; historyDone: boolean; syncMode: "default" | "full"; lastCheckedAnswerId?: string }> = {};
  try {
    const followedMap = await getFollowedUsersMap(env.BUCKET);
    fullModeUsers = Object.values(followedMap)
      .filter(u => !u.is_unfollowed && u.sync_mode === "full")
      .map(u => u.url_token);
    syncConfig = await getSyncConfig(env.BUCKET);
    for (const u of Object.values(followedMap)) {
      if (u.is_unfollowed) continue;
      followedProgress[u.url_token] = {
        resumeOffset: u.resume_offset ?? 0,
        historyDone: Boolean(u.history_done),
        syncMode: u.sync_mode === "full" ? "full" : "default",
        lastCheckedAnswerId: u.last_checked_answer_id || ""
      };
    }
  } catch {
    // ignore
  }

  let commentRefreshQueue: string[] = [];
  try {
    commentRefreshQueue = (await listCommentRefreshQueue()).map(item => item.pk);
  } catch { /* ignore */ }

  const payload = {
    runType,
    isFast,
    apiUrl,
    // Actor 的 INPUT_SCHEMA 必须声明 apiSecret，否则 Apify 会剥掉该字段
    apiSecret: env.API_SECRET,
    zhihuUsername: zhihuUser,
    cookieString: cookieStr,
    ...(upvotesCursor ? { upvotesCursor } : {}),
    ...(fullModeUsers.length > 0 ? { fullModeUsers } : {}),
    ...(Object.keys(followedProgress).length > 0 ? { followedProgress } : {}),
    ...(syncConfig ? { syncConfig } : {}),
    ...(commentRefreshQueue.length > 0 ? { commentRefreshQueue } : {}),
    // 同步租约持有者：爬虫每批 /ingest 请求带 x-sync-owner，Worker 据此持续续租
    ...(opts.syncOwnerId ? { syncOwnerId: opts.syncOwnerId } : {})
  };

  const actorId = env.APIFY_ACTOR_ID;
  const sensitiveValues = [env.APIFY_TOKEN, env.API_SECRET, cookieStr];
  try {
    // timeout=12h：默认 1 小时在首次全量（数千回答/赞同的老账号）不够用。
    // 实测赞同段 ~1.65s/条且每次 run 从头翻页（重复段必须先过一遍），
    // 4h 只能推进 ~8700 条、进度会被重复成本卡死；12h 一次翻到底
    // token 放 Authorization 头：URL query 会随 Apify 的错误回显被写进 sync_runs.message
    return await withTimeoutAbort(APIFY_TRIGGER_TIMEOUT_MS, async signal => {
      const res = await fetch(
        `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/runs?timeout=43200`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            authorization: `Bearer ${env.APIFY_TOKEN}`
          },
          body: JSON.stringify(payload),
          redirect: "manual",
          signal
        }
      );

      if (!res.ok) {
        const text = await readRemoteResponseBody(res, signal, () => res.text()).catch(() => "");
        const safeText = redactApifySensitiveText(text, sensitiveValues).slice(0, 200);
        console.error("Failed to trigger Apify", res.status, safeText);
        return { ok: false, error: `Failed to trigger Apify: ${res.status} ${safeText}`.trim() };
      }

      const json = await readRemoteResponseBody(res, signal, () => res.json()) as any;
      return { ok: true, runId: json.data?.id };
    });
  } catch (e: any) {
    const safeMsg = redactApifySensitiveText(e?.message || String(e), sensitiveValues).slice(0, 200);
    return { ok: false, error: `network error: ${safeMsg}` };
  }
}
