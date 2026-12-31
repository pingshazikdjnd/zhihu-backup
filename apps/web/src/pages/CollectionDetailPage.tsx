import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { api, markApiDataMutated } from "../lib/api.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { DetailSkeleton } from "../components/Skeleton.js";
import VirtualList from "../components/VirtualList.js";
import { formatDateTimeZh, formatSourceType, isDuplicateExcerpt, stripHtmlToText } from "../lib/format.js";
import { useSafeBack } from "../lib/navigation.js";
import { collectionsStore, getStoreGeneration, invalidateCollectionMutationStores, isStoreFresh } from "../lib/store.js";

function resolveCollectionItemSource(item: CollectionItem): { sourceType: string; sourceId: string } | null {
  let sourceType = (item.source_type || "").trim();
  let sourceId = (item.source_id || "").trim();
  if ((!sourceType || !sourceId) && item.content_pk) {
    const sep = item.content_pk.indexOf(":");
    if (sep > 0) {
      sourceType = sourceType || item.content_pk.slice(0, sep).trim();
      sourceId = sourceId || item.content_pk.slice(sep + 1).trim();
    }
  }
  return sourceType && sourceId ? { sourceType, sourceId } : null;
}

const getCollectionDetailItemKey = (item: CollectionItem) => String(item.id);

const fmtTime = (iso: string) => formatDateTimeZh(iso) || iso;

const fmtNum = (n: any) => {
  const num = Number(n) || 0;
  if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
  return String(num);
};

type CollectionItem = {
  id: number;
  content_pk: string;
  is_removed?: number;
  voteup_count?: number | null;
  last_seen_at?: string | null;
  first_seen_at?: string | null;
  author_name?: string | null;
  author_avatar?: string | null;
  title?: string | null;
  excerpt?: string | null;
  comment_count?: number | null;
  favorite_count?: number | null;
  visit_count?: number | null;
  source_type?: string | null;
  source_id?: string | null;
};

type CollectionDetailResponse = {
  collection: any;
  items: CollectionItem[];
  snapshots: any[];
  total?: number;
  activeCount?: number;
  removedCount?: number;
  page?: number;
  limit?: number;
  hasMore?: boolean;
};

const PAGE_LIMIT = 1000;

export default function CollectionDetailPage() {
  const { id = "" } = useParams();
  // 用 key 让 id 变化时整页状态重建：A 收藏夹的 detail 不会短暂出现在 B 的 URL 下，
  // 也不会因内部 detail 非空而跳过 B 的请求。
  return <CollectionDetail key={id} id={id} />;
}

function CollectionDetail({ id }: { id: string }) {
  const handleBack = useSafeBack("/collections");
  const cached = collectionsStore[id] || { data: null, scrollPosition: 0, visibleCount: 50 };

  const [detail, setDetail] = useState<CollectionDetailResponse | null>(cached.data);
  const [loadError, setLoadError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pendingSort, setPendingSort] = useState<"time" | "vote" | null>(null);
  const [sortError, setSortError] = useState<{ sort: "time" | "vote"; message: string } | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [visibleCount, setVisibleCount] = useState(cached.visibleCount);
  const [sortBy, setSortBy] = useState<"time" | "vote">(cached.sortBy ?? "time");
  const [removingItemId, setRemovingItemId] = useState<number | null>(null);
  const [removeErr, setRemoveErr] = useState<{ itemId: number; text: string; needAuth: boolean } | null>(null);

  const aliveRef = useRef(true);
  const reqSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const refreshingRef = useRef(false);
  const detailVersionRef = useRef(0);
  const restoredScrollRef = useRef(false);
  const pendingSortRef = useRef<"time" | "vote" | null>(null);
  pendingSortRef.current = pendingSort;
  const visibleCountRef = useRef(visibleCount);
  visibleCountRef.current = visibleCount;
  const sortByRef = useRef<"time" | "vote">(sortBy);
  sortByRef.current = sortBy;
  const detailRef = useRef<CollectionDetailResponse | null>(detail);
  detailRef.current = detail;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      reqSeqRef.current++;
      loadingMoreRef.current = false;
      refreshingRef.current = false;
      setRefreshing(false);
    };
  }, []);

  const timeValue = (item: CollectionItem): number => {
    const raw = item.last_seen_at || item.first_seen_at || "";
    const t = new Date(raw).getTime();
    return Number.isNaN(t) ? 0 : t;
  };

  // 详情接口按 is_removed ASC, [voteup_count DESC,] last_seen_at DESC, id DESC 返回；
  // 已加载子集维持同等稳定排序，已移除条目始终沉底
  const rawItems: CollectionItem[] = useMemo(
    () => (Array.isArray(detail?.items) ? detail.items : []),
    [detail?.items]
  );

  const sortedItems = useMemo(() => [...rawItems].sort((a: CollectionItem, b: CollectionItem) => {
    const removedDiff = (a.is_removed ? 1 : 0) - (b.is_removed ? 1 : 0);
    if (removedDiff !== 0) return removedDiff;
    if (sortBy === "vote") {
      const voteDiff = (Number(b.voteup_count) || 0) - (Number(a.voteup_count) || 0);
      if (voteDiff !== 0) return voteDiff;
    }
    const timeDiff = timeValue(b) - timeValue(a);
    if (timeDiff !== 0) return timeDiff;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  }), [rawItems, sortBy]);

  const handleRemoveItem = async (item: CollectionItem) => {
    if (!id || removingItemId !== null) return;
    const resolved = resolveCollectionItemSource(item);
    if (!resolved) return;
    const confirmed = window.confirm(
      `确定将「${item.title || item.content_pk}」移出该收藏夹？仅修改本地收藏记录，正文备份不会被删除；若知乎原收藏夹中仍保留该条目，下次同步收藏夹时会自动恢复。`
    );
    if (!confirmed) return;

    const gen = getStoreGeneration();
    setRemovingItemId(item.id);
    setRemoveErr(null);
    try {
      await api<{ ok?: boolean; removed?: boolean }>(
        `/api/collections/${encodeURIComponent(id)}/items/remove`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(resolved)
        }
      );
      if (gen !== getStoreGeneration()) return;
      invalidateCollectionMutationStores();
      markApiDataMutated();
      // 组件已卸载时只失效缓存，绝不用旧实例的 detailRef 写回共享缓存
      if (!aliveRef.current) {
        delete collectionsStore[id];
        return;
      }
      const prev = detailRef.current;
      if (prev) {
        const wasActive = prev.items.some(it => it.id === item.id && !it.is_removed);
        const nextItems = prev.items.map(it => (it.id === item.id ? { ...it, is_removed: 1 } : it));
        const nextActive = typeof prev.activeCount === "number"
          ? Math.max(0, prev.activeCount - (wasActive ? 1 : 0))
          : undefined;
        const nextRemoved = typeof prev.removedCount === "number"
          ? prev.removedCount + (wasActive ? 1 : 0)
          : undefined;
        const nextDetail: CollectionDetailResponse = {
          ...prev,
          items: nextItems,
          ...(nextActive !== undefined ? { activeCount: nextActive } : {}),
          ...(nextRemoved !== undefined ? { removedCount: nextRemoved } : {})
        };
        const needsPagedReload = Boolean(prev.hasMore || Number(prev.page ?? 1) > 1);
        if (needsPagedReload) {
          delete collectionsStore[id];
        } else if (collectionsStore[id]) {
          collectionsStore[id] = { ...collectionsStore[id], data: nextDetail };
        }
        reqSeqRef.current++;
        detailVersionRef.current++;
        refreshingRef.current = false;
        loadingMoreRef.current = false;
        pendingSortRef.current = null;
        setRefreshing(false);
        setLoadingMore(false);
        setPendingSort(null);
        setSortError(null);
        if (needsPagedReload) {
          setRetryKey(k => k + 1);
        } else {
          setDetail(nextDetail);
        }
      } else {
        delete collectionsStore[id];
      }
    } catch (err: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      const raw = String(err?.message || "");
      const needAuth = /^401\b/.test(raw.trim()) || /"needToken"\s*:\s*true|密码错误|未填写/i.test(raw);
      let text = needAuth
        ? "移出收藏失败，请先在设置页填写操作密码"
        : raw
          ? raw.slice(0, 180)
          : "移出收藏失败";
      const jsonStart = raw.indexOf("{");
      if (jsonStart >= 0) {
        try {
          const parsed = JSON.parse(raw.slice(jsonStart));
          if (parsed?.error) text = String(parsed.error);
        } catch { /* ignore */ }
      }
      setRemoveErr({ itemId: item.id, text, needAuth });
    } finally {
      if (aliveRef.current) setRemovingItemId(null);
    }
  };

  const hasMorePages = Boolean(detail?.hasMore);
  const activeCount = typeof detail?.activeCount === "number"
    ? detail.activeCount
    : rawItems.filter((i: CollectionItem) => !i.is_removed).length;
  const removedCount = typeof detail?.removedCount === "number"
    ? detail.removedCount
    : rawItems.filter((i: CollectionItem) => i.is_removed).length;

  const loadMore = useCallback(() => {
    const current = detailRef.current;
    if (!id || !current || !current.hasMore || loadingMoreRef.current || pendingSortRef.current || refreshingRef.current) return;
    const nextPage = (Number(current.page) || 1) + 1;
    const pageLimit = Number(current.limit) || PAGE_LIMIT;
    const activeSort = sortByRef.current;
    const seq = reqSeqRef.current;
    const baseVersion = detailVersionRef.current;
    const gen = getStoreGeneration();

    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError("");

    api<CollectionDetailResponse>(
      `/api/collections/${encodeURIComponent(id)}?page=${nextPage}&limit=${pageLimit}&sort=${activeSort}`
    ).then(data => {
      if (!aliveRef.current || reqSeqRef.current !== seq || detailVersionRef.current !== baseVersion || gen !== getStoreGeneration()) return;
      const latest = detailRef.current || current;
      const prevItems: CollectionItem[] = Array.isArray(latest?.items) ? latest.items : [];
      const seen = new Set(prevItems.map(item => item.id));
      const incoming: CollectionItem[] = Array.isArray(data?.items) ? data.items : [];
      const mergedItems = [...prevItems];
      for (const item of incoming) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          mergedItems.push(item);
        }
      }
      const nextDetail: CollectionDetailResponse = {
        ...latest,
        ...data,
        collection: data?.collection ?? latest.collection,
        snapshots: Array.isArray(data?.snapshots) ? data.snapshots : latest.snapshots,
        items: mergedItems,
        page: data?.page ?? nextPage,
        limit: data?.limit ?? pageLimit,
        hasMore: Boolean(data?.hasMore)
      };
      const nextVisible = Math.min(Math.max(visibleCountRef.current, prevItems.length) + 20, mergedItems.length);
      const existingStore = collectionsStore[id];
      collectionsStore[id] = {
        data: nextDetail,
        scrollPosition: existingStore?.scrollPosition ?? window.scrollY,
        visibleCount: nextVisible,
        sortBy: activeSort,
        fetchedAt: existingStore?.fetchedAt ?? Date.now()
      };
      visibleCountRef.current = nextVisible;
      setDetail(nextDetail);
      setVisibleCount(nextVisible);
    }).catch((e: any) => {
      if (!aliveRef.current || reqSeqRef.current !== seq) return;
      setLoadMoreError(e?.message || "加载更多条目失败");
    }).finally(() => {
      if (reqSeqRef.current === seq) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    });
  }, [id]);

  const handleSortChange = (nextSort: "time" | "vote") => {
    if (nextSort === sortBy) {
      if (pendingSortRef.current !== null) {
        reqSeqRef.current++;
        loadingMoreRef.current = false;
        setLoadingMore(false);
        refreshingRef.current = false;
        setRefreshing(false);
        pendingSortRef.current = null;
        setPendingSort(null);
        setSortError(null);
      }
      return;
    }
    if (nextSort === pendingSortRef.current) return;

    const current = detailRef.current;
    const hasUnloadedPages = Boolean(
      current?.hasMore ||
      (typeof current?.total === "number" && rawItems.length < current.total) ||
      Number(current?.page || 1) > 1
    );

    if (!hasUnloadedPages && !refreshingRef.current) {
      setSortBy(nextSort);
      sortByRef.current = nextSort;
      setVisibleCount(50);
      visibleCountRef.current = 50;
      setLoadMoreError("");
      setSortError(null);
      pendingSortRef.current = null;
      setPendingSort(null);
      if (collectionsStore[id]) {
        collectionsStore[id].visibleCount = 50;
        collectionsStore[id].sortBy = nextSort;
      }
      return;
    }

    if (!id || !current?.collection) return;

    // 存在未加载页时，请求成功前绝不提前修改 sortBy / sortByRef / visibleCount 或缓存，
    // 防止失败或离开页面后残留错配排序状态，且避免 loadMore 按新排序拉取第 2 页丢弃首页
    const seq = ++reqSeqRef.current;
    const gen = getStoreGeneration();
    loadingMoreRef.current = false;
    setLoadingMore(false);
    refreshingRef.current = false;
    setRefreshing(false);
    pendingSortRef.current = nextSort;
    setPendingSort(nextSort);
    setSortError(null);
    api<CollectionDetailResponse>(
      `/api/collections/${encodeURIComponent(id)}?page=1&limit=${PAGE_LIMIT}&sort=${nextSort}`
    ).then(data => {
      if (!aliveRef.current || reqSeqRef.current !== seq || gen !== getStoreGeneration()) return;
      if (!data?.collection) {
        setSortError({ sort: nextSort, message: "切换排序加载失败：收藏夹不可用" });
        return;
      }
      detailVersionRef.current++;
      refreshingRef.current = false;
      setDetail(data);
      setSortBy(nextSort);
      sortByRef.current = nextSort;
      setVisibleCount(50);
      visibleCountRef.current = 50;
      setLoadMoreError("");
      setSortError(null);
      pendingSortRef.current = null;
      setPendingSort(null);
      collectionsStore[id] = { data, scrollPosition: 0, visibleCount: 50, sortBy: nextSort, fetchedAt: Date.now() };
    }).catch((e: any) => {
      if (!aliveRef.current || reqSeqRef.current !== seq) return;
      setSortError({ sort: nextSort, message: e?.message || "切换排序加载失败" });
    }).finally(() => {
      if (reqSeqRef.current === seq) {
        pendingSortRef.current = null;
        setPendingSort(null);
      }
    });
  };

  useEffect(() => {
    if (!id) return;
    const entry = collectionsStore[id];
    setVisibleCount(entry?.visibleCount ?? 50);
    if (entry?.data && isStoreFresh(entry.fetchedAt ?? 0)) {
      refreshingRef.current = false;
      setRefreshing(false);
      setDetail(entry.data);
      setLoadError("");
      setLoadMoreError("");
      setSortError(null);
      pendingSortRef.current = null;
      setPendingSort(null);
      setLoadingMore(false);
      loadingMoreRef.current = false;
      return;
    }
    let alive = true;
    const seq = ++reqSeqRef.current;
    const gen = getStoreGeneration();
    const activeSort = sortByRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    if (!entry?.data) setDetail(null);
    setLoadError("");
    setLoadMoreError("");
    setSortError(null);
    pendingSortRef.current = null;
    setPendingSort(null);
    setLoadingMore(false);
    loadingMoreRef.current = false;
    api<CollectionDetailResponse>(
      `/api/collections/${encodeURIComponent(id)}?page=1&limit=${PAGE_LIMIT}&sort=${activeSort}`
    ).then(data => {
      if (!alive || reqSeqRef.current !== seq || gen !== getStoreGeneration()) return;
      // Worker 对未知 id 返回 { collection: null, ...}：与网络错误区分开
      if (!data?.collection) {
        setLoadError("收藏夹不存在或已被删除");
        return;
      }
      detailVersionRef.current++;
      visibleCountRef.current = 50;
      setDetail(data);
      setLoadError("");
      setVisibleCount(50);
      // 只写闭包里的这个 id，旧请求回包不能写进当前 URL 对应的收藏夹
      collectionsStore[id] = { data, scrollPosition: 0, visibleCount: 50, sortBy: activeSort, fetchedAt: Date.now() };
    }).catch((e: any) => {
      if (!alive) return;
      if (reqSeqRef.current !== seq) return;
      setLoadError(e?.message || "收藏夹加载失败");
    }).finally(() => {
      if (reqSeqRef.current === seq) {
        refreshingRef.current = false;
        if (alive) setRefreshing(false);
      }
    });
    return () => { alive = false; reqSeqRef.current++; refreshingRef.current = false; setRefreshing(false); };
  }, [id, retryKey]);

  useEffect(() => {
    const savedY = cached.scrollPosition;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    if (!restoredScrollRef.current && savedY > 0 && detail) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        // 标记必须放在回调内：StrictMode 首轮 cleanup 会取消这个定时器，
        // 若在外层置 true，第二轮 setup 就再也不会恢复缓存的滚动位置。
        restoredScrollRef.current = true;
        window.scrollTo(0, savedY);
      }, 0);
    }
    const handleScroll = () => {
      if (collectionsStore[id]) {
        collectionsStore[id].scrollPosition = window.scrollY;
      }
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 800) {
        const loadedCount = detailRef.current?.items?.length || 0;
        const next = Math.min(visibleCountRef.current + 20, loadedCount);
        visibleCountRef.current = next;
        setVisibleCount(next);
        if (collectionsStore[id]) collectionsStore[id].visibleCount = next;
        if (next >= loadedCount && detailRef.current?.hasMore && !loadingMoreRef.current && !refreshingRef.current && !loadMoreError) {
          loadMore();
        }
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      window.removeEventListener('scroll', handleScroll);
    };
  }, [id, rawItems.length, hasMorePages, loadMore, loadMoreError]);

  if (!detail?.collection) {
    if (loadError) {
      return (
        <div className="loading-state">
          <p style={{ marginBottom: 12 }}>{loadError}</p>
          <ReadAuthNotice error={loadError} />
          <button
            type="button"
            className="btn-primary"
            onClick={() => { setLoadError(""); setRetryKey(k => k + 1); }}
          >
            重试
          </button>
        </div>
      );
    }
    return <DetailSkeleton />;
  }

  return (
    <>
      <button type="button" className="back-fab" onClick={handleBack}>
        ← <span>返回</span>
      </button>

      {loadError && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 10 }}>
          <span>{loadError}</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => { setLoadError(""); setRetryKey(k => k + 1); }}
          >
            重试
          </button>
          <ReadAuthNotice error={loadError} />
        </div>
      )}

      <div className="card" style={{ marginBottom: 10 }}>
        <h1 className="question-title" style={{ marginBottom: 4 }}>{detail.collection.title}</h1>
        <p style={{ color: "var(--zhihu-meta)", fontSize: 14, margin: 0 }}>
          共 {activeCount} 个条目在收藏夹中
          {removedCount > 0 && ` · ${removedCount} 条已被移除`}
        </p>
        <div className="detail-sort-bar">
          <span className="detail-sort-label">排序</span>
          <button
            className={`sort-chip ${sortBy === "time" ? "active" : ""}`}
            onClick={() => handleSortChange("time")}
            aria-pressed={sortBy === "time"}
            disabled={pendingSort === "time"}
          >
            {pendingSort === "time" ? "最新（切换中...）" : "最新"}
          </button>
          <button
            className={`sort-chip ${sortBy === "vote" ? "active" : ""}`}
            onClick={() => handleSortChange("vote")}
            aria-pressed={sortBy === "vote"}
            disabled={pendingSort === "vote"}
          >
            {pendingSort === "vote" ? "赞数最多（切换中...）" : "赞数最多"}
          </button>
        </div>
        {sortError && (
          <div style={{ marginTop: 8, color: "var(--zhihu-red)", fontSize: 13, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span>{sortError.message}</span>
            <ReadAuthNotice error={sortError.message} />
            <button
              type="button"
              className="btn-primary"
              onClick={() => handleSortChange(sortError.sort)}
              style={{ fontSize: 12, padding: "4px 12px" }}
            >
              重试切换排序
            </button>
          </div>
        )}
      </div>

      <VirtualList
        items={sortedItems.slice(0, visibleCount)}
        getKey={getCollectionDetailItemKey}
        estimateHeight={162}
        className="cards"
        renderItem={(item: CollectionItem) => {
          const titleText = item.title || item.content_pk || "（内容编号缺失）";
          const excerptText = item.excerpt && !isDuplicateExcerpt(titleText, item.excerpt)
            ? stripHtmlToText(item.excerpt, 150)
            : "";
          const statusTag = item.is_removed ? (
            <span className="detail-tag red">已移除</span>
          ) : (
            <span className="detail-tag" style={{ background: "var(--zhihu-green-bg)", color: "var(--zhihu-green)" }}>仍在收藏夹</span>
          );
          const canRemove = !item.is_removed && Boolean(resolveCollectionItemSource(item));
          const itemRemoveErr = removeErr?.itemId === item.id ? removeErr : null;
          const cardMain = (
            <>
              <div className="card-author">
                {item.author_name && item.author_avatar && (
                  <img src={item.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />
                )}
                {item.author_name && <span className="author-name">{item.author_name}</span>}
                {statusTag}
              </div>
              <h3>{titleText}</h3>
              {excerptText && <p className="card-excerpt">{excerptText}</p>}
            </>
          );
          return (
            <article className="card">
              {item.content_pk ? (
                <Link className="card-main-link" to={`/contents/${encodeURIComponent(item.content_pk)}`}>
                  {cardMain}
                </Link>
              ) : (
                cardMain
              )}
              <div className="card-footer" style={{ gap: 16 }}>
                <span className="card-vote-pill">▲ {fmtNum(item.voteup_count)}</span>
                <span className="stat">评论 <span className="stat-num">{fmtNum(item.comment_count)}</span></span>
                {Number(item.favorite_count) > 0 && <span className="stat">收藏 <span className="stat-num">{fmtNum(item.favorite_count)}</span></span>}
                {Number(item.visit_count) > 0 && <span className="stat">浏览 <span className="stat-num">{fmtNum(item.visit_count)}</span></span>}
                {item.source_type && <span className="quiet-pill">{formatSourceType(item.source_type)}</span>}
                {canRemove && (
                  <button
                    type="button"
                    className="btn-ghost btn-compact is-danger"
                    disabled={removingItemId !== null}
                    onClick={() => handleRemoveItem(item)}
                    style={{ marginLeft: "auto" }}
                  >
                    {removingItemId === item.id ? "移出中…" : "移出收藏"}
                  </button>
                )}
              </div>
              {itemRemoveErr && (
                <div style={{ marginTop: 8, color: "var(--zhihu-red)", fontSize: 12, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }} role="alert">
                  <span>{itemRemoveErr.text}</span>
                  {itemRemoveErr.needAuth && (
                    <Link to="/settings" style={{ color: "var(--zhihu-blue)", fontWeight: 600 }}>
                      前往设置页填写操作密码 →
                    </Link>
                  )}
                </div>
              )}
            </article>
          );
        }}
      />
      {visibleCount < rawItems.length && (
        <div className="loading-state">向下滑动加载更多...</div>
      )}
      {visibleCount >= rawItems.length && hasMorePages && (
        <div className="loading-state">
          {loadingMore ? (
            "正在加载更多条目..."
          ) : refreshing ? (
            "正在刷新列表..."
          ) : pendingSort ? (
            "正在切换排序..."
          ) : loadMoreError ? (
            <>
              <p style={{ marginBottom: 8 }}>{loadMoreError}</p>
              <ReadAuthNotice error={loadMoreError} />
              <button
                type="button"
                className="btn-primary"
                onClick={loadMore}
              >
                重试加载更多
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn-primary"
              onClick={loadMore}
            >
              加载更多（已加载 {rawItems.length} / {detail.total ?? rawItems.length}）
            </button>
          )}
        </div>
      )}

      {detail.snapshots && detail.snapshots.length > 0 && (
        <div className="card" style={{ marginTop: 10 }}>
          <h2 style={{ fontSize: 18, margin: "0 0 12px" }}>快照</h2>
          <ul className="version-list">
            {detail.snapshots.map((s: any) => (
              <li key={s.id}>
                {fmtTime(s.snapshot_at)} · 共 {s.item_count} 项 · <span style={{ color: "var(--zhihu-green)" }}>+{s.added_count}</span> / <span style={{ color: "var(--zhihu-red)" }}>-{s.removed_count}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
