import { Hono } from "hono";
import { dbContext } from "../db.js";
import { listQuestions, getQuestionAnswers } from "../services/questions.js";
import type { Bindings } from "../types.js";

export const questionRoutes = new Hono<{ Bindings: Bindings }>();

const QUESTIONS_FRESH_MS = 2 * 60_000;
const QUESTIONS_STALE_MS = 24 * 60 * 60_000;
const R2_QUESTIONS_PAGE1_KEY = "meta/questions_page1.json";

let cachedPage1: { at: number; data: any[]; total: number } | null = null;
let page1Refreshing = false;

async function computeAndStoreQuestionsPage1(bucket: any): Promise<{ data: any[]; total: number }> {
  const { rows, total } = await listQuestions({ page: 1, q: "" });
  const now = Date.now();
  cachedPage1 = { at: now, data: rows, total };
  if (bucket) {
    try {
      await bucket.put(
        R2_QUESTIONS_PAGE1_KEY,
        JSON.stringify({ at: now, data: rows, total }),
        { httpMetadata: { contentType: "application/json; charset=utf-8" } }
      );
    } catch { /* ignore */ }
  }
  return { data: rows, total };
}

function schedulePage1Refresh(c: any): void {
  if (page1Refreshing || !c.env?.DB) return;
  page1Refreshing = true;
  const promise = dbContext
    .run(c.env.DB, () => computeAndStoreQuestionsPage1(c.env.BUCKET))
    .catch(() => {})
    .finally(() => {
      page1Refreshing = false;
    });
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    void promise;
  }
}

// 按问题维度聚合用户赞同/收藏过的回答（默认第 1 页走 R2 + 内存 SWR 快照，消除冷盘 2s+ 全量聚合）
questionRoutes.get("/", async c => {
  const page = parseInt(c.req.query("page") || "1", 10);
  const q = (c.req.query("q") || "").trim();
  const fresh = c.req.query("fresh") === "1";
  const allowHttpCache = c.env.READ_AUTH_REQUIRED !== "true";
  const setCacheHeader = () => {
    if (allowHttpCache && !fresh) {
      c.header("Cache-Control", "private, max-age=30, stale-while-revalidate=300");
    }
  };

  if (page === 1 && !q && !fresh) {
    const now = Date.now();
    if (cachedPage1) {
      const age = now - cachedPage1.at;
      if (age >= 0 && age < QUESTIONS_FRESH_MS) {
        setCacheHeader();
        return c.json({ data: cachedPage1.data, total: cachedPage1.total });
      }
      if (age >= 0 && age < QUESTIONS_STALE_MS) {
        schedulePage1Refresh(c);
        setCacheHeader();
        return c.json({ data: cachedPage1.data, total: cachedPage1.total });
      }
    }

    if (c.env.BUCKET) {
      try {
        const obj = await c.env.BUCKET.get(R2_QUESTIONS_PAGE1_KEY);
        if (obj) {
          const parsed = JSON.parse(await obj.text()) as { at?: number; data?: any[]; total?: number };
          const at = Number(parsed?.at);
          if (Array.isArray(parsed?.data) && Number.isFinite(at)) {
            const age = now - at;
            if (age >= 0 && age < QUESTIONS_STALE_MS) {
              const total = Number(parsed.total ?? parsed.data.length) || 0;
              cachedPage1 = { at, data: parsed.data, total };
              if (age >= QUESTIONS_FRESH_MS) schedulePage1Refresh(c);
              setCacheHeader();
              return c.json({ data: parsed.data, total });
            }
          }
        }
      } catch { /* ignore */ }
    }

    const result = await computeAndStoreQuestionsPage1(c.env.BUCKET);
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
