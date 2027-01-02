import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../lib/api.js";
import { formatDateZh, isDuplicateExcerpt, stripHtmlToText } from "../lib/format.js";
import { useSafeBack } from "../lib/navigation.js";
import { appendUniqueByKey, getCollectionMutationGeneration, getStoreGeneration, isStoreFresh, questionsStore } from "../lib/store.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { DetailSkeleton, FeedCardSkeleton } from "../components/Skeleton.js";
import VirtualList from "../components/VirtualList.js";

const getQuestionRowKey = (q: QuestionRow) => String(q.question_id);

type QuestionRow = {
  question_id: string;
  question_title: string;
  answer_count: number;
  upvoted_count: number;
  faved_count: number;
  latest_time: string | null;
};

const fmtNum = (n: any) => {
  const num = Number(n) || 0;
  if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
  return String(num);
};

const fmtDate = (val: any) => formatDateZh(val);

function SourceTags({ upvoted, faved }: { upvoted: number; faved: number }) {
  return (
    <>
      {upvoted > 0 && <span className="stat">赞同 <span className="stat-num">{upvoted}</span></span>}
      {faved > 0 && <span className="stat">收藏 <span className="stat-num">{faved}</span></span>}
    </>
  );
}

export default function QuestionsPage() {
  const { id: routeId } = useParams();

  if (routeId) return <QuestionDetail key={routeId} questionId={routeId} />;
  return <QuestionList />;
}

function QuestionList() {
  const [rows, setRows] = useState<QuestionRow[]>(questionsStore.list);
  const [page, setPage] = useState(questionsStore.page);
  const [total, setTotal] = useState<number | null>(questionsStore.total);
  const [hasMore, setHasMore] = useState(questionsStore.hasMore);
  const [qInput, setQInput] = useState(questionsStore.q);
  const [activeQ, setActiveQ] = useState(questionsStore.q);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  // 列表请求序号：搜索/清除/翻页/卸载都会作废旧请求，旧回包不得再写 rows/page/total/store
  const reqIdRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      reqIdRef.current++;
    };
  }, []);

  useEffect(() => {
    window.scrollTo(0, questionsStore.scrollPosition);
    const handleScroll = () => {
      questionsStore.scrollPosition = window.scrollY;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const fetchPage = async (p: number, queryStr = activeQ, fresh = false, retriesLeft = 2) => {
    const seq = ++reqIdRef.current;
    const gen = getStoreGeneration();
    const mutGen = getCollectionMutationGeneration();
    const committedQ = queryStr.trim();
    // 分页耗尽标记只在请求成功后更新：请求前提前复位会让「刷新/搜索失败」时
    // 旧列表重新冒出「加载更多」，点下去只会请求没有数据的下一页
    setIsLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ page: String(p) });
      if (committedQ) qs.set("q", committedQ);
      if (fresh) qs.set("fresh", "1");
      const res = await api<{ data: QuestionRow[]; total?: number }>(`/api/questions?${qs.toString()}`);
      if (!aliveRef.current || seq !== reqIdRef.current || gen !== getStoreGeneration()) return;
      if (mutGen !== getCollectionMutationGeneration()) {
        if (retriesLeft > 0) void fetchPage(1, committedQ, true, retriesLeft - 1);
        else setError("收藏记录刚发生变化，请刷新或重新提交搜索");
        return;
      }
      const incoming = Array.isArray(res?.data) ? res.data : [];
      const nextRows = p === 1 ? incoming : appendUniqueByKey(questionsStore.list, incoming, x => x.question_id);
      questionsStore.list = nextRows;

      setRows(prev => {
        if (!aliveRef.current || seq !== reqIdRef.current) return prev;
        return p === 1 ? incoming : appendUniqueByKey(prev, incoming, x => x.question_id);
      });
      setPage(p);
      setActiveQ(committedQ);
      questionsStore.page = p;
      questionsStore.q = committedQ;
      if (p === 1) {
        questionsStore.fetchedAt = Date.now();
      }
      if (typeof res?.total === "number") {
        setTotal(res.total);
        questionsStore.total = res.total;
      }
      // 分页是否耗尽按响应原始条数 + total 判定，不能看去重后的列表长度：
      // 同步后旧问题可能前移，第二页只返回第一页已有的问题，去重后长度不变但 total 更大，
      // 继续按 rows.length < total 判断会无限请求空页
      const nextHasMore = incoming.length >= 50 && (typeof res?.total !== "number" || p * 50 < res.total);
      setHasMore(nextHasMore);
      questionsStore.hasMore = nextHasMore;
    } catch (e: any) {
      if (!aliveRef.current || seq !== reqIdRef.current) return;
      setError(e?.message || "问题列表加载失败");
    } finally {
      if (aliveRef.current && seq === reqIdRef.current) setIsLoading(false);
    }
  };

  useEffect(() => {
    if (rows.length === 0 || activeQ !== questionsStore.q || !isStoreFresh(questionsStore.fetchedAt)) {
      fetchPage(1, activeQ);
    }
  }, []);

  const handleRefresh = () => {
    questionsStore.fetchedAt = 0;
    for (const k of Object.keys(questionsStore.detailCache)) {
      delete questionsStore.detailCache[k];
    }
    fetchPage(1, activeQ, true);
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = qInput.trim();
    questionsStore.scrollPosition = 0;
    window.scrollTo(0, 0);
    fetchPage(1, trimmed);
  };

  const handleClearSearch = () => {
    setQInput("");
    questionsStore.scrollPosition = 0;
    window.scrollTo(0, 0);
    fetchPage(1, "");
  };

  return (
    <div>
      {error && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14 }}>
          {error}
          <ReadAuthNotice error={error} />
        </div>
      )}

      <div className="page-header">
        <div className="page-header-main">
          <h1 className="page-title">按问题整理</h1>
          <p className="page-subtitle">
            赞同或收藏过的回答按所属问题聚合{total !== null ? ` · 共 ${total.toLocaleString("zh-CN")} 个问题` : ""}
          </p>
        </div>
        <div className="page-actions">
          <form onSubmit={handleSearch} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              className="search-input"
              type="search"
              placeholder="搜索问题标题…"
              value={qInput}
              onChange={e => setQInput(e.target.value)}
            />
            {activeQ && (
              <button type="button" className="btn-ghost" onClick={handleClearSearch}>
                清除
              </button>
            )}
          </form>
          <button
            type="button"
            className="btn-ghost"
            onClick={handleRefresh}
            disabled={isLoading}
          >
            ↻ 刷新
          </button>
        </div>
      </div>

      <div className="cards">
        {isLoading && rows.length === 0 ? (
          <FeedCardSkeleton count={6} compact />
        ) : (
          <VirtualList
            items={rows}
            getKey={getQuestionRowKey}
            estimateHeight={96}
            className="cards"
            renderItem={q => (
              <Link
                className="card"
                to={`/questions/${encodeURIComponent(q.question_id)}`}
                style={{ padding: "14px 20px" }}
              >
                <h3 style={{ marginBottom: 8, fontSize: 16 }}>{q.question_title || q.question_id}</h3>
                <div className="card-footer" style={{ marginTop: 6, gap: 16 }}>
                  <span className="quiet-pill is-blue">{fmtNum(q.answer_count)} 个回答</span>
                  <SourceTags upvoted={q.upvoted_count} faved={q.faved_count} />
                  <span className="footer-right">
                    {q.latest_time ? "最近 " : ""}{fmtDate(q.latest_time)}
                  </span>
                </div>
              </Link>
            )}
          />
        )}
        {isLoading && rows.length > 0 && <p className="loading-state">加载中...</p>}
        {!isLoading && rows.length === 0 && !error && (
          <p className="empty-state">
            {activeQ ? `未找到包含「${activeQ}」的问题` : "还没有可整理的内容——先让同步抓一轮赞同和收藏"}
          </p>
        )}
        {!isLoading && rows.length > 0 && hasMore && (
          <button
            className="btn-primary"
            style={{ display: "block", margin: "10px auto" }}
            onClick={() => fetchPage(page + 1, activeQ)}
          >
            加载更多
          </button>
        )}
      </div>
    </div>
  );
}

function QuestionDetail({ questionId }: { questionId: string }) {
  const handleBack = useSafeBack("/questions");
  const cached = questionsStore.detailCache[questionId];
  const [data, setData] = useState<any>(cached?.data || null);
  const [loadError, setLoadError] = useState("");
  const [retryKey, setRetryKey] = useState(0);
  const staleRetryCountRef = useRef(0);

  useEffect(() => {
    staleRetryCountRef.current = 0;
    const savedY = questionsStore.detailCache[questionId]?.scrollPosition || 0;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    if (savedY > 0) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        window.scrollTo(0, savedY);
      }, 0);
    } else {
      window.scrollTo(0, 0);
    }
    const handleScroll = () => {
      if (questionsStore.detailCache[questionId]) {
        questionsStore.detailCache[questionId].scrollPosition = window.scrollY;
      }
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      window.removeEventListener("scroll", handleScroll);
    };
  }, [questionId]);

  useEffect(() => {
    const entry = questionsStore.detailCache[questionId];
    if (entry?.data && isStoreFresh(entry.fetchedAt ?? 0) && retryKey === 0) {
      setData(entry.data);
      setLoadError("");
      return;
    }
    let alive = true;
    const storeGen = getStoreGeneration();
    const collGen = getCollectionMutationGeneration();
    if (!entry?.data) setData(null);
    setLoadError("");
    api<{ question: any; answers: any[] }>(`/api/questions/${encodeURIComponent(questionId)}`)
      .then(d => {
        if (!alive) return;
        if (storeGen !== getStoreGeneration() || collGen !== getCollectionMutationGeneration()) {
          // 请求在途期间其他页面变更了收藏/缓存代次：有界自动重拉最新数据，超限给出可重试错误，避免永久卡在骨架屏
          if (staleRetryCountRef.current < 2) {
            staleRetryCountRef.current += 1;
            setRetryKey(k => k + 1);
          } else {
            setLoadError("页面数据已更新，请点击重试加载最新内容");
          }
          return;
        }
        staleRetryCountRef.current = 0;
        if (!d?.question) {
          setLoadError("问题不存在");
          return;
        }
        questionsStore.detailCache[questionId] = {
          data: d,
          scrollPosition: questionsStore.detailCache[questionId]?.scrollPosition || 0,
          fetchedAt: Date.now()
        };
        setData(d);
      })
      .catch((e: any) => {
        if (!alive) return;
        setLoadError(e?.message || "加载失败");
      });
    return () => { alive = false; };
  }, [questionId, retryKey]);

  if (!data) {
    if (loadError) {
      return (
        <div className="loading-state">
          <p style={{ marginBottom: 12 }}>{loadError}</p>
          {/* 详情页 401 同样要给出私有读引导，让用户能跳到设置页验证 */}
          <ReadAuthNotice error={loadError} />
          <button
            type="button"
            className="btn-primary"
            onClick={() => { staleRetryCountRef.current = 0; setLoadError(""); setRetryKey(k => k + 1); }}
          >
            重试
          </button>
        </div>
      );
    }
    return <DetailSkeleton />;
  }

  const questionTitle = data.question.question_title || data.question.question_id;

  return (
    <>
      <button type="button" className="back-fab" onClick={handleBack}>
        ← <span>返回</span>
      </button>

      {loadError && (
        <div
          className="card"
          role="alert"
          style={{
            marginBottom: 10,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            color: "var(--zhihu-red)",
            fontSize: 13
          }}
        >
          <span>刷新最新内容失败（当前展示缓存数据）：{loadError}</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => { setLoadError(""); setRetryKey(k => k + 1); }}
          >
            重试刷新
          </button>
        </div>
      )}

      <div className="card" style={{ marginBottom: 10 }}>
        <h1 className="question-title">{questionTitle}</h1>
        <p style={{ color: "var(--zhihu-meta)", fontSize: 14, margin: "8px 0 0" }}>
          我赞同/收藏过的回答 · 共 {data.answers.length} 条
        </p>
      </div>

      <div className="cards">
        {data.answers.map((a: any) => {
          const rightTime = a.fav_added_at || a.updated_time || a.last_seen_at;
          const rightLabel = a.fav_added_at ? "收藏于 " : (a.updated_time ? "编辑于 " : "同步于 ");
          const excerptText = a.excerpt && !isDuplicateExcerpt(questionTitle, a.excerpt)
            ? stripHtmlToText(a.excerpt, 150)
            : "";
          return (
            <Link className="card" key={a.pk} to={`/contents/${encodeURIComponent(a.pk)}`}>
              {a.author_name && (
                <div className="card-author">
                  {a.author_avatar && <img src={a.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />}
                  <span className="author-name">{a.author_name}</span>
                  {a.author_headline && <span className="author-headline">{a.author_headline}</span>}
                </div>
              )}
              {excerptText && <p className="card-excerpt">{excerptText}</p>}
              <div className="card-footer">
                <span className="card-vote-pill">
                  ▲ {fmtNum(a.voteup_count)}
                </span>
                {a.upvote_time && (
                  <span className="detail-tag blue">
                    我赞同于 {fmtDate(a.upvote_time)}
                  </span>
                )}
                {Boolean(a.in_favorites) && (
                  <span className="detail-tag" style={{ background: "var(--zhihu-green-bg)", color: "var(--zhihu-green)" }}>
                    收藏中
                  </span>
                )}
                {a.is_deleted === 1 && <span className="detail-tag red">已删除</span>}
                {a.is_collapsed === 1 && <span className="detail-tag">已折叠</span>}
                <span className="footer-right">
                  {rightTime ? rightLabel : ""}{fmtDate(rightTime)}
                </span>
              </div>
            </Link>
          );
        })}
        {data.answers.length === 0 && <p className="empty-state">这个问题下暂无相关回答</p>}
      </div>
    </>
  );
}
