import { useEffect, useState, useRef, useCallback } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api.js";
import { formatDateZh, formatSourceType, isDuplicateExcerpt, stripHtmlToText } from "../lib/format.js";
import { allCollectionsStore, appendUniqueByKey, getCollectionMutationGeneration, getStoreGeneration, isStoreFresh } from "../lib/store.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { FeedCardSkeleton } from "../components/Skeleton.js";
import VirtualList from "../components/VirtualList.js";

const getCollectionFeedItemKey = (item: any, index: number) => `${item.id}-${index}`;

export default function CollectionsPage() {
  const [activeTab, setActiveTab] = useState<"collections" | "items">(allCollectionsStore.activeTab);
  
  const [collections, setCollections] = useState<any[]>(allCollectionsStore.collections);
  const [collectionsLoading, setCollectionsLoading] = useState(!allCollectionsStore.collectionsLoaded && allCollectionsStore.collections.length === 0);
  const [items, setItems] = useState<any[]>(allCollectionsStore.items);
  const [itemsLoaded, setItemsLoaded] = useState(allCollectionsStore.itemsLoaded);
  const [itemsPage, setItemsPage] = useState(allCollectionsStore.itemsPage);
  const [hasMoreItems, setHasMoreItems] = useState(allCollectionsStore.hasMoreItems);
  const [sortBy, setSortBy] = useState<"time" | "vote">(allCollectionsStore.sortBy);
  const [isLoading, setIsLoading] = useState(
    allCollectionsStore.activeTab === "items" && !allCollectionsStore.itemsLoaded && allCollectionsStore.items.length === 0
  );
  const [error, setError] = useState("");
  const observer = useRef<IntersectionObserver | null>(null);
  // 切换排序/Tab 会让在途的旧请求过期，回包后不得再写入列表
  const collectionsSeqRef = useRef(0);
  const itemsSeqRef = useRef(0);
  const inFlightRef = useRef<string | null>(null);
  const failedItemsPageRef = useRef<number>(1);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      collectionsSeqRef.current++;
      itemsSeqRef.current++;
      inFlightRef.current = null;
      if (observer.current) {
        observer.current.disconnect();
        observer.current = null;
      }
    };
  }, []);

  // Scroll restoration（先快照再挂监听，避免路由切顶事件把缓存滚动位归零）
  useEffect(() => {
    const savedY = allCollectionsStore.scrollPosition;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    if (savedY > 0) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        window.scrollTo(0, savedY);
      }, 0);
    }
    const handleScroll = () => {
      allCollectionsStore.scrollPosition = window.scrollY;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      window.removeEventListener("scroll", handleScroll);
    };
  }, []);

  useEffect(() => {
    allCollectionsStore.activeTab = activeTab;
  }, [activeTab]);

  useEffect(() => {
    allCollectionsStore.sortBy = sortBy;
  }, [sortBy]);

  const loadCollections = (retriesLeft = 2) => {
    const seq = ++collectionsSeqRef.current;
    const gen = getStoreGeneration();
    const mutGen = getCollectionMutationGeneration();
    setCollectionsLoading(true);
    setError("");
    api<{ data: any[] }>("/api/collections")
      .then(res => {
        if (!aliveRef.current || seq !== collectionsSeqRef.current || gen !== getStoreGeneration()) return;
        if (mutGen !== getCollectionMutationGeneration()) {
          if (retriesLeft > 0) loadCollections(retriesLeft - 1);
          else setError("收藏记录刚发生变化，请点击重试重新加载");
          return;
        }
        const rows = Array.isArray(res?.data) ? res.data : [];
        setCollections(rows);
        allCollectionsStore.collections = rows;
        allCollectionsStore.collectionsLoaded = true;
        allCollectionsStore.collectionsFetchedAt = Date.now();
        allCollectionsStore.fetchedAt = allCollectionsStore.collectionsFetchedAt;
      })
      .catch(e => {
        if (!aliveRef.current || seq !== collectionsSeqRef.current) return;
        setError(e?.message || "收藏夹列表加载失败");
      })
      .finally(() => {
        if (aliveRef.current && seq === collectionsSeqRef.current) setCollectionsLoading(false);
      });
  };

  useEffect(() => {
    if (collections.length === 0 || !isStoreFresh(allCollectionsStore.collectionsFetchedAt)) {
      loadCollections();
    }
  }, []);

  const fetchItems = async (page: number, sort: "time" | "vote" = sortBy, retriesLeft = 2) => {
    const reqKey = `items:${page}:${sort}`;
    const seq = ++itemsSeqRef.current;
    const gen = getStoreGeneration();
    const mutGen = getCollectionMutationGeneration();
    inFlightRef.current = reqKey;
    setIsLoading(true);
    setError("");
    try {
      const res = await api<{ data: any[] }>(`/api/collections/items?page=${page}&sort=${sort}`);
      if (!aliveRef.current || seq !== itemsSeqRef.current || gen !== getStoreGeneration()) return;
      if (mutGen !== getCollectionMutationGeneration()) {
        if (retriesLeft > 0) void fetchItems(1, sort, retriesLeft - 1);
        else {
          failedItemsPageRef.current = 1;
          setError("收藏记录刚发生变化，请点击重试从第 1 页重新加载");
        }
        return;
      }
      const incoming = Array.isArray(res?.data) ? res.data : [];

      if (incoming.length < 50) {
        setHasMoreItems(false);
        allCollectionsStore.hasMoreItems = false;
      } else {
        setHasMoreItems(true);
        allCollectionsStore.hasMoreItems = true;
      }

      const nextItems = page === 1 ? incoming : appendUniqueByKey(allCollectionsStore.items, incoming, x => x.id);
      allCollectionsStore.items = nextItems;
      allCollectionsStore.itemsPage = page;
      allCollectionsStore.itemsLoaded = true;
      if (page === 1) {
        allCollectionsStore.itemsFetchedAt = Date.now();
        allCollectionsStore.fetchedAt = allCollectionsStore.itemsFetchedAt;
      }
      failedItemsPageRef.current = 1;

      setItems(prev => {
        if (!aliveRef.current || seq !== itemsSeqRef.current) return prev;
        return page === 1 ? incoming : appendUniqueByKey(prev, incoming, x => x.id);
      });
      setItemsLoaded(true);
      setItemsPage(page);
    } catch (e: any) {
      if (aliveRef.current && seq === itemsSeqRef.current) {
        failedItemsPageRef.current = page;
        setError(e?.message || "收藏条目加载失败");
      }
    } finally {
      if (aliveRef.current && seq === itemsSeqRef.current) {
        inFlightRef.current = null;
        setIsLoading(false);
      }
    }
  };

  // 排序切换：旧排序的已加载分页全部作废，回到第 1 页重新请求
  const handleSortChange = (nextSort: "time" | "vote") => {
    if (nextSort === sortBy) return;
    setSortBy(nextSort);
    setItems([]);
    allCollectionsStore.items = [];
    setItemsPage(1);
    allCollectionsStore.itemsPage = 1;
    setHasMoreItems(true);
    allCollectionsStore.hasMoreItems = true;
    allCollectionsStore.itemsFetchedAt = 0;
    allCollectionsStore.scrollPosition = 0;
    window.scrollTo(0, 0);
    fetchItems(1, nextSort);
  };

  const handleRefresh = () => {
    allCollectionsStore.fetchedAt = 0;
    if (activeTab === "collections") {
      allCollectionsStore.collectionsFetchedAt = 0;
      loadCollections();
    } else {
      allCollectionsStore.itemsFetchedAt = 0;
      fetchItems(1, sortBy);
    }
  };

  useEffect(() => {
    if (activeTab === "items" && (!allCollectionsStore.itemsLoaded || !isStoreFresh(allCollectionsStore.itemsFetchedAt))) {
      fetchItems(1, sortBy);
    }
  }, [activeTab]);

  const lastElementRef = useCallback((node: HTMLElement | null) => {
    if (!node) {
      observer.current?.disconnect();
      observer.current = null;
      return;
    }
    if (observer.current) observer.current.disconnect();
    // 上一次请求失败时不能再挂 observer：哨兵元素持续可见会形成
    // 失败 -> 重挂 -> 再失败的无限请求风暴
    if (isLoading || error) return;
    observer.current = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting && !isLoading && !error && hasMoreItems) {
        const nextPage = itemsPage + 1;
        if (inFlightRef.current === `items:${nextPage}:${sortBy}`) return;
        fetchItems(nextPage, sortBy);
      }
    });
    observer.current.observe(node);
  }, [isLoading, error, hasMoreItems, itemsPage, sortBy]);

  const fmtNum = (n: any) => {
    const num = Number(n) || 0;
    if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
    return String(num);
  };

  return (
    <div>
      {error && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span>{error}</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              setError("");
              if (activeTab === "collections") {
                loadCollections();
              } else {
                fetchItems(failedItemsPageRef.current, sortBy);
              }
            }}
          >
            点击重试
          </button>
          <ReadAuthNotice error={error} />
        </div>
      )}
      <div className="page-header">
        <div className="page-header-main">
          <h1 className="page-title">收藏夹</h1>
          <p className="page-subtitle">
            {collections.length > 0 ? `已追踪 ${collections.length} 个收藏夹 · 支持按收藏夹或全部条目浏览` : "按收藏夹或全部条目浏览已备份的收藏内容"}
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn-ghost"
            onClick={handleRefresh}
            disabled={activeTab === "collections" ? collectionsLoading : isLoading}
          >
            ↻ 刷新
          </button>
        </div>
      </div>

      <div className="tab-bar">
        <button 
          className={`tab ${activeTab === "collections" ? "active" : ""}`}
          onClick={() => {
            itemsSeqRef.current++;
            inFlightRef.current = null;
            setIsLoading(false);
            setError("");
            setActiveTab("collections");
            if (!allCollectionsStore.collectionsLoaded || !isStoreFresh(allCollectionsStore.collectionsFetchedAt)) {
              loadCollections();
            }
          }} 
        >
          按收藏夹{collections.length > 0 && <span style={{ marginLeft: 6, fontSize: 12, color: "var(--zhihu-meta)", fontWeight: 400 }}>{collections.length}</span>}
        </button>
        <button 
          className={`tab ${activeTab === "items" ? "active" : ""}`}
          onClick={() => {
            collectionsSeqRef.current++;
            setCollectionsLoading(false);
            setError("");
            setActiveTab("items");
          }} 
        >
          按内容
        </button>
        {activeTab === "items" && (
          <div className="tab-right">
            <button
              type="button"
              className={`sort-chip ${sortBy === "time" ? "active" : ""}`}
              onClick={() => handleSortChange("time")}
              aria-pressed={sortBy === "time"}
            >
              最新
            </button>
            <button
              type="button"
              className={`sort-chip ${sortBy === "vote" ? "active" : ""}`}
              onClick={() => handleSortChange("vote")}
              aria-pressed={sortBy === "vote"}
            >
              赞数最多
            </button>
          </div>
        )}
      </div>

      {activeTab === "collections" && (
        collectionsLoading && collections.length === 0 ? (
          <FeedCardSkeleton count={4} compact />
        ) : collections.length > 0 ? (
          <div className="collection-grid">
            {collections.map(item => (
              <Link className="collection-tile" key={item.id} to={`/collections/${encodeURIComponent(item.id)}`}>
                <h3 className="collection-tile-title">{item.title}</h3>
                <div className="collection-tile-foot">
                  <span>
                    {item.updated_time ? `更新于 ${formatDateZh(item.updated_time)}` : `收录于 ${formatDateZh(item.last_seen_at)}`}
                  </span>
                  <span className="collection-tile-arrow" aria-hidden="true">查看 →</span>
                </div>
              </Link>
            ))}
          </div>
        ) : !collectionsLoading && !error ? (
          <p className="empty-state">还没有追踪任何收藏夹</p>
        ) : null
      )}

      {activeTab === "items" && (
        <div className="cards">
          {isLoading && items.length === 0 ? (
            <FeedCardSkeleton count={5} />
          ) : (
            <VirtualList
              items={items}
              getKey={getCollectionFeedItemKey}
              estimateHeight={168}
              className="cards"
              endSentinelRef={items.length > 0 ? lastElementRef : undefined}
              renderItem={item => {
                const titleText = item.title || item.content_pk || "（内容编号缺失）";
                const excerptText = item.excerpt && !isDuplicateExcerpt(titleText, item.excerpt)
                  ? stripHtmlToText(item.excerpt, 150)
                  : "";
                const cardBody = (
                  <>
                    {item.author_name && (
                      <div className="card-author">
                        {item.author_avatar && <img src={item.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />}
                        <span className="author-name">{item.author_name}</span>
                      </div>
                    )}
                    <h3>{titleText}</h3>
                    {excerptText && <p className="card-excerpt">{excerptText}</p>}
                    
                    <div className="card-footer" style={{ gap: 16 }}>
                      <span className="card-vote-pill">▲ {fmtNum(item.voteup_count)}</span>
                      <span className="stat">评论 <span className="stat-num">{fmtNum(item.comment_count)}</span></span>
                      <span className="stat">收藏 <span className="stat-num">{fmtNum(item.favorite_count)}</span></span>
                      {Number(item.visit_count) > 0 && <span className="stat">浏览 <span className="stat-num">{fmtNum(item.visit_count)}</span></span>}
                      {item.source_type && <span className="quiet-pill">{formatSourceType(item.source_type)}</span>}
                      <span className="footer-right">
                        {(() => {
                          const formatted = formatDateZh(item.created_time);
                          return formatted ? `收藏于 ${formatted}` : "收藏时间未知";
                        })()}
                      </span>
                    </div>
                  </>
                );
                // content_pk 为空时不能拼出 /contents/null，降级成不可点击的普通卡片
                return item.content_pk ? (
                  <Link
                    className="card"
                    to={`/contents/${encodeURIComponent(item.content_pk)}`}
                  >
                    {cardBody}
                  </Link>
                ) : (
                  <div className="card">
                    {cardBody}
                  </div>
                );
              }}
            />
          )}
          {isLoading && items.length > 0 && <p className="loading-state">加载中...</p>}
          {!isLoading && !error && itemsLoaded && items.length === 0 && <p className="empty-state">这里空空如也~</p>}
        </div>
      )}
    </div>
  );
}
