import { db } from "../db.js";
import type { Bindings } from "../types.js";

// ===== Workers AI 额度保护（Free 额度：10,000 neurons/天） =====
// 不新增 D1 写放大：日用量记在 R2 小对象里，进程内累加，每 3 次调用或每 60 秒最多落盘一次。
export const AI_DAILY_NEURON_BUDGET_DEFAULT = 6000;
const AI_BUDGET_SETTING_KEY = "ai_daily_neuron_budget";
const AI_BUDGET_OBJECT_PREFIX = "meta/ai-budget/";
const AI_BUDGET_FLUSH_EVERY_CALLS = 3;
const AI_BUDGET_FLUSH_INTERVAL_MS = 60_000;

// 估算值（非精确计费）：单篇鉴定约 60 neurons，批量复核（最多 10 条、900 tokens）约 150 neurons
export const AI_EST_NEURONS_SINGLE = 60;
export const AI_EST_NEURONS_FOLLOWING = 150;

type AiBudgetState = {
  day: string;
  budget: number;
  used: number;
  pendingCalls: number;
  pendingNeurons: number;
  /** 已认领、正在落盘 CAS 中的增量：既不再算 pending（避免被重复写入），也还没落盘（不能丢） */
  inFlightCalls: number;
  inFlightNeurons: number;
  /** 同 isolate 单飞标志：true = 已有 flush 在途，本次调用直接返回 */
  flushing: boolean;
  /** 在途 flush 期间收到的强制落盘请求：落盘成功后必须补刷一次 */
  forceFlushPending: boolean;
  lastFlushAt: number;
};

let stateByEnvKey = new WeakMap<object, AiBudgetState>();
let settingCacheByDb = new WeakMap<object, { value: number; at: number }>();
let fallbackBudgetState: AiBudgetState | null = null;
let fallbackSettingCache: { value: number; at: number } | null = null;

export function resetAiBudgetCache(): void {
  stateByEnvKey = new WeakMap<object, AiBudgetState>();
  settingCacheByDb = new WeakMap<object, { value: number; at: number }>();
  fallbackBudgetState = null;
  fallbackSettingCache = null;
}

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function getEnvStateKey(env: Bindings): object | null {
  const key = (env?.BUCKET ?? env?.DB) as unknown;
  return key && typeof key === "object" ? key : null;
}

function readCachedState(env: Bindings): AiBudgetState | null {
  const key = getEnvStateKey(env);
  return key ? (stateByEnvKey.get(key) ?? null) : fallbackBudgetState;
}

function writeCachedState(env: Bindings, state: AiBudgetState): void {
  const key = getEnvStateKey(env);
  if (key) {
    stateByEnvKey.set(key, state);
  } else {
    fallbackBudgetState = state;
  }
}

// 预算可由现有 app_settings 的 ai_daily_neuron_budget 覆盖；没有则用常量。isolate 内缓存 5 分钟避免每次读 D1
async function getDailyNeuronBudget(env: Bindings): Promise<number> {
  const now = Date.now();
  const dbKey = env?.DB && typeof env.DB === "object" ? (env.DB as object) : null;
  const cached = dbKey ? settingCacheByDb.get(dbKey) : fallbackSettingCache;
  if (cached && now - cached.at < 5 * 60_000) {
    return cached.value;
  }
  let budget = AI_DAILY_NEURON_BUDGET_DEFAULT;
  let readOk = false;
  try {
    const row = await db
      .prepare(`SELECT value FROM app_settings WHERE key = ?`)
      .get<{ value: string }>(AI_BUDGET_SETTING_KEY);
    const n = Number(row?.value);
    if (Number.isFinite(n) && n > 0) budget = Math.min(Math.round(n), 100_000);
    readOk = true;
  } catch {
    // 瞬时 D1 异常不得覆写已确认的自定义配额，也不把回退值写入 5 分钟缓存
    if (cached) return cached.value;
    return budget;
  }
  if (readOk) {
    const next = { value: budget, at: now };
    if (dbKey) {
      settingCacheByDb.set(dbKey, next);
    } else {
      fallbackSettingCache = next;
    }
  }
  return budget;
}

// 每个 isolate 每天只从 R2 读一次已用量，之后纯内存累加。
// 必须等 BUCKET.get 完成后再发布 aiBudgetState，也不跨请求共享 I/O Promise，
// 防止并发请求读到 used=0 半成品或触发 Cloudflare 跨请求 I/O 取消。
async function ensureAiBudgetState(env: Bindings): Promise<AiBudgetState> {
  const day = utcDayKey();
  const existingState = readCachedState(env);
  if (existingState && existingState.day === day) {
    existingState.budget = await getDailyNeuronBudget(env);
    return existingState;
  }
  const budget = await getDailyNeuronBudget(env);
  let diskUsed = 0;
  if (env.BUCKET) {
    try {
      const obj = await env.BUCKET.get(`${AI_BUDGET_OBJECT_PREFIX}${day}.json`);
      if (obj) {
        const parsed = JSON.parse(await obj.text());
        const used = Number(parsed?.used);
        if (Number.isFinite(used) && used > 0) diskUsed = used;
      }
    } catch { /* 读失败则从 0 起算 */ }
  }
  const latestState = readCachedState(env);
  if (latestState && latestState.day === day) {
    if (diskUsed > latestState.used) {
      latestState.used = diskUsed + latestState.pendingNeurons + latestState.inFlightNeurons;
    }
    return latestState;
  }
  const state: AiBudgetState = {
    day,
    budget,
    used: diskUsed,
    pendingCalls: 0,
    pendingNeurons: 0,
    inFlightCalls: 0,
    inFlightNeurons: 0,
    flushing: false,
    forceFlushPending: false,
    lastFlushAt: Date.now()
  };
  writeCachedState(env, state);
  return state;
}

async function flushAiBudget(env: Bindings, state: AiBudgetState, force = false): Promise<void> {
  if (!env.BUCKET) return;

  // 同 isolate 单飞：已有 flush 在途时直接返回，绝不 await 别的请求的 Promise
  // （Cloudflare Workers 不允许跨请求共享 I/O Promise）。
  if (state.flushing) {
    if (force && (state.pendingCalls > 0 || state.inFlightCalls > 0)) {
      state.forceFlushPending = true;
    }
    return;
  }
  if (state.pendingCalls === 0) {
    state.forceFlushPending = false;
    return;
  }
  let effectiveForce = force || state.forceFlushPending;
  const now = Date.now();
  if (
    !effectiveForce &&
    state.pendingCalls < AI_BUDGET_FLUSH_EVERY_CALLS &&
    now - state.lastFlushAt < AI_BUDGET_FLUSH_INTERVAL_MS
  ) {
    return;
  }

  state.flushing = true;
  const objectKey = `${AI_BUDGET_OBJECT_PREFIX}${state.day}.json`;
  let committedAny = false;

  try {
    const MAX_TOTAL_ATTEMPTS = 6;
    const MAX_CAS_ATTEMPTS = 3;
    let casAttempts = 0;
    for (let attempt = 0; attempt < MAX_TOTAL_ATTEMPTS; attempt++) {
      let diskUsed = 0;
      let existing: R2ObjectBody | null = null;
      let readOk = false;
      try {
        existing = await env.BUCKET.get(objectKey);
        if (existing) {
          const parsed = JSON.parse(await existing.text());
          const raw = Number(parsed?.used);
          if (Number.isFinite(raw) && raw > 0) diskUsed = raw;
        }
        readOk = true;
      } catch {
        readOk = false;
      }
      if (!readOk) {
        if (casAttempts >= MAX_CAS_ATTEMPTS) break;
        casAttempts++;
        continue;
      }

      // 同步原子认领：认领期间新增的预留进入新的 pending，不会被本轮重复写入
      const claimedCalls = state.pendingCalls;
      const claimedNeurons = state.pendingNeurons;
      if (claimedCalls <= 0 && claimedNeurons <= 0) return;
      state.pendingCalls = 0;
      state.pendingNeurons = 0;
      state.inFlightCalls += claimedCalls;
      state.inFlightNeurons += claimedNeurons;

      const nextTotal = diskUsed + claimedNeurons;
      const payload = JSON.stringify({
        day: state.day,
        used: nextTotal,
        budget: state.budget,
        updated_at: new Date().toISOString()
      });
      const etag = existing ? ((existing as any).etag ?? (existing as any).httpEtag) : undefined;
      const onlyIf: R2Conditional | undefined = existing
        ? (typeof etag === "string" && etag ? { etagMatches: etag } : undefined)
        : { etagDoesNotMatch: "*" };

      let committed = false;
      try {
        const putRes = await env.BUCKET.put(objectKey, payload, {
          httpMetadata: { contentType: "application/json; charset=utf-8" },
          ...(onlyIf ? { onlyIf } : {})
        });
        // null = ETag 前置条件不成立（别的 isolate 抢先写了），本轮增量未落盘
        if (!(putRes === null && onlyIf)) committed = true;
      } catch {
        // Precondition failed or R2 transient failure -> retry CAS up to 3 attempts
      } finally {
        state.inFlightCalls = Math.max(0, state.inFlightCalls - claimedCalls);
        state.inFlightNeurons = Math.max(0, state.inFlightNeurons - claimedNeurons);
        if (!committed) {
          state.pendingCalls += claimedCalls;
          state.pendingNeurons += claimedNeurons;
        }
      }

      if (!committed) {
        if (casAttempts >= MAX_CAS_ATTEMPTS) break;
        casAttempts++;
        continue;
      }

      state.used = Math.max(state.used, nextTotal + state.pendingNeurons);
      state.lastFlushAt = Date.now();
      committedAny = true;

      if (
        attempt + 1 < MAX_TOTAL_ATTEMPTS &&
        state.pendingCalls > 0 &&
        (state.forceFlushPending || state.pendingCalls >= AI_BUDGET_FLUSH_EVERY_CALLS)
      ) {
        if (state.forceFlushPending) effectiveForce = true;
        state.forceFlushPending = false;
        casAttempts = 0;
        continue;
      }
      return;
    }
  } finally {
    state.flushing = false;
    if (committedAny && state.pendingCalls === 0) {
      state.forceFlushPending = false;
    } else if (state.pendingCalls > 0 && (effectiveForce || state.forceFlushPending)) {
      state.forceFlushPending = true;
    } else {
      state.forceFlushPending = false;
    }
  }
}

export type AiBudgetReserveResult = "reserved" | "budget-exhausted" | "rate-limited";

/**
 * 预算预留 + 限流门禁的同步原子版本。
 * 等待 ensureAiBudgetState 之后的所有判定与提交都在同一个无 await 的同步临界区内完成。
 */
export async function reserveAiBudgetWithGate(
  env: Bindings,
  estimatedNeurons: number,
  gate?: () => boolean
): Promise<AiBudgetReserveResult> {
  const state = await ensureAiBudgetState(env);
  if (state.used + estimatedNeurons > state.budget) {
    await flushAiBudget(env, state, true);
    return "budget-exhausted";
  }
  if (gate && !gate()) {
    return "rate-limited";
  }
  state.used += estimatedNeurons;
  state.pendingCalls++;
  state.pendingNeurons += estimatedNeurons;
  await flushAiBudget(env, state);
  return "reserved";
}

export async function reserveAiBudget(env: Bindings, estimatedNeurons: number): Promise<boolean> {
  return (await reserveAiBudgetWithGate(env, estimatedNeurons)) === "reserved";
}
