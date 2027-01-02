/**
 * 按 key 的进程内串行化互斥锁（带租约超时自动回收，避免跨请求直接串联原始 I/O Promise）。
 *
 * upsertContent / replaceComments / upsertCollectionSnapshot 都是
 * 「SELECT 在 batch 外、UPDATE 无版本条件」的读-比-写：并发同 pk 请求
 * 互相覆盖对方的写入（实测 60 并发 6/6 复现，最多 48/60 条更新被静默
 * 覆盖且全部响应 200 changed=true）。Workers 单 isolate 内并发请求
 * 共享模块状态，用它把同 key 的写串行化即可消除绝大多数竞态窗口
 * （跨 isolate 场景由 sync 防重入锁兜底——两个 run 并发本身已被挡）。
 *
 * 与旧实现直接把请求 B 挂在请求 A 的 raw Promise 链上不同，本实现使用显式
 * FIFO 等待队列 + 有界租约（默认 45s，与 images.ts 槽位租约一致）：
 * 若持有者因客户端断连 / Workers 墙钟或 CPU 终止而永不 settle，租约到期后
 * 自动释放并唤醒下一个等待者，防止单 key 在 isolate 生命周期内永久死锁。
 */
const DEFAULT_KEY_LOCK_LEASE_MS = 45_000;

interface KeyLockWaiter {
  token: symbol;
  leaseMs: number;
  resolve: () => void;
}

interface KeyLockState {
  holder: symbol | null;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: KeyLockWaiter[];
}

const lockStates = new Map<string, KeyLockState>();

function armLeaseTimer(key: string, state: KeyLockState, token: symbol, leaseMs: number): void {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const timer = setTimeout(() => {
    if (state.holder === token) {
      releaseKeyLock(key, state, token);
    }
  }, leaseMs);
  if (typeof (timer as any)?.unref === "function") {
    (timer as any).unref();
  }
  state.timer = timer;
}

function releaseKeyLock(key: string, state: KeyLockState, token: symbol): void {
  if (state.holder !== token) return;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const next = state.waiters.shift();
  if (next) {
    // 同步完成所有权交接，消除唤醒微任务间隙的插队竞态
    state.holder = next.token;
    state.expiresAt = Date.now() + next.leaseMs;
    armLeaseTimer(key, state, next.token, next.leaseMs);
    next.resolve();
    return;
  }
  state.holder = null;
  state.expiresAt = 0;
  if (lockStates.get(key) === state) {
    lockStates.delete(key);
  }
}

export async function withKeyLock<T>(
  key: string,
  fn: () => Promise<T>,
  opts?: { leaseMs?: number }
): Promise<T> {
  const leaseMs = Math.max(
    1,
    Number.isFinite(opts?.leaseMs) ? Math.trunc(opts!.leaseMs!) : DEFAULT_KEY_LOCK_LEASE_MS
  );
  const token = Symbol(key);
  let state = lockStates.get(key);
  if (!state) {
    state = { holder: null, expiresAt: 0, timer: null, waiters: [] };
    lockStates.set(key, state);
  }

  // 若定时器在极端调度下尚未触发但租约已过期，立即主动回收过期持有者
  if (state.holder !== null && Date.now() >= state.expiresAt) {
    releaseKeyLock(key, state, state.holder);
    state = lockStates.get(key) ?? { holder: null, expiresAt: 0, timer: null, waiters: [] };
    lockStates.set(key, state);
  }

  if (state.holder === null) {
    state.holder = token;
    state.expiresAt = Date.now() + leaseMs;
    armLeaseTimer(key, state, token, leaseMs);
  } else {
    await new Promise<void>(resolve => {
      let settled = false;
      let watchdog: ReturnType<typeof setTimeout> | null = null;
      const clearWatchdog = () => {
        if (watchdog !== null) {
          clearTimeout(watchdog);
          watchdog = null;
        }
      };
      // 在等待方自身的请求上下文中挂载租约看门狗：即使持有者请求被 workerd 异常销毁并连带取消其定时器，
      // 存活的等待方仍能在租约到期时主动回收并接管锁。
      const scheduleWatchdog = () => {
        clearWatchdog();
        if (settled) return;
        const delay = Math.max(1, state!.expiresAt - Date.now());
        watchdog = setTimeout(() => {
          watchdog = null;
          if (settled) return;
          if (state!.holder !== null && Date.now() >= state!.expiresAt) {
            releaseKeyLock(key, state!, state!.holder);
          }
          if (!settled) {
            scheduleWatchdog();
          }
        }, delay);
        if (typeof (watchdog as any)?.unref === "function") {
          (watchdog as any).unref();
        }
      };
      state!.waiters.push({
        token,
        leaseMs,
        resolve: () => {
          if (settled) return;
          settled = true;
          clearWatchdog();
          resolve();
        }
      });
      scheduleWatchdog();
    });
    // 交接完成后在新持有者自身请求上下文中重新挂接租约定时器，避免原释放方请求结束时取消定时器
    if (state.holder === token) {
      armLeaseTimer(key, state, token, Math.max(1, state.expiresAt - Date.now()));
    }
  }

  try {
    return await fn();
  } finally {
    releaseKeyLock(key, state, token);
  }
}
