export const STORE_TTL_MS = 3 * 60 * 1000;

export function isStoreFresh(fetchedAt: number): boolean {
  return fetchedAt > 0 && Date.now() - fetchedAt < STORE_TTL_MS;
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

export const collectionsStore: Record<string, { data: any; scrollPosition: number; visibleCount: number; sortBy?: "time" | "vote" }> = {};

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
  detailCache: {} as Record<string, { data: any; scrollPosition: number }>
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
  userDetailCache: {} as Record<string, { data: any; page: number; total: number; hasMore: boolean; scrollPosition: number }>
};

export const recommendStore = {
  channel: "mix" as "mix" | "risk" | "authors" | "classic",
  seed: Date.now(),
  items: [] as any[],
  stats: null as any,
  scrollPosition: 0,
  fetchedAt: 0,
  aiCache: {} as Record<string, any>,
  similarCache: {} as Record<string, any[]>
};
