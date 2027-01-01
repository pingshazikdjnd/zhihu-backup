import { Hono } from "hono";
import { dbContext } from "../db.js";
import { listQuestions, getQuestionAnswers } from "../services/questions.js";
import type { Bindings } from "../types.js";

export const questionRoutes = new Hono<{ Bindings: Bindings }>();

const QUESTIONS_FRESH_MS = 2 * 60_000;
const QUESTIONS_STALE_MS = 24 * 60 * 60_000;
const QUESTIONS_BG_REFRESH_LEASE_MS = 30_000;
const QUESTIONS_CLOCK_SKEW_MS = 60_000;
const QUESTIONS_FRESH_COOLDOWN_MS = 15_000;
const R2_QUESTIONS_PAGE1_KEY = "meta/questions_page1.json";

type Page1Cache = { at: number; data: any[]; total: number };
type QuestionsDbState = {
  cached: Page1Cache | null;
  bgRefreshBusyUntil: number;
};

const dbQuestionsStateMap = new WeakMap<object, QuestionsDbState>();
const fallbackQuestionsState: QuestionsDbState = { cached: null, bgRefreshBusyUntil: 0 };

function getQuestionsState(env: Bindings): QuestionsDbState {
  const key = env?.DB as object | undefined;
  if (!key) return fallbackQuestionsState;
  let st = dbQuestionsStateMap.get(key);
  if (!st) {
    st = { cached: null, bgRefreshBusyUntil: 0 };
    dbQuestionsStateMap.set(key, st);
  }
  return st;
}

/** 写操作（删除备份 / 移出收藏夹）成功后失效首页内存缓存，保证随后的 ?fresh=1 立即反映最新结果 */
export function invalidateQuestionsPage1Cache(env?: Bindings): void {
  if (!env) return;
  const st = getQuestionsState(env);
  st.cached = null;
  st.bgRefreshBusyUntil = 0;
}

async function computeAndStoreQuestionsPage1(env: Bindings): Promise<{ data: any[]; total: number }> {
  const state = getQuestionsState(env);
  // 严禁跨请求共享未决 I/O Promise（workerd 跨请求 IoContext 隔离）
  const { rows, total } = await listQuestions({ page: 1, q: "" });
  const now = Date.now();
  state.cached = { at: now, data: rows, total };
  if (env.BUCKET) {
    try {
      await env.BUCKET.put(
        R2_QUESTIONS_PAGE1_KEY,
        JSON.stringify({ at: now, data: rows, total }),
        { httpMetadata: { contentType: "application/json; charset=utf-8" } }
      );
    } catch { /* ignore */ }
  }
  return { data: rows, total };
}

function schedulePage1Refresh(c: any): void {
  if (!c.env?.DB) return;
  const state = getQuestionsState(c.env);
  const now = Date.now();
  if (now < state.bgRefreshBusyUntil) return;
  state.bgRefreshBusyUntil = now + QUESTIONS_BG_REFRESH_LEASE_MS;
  const promise = dbContext
    .run(c.env.DB, () => computeAndStoreQuestionsPage1(c.env))
    .catch(() => {})
    .finally(() => {
      state.bgRefreshBusyUntil = 0;
    });
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    void promise;
  }
}

// 按问题维度聚合用户赞同/收藏过的回答（默认第 1 页走 R2 + 内存 SWR 快照，消除冷盘 2s+ 全量聚合）
questionRoutes.get("/", async c => {
  const rawPage = parseInt(c.req.query("page") || "1", 10);
  const page = Number.isFinite(rawPage) ? Math.min(Math.max(Math.trunc(rawPage), 1), 100000) : 1;
  const q = (c.req.query("q") || "").trim();
  const fresh = c.req.query("fresh") === "1";
  const allowHttpCache = c.env.READ_AUTH_REQUIRED !== "true";
  const setCacheHeader = () => {
    if (allowHttpCache && !fresh) {
      c.header("Cache-Control", "private, max-age=30, stale-while-revalidate=300");
    }
  };

  if (page === 1 && !q) {
    const state = getQuestionsState(c.env);
    const now = Date.now();
    // 公开只读模式下对 ?fresh=1 增加短冷却节流，避免连点刷新或恶意爬虫反复击穿 2s+ 三表聚合与 R2 写入；
    // 写操作会通过 invalidateQuestionsPage1Cache 清空 state.cached，不受此冷却阻塞。
    if (fresh && state.cached) {
      const cachedRawAge = now - state.cached.at;
      if (
        (cachedRawAge >= -QUESTIONS_CLOCK_SKEW_MS && cachedRawAge < QUESTIONS_FRESH_COOLDOWN_MS) ||
        now < state.bgRefreshBusyUntil
      ) {
        setCacheHeader();
        return c.json({ data: state.cached.data, total: state.cached.total });
      }
    }
    if (!fresh) {
      if (state.cached) {
        const rawAge = now - state.cached.at;
        if (rawAge >= -QUESTIONS_CLOCK_SKEW_MS && rawAge < QUESTIONS_FRESH_MS) {
          setCacheHeader();
          return c.json({ data: state.cached.data, total: state.cached.total });
        }
        if (rawAge >= -QUESTIONS_CLOCK_SKEW_MS && rawAge < QUESTIONS_STALE_MS) {
          schedulePage1Refresh(c);
          setCacheHeader();
          return c.json({ data: state.cached.data, total: state.cached.total });
        }
      }

      if (c.env.BUCKET) {
        try {
          const obj = await c.env.BUCKET.get(R2_QUESTIONS_PAGE1_KEY);
          if (obj) {
            const parsed = JSON.parse(await obj.text()) as { at?: number; data?: any[]; total?: number };
            const at = Number(parsed?.at);
            if (Array.isArray(parsed?.data) && Number.isFinite(at)) {
              // R2 读取完成后再取当前时间，并容忍跨节点 60s 内时钟轻微超前，防止误判刚写入的快照失效
              const rawAge = Date.now() - at;
              if (rawAge >= -QUESTIONS_CLOCK_SKEW_MS && rawAge < QUESTIONS_STALE_MS) {
                const age = Math.max(0, rawAge);
                const total = Number(parsed.total ?? parsed.data.length) || 0;
                state.cached = { at, data: parsed.data, total };
                if (age >= QUESTIONS_FRESH_MS) schedulePage1Refresh(c);
                setCacheHeader();
                return c.json({ data: parsed.data, total });
              }
            }
          }
        } catch { /* ignore */ }
      }
    }

    const result = await computeAndStoreQuestionsPage1(c.env);
    setCacheHeader();
    return c.json(result);
  }

  const { rows, total } = await listQuestions({ page, q });
  setCacheHeader();
  return c.json({ data: rows, total });
});

questionRoutes.get("/:id", async c => {
  const id = c.req.param("id");
  const result = await getQuestionAnswers(id);
  if (!result.question) return c.json({ question: null, answers: [] });
  if (c.env.READ_AUTH_REQUIRED !== "true") {
    c.header("Cache-Control", "private, max-age=15, stale-while-revalidate=120");
  }
  return c.json(result);
});
