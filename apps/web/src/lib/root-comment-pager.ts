/**
 * 根评论分页状态机（纯函数，无副作用）。
 *
 * 抽出来是为了能在 scripts/web-safety-regression.test.mjs 里用 vm 真实执行并断言
 * 全部状态转移，而不是只做源码文本匹配。
 *
 * 注意：函数体内部刻意保持纯 JS（不写 as / 变量冒号类型等 TS 语法），
 * 参数与返回值签名才带类型；参数类型一律用具名类型，避免内联对象类型里的逗号
 * 破坏 loadFunctions 的参数提取。每个导出函数体都自包含，不引用模块级 helper。
 */

export type RootCommentPageResponse<T> = {
  data?: T[];
  hasMore?: boolean;
  nextCursor?: string;
  degraded?: boolean;
};

export type RootCommentPagerState<T> = {
  /** 当前可见行：已确认基线 + 降级页临时拼上的尾巴 */
  items: T[];
  /** 已确认（权威）行数：降级临时行不计入 */
  committedCount: number;
  offset: number;
  cursor: string | undefined;
  hasMore: boolean;
  /** 最近一次响应观测到的窗口末端（与已确认 offset 分离，避免降级末页无限重复请求） */
  windowEnd?: number;
  /** 最近一次响应是否处于降级态 */
  degraded?: boolean;
};

export type RootCommentsSort = "default" | "latest";

export type RootCommentsQueryOptions = {
  limit?: number;
  offset?: number;
  cursor?: string;
  sort?: RootCommentsSort;
};

export function buildRootCommentsQueryPath(contentPk: string, opts?: RootCommentsQueryOptions): string {
  const limit = opts && opts.limit !== undefined ? opts.limit : 20;
  const offset = opts && opts.offset !== undefined ? opts.offset : 0;
  let path = `/api/contents/${encodeURIComponent(contentPk)}/root-comments?limit=${limit}&offset=${offset}`;
  const sort = opts ? opts.sort : undefined;
  if (sort === "latest") {
    path += "&sort=latest";
  }
  const cursor = opts ? opts.cursor : undefined;
  if (typeof cursor === "string" && cursor) {
    path += `&cursor=${encodeURIComponent(cursor)}`;
  }
  return path;
}

export function createRootCommentPagerState(
  initialComments: any[],
  initialHasMore?: boolean,
  initialNextCursor?: string,
  initialDegraded?: boolean
): RootCommentPagerState<any> {
  const items = Array.isArray(initialComments) ? initialComments.slice() : [];
  if (initialDegraded) {
    // 首页本身就是降级页：主库行仍要展示，但一条都不能算「已确认」，
    // 这样恢复后重拉 offset=0 能完整替换掉这些临时降级行并找回外库高赞评论。
    return {
      items,
      committedCount: 0,
      offset: 0,
      cursor: undefined,
      hasMore: initialHasMore !== undefined ? initialHasMore : true,
      windowEnd: items.length,
      degraded: true
    };
  }
  return {
    items,
    committedCount: items.length,
    offset: items.length,
    cursor: initialNextCursor || undefined,
    hasMore: initialHasMore !== undefined ? initialHasMore : items.length >= 20,
    windowEnd: items.length,
    degraded: false
  };
}

export const LATEST_ROOT_COMMENTS_MAX_WINDOW = 1000;

export function isRootCommentsWindowReached(
  state: RootCommentPagerState<any>,
  sort?: RootCommentsSort
): boolean {
  const end = state && typeof state.windowEnd === "number" ? state.windowEnd : (state ? state.offset : 0);
  return sort === "latest" && end >= 1000;
}

export function buildNextRootCommentsRequest(
  state: RootCommentPagerState<any>,
  limit: number,
  sort?: RootCommentsSort
): RootCommentsQueryOptions {
  const offset = state ? state.offset : 0;
  let effectiveLimit = limit;
  if (sort === "latest") {
    // 后端 sort=latest 路由校验 offset + limit <= 1000，接近窗口上限时自动钳制本次 limit
    const remaining = 1000 - offset;
    if (remaining > 0 && remaining < effectiveLimit) {
      effectiveLimit = remaining;
    }
  }
  const req: RootCommentsQueryOptions = { limit: effectiveLimit, offset };
  if (state && state.cursor) {
    req.cursor = state.cursor;
  }
  if (sort === "latest") {
    req.sort = "latest";
  }
  return req;
}

export function applyRootCommentsPage(
  state: RootCommentPagerState<any>,
  res: RootCommentPageResponse<any>,
  limit: number,
  reqOffset?: number
): RootCommentPagerState<any> {
  const stateItems = state && Array.isArray(state.items) ? state.items : [];
  const committedCount = state && typeof state.committedCount === "number" ? state.committedCount : 0;
  const base = stateItems.slice(0, committedCount);
  const newItems = res && Array.isArray(res.data) ? res.data : [];
  const baseOffset = state && typeof state.offset === "number" ? state.offset : 0;
  const effectiveReqOffset = typeof reqOffset === "number" && Number.isFinite(reqOffset) ? reqOffset : baseOffset;

  // newItems 自身按 id 去重（同 id 取最新），并保持首次出现的位置
  const dedupedNew = [];
  const newIndexById = new Map();
  for (const item of newItems) {
    if (!item || item.id === undefined || item.id === null) continue;
    const at = newIndexById.get(item.id);
    if (at !== undefined) {
      dedupedNew[at] = item;
    } else {
      newIndexById.set(item.id, dedupedNew.length);
      dedupedNew.push(item);
    }
  }

  if (res && res.degraded) {
    // 降级页：基线绝不能被陈旧副本覆盖，offset / cursor 一律不推进，
    // 恢复后重试才能完整取回此前漏掉的外库高赞评论。
    const seen = new Set();
    for (const item of base) {
      if (item && item.id !== undefined && item.id !== null) seen.add(item.id);
    }
    const provisional = [];
    for (const item of dedupedNew) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      provisional.push(item);
    }
    return {
      items: base.concat(provisional),
      committedCount,
      offset: baseOffset,
      cursor: state ? state.cursor : undefined,
      hasMore: typeof res.hasMore === "boolean" ? res.hasMore : true,
      windowEnd: Math.max(baseOffset, effectiveReqOffset + newItems.length),
      degraded: true
    };
  }

  // 正常页 / 外库恢复页：丢弃此前降级页拼在 committedCount 之后的临时尾巴，
  // 用恢复回来的权威行就地替换同 id 旧行（否则恢复页的更优副本会被去重逻辑丢掉）。
  const merged = base.slice();
  const indexById = new Map();
  for (let i = 0; i < merged.length; i++) {
    const item = merged[i];
    if (item && item.id !== undefined && item.id !== null) indexById.set(item.id, i);
  }
  for (const item of dedupedNew) {
    const existing = indexById.get(item.id);
    if (existing !== undefined) {
      merged[existing] = item;
    } else {
      indexById.set(item.id, merged.length);
      merged.push(item);
    }
  }
  const nextOffset = baseOffset + newItems.length;
  return {
    items: merged,
    committedCount: merged.length,
    offset: nextOffset,
    cursor: typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined,
    hasMore: typeof res.hasMore === "boolean" ? res.hasMore : newItems.length >= limit,
    windowEnd: nextOffset,
    degraded: false
  };
}
