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
  generation: number;
  cached: Page1Cache | null;
  bgRefreshBusyUntil: number;
};

const dbQuestionsStateMap = new WeakMap<object, QuestionsDbState>();
const fallbackQuestionsState: QuestionsDbState = { generation: 0, cached: null, bgRefreshBusyUntil: 0 };

function getQuestionsState(env: Bindings): QuestionsDbState {
  const key = env?.DB as object | undefined;
  if (!key) return fallbackQuestionsState;
  let st = dbQuestionsStateMap.get(key);
  if (!st) {
    st = { generation: 0, cached: null, bgRefreshBusyUntil: 0 };
    dbQuestionsStateMap.set(key, st);
  }
  return st;
}

/** 写操作（删除备份 / 移出收藏夹）成功后失效首页内存缓存与 R2 快照，并递增代次阻止在途旧计算回写 */
export async function invalidateQuestionsPage1Cache(env?: Bindings): Promise<void> {
  if (!env) return;
  const st = getQuestionsState(env);
  st.generation += 1;
  st.cached = null;
  st.bgRefreshBusyUntil = 0;
  if (env.BUCKET) {
    await env.BUCKET.delete(R2_QUESTIONS_PAGE1_KEY).catch(() => {});
    // R2 删除等待期间，并发读可能刚拿到未删完的旧快照并以新代次回填内存，
    // 删除完成后再次递增代次并清空内存，彻底阻断旧快照回流。
    st.generation += 1;
    st.cached = null;
  }
}

async function computeAndStoreQuestionsPage1(env: Bindings): Promise<{ data: any[]; total: number }> {
  const state = getQuestionsState(env);
  const startGen = state.generation;
  // 严禁跨请求共享未决 I/O Promise（workerd 跨请求 IoContext 隔离）
  const { rows, total } = await listQuestions({ page: 1, q: "" });
  const now = Date.now();
  // 若计算期间发生了删除/移出失效（generation 变化），禁止把变更前旧快照写回内存或 R2
  if (state.generation === startGen) {
    state.cached = { at: now, data: rows, total };
    if (env.BUCKET) {
      try {
        await env.BUCKET.put(
          R2_QUESTIONS_PAGE1_KEY,
          JSON.stringify({ at: now, data: rows, total }),
          { httpMetadata: { contentType: "application/json; charset=utf-8" } }
        );
      } catch { /* ignore */ }
      // put 期间若发生失效，晚完成的旧快照会覆盖并发删除结果；
      // 必须走 invalidateQuestionsPage1Cache 在补偿删除前后都递增代次并清空内存，阻断并发读回填旧快照。
      if (state.generation !== startGen) {
        await invalidateQuestionsPage1Cache(env);
      }
    }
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
    // 私有鉴权模式（allowHttpCache === false）下的已认证 ?fresh=1 始终放行实时重算。
    if (allowHttpCache && fresh && state.cached) {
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
        let obj: any = null;
        try {
          const readStartGen = state.generation;
          obj = await c.env.BUCKET.get(R2_QUESTIONS_PAGE1_KEY);
          if (obj) {
            if (state.generation !== readStartGen) {
              // fire-and-forget 取消流：避免在 tee()/clone() 场景下 await cancel() 造成死锁
              void obj.body?.cancel?.().catch?.(() => {});
            } else {
              const raw = await obj.text();
              if (state.generation === readStartGen) {
                const parsed = JSON.parse(raw) as { at?: number; data?: any[]; total?: number };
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
            }
          }
        } catch {
          if (obj && !obj.bodyUsed) {
            void obj.body?.cancel?.().catch?.(() => {});
          }
        }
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
