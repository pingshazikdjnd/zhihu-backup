import { useEffect, useState, useRef, useCallback } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api.js";
import { formatDateZh, formatSourceType, isDuplicateExcerpt, stripHtmlToText } from "../lib/format.js";
import { appendUniqueByKey, contentsStore, getStoreGeneration, isStoreFresh } from "../lib/store.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { FeedCardSkeleton } from "../components/Skeleton.js";
import VirtualList from "../components/VirtualList.js";

const getContentItemKey = (item: any, index: number) => `${item.pk}-${index}`;

export default function ContentsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlTab = searchParams.get("tab");
  const initialTab: "answers" | "upvotes" =
    urlTab === "upvotes" ? "upvotes" : urlTab === "answers" ? "answers" : contentsStore.activeTab;
  const [activeTab, setActiveTab] = useState<"answers" | "upvotes">(initialTab);
  const [sortBy, setSortBy] = useState<"time" | "vote">(contentsStore.sortBy);

  const urlQ = searchParams.get("q") ?? "";
  // 记录本页自己写进 URL 的关键词：只有外部（顶部搜索框/前进后退）带来的 ?q= 才回灌输入框，
  // 否则用户输入中的空格会被 trim 后的 URL 值反向吞掉
  const lastWrittenQRef = useRef<string | null>(null);

  // Data caching
  const [answersData, setAnswersData] = useState<any[]>(contentsStore.answersData);
  const [upvotesData, setUpvotesData] = useState<any[]>(contentsStore.upvotesData);
  
  const [answersPage, setAnswersPage] = useState(contentsStore.answersPage);
  const [upvotesPage, setUpvotesPage] = useState(contentsStore.upvotesPage);
  
  const [hasMoreAnswers, setHasMoreAnswers] = useState(contentsStore.hasMoreAnswers);
  const [hasMoreUpvotes, setHasMoreUpvotes] = useState(contentsStore.hasMoreUpvotes);
  
  // 列表与搜索各自独立的 loading：搜索请求结束不能把列表的“加载更多”状态提前清掉
  const [listLoading, setListLoading] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [error, setError] = useState("");
  const observer = useRef<IntersectionObserver | null>(null);
  // answers/upvotes 各自独立序号；所有异步回包先校验序号与当前 tab，旧排序/旧分页不得追加进新列表
  const answersReqRef = useRef(0);
  const upvotesReqRef = useRef(0);
  const activeTabRef = useRef<"answers" | "upvotes">(activeTab);
  // 记录在途的列表页 key（tab:page:sort），防止 IntersectionObserver 在 React 重渲染前重复发起同一页
  const inFlightRef = useRef<string | null>(null);
  const failedAnswersPageRef = useRef(1);
  const failedUpvotesPageRef = useRef(1);

  // 全文搜索（命中标题/问题标题/正文纯文本）
  const [keyword, setKeyword] = useState(urlQ);
  const [searchResults, setSearchResults] = useState<any[] | null>(null);
  const [searchPage, setSearchPage] = useState(1);
  const [hasMoreSearch, setHasMoreSearch] = useState(false);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchError, setSearchError] = useState("");
  const [answersTotal, setAnswersTotal] = useState<number | null>(contentsStore.answersTotal);
  const searchSeqRef = useRef(0);
  const searchInFlightRef = useRef<string | null>(null);
  const searchResultsRef = useRef<any[]>([]);
  const searchTotalRef = useRef(0);
  const failedSearchPageRef = useRef(1);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sortByRef = useRef<"time" | "vote">(sortBy);
  sortByRef.current = sortBy;
  const fetchAnswersRef = useRef<(page: number, sort?: "time" | "vote") => Promise<void>>(async () => {});
  const fetchUpvotesRef = useRef<(page: number, sort?: "time" | "vote", forceFresh?: boolean) => Promise<void>>(async () => {});
  const inSearch = keyword.trim() !== "" || searchResults !== null;

  const clearSearchTimer = useCallback(() => {
    if (searchTimerRef.current !== null) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    answersReqRef.current++;
    upvotesReqRef.current++;
    // React.StrictMode 首轮 unmount 会作废在途请求；必须复位 inFlightRef 与 listLoading，
    // 否则第二轮 mount 误以为请求仍在途而永久卡死在骨架屏
    inFlightRef.current = null;
    setListLoading(false);
  }, []);

  useEffect(() => () => {
    clearSearchTimer();
    searchSeqRef.current++;
  }, [clearSearchTimer]);

  useEffect(() => {
    if (urlTab === "upvotes" || urlTab === "answers") {
      if (urlTab !== activeTabRef.current) {
        answersReqRef.current++;
        upvotesReqRef.current++;
        inFlightRef.current = null;
        setListLoading(false);
        setError("");
        activeTabRef.current = urlTab;
        contentsStore.activeTab = urlTab;
        setActiveTab(urlTab);
      }
    }
  }, [urlTab]);

  // 顶部搜索框提交 / 浏览器前进后退导致 ?q= 变化时，同步到页内 keyword 触发搜索。
  // 本页自己回写的 URL 直接跳过，避免与输入框状态互相覆盖
  useEffect(() => {
    if (lastWrittenQRef.current === urlQ) return;
    lastWrittenQRef.current = urlQ;
    setKeyword(urlQ);
  }, [urlQ]);

  // 页内搜索框修改/清空时同步回写 URL（replace 不污染历史）。
  // 直接写在输入回调里而不是 effect 里：否则外部 ?q= 导航时，
  // 旧 keyword 的写回收尾 effect 会把刚导航来的新关键词又覆盖回去
  const applyKeyword = useCallback((value: string) => {
    setKeyword(value);
    const next = value.trim();
    if ((searchParams.get("q") ?? "") === next) return;
    const params = new URLSearchParams(searchParams);
    if (next) params.set("q", next);
    else params.delete("q");
    lastWrittenQRef.current = next;
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  const fetchSearch = useCallback(async (kw: string, page: number, sort: "time" | "vote" = sortByRef.current) => {
    clearSearchTimer();
    const trimmed = kw.trim();
    if (!trimmed) return;
    const reqKey = `search:${trimmed}:${page}:${sort}`;
    if (page > 1 && searchInFlightRef.current === reqKey) return;
    const seq = ++searchSeqRef.current;
    searchInFlightRef.current = reqKey;
    setSearchLoading(true);
    setSearchError("");
    try {
      const res = await api<{ data: any[]; total?: number }>(
        `/api/contents?q=${encodeURIComponent(trimmed)}&page=${page}&sort=${sort}`
      );
      if (seq !== searchSeqRef.current) return;
      const incoming = res.data || [];
      const prevList = page === 1 ? [] : searchResultsRef.current;
      const seen = new Set(prevList.map(x => x.pk));
      const nextResults =
        page === 1
          ? incoming
          : [
              ...prevList,
              ...incoming.filter(x => {
                if (seen.has(x.pk)) return false;
                seen.add(x.pk);
                return true;
              })
            ];
      if (typeof res.total === "number") {
        searchTotalRef.current = res.total;
      } else if (page === 1) {
        searchTotalRef.current = nextResults.length;
      }
      const effectiveTotal = searchTotalRef.current > 0 ? searchTotalRef.current : nextResults.length;
      searchResultsRef.current = nextResults;
      setSearchResults(nextResults);
      setSearchTotal(effectiveTotal);
      setSearchPage(page);
      setHasMoreSearch(
        typeof res.total === "number"
          ? nextResults.length < res.total && incoming.length > 0
          : searchTotalRef.current > 0
            ? nextResults.length < searchTotalRef.current && incoming.length > 0
            : incoming.length >= 50
      );
      failedSearchPageRef.current = 1;
    } catch (e: any) {
      if (seq === searchSeqRef.current) {
        failedSearchPageRef.current = page;
        setSearchError(e?.message || "搜索请求失败");
        if (page === 1) {
          searchResultsRef.current = [];
          searchTotalRef.current = 0;
          setSearchResults(null);
          setSearchPage(1);
          setHasMoreSearch(false);
          setSearchTotal(0);
        }
      }
    } finally {
      // 只结束自己这一轮搜索，绝不触碰列表 loading
      if (seq === searchSeqRef.current) {
        searchInFlightRef.current = null;
      }
      if (seq === searchSeqRef.current) setSearchLoading(false);
    }
  }, [clearSearchTimer]);

  useEffect(() => {
    clearSearchTimer();
    const kw = keyword.trim();
    // 每次输入变化（含清空）都作废上一轮搜索并立即重置状态，避免防抖窗口内旧结果继续触发分页混拼数据
    searchSeqRef.current++;
    searchInFlightRef.current = null;
    searchResultsRef.current = [];
    searchTotalRef.current = 0;
    failedSearchPageRef.current = 1;
    setSearchResults(null);
    setSearchPage(1);
    setHasMoreSearch(false);
    setSearchTotal(0);
    setSearchError("");
    if (!kw) {
      // 清空关键字会作废在途请求，它回包后不会再清搜索 loading，这里主动收尾
      setSearchLoading(false);
      // 若在搜索态下切换过排序，普通列表缓存已被清空；退出搜索态后自动按当前排序补拉第 1 页
      if (!inFlightRef.current) {
        if (activeTabRef.current === "answers" && contentsStore.answersData.length === 0) {
          fetchAnswersRef.current(1, sortByRef.current);
        } else if (activeTabRef.current === "upvotes" && contentsStore.upvotesData.length === 0) {
          fetchUpvotesRef.current(1, sortByRef.current);
        }
      }
      return;
    }
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = null;
      fetchSearch(kw, 1, sortByRef.current);
    }, 300);
    return clearSearchTimer;
  }, [keyword, fetchSearch, clearSearchTimer]);

  // Scroll position save and restore（先快照目标位置再挂监听器，避免路由切顶事件把保存值归零；带外部 ?q= 搜索时不恢复旧浏览滚动）
  useEffect(() => {
    const savedY = urlQ.trim() ? 0 : contentsStore.scrollPosition;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    if (savedY > 0) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        window.scrollTo(0, savedY);
      }, 0);
    }
    const handleScroll = () => {
      contentsStore.scrollPosition = window.scrollY;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      window.removeEventListener("scroll", handleScroll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    activeTabRef.current = activeTab;
    contentsStore.activeTab = activeTab;
  }, [activeTab]);

  useEffect(() => {
    contentsStore.sortBy = sortBy;
  }, [sortBy]);

  const requestKey = (tab: "answers" | "upvotes", page: number, sort: "time" | "vote") =>
    `${tab}:${page}:${sort}`;

  // 回包是否仍属于当前 tab 的这一轮请求：序号被更新的请求或切 tab 作废时返回 false
  const isCurrentRequest = (seq: number, ref: { current: number }, tab: "answers" | "upvotes") =>
    seq === ref.current && activeTabRef.current === tab;

  const fetchAnswers = async (page: number, sort = sortBy) => {
    const seq = ++answersReqRef.current;
    const gen = getStoreGeneration();
    inFlightRef.current = requestKey("answers", page, sort);
    setListLoading(true);
    setError("");
    try {
      // 直接由服务端按 Worker 的 ZHIHU_USERNAME 精准过滤本人创作（回答 + 专栏文章），
      // 不再因未配置前端 VITE_ZHIHU_USERNAME 而把收藏夹/关注答主的他人回答混进来
      const envAuthor = (import.meta.env.VITE_ZHIHU_USERNAME as string | undefined) || "";
      const authorQuery = envAuthor ? `&author=${encodeURIComponent(envAuthor)}` : "&mine=1";
      const res = await api<{ data: any[]; total?: number }>(`/api/contents?page=${page}${authorQuery}&sort=${sort}`);
      if (!isCurrentRequest(seq, answersReqRef, "answers") || gen !== getStoreGeneration()) return;
      const myAnswers = Array.isArray(res?.data) ? res.data : [];

      if (typeof res?.total === "number") {
        setAnswersTotal(res.total);
        contentsStore.answersTotal = res.total;
      }

      if (myAnswers.length < 50) {
        setHasMoreAnswers(false);
        contentsStore.hasMoreAnswers = false;
      } else {
        setHasMoreAnswers(true);
        contentsStore.hasMoreAnswers = true;
      }

      const nextAnswers = page === 1 ? myAnswers : appendUniqueByKey(contentsStore.answersData, myAnswers, x => x.pk);
      contentsStore.answersData = nextAnswers;
      contentsStore.answersPage = page;
      if (page === 1) {
        contentsStore.answersFetchedAt = Date.now();
        contentsStore.fetchedAt = contentsStore.answersFetchedAt;
      }

      setAnswersData(prev => {
        if (!isCurrentRequest(seq, answersReqRef, "answers")) return prev;
        return page === 1 ? myAnswers : appendUniqueByKey(prev, myAnswers, x => x.pk);
      });

      setAnswersPage(page);
      failedAnswersPageRef.current = 1;
    } catch (e: any) {
      if (!isCurrentRequest(seq, answersReqRef, "answers")) return;
      failedAnswersPageRef.current = page;
      setError(e?.message || "内容列表加载失败");
    } finally {
      if (isCurrentRequest(seq, answersReqRef, "answers")) {
        inFlightRef.current = null;
        setListLoading(false);
      }
    }
  };

  const fetchUpvotes = async (page: number, sort = sortBy, forceFresh = false) => {
    const seq = ++upvotesReqRef.current;
    const gen = getStoreGeneration();
    inFlightRef.current = requestKey("upvotes", page, sort);
    setListLoading(true);
    setError("");
    try {
      const url = `/api/upvotes?page=${page}&sort=${sort}${forceFresh ? "&fresh=1" : ""}`;
      const res = await api<{ data: any[] }>(url, forceFresh ? { cache: "no-cache" } : undefined);
      if (!isCurrentRequest(seq, upvotesReqRef, "upvotes") || gen !== getStoreGeneration()) return;
      const incoming = Array.isArray(res?.data) ? res.data : [];

      if (incoming.length < 50) {
        setHasMoreUpvotes(false);
        contentsStore.hasMoreUpvotes = false;
      } else {
        setHasMoreUpvotes(true);
        contentsStore.hasMoreUpvotes = true;
      }

      const nextUpvotes = page === 1 ? incoming : appendUniqueByKey(contentsStore.upvotesData, incoming, x => x.pk);
      contentsStore.upvotesData = nextUpvotes;
      contentsStore.upvotesPage = page;
      if (page === 1) {
        contentsStore.upvotesFetchedAt = Date.now();
        contentsStore.fetchedAt = contentsStore.upvotesFetchedAt;
      }

      setUpvotesData(prev => {
        if (!isCurrentRequest(seq, upvotesReqRef, "upvotes")) return prev;
        // 渲染态与缓存同样去重：否则重叠分页会渲染出重复卡片
        return page === 1 ? incoming : appendUniqueByKey(prev, incoming, x => x.pk);
      });

      setUpvotesPage(page);
      failedUpvotesPageRef.current = 1;
    } catch (e: any) {
      if (!isCurrentRequest(seq, upvotesReqRef, "upvotes")) return;
      failedUpvotesPageRef.current = page;
      setError(e?.message || "赞同列表加载失败");
    } finally {
      if (isCurrentRequest(seq, upvotesReqRef, "upvotes")) {
        inFlightRef.current = null;
        setListLoading(false);
      }
    }
  };
  fetchAnswersRef.current = fetchAnswers;
  fetchUpvotesRef.current = fetchUpvotes;

  // 切 tab 时作废旧 tab 在途请求，并复位列表 loading，避免旧请求的 finally 永远清不到新 tab；
  // 若当前处于搜索态，点击任一 Tab（包括当前已激活的 Tab）都立即清空搜索并回到正常 Tab 列表视图
  const handleTabChange = (nextTab: "answers" | "upvotes") => {
    const nextParams = new URLSearchParams(searchParams);
    let urlChanged = false;
    if (inSearch) {
      clearSearchTimer();
      searchSeqRef.current++;
      searchInFlightRef.current = null;
      searchResultsRef.current = [];
      searchTotalRef.current = 0;
      failedSearchPageRef.current = 1;
      setSearchResults(null);
      setSearchPage(1);
      setHasMoreSearch(false);
      setSearchTotal(0);
      setSearchLoading(false);
      setSearchError("");
      setKeyword("");
      lastWrittenQRef.current = "";
      if (nextParams.has("q")) {
        nextParams.delete("q");
        urlChanged = true;
      }
    }
    if (nextParams.get("tab") !== nextTab) {
      nextParams.set("tab", nextTab);
      urlChanged = true;
    }
    if (urlChanged) {
      setSearchParams(nextParams, { replace: true });
    }
    if (nextTab === activeTab) {
      if (inSearch) {
        if (nextTab === "answers" && answersData.length === 0) fetchAnswers(1);
        if (nextTab === "upvotes" && upvotesData.length === 0) fetchUpvotes(1);
      }
      return;
    }
    answersReqRef.current++;
    upvotesReqRef.current++;
    inFlightRef.current = null;
    setListLoading(false);
    setError("");
    activeTabRef.current = nextTab;
    setActiveTab(nextTab);
    contentsStore.activeTab = nextTab;
  };

  const handleSortChange = (nextSort: "time" | "vote") => {
    if (nextSort === sortBy) return;
    setSortBy(nextSort);
    sortByRef.current = nextSort;
    contentsStore.sortBy = nextSort;
    contentsStore.scrollPosition = 0;
    window.scrollTo(0, 0);
    // 两个 tab 的旧排序缓存一起作废并复位，切回另一 tab 时它也会按新排序重新拉第一页
    answersReqRef.current++;
    upvotesReqRef.current++;
    inFlightRef.current = null;
    setAnswersData([]);
    setUpvotesData([]);
    setAnswersPage(1);
    setUpvotesPage(1);
    setHasMoreAnswers(true);
    setHasMoreUpvotes(true);
    contentsStore.answersData = [];
    contentsStore.upvotesData = [];
    contentsStore.answersPage = 1;
    contentsStore.upvotesPage = 1;
    contentsStore.hasMoreAnswers = true;
    contentsStore.hasMoreUpvotes = true;
    contentsStore.answersFetchedAt = 0;
    contentsStore.upvotesFetchedAt = 0;
    setListLoading(false);
    setError("");
    const kw = keyword.trim();
    if (kw) {
      searchResultsRef.current = [];
      searchTotalRef.current = 0;
      failedSearchPageRef.current = 1;
      setSearchResults(null);
      setSearchPage(1);
      setHasMoreSearch(false);
      setSearchTotal(0);
      fetchSearch(kw, 1, nextSort);
      return;
    }
    if (activeTab === "answers") {
      fetchAnswers(1, nextSort);
    } else {
      fetchUpvotes(1, nextSort);
    }
  };

  const handleRefresh = () => {
    const kw = keyword.trim();
    if (kw) {
      fetchSearch(kw, 1, sortBy);
      return;
    }
    contentsStore.fetchedAt = 0;
    if (activeTab === "answers") {
      contentsStore.answersFetchedAt = 0;
      fetchAnswers(1, sortBy);
    } else {
      contentsStore.upvotesFetchedAt = 0;
      fetchUpvotes(1, sortBy, true);
    }
  };

  // Initial load & TTL refresh（首次挂载及切换 tab 时均检查缓存新鲜度）
  useEffect(() => {
    if (keyword.trim()) return;
    if (inFlightRef.current) return;
    if (activeTab === "answers") {
      if (answersData.length === 0 || !isStoreFresh(contentsStore.answersFetchedAt)) {
        fetchAnswers(1, sortByRef.current);
      }
    } else if (activeTab === "upvotes") {
      if (upvotesData.length === 0 || !isStoreFresh(contentsStore.upvotesFetchedAt)) {
        fetchUpvotes(1, sortByRef.current);
      }
    }
  }, [activeTab]);

  // Load more trigger
  const lastElementRef = useCallback((node: HTMLElement | null) => {
    // 节点卸载/切 tab 时断开观察器，避免旧哨兵继续触发请求
    if (!node) {
      observer.current?.disconnect();
      observer.current = null;
      return;
    }
    // 上一次请求失败时不能再挂 observer：否则哨兵元素持续可见，
    // 失败 -> 重挂 -> 再失败，形成无限请求风暴；同时按搜索态/列表态隔离守卫
    const activeKw = keyword.trim();
    const blocked = inSearch
      ? (!activeKw || searchLoading || Boolean(searchError))
      : (listLoading || Boolean(error));
    if (blocked) return;
    if (observer.current) observer.current.disconnect();
    observer.current = new IntersectionObserver(entries => {
      if (!entries[0]?.isIntersecting || blocked) return;
      if (inSearch) {
        if (activeKw && searchResults !== null && hasMoreSearch) {
          fetchSearch(activeKw, searchPage + 1, sortBy);
        }
        return;
      }
      // 页码只在请求成功后由 fetchAnswers/fetchUpvotes 提交。
      // 之前在 setState updater 里 +1 并顺带 fetch：updater 同步执行而
      // 页码回滚只在成功时——一次网络失败就永久跳过那一页（50 条无感丢失），
      // StrictMode 下 updater 双调用还会同页抓两次
      if (activeTab === "answers" && hasMoreAnswers) {
        const nextPage = answersPage + 1;
        if (inFlightRef.current === requestKey("answers", nextPage, sortBy)) return;
        fetchAnswers(nextPage);
      } else if (activeTab === "upvotes" && hasMoreUpvotes) {
        const nextPage = upvotesPage + 1;
        if (inFlightRef.current === requestKey("upvotes", nextPage, sortBy)) return;
        fetchUpvotes(nextPage);
      }
    });
    if (node) observer.current.observe(node);
  }, [inSearch, listLoading, searchLoading, error, searchError, keyword, searchResults, hasMoreSearch, searchPage, hasMoreAnswers, hasMoreUpvotes, activeTab, answersPage, upvotesPage, sortBy, fetchSearch]);

  const currentItems = inSearch ? (searchResults ?? []) : (activeTab === "answers" ? answersData : upvotesData);
  const sortedItems = currentItems;
  const loadingVisible = inSearch ? searchLoading : listLoading;

  const parseDateStr = (val: any) => formatDateZh(val);

  const fmtNum = (n: any) => {
    const num = Number(n) || 0;
    if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
    return String(num);
  };

  return (
    <div>
      {!inSearch && error && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span>{error}</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              setError("");
              if (activeTab === "answers") {
                fetchAnswers(failedAnswersPageRef.current, sortBy);
              } else {
                fetchUpvotes(failedUpvotesPageRef.current, sortBy);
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
          <h1 className="page-title">内容库</h1>
          <p className="page-subtitle">
            {searchResults !== null
              ? `全文检索「${keyword.trim()}」· 命中 ${searchTotal} 条`
              : activeTab === "answers"
              ? `我的回答与创作归档${answersTotal !== null ? ` · 共 ${answersTotal} 篇` : ""}`
              : "我赞同过的回答与文章"}
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn-ghost" onClick={handleRefresh} disabled={loadingVisible}>
            ↻ 刷新
          </button>
        </div>
      </div>

      <div className="tab-bar" style={{ justifyContent: "space-between" }}>
        <div style={{ display: "flex", gap: 22, height: "100%" }}>
          <button className={`tab ${activeTab === "answers" ? "active" : ""}`} onClick={() => handleTabChange("answers")}>
            我回答的内容{answersTotal !== null && <span style={{ marginLeft: 6, fontSize: 12, color: "var(--zhihu-meta)", fontWeight: 400 }}>{answersTotal}</span>}
          </button>
          <button className={`tab ${activeTab === "upvotes" ? "active" : ""}`} onClick={() => handleTabChange("upvotes")}>我赞同的内容</button>
        </div>
        <div className="tab-right">
          <button type="button" className={`sort-chip ${sortBy === "time" ? "active" : ""}`} onClick={() => handleSortChange("time")} aria-pressed={sortBy === "time"}>最新</button>
          <button type="button" className={`sort-chip ${sortBy === "vote" ? "active" : ""}`} onClick={() => handleSortChange("vote")} aria-pressed={sortBy === "vote"}>赞数最多</button>
          <input
            type="search"
            className="search-input"
            value={keyword}
            onChange={e => applyKeyword(e.target.value)}
            placeholder="搜索标题与正文…"
          />
        </div>
      </div>

      {searchError && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span>搜索失败：{searchError}</span>
          <button
            type="button"
            className="btn-ghost"
            disabled={searchLoading}
            onClick={() => {
              const kw = keyword.trim();
              if (kw) fetchSearch(kw, failedSearchPageRef.current, sortBy);
            }}
          >
            点击重试
          </button>
          {/* 搜索模式下的 401 同样要给出私有读引导 */}
          <ReadAuthNotice error={searchError} />
        </div>
      )}

      <div className="cards">
        {loadingVisible && sortedItems.length === 0 ? (
          <FeedCardSkeleton count={5} />
        ) : (
          <VirtualList
            items={sortedItems}
            getKey={getContentItemKey}
            estimateHeight={168}
            className="cards"
            endSentinelRef={sortedItems.length > 0 ? lastElementRef : undefined}
            renderItem={item => {
              const titleText = item.title || item.question_title || item.pk;
              const excerptText = item.excerpt && !isDuplicateExcerpt(titleText, item.excerpt)
                ? stripHtmlToText(item.excerpt, 150)
                : "";
              const showAuthor = activeTab === "upvotes" || inSearch;
              return (
                <Link
                  className="card"
                  to={`/contents/${encodeURIComponent(item.pk)}`}
                >
                  {showAuthor && item.author_name && (
                    <div className="card-author">
                      {item.author_avatar && <img src={item.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />}
                      <span className="author-name">{item.author_name}</span>
                      {item.author_headline && <span className="author-headline">{item.author_headline}</span>}
                      {item.is_deleted === 1 && <span className="quiet-pill is-red">已删除</span>}
                    </div>
                  )}
                  <h3>
                    {titleText}
                    {!showAuthor && item.is_deleted === 1 && (
                      <span className="quiet-pill is-red" style={{ marginLeft: 8, verticalAlign: "middle" }}>已删除</span>
                    )}
                  </h3>
                  {excerptText && <p className="card-excerpt">{excerptText}</p>}
                  
                  <div className="card-footer" style={{ gap: 16 }}>
                    <span className="card-vote-pill">▲ {fmtNum(item.voteup_count)}</span>
                    <span className="stat">评论 <span className="stat-num">{fmtNum(item.comment_count)}</span></span>
                    <span className="stat">收藏 <span className="stat-num">{fmtNum(item.favorite_count)}</span></span>
                    {Number(item.visit_count) > 0 && <span className="stat">浏览 <span className="stat-num">{fmtNum(item.visit_count)}</span></span>}
                    {item.source_type && (
                      <span className="quiet-pill">{formatSourceType(item.source_type)}</span>
                    )}
                    {item.is_collapsed === 1 && (
                      <span className="quiet-pill is-orange" title={item.collapse_reason || undefined}>已折叠</span>
                    )}
                    {item.comment_status === "closed" && (
                      <span className="quiet-pill is-red" title={item.comment_status_text || undefined}>已闭评</span>
                    )}
                    {item.comment_status === "restricted" && (
                      <span className="quiet-pill is-orange" title={item.comment_status_text || undefined}>限评</span>
                    )}
                    <span className="footer-right">
                      {item.upvote_time ? "赞同于 " : (item.updated_time ? "编辑于 " : "")}
                      {item.upvote_time ? parseDateStr(item.upvote_time) : parseDateStr(item.updated_time || item.last_seen_at)}
                    </span>
                  </div>
                </Link>
              );
            }}
          />
        )}
        {loadingVisible && sortedItems.length > 0 && <p className="loading-state">加载中...</p>}
        {!loadingVisible && searchResults !== null && hasMoreSearch && (
          <div style={{ textAlign: "center", padding: "12px 0" }}>
            <button
              type="button"
              className="btn-primary"
              disabled={searchLoading}
              onClick={() => {
                const kw = keyword.trim();
                if (kw) fetchSearch(kw, searchError ? failedSearchPageRef.current : searchPage + 1, sortBy);
              }}
            >
              {searchError
                ? `重试加载更多（已加载 ${searchResults.length} / 共 ${searchTotal} 条）`
                : `加载更多（已加载 ${searchResults.length} / 共 ${searchTotal} 条）`}
            </button>
          </div>
        )}
        {inSearch
          ? !loadingVisible && !searchError && searchResults !== null && searchResults.length === 0 && (
              <p className="empty-state">没有找到匹配「{keyword}」的内容</p>
            )
          : !loadingVisible && !error && sortedItems.length === 0 && (
              <p className="empty-state">这里空空如也~</p>
            )}
      </div>
    </div>
  );
}
