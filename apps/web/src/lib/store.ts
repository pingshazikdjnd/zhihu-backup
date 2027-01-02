export const STORE_TTL_MS = 3 * 60 * 1000;
export const MAX_STORE_CACHE_ENTRIES = 50;

// 每次 clearAllStores() 自增：在途页面请求写回共享 store 前必须核对代次，
// 否则用户清除口令后，旧响应会立刻把数据重新灌回 store。
let storeGeneration = 0;

// 每次收藏变更（如移出条目）自增：供收藏列表/仪表盘/问题页识别在途旧响应并重拉，
// 避免递增全局 storeGeneration 打断当前详情页的后续状态流转。
let collectionMutationGeneration = 0;

export function getStoreGeneration(): number {
  return storeGeneration;
}

export function getCollectionMutationGeneration(): number {
  return collectionMutationGeneration;
}

export function isStoreFresh(fetchedAt: number): boolean {
  return fetchedAt > 0 && Date.now() - fetchedAt < STORE_TTL_MS;
}

export function appendUniqueByKey<T>(
  prev: T[],
  incoming: T[],
  getKey: (item: T) => string | number | null | undefined
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of [...prev, ...incoming]) {
    const rawKey = getKey(item);
    if (rawKey === undefined || rawKey === null || rawKey === "") {
      out.push(item);
      continue;
    }
    const key = String(rawKey);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function trimRecordFifo<T>(
  record: Record<string, T>,
  maxEntries = MAX_STORE_CACHE_ENTRIES
): Record<string, T> {
  const limit = Number.isFinite(maxEntries) ? Math.floor(maxEntries) : MAX_STORE_CACHE_ENTRIES;
  const keys = Object.keys(record);
  if (limit <= 0) {
    // 容量非正：一律清空，绝不进入「删到 <= limit」的循环
    for (const k of keys) {
      delete record[k];
    }
    return record;
  }
  if (keys.length <= limit) return record;
  const excess = keys.length - limit;
  for (let i = 0; i < excess; i++) {
    delete record[keys[i]];
  }
  return record;
}

export function createBoundedCache<T>(maxEntries = MAX_STORE_CACHE_ENTRIES): Record<string, T> {
  const limit = Number.isFinite(maxEntries) ? Math.floor(maxEntries) : MAX_STORE_CACHE_ENTRIES;
  const target = Object.create(null) as Record<string, T>;
  // Object.keys 对纯数字键（知乎 question/collection ID）按数值序排列，不是插入序：
  // 必须用 Set 单独维护真实插入顺序，FIFO 淘汰才不会误删最近的滚动/详情缓存。
  const order = new Set<string>();
  return new Proxy(target, {
    set(t, prop, value) {
      if (typeof prop !== "string") {
        (t as any)[prop] = value;
        return true;
      }
      if (limit <= 0) {
        // 容量非正：直接返回不写入（进入淘汰循环会死循环）
        return true;
      }
      if (!Object.prototype.hasOwnProperty.call(t, prop)) {
        while (order.size >= limit) {
          const oldest = order.values().next().value as string;
          order.delete(oldest);
          delete t[oldest];
        }
        order.add(prop);
      }
      (t as any)[prop] = value;
      return true;
    },
    deleteProperty(t, prop) {
      if (typeof prop === "string") {
        order.delete(prop);
      }
      delete (t as any)[prop];
      return true;
    }
  });
}

function clearRecord(record: Record<string, any>): void {
  for (const k of Object.keys(record)) {
    delete record[k];
  }
}

export const dashboardStore = {
  stats: null as any,
  changes: [] as any[],
  recent: [] as any[],
  fetchedAt: 0
};

export const contentsStore = {
  answersData: [] as any[],
  upvotesData: [] as any[],
  answersPage: 1,
  upvotesPage: 1,
  answersTotal: null as number | null,
  hasMoreAnswers: true,
  hasMoreUpvotes: true,
  activeTab: "answers" as "answers" | "upvotes",
  sortBy: "time" as "time" | "vote",
  scrollPosition: 0,
  fetchedAt: 0,
  answersFetchedAt: 0,
  upvotesFetchedAt: 0
};

export const collectionsStore: Record<string, { data: any; scrollPosition: number; visibleCount: number; sortBy?: "time" | "vote"; fetchedAt?: number }> = createBoundedCache();

export const allCollectionsStore = {
  activeTab: "collections" as "collections" | "items",
  collections: [] as any[],
  collectionsLoaded: false,
  items: [] as any[],
  itemsLoaded: false,
  itemsPage: 1,
  hasMoreItems: true,
  sortBy: "time" as "time" | "vote",
  scrollPosition: 0,
  fetchedAt: 0,
  collectionsFetchedAt: 0,
  itemsFetchedAt: 0
};

export const questionsStore = {
  list: [] as any[],
  page: 1,
  total: null as number | null,
  // 分页是否耗尽：必须按响应原始条数/total 判定，不能看去重后的列表长度
  hasMore: true,
  q: "",
  scrollPosition: 0,
  fetchedAt: 0,
  detailCache: createBoundedCache<{ data: any; scrollPosition: number; fetchedAt?: number }>()
};

export const followingStore = {
  activeTab: "users" as "users" | "feed" | "risk",
  users: [] as any[],
  summary: null as any,
  userQ: "",
  userModeFilter: "" as "" | "full" | "backed",
  usersLoadedKey: "",
  feed: [] as any[],
  feedPage: 1,
  feedTotal: 0,
  feedHasMore: false,
  riskFeed: [] as any[],
  riskFeedPage: 1,
  riskFeedTotal: 0,
  riskFeedHasMore: false,
  scrollPosition: 0,
  fetchedAt: 0,
  usersFetchedAt: 0,
  feedFetchedAt: 0,
  riskFeedFetchedAt: 0,
  userDetailCache: createBoundedCache<{ data: any; page: number; total: number; hasMore: boolean; scrollPosition: number; fetchedAt?: number }>()
};

let _recommendAiCache = createBoundedCache<any>();
let _recommendSimilarCache = createBoundedCache<any[]>();

export const recommendStore = {
  channel: "mix" as "mix" | "risk" | "authors" | "classic",
  seed: Date.now(),
  items: [] as any[],
  stats: null as any,
  scrollPosition: 0,
  fetchedAt: 0,
  get aiCache(): Record<string, any> {
    return _recommendAiCache;
  },
  set aiCache(val: Record<string, any>) {
    // 自赋值（recommendStore.aiCache = recommendStore.aiCache）必须原样保留：
    // 否则会先清空同一个 Proxy 再读它，把缓存整体抹掉
    if (val === _recommendAiCache) return;
    // 就地清空 + 逐键写入既有 Proxy：保持同一引用（已持有旧引用的组件/闭包仍可见），
    // 并走 Proxy 内置 Set 的 FIFO 淘汰，不再用基于 Object.keys() 的 trimRecordFifo
    // （纯数字键会按数值序重排，误删最近写入的条目）
    clearRecord(_recommendAiCache);
    if (val && typeof val === "object") {
      for (const [key, value] of Object.entries(val)) {
        _recommendAiCache[key] = value;
      }
    }
  },
  get similarCache(): Record<string, any[]> {
    return _recommendSimilarCache;
  },
  set similarCache(val: Record<string, any[]>) {
    if (val === _recommendSimilarCache) return;
    clearRecord(_recommendSimilarCache);
    if (val && typeof val === "object") {
      for (const [key, value] of Object.entries(val)) {
        _recommendSimilarCache[key] = value;
      }
    }
  }
};

export function invalidateCollectionMutationStores(): void {
  collectionMutationGeneration += 1;
  allCollectionsStore.itemsFetchedAt = 0;
  allCollectionsStore.collectionsFetchedAt = 0;
  allCollectionsStore.fetchedAt = 0;
  dashboardStore.fetchedAt = 0;
  questionsStore.fetchedAt = 0;
  clearRecord(questionsStore.detailCache);
}

export function clearAllStores(): void {
  // 代次自增：让所有在途请求的写回失效
  storeGeneration += 1;
  collectionMutationGeneration += 1;

  dashboardStore.stats = null;
  dashboardStore.changes = [];
  dashboardStore.recent = [];
  dashboardStore.fetchedAt = 0;

  contentsStore.answersData = [];
  contentsStore.upvotesData = [];
  contentsStore.answersPage = 1;
  contentsStore.upvotesPage = 1;
  contentsStore.answersTotal = null;
  contentsStore.hasMoreAnswers = true;
  contentsStore.hasMoreUpvotes = true;
  contentsStore.scrollPosition = 0;
  contentsStore.fetchedAt = 0;
  contentsStore.answersFetchedAt = 0;
  contentsStore.upvotesFetchedAt = 0;

  clearRecord(collectionsStore);

  allCollectionsStore.collections = [];
  allCollectionsStore.collectionsLoaded = false;
  allCollectionsStore.items = [];
  allCollectionsStore.itemsLoaded = false;
  allCollectionsStore.itemsPage = 1;
  allCollectionsStore.hasMoreItems = true;
  allCollectionsStore.scrollPosition = 0;
  allCollectionsStore.fetchedAt = 0;
  allCollectionsStore.collectionsFetchedAt = 0;
  allCollectionsStore.itemsFetchedAt = 0;

  questionsStore.list = [];
  questionsStore.page = 1;
  questionsStore.total = null;
  questionsStore.hasMore = true;
  questionsStore.q = "";
  questionsStore.scrollPosition = 0;
  questionsStore.fetchedAt = 0;
  clearRecord(questionsStore.detailCache);

  followingStore.users = [];
  followingStore.summary = null;
  followingStore.userQ = "";
  followingStore.userModeFilter = "";
  followingStore.usersLoadedKey = "";
  followingStore.feed = [];
  followingStore.feedPage = 1;
  followingStore.feedTotal = 0;
  followingStore.feedHasMore = false;
  followingStore.riskFeed = [];
  followingStore.riskFeedPage = 1;
  followingStore.riskFeedTotal = 0;
  followingStore.riskFeedHasMore = false;
  followingStore.scrollPosition = 0;
  followingStore.fetchedAt = 0;
  followingStore.usersFetchedAt = 0;
  followingStore.feedFetchedAt = 0;
  followingStore.riskFeedFetchedAt = 0;
  clearRecord(followingStore.userDetailCache);

  recommendStore.seed = Date.now();
  recommendStore.items = [];
  recommendStore.stats = null;
  recommendStore.scrollPosition = 0;
  recommendStore.fetchedAt = 0;
  clearRecord(_recommendAiCache);
  clearRecord(_recommendSimilarCache);
}
