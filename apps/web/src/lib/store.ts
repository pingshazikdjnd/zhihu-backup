export const STORE_TTL_MS = 3 * 60 * 1000;
export const MAX_STORE_CACHE_ENTRIES = 50;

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
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  const excess = keys.length - maxEntries;
  for (let i = 0; i < excess; i++) {
    delete record[keys[i]];
  }
  return record;
}

export function createBoundedCache<T>(maxEntries = MAX_STORE_CACHE_ENTRIES): Record<string, T> {
  return new Proxy({} as Record<string, T>, {
    set(target, prop, value) {
      if (typeof prop === "string" && !Object.prototype.hasOwnProperty.call(target, prop)) {
        const keys = Object.keys(target);
        while (keys.length >= maxEntries) {
          const oldest = keys.shift()!;
          delete target[oldest];
        }
      }
      (target as any)[prop] = value;
      return true;
    }
  });
}

function clearRecord(record: Record<string, any>): void {
  for (const k of Object.keys(record)) {
    delete record[k];
  }
}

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

export const collectionsStore: Record<string, { data: any; scrollPosition: number; visibleCount: number; sortBy?: "time" | "vote" }> = createBoundedCache();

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
  q: "",
  scrollPosition: 0,
  fetchedAt: 0,
  detailCache: createBoundedCache<{ data: any; scrollPosition: number }>()
};

export const followingStore = {
  activeTab: "users" as "users" | "feed" | "risk",
  users: [] as any[],
  summary: null as any,
  userQ: "",
  userModeFilter: "" as "" | "full" | "backed",
  feed: [] as any[],
  feedPage: 1,
  feedTotal: 0,
  riskFeed: [] as any[],
  riskFeedPage: 1,
  riskFeedTotal: 0,
  scrollPosition: 0,
  fetchedAt: 0,
  usersFetchedAt: 0,
  feedFetchedAt: 0,
  riskFeedFetchedAt: 0,
  userDetailCache: createBoundedCache<{ data: any; page: number; total: number; hasMore: boolean; scrollPosition: number }>()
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
    _recommendAiCache = createBoundedCache<any>();
    if (val && typeof val === "object") {
      Object.assign(_recommendAiCache, trimRecordFifo({ ...val }));
    }
  },
  get similarCache(): Record<string, any[]> {
    return _recommendSimilarCache;
  },
  set similarCache(val: Record<string, any[]>) {
    _recommendSimilarCache = createBoundedCache<any[]>();
    if (val && typeof val === "object") {
      Object.assign(_recommendSimilarCache, trimRecordFifo({ ...val }));
    }
  }
};

export function clearAllStores(): void {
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
  questionsStore.q = "";
  questionsStore.scrollPosition = 0;
  questionsStore.fetchedAt = 0;
  clearRecord(questionsStore.detailCache);

  followingStore.users = [];
  followingStore.summary = null;
  followingStore.userQ = "";
  followingStore.userModeFilter = "";
  followingStore.feed = [];
  followingStore.feedPage = 1;
  followingStore.feedTotal = 0;
  followingStore.riskFeed = [];
  followingStore.riskFeedPage = 1;
  followingStore.riskFeedTotal = 0;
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
