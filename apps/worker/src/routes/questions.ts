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

type Page1Cache = { at: number; startedAt?: number; data: any[]; total: number; etag?: string | null };
type QuestionsDbState = {
  generation: number;
  publishSeq: number;
  invalidatingCount: number;
  cached: Page1Cache | null;
  bgRefreshBusyUntil: number;
};

const dbQuestionsStateMap = new WeakMap<object, QuestionsDbState>();
const fallbackQuestionsState: QuestionsDbState = {
  generation: 0,
  publishSeq: 0,
  invalidatingCount: 0,
  cached: null,
  bgRefreshBusyUntil: 0
};

function getQuestionsState(env: Bindings): QuestionsDbState {
  const key = env?.DB as object | undefined;
  if (!key) return fallbackQuestionsState;
  let st = dbQuestionsStateMap.get(key);
  if (!st) {
    st = { generation: 0, publishSeq: 0, invalidatingCount: 0, cached: null, bgRefreshBusyUntil: 0 };
    dbQuestionsStateMap.set(key, st);
  }
  return st;
}

async function readQuestionsPage1FromR2Detailed(
  bucket?: R2Bucket,
  state?: QuestionsDbState,
  readStartGen?: number
): Promise<{ entry: Page1Cache | null; failed: boolean }> {
  if (!bucket) return { entry: null, failed: false };
  let obj: any = null;
  try {
    obj = await bucket.get(R2_QUESTIONS_PAGE1_KEY);
    if (!obj) return { entry: null, failed: false };
    if (
      state &&
      ((readStartGen !== undefined && state.generation !== readStartGen) || state.invalidatingCount > 0)
    ) {
      void obj.body?.cancel?.().catch?.(() => {});
      return { entry: null, failed: false };
    }
    const raw = await obj.text();
    const etag = typeof obj.etag === "string" ? obj.etag : null;
    if (
      state &&
      ((readStartGen !== undefined && state.generation !== readStartGen) || state.invalidatingCount > 0)
    ) {
      return { entry: null, failed: false };
    }
    const parsed = JSON.parse(raw) as { at?: number; startedAt?: number; data?: any[]; total?: number };
    const at = Number(parsed?.at);
    const startedAtRaw = Number(parsed?.startedAt);
    const startedAt = Number.isFinite(startedAtRaw) && startedAtRaw > 0 ? startedAtRaw : undefined;
    if (!Array.isArray(parsed?.data) || !Number.isFinite(at)) {
      return { entry: null, failed: false };
    }
    const total = Number(parsed.total ?? parsed.data.length) || 0;
    return {
      entry: { at, ...(startedAt !== undefined ? { startedAt } : {}), data: parsed.data, total, etag },
      failed: false
    };
  } catch {
    if (obj && !obj.bodyUsed) {
      void obj.body?.cancel?.().catch?.(() => {});
    }
    return { entry: null, failed: true };
  }
}

/**
 * 写操作（删除备份 / 移出收藏夹）成功后失效首页内存缓存与 R2 快照：
 * 写入带唯一 rev 的 { at: 0 } 墓碑并采用 ETag CAS，阻止跨 isolate 迟到的旧快照复活已删条目，
 * 同时通过 invalidatingCount 阻断同机并发读在失效期间回填旧缓存。
 */
export async function invalidateQuestionsPage1Cache(env?: Bindings): Promise<void> {
  if (!env) return;
  const st = getQuestionsState(env);
  st.generation += 1;
  st.publishSeq += 1;
  st.invalidatingCount += 1;
  st.cached = null;
  st.bgRefreshBusyUntil = 0;
  const genBeforeLoop = st.generation;
  try {
    let writtenEtag: string | undefined = undefined;
    let putOk = false;
    if (env.BUCKET) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let r2Read = await readQuestionsPage1FromR2Detailed(env.BUCKET);
        if (r2Read.failed) {
          r2Read = await readQuestionsPage1FromR2Detailed(env.BUCKET);
        }
        const invRev =
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const payload = JSON.stringify({ at: 0, rev: invRev, data: [], total: 0 });
        if (r2Read.failed) {
          // 两次 R2 读取均失败时不直接放弃：兜底尝试无条件覆盖墓碑，防止旧快照复活已删除问题
          try {
            const putRes = await env.BUCKET.put(R2_QUESTIONS_PAGE1_KEY, payload, {
              httpMetadata: { contentType: "application/json; charset=utf-8" }
            });
            if (putRes !== null) {
              if (typeof (putRes as any)?.etag === "string") {
                writtenEtag = (putRes as any).etag;
              }
              putOk = true;
            }
          } catch { /* best-effort */ }
          break;
        }
        const onlyIf = r2Read.entry?.etag
          ? { etagMatches: r2Read.entry.etag }
          : { etagDoesNotMatch: "*" };
        try {
          const putRes = await env.BUCKET.put(R2_QUESTIONS_PAGE1_KEY, payload, {
            httpMetadata: { contentType: "application/json; charset=utf-8" },
            onlyIf
          });
          if (putRes === null) continue;
          if (typeof (putRes as any)?.etag === "string") {
            writtenEtag = (putRes as any).etag;
          }
          putOk = true;
          break;
        } catch { /* retry once */ }
      }
    } else {
      putOk = true;
    }
    if (st.generation === genBeforeLoop) {
      st.generation += 1;
      st.publishSeq += 1;
      st.cached = env.BUCKET
        ? (putOk ? { at: 0, data: [], total: 0, etag: writtenEtag } : null)
        : null;
    }
  } finally {
    st.invalidatingCount = Math.max(0, st.invalidatingCount - 1);
  }
}

async function computeAndStoreQuestionsPage1(
  env: Bindings,
  prevEntryHint?: Page1Cache | null,
  retriesLeft = 1,
  fresh = false
): Promise<{ data: any[]; total: number }> {
  const state = getQuestionsState(env);
  const startGen = state.generation;
  const startPublishSeq = state.publishSeq;
  const computeStartedAt = Date.now();
  let prevEntry = prevEntryHint ?? state.cached ?? null;
  let r2ReadFailed = false;
  if ((!prevEntry || prevEntry.etag === undefined) && env.BUCKET) {
    const r2Read = await readQuestionsPage1FromR2Detailed(env.BUCKET);
    r2ReadFailed = r2Read.failed;
    if (r2Read.entry) prevEntry = r2Read.entry;
  }
  const expectedEtag: string | null | undefined = env.BUCKET
    ? (r2ReadFailed ? undefined : (prevEntry?.etag ?? null))
    : undefined;

  // 严禁跨请求共享未决 I/O Promise（workerd 跨请求 IoContext 隔离）
  const { rows, total } = await listQuestions({ page: 1, q: "" });
  if (state.generation !== startGen) {
    if (retriesLeft > 0) {
      return computeAndStoreQuestionsPage1(env, null, retriesLeft - 1, fresh);
    }
    return { data: rows, total };
  }

  const now = Date.now();
  let publishedEtag: string | undefined = undefined;
  let putSucceeded = false;
  let casConflict = false;
  if (env.BUCKET) {
    if (expectedEtag !== undefined) {
      try {
        const onlyIf = expectedEtag ? { etagMatches: expectedEtag } : { etagDoesNotMatch: "*" };
        const putRes = await env.BUCKET.put(
          R2_QUESTIONS_PAGE1_KEY,
          JSON.stringify({ at: now, startedAt: computeStartedAt, data: rows, total }),
          { httpMetadata: { contentType: "application/json; charset=utf-8" }, onlyIf }
        );
        if (putRes === null) {
          casConflict = true;
        } else {
          putSucceeded = true;
          if (typeof (putRes as any)?.etag === "string") {
            publishedEtag = (putRes as any).etag;
          }
        }
      } catch { /* ignore */ }
    }
    if (state.generation !== startGen) {
      if (putSucceeded) {
        await invalidateQuestionsPage1Cache(env);
      }
      if (retriesLeft > 0) {
        return computeAndStoreQuestionsPage1(env, null, retriesLeft - 1, fresh);
      }
      return { data: rows, total };
    }
  }

  if (casConflict && env.BUCKET && state.generation === startGen && state.invalidatingCount === 0) {
    const isStillStaleEntry =
      state.cached === prevEntry ||
      (state.cached !== null && expectedEtag !== undefined && state.cached.etag === expectedEtag);
    const latestR2 = await readQuestionsPage1FromR2Detailed(env.BUCKET, state, startGen);
    if (state.generation === startGen && state.invalidatingCount === 0 && isStillStaleEntry) {
      if (latestR2.entry && latestR2.entry.at > 0) {
        const latestAge = Date.now() - latestR2.entry.at;
        // ?fresh=1 仅当远端快照的查询起点 startedAt 不早于本次 computeStartedAt 时才采用
        const canAdoptLatest =
          latestAge >= -QUESTIONS_CLOCK_SKEW_MS &&
          latestAge < QUESTIONS_FRESH_MS &&
          (!fresh || (latestR2.entry.startedAt !== undefined && latestR2.entry.startedAt >= computeStartedAt));
        if (canAdoptLatest) {
          state.publishSeq += 1;
          state.cached = latestR2.entry;
          return { data: latestR2.entry.data, total: latestR2.entry.total };
        }
      }
      state.publishSeq += 1;
      state.cached = latestR2.entry?.at === 0 ? latestR2.entry : null;
      if (retriesLeft > 0) {
        return computeAndStoreQuestionsPage1(env, latestR2.entry ?? null, retriesLeft - 1, fresh);
      }
    }
  } else if (
    !casConflict &&
    state.generation === startGen &&
    state.publishSeq === startPublishSeq &&
    state.invalidatingCount === 0
  ) {
    state.publishSeq += 1;
    state.cached = {
      at: now,
      startedAt: computeStartedAt,
      data: rows,
      total,
      etag: env.BUCKET ? (putSucceeded ? publishedEtag : undefined) : null
    };
  }
  return { data: rows, total };
}

function schedulePage1Refresh(c: any): void {
  if (!c.env?.DB) return;
  const state = getQuestionsState(c.env);
  const now = Date.now();
  if (now < state.bgRefreshBusyUntil) return;
  const leaseUntil = now + QUESTIONS_BG_REFRESH_LEASE_MS;
  state.bgRefreshBusyUntil = leaseUntil;
  const promise = dbContext
    .run(c.env.DB, () => computeAndStoreQuestionsPage1(c.env, null, 1, false))
    .catch(() => {})
    .finally(() => {
      if (state.bgRefreshBusyUntil === leaseUntil) {
        state.bgRefreshBusyUntil = 0;
      }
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
    if (allowHttpCache && fresh && state.invalidatingCount === 0 && state.cached && state.cached.at > 0) {
      const cachedRawAge = now - state.cached.at;
      if (
        (cachedRawAge >= -QUESTIONS_CLOCK_SKEW_MS && cachedRawAge < QUESTIONS_FRESH_COOLDOWN_MS) ||
        now < state.bgRefreshBusyUntil
      ) {
        setCacheHeader();
        return c.json({ data: state.cached.data, total: state.cached.total });
      }
    }
    let r2EntryHint: Page1Cache | null = null;
    if (!fresh && state.invalidatingCount === 0) {
      if (state.cached && state.cached.at > 0) {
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
        const readStartGen = state.generation;
        const { entry: r2Entry } = await readQuestionsPage1FromR2Detailed(c.env.BUCKET, state, readStartGen);
        if (r2Entry) {
          r2EntryHint = r2Entry;
          const rawAge = Date.now() - r2Entry.at;
          if (
            state.generation === readStartGen &&
            state.invalidatingCount === 0 &&
            r2Entry.at > 0 &&
            rawAge >= -QUESTIONS_CLOCK_SKEW_MS &&
            rawAge < QUESTIONS_STALE_MS
          ) {
            const age = Math.max(0, rawAge);
            state.publishSeq += 1;
            state.cached = r2Entry;
            if (age >= QUESTIONS_FRESH_MS) schedulePage1Refresh(c);
            setCacheHeader();
            return c.json({ data: r2Entry.data, total: r2Entry.total });
          }
        }
      }
    }

    const result = await computeAndStoreQuestionsPage1(c.env, r2EntryHint, 1, fresh);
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
