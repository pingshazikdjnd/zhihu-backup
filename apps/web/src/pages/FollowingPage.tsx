import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../lib/api.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { DetailSkeleton, FeedCardSkeleton } from "../components/Skeleton.js";
import VirtualList from "../components/VirtualList.js";
import { assessContentRisk, safeSetWriteToken } from "../lib/ai-assess.js";
import { requestWriteToken } from "../lib/password-prompt.js";
import { formatDateZh, isDuplicateExcerpt, stripHtmlToText, stripLeadingEmoji } from "../lib/format.js";
import { useSafeBack } from "../lib/navigation.js";
import { followingStore, getStoreGeneration, isStoreFresh, recommendStore } from "../lib/store.js";

const fmtNum = (n: any) => {
  const num = Number(n) || 0;
  if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
  return String(num);
};

const fmtDate = (val: any) => formatDateZh(val);
const getFollowedUserKey = (u: any) => String(u.url_token);
const getFollowingContentKey = (item: any) => String(item.pk);

function RiskBadges({ item }: { item: any }) {
  if (!item) return null;
  const level = item.risk_level;
  const score = Number(item.risk_score) || 0;
  const tags: string[] = Array.isArray(item.risk_tags)
    ? item.risk_tags.map((t: string) => stripLeadingEmoji(t)).filter(Boolean)
    : [];

  return (
    <>
      {level === "high" && <span className="quiet-pill is-red">高危 {score} 分</span>}
      {level === "medium" && <span className="quiet-pill is-orange">敏感 {score} 分</span>}
      {tags[0] && <span className="quiet-pill">{tags[0]}</span>}
    </>
  );
}

export default function FollowingPage() {
  const { token: routeToken } = useParams();
  if (routeToken) return <FollowedUserDetail key={routeToken} urlToken={routeToken} />;
  return <FollowingHome />;
}

async function postUserModeWithAuth(urlToken: string, syncMode: "default" | "full") {
  const gen = getStoreGeneration();
  const doCall = (tokenStr?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (tokenStr && tokenStr.trim()) headers.authorization = `Bearer ${tokenStr.trim()}`;
    return api(`/api/following/users/${encodeURIComponent(urlToken)}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ syncMode })
    });
  };
  try {
    return await doCall();
  } catch (e: any) {
    if (String(e?.message || "").startsWith("401")) {
      if (getStoreGeneration() !== gen) throw new Error("已取消密码验证");
      const input = await requestWriteToken("切换全量/精选备份模式需验证操作密码（验证后本浏览器自动记住）：");
      if (getStoreGeneration() !== gen) throw new Error("已取消密码验证");
      const trimmed = input?.trim() || "";
      if (!trimmed) throw new Error("已取消密码验证");
      const res = await doCall(trimmed);
      if (getStoreGeneration() === gen) {
        safeSetWriteToken(trimmed);
      }
      return res;
    }
    throw e;
  }
}

function FollowingHome() {
  const [activeTab, setActiveTab] = useState<"users" | "feed" | "risk">(followingStore.activeTab);
  const [users, setUsers] = useState<any[]>(followingStore.users);
  const [summary, setSummary] = useState<any>(followingStore.summary);
  const [userQ, setUserQ] = useState(followingStore.userQ);
  const [modeFilter, setModeFilter] = useState<"" | "full" | "backed">(followingStore.userModeFilter);
  const [feed, setFeed] = useState<any[]>(followingStore.feed);
  const [feedPage, setFeedPage] = useState(followingStore.feedPage);
  const [feedTotal, setFeedTotal] = useState(followingStore.feedTotal);
  const [feedHasMore, setFeedHasMore] = useState(followingStore.feedHasMore);
  const [riskFeed, setRiskFeed] = useState<any[]>(followingStore.riskFeed);
  const [riskFeedPage, setRiskFeedPage] = useState(followingStore.riskFeedPage);
  const [riskFeedTotal, setRiskFeedTotal] = useState(followingStore.riskFeedTotal);
  const [riskFeedHasMore, setRiskFeedHasMore] = useState(followingStore.riskFeedHasMore);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [togglingTokens, setTogglingTokens] = useState<Record<string, boolean>>({});
  const [aiResults, setAiResults] = useState<Record<string, any>>(() => ({ ...recommendStore.aiCache }));
  const [aiLoadingPks, setAiLoadingPks] = useState<Record<string, boolean>>({});
  const aiLoadingSetRef = useRef<Set<string>>(new Set());
  // 关注列表与动态流共用 loading/error，因此共用一个请求序号：
  // 切 tab/搜索/切换 onlyRisk 时旧回包不得再覆盖新列表或清掉新请求的 loading
  const mountedRef = useRef(true);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const userQRef = useRef(userQ);
  userQRef.current = userQ;
  const modeFilterRef = useRef(modeFilter);
  modeFilterRef.current = modeFilter;
  const listReqRef = useRef(0);
  const userSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 记录最后一次成功写回列表的筛选条件，切回已缓存 Tab 时若条件已变（含防抖中途切走）则自动重拉
  const lastLoadedUsersKeyRef = useRef<string | null>(
    followingStore.users.length > 0 && followingStore.usersLoadedKey ? followingStore.usersLoadedKey : null
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (userSearchTimerRef.current) {
        clearTimeout(userSearchTimerRef.current);
        userSearchTimerRef.current = null;
      }
      // 卸载时作废在途请求：旧回包不得再 setState 或写回共享 store
      listReqRef.current++;
    };
  }, []);

  useEffect(() => {
    window.scrollTo(0, followingStore.scrollPosition);
    const handleScroll = () => {
      followingStore.scrollPosition = window.scrollY;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const loadUsers = async (q = userQ, mode = modeFilter) => {
    const seq = ++listReqRef.current;
    const gen = getStoreGeneration();
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (q.trim()) qs.set("q", q.trim());
      if (mode) qs.set("mode", mode);
      const res = await api<{ users: any[]; summary: any }>(`/api/following/users?${qs.toString()}`);
      if (seq !== listReqRef.current) return;
      // 清除口令（clearAllStores）之后，旧响应不得把数据回灌进共享 store
      if (gen !== getStoreGeneration()) return;
      setUsers(res.users || []);
      setSummary(res.summary || null);
      followingStore.users = res.users || [];
      followingStore.summary = res.summary || null;
      followingStore.usersFetchedAt = Date.now();
      followingStore.fetchedAt = followingStore.usersFetchedAt;
      const loadedKey = `${q}\0${mode}`;
      followingStore.usersLoadedKey = loadedKey;
      lastLoadedUsersKeyRef.current = loadedKey;
    } catch (e: any) {
      if (seq !== listReqRef.current) return;
      setError(e?.message || "加载关注列表失败");
    } finally {
      if (seq === listReqRef.current) setLoading(false);
    }
  };

  const loadFeed = async (onlyRisk: boolean, page = 1) => {
    const seq = ++listReqRef.current;
    const gen = getStoreGeneration();
    setLoading(true);
    setError("");
    try {
      const res = await api<{ data: any[]; total: number }>(
        `/api/following/feed?page=${page}${onlyRisk ? "&only_risk=1" : ""}`
      );
      if (seq !== listReqRef.current) return;
      // 清除口令（clearAllStores）之后，旧响应不得把数据回灌进共享 store
      if (gen !== getStoreGeneration()) return;
      const incoming = res.data || [];
      const prevList = page === 1 ? [] : (onlyRisk ? followingStore.riskFeed : followingStore.feed);
      const seen = new Set(prevList.map((item: any) => item.pk));
      const nextItems =
        page === 1
          ? incoming
          : [
              ...prevList,
              ...incoming.filter((item: any) => {
                if (seen.has(item.pk)) return false;
                seen.add(item.pk);
                return true;
              })
            ];
      const nextTotal = typeof res.total === "number" ? res.total : nextItems.length;
      const nextHasMore = incoming.length >= 30 && page * 30 < nextTotal;
      const now = Date.now();
      if (onlyRisk) {
        setRiskFeed(nextItems);
        setRiskFeedPage(page);
        setRiskFeedTotal(nextTotal);
        setRiskFeedHasMore(nextHasMore);
        followingStore.riskFeed = nextItems;
        followingStore.riskFeedPage = page;
        followingStore.riskFeedTotal = nextTotal;
        followingStore.riskFeedHasMore = nextHasMore;
        if (page === 1) {
          followingStore.riskFeedFetchedAt = now;
          followingStore.fetchedAt = now;
        }
      } else {
        setFeed(nextItems);
        setFeedPage(page);
        setFeedTotal(nextTotal);
        setFeedHasMore(nextHasMore);
        followingStore.feed = nextItems;
        followingStore.feedPage = page;
        followingStore.feedTotal = nextTotal;
        followingStore.feedHasMore = nextHasMore;
        if (page === 1) {
          followingStore.feedFetchedAt = now;
          followingStore.fetchedAt = now;
        }
      }
    } catch (e: any) {
      if (seq !== listReqRef.current) return;
      setError(e?.message || "加载关注动态失败");
    } finally {
      if (seq === listReqRef.current) setLoading(false);
    }
  };

  const handleRefresh = () => {
    followingStore.fetchedAt = 0;
    for (const k of Object.keys(followingStore.userDetailCache)) {
      delete followingStore.userDetailCache[k];
    }
    if (activeTab === "users") {
      followingStore.usersFetchedAt = 0;
      loadUsers(userQ, modeFilter);
    } else if (activeTab === "feed") {
      followingStore.feedFetchedAt = 0;
      loadFeed(false, 1);
    } else {
      followingStore.riskFeedFetchedAt = 0;
      loadFeed(true, 1);
    }
  };

  useEffect(() => {
    if (userSearchTimerRef.current) {
      clearTimeout(userSearchTimerRef.current);
      userSearchTimerRef.current = null;
    }
    if (activeTab === "users") {
      if (users.length === 0 || lastLoadedUsersKeyRef.current !== `${userQ}\0${modeFilter}`) {
        loadUsers();
        return;
      }
      if (!isStoreFresh(followingStore.usersFetchedAt)) {
        loadUsers();
        return;
      }
    } else if (activeTab === "feed") {
      if (feed.length === 0 || !isStoreFresh(followingStore.feedFetchedAt)) {
        loadFeed(false, 1);
        return;
      }
    } else if (activeTab === "risk") {
      if (riskFeed.length === 0 || !isStoreFresh(followingStore.riskFeedFetchedAt)) {
        loadFeed(true, 1);
        return;
      }
    }
    // 切回已缓存 Tab 时作废前 Tab 在途请求并清空残留 loading/error
    listReqRef.current++;
    setLoading(false);
    setError("");
  }, [activeTab]);

  const handleToggleMode = async (u: any) => {
    const nextMode = u.sync_mode === "full" ? "default" : "full";
    const totalZhihu = (u.answer_count || 0) + (u.articles_count || 0);
    if (
      nextMode === "full" &&
      totalZhihu > 500 &&
      !window.confirm(
        `确定为「${u.name}」开启全量备份吗？\n\n该答主在知乎共有 ${u.answer_count} 篇回答 + ${u.articles_count} 篇文章（合计 ${totalZhihu} 篇），开启后后台计划任务将分批全量抓取。`
      )
    ) {
      return;
    }
    const token = u.url_token;
    setTogglingTokens(prev => ({ ...prev, [token]: true }));
    try {
      await postUserModeWithAuth(token, nextMode);
      delete followingStore.userDetailCache[token];
      followingStore.usersFetchedAt = 0;
      if (!mountedRef.current) return;
      if (activeTabRef.current === "users") {
        await loadUsers(userQRef.current, modeFilterRef.current);
      }
    } catch (e: any) {
      if (mountedRef.current && e?.message !== "已取消密码验证") {
        alert(`切换失败: ${e?.message || e}`);
      }
    } finally {
      if (mountedRef.current) {
        setTogglingTokens(prev => {
          if (!prev[token]) return prev;
          const next = { ...prev };
          delete next[token];
          return next;
        });
      }
    }
  };

  const handleAiAssess = async (e: React.MouseEvent, pk: string) => {
    e.preventDefault();
    e.stopPropagation();
    await assessContentRisk({
      pk,
      aiResults,
      aiLoadingSetRef,
      setAiLoadingPks,
      setAiResults,
      errorPrefix: "AI 评估失败",
      isMountedRef: mountedRef
    });
  };

  const handleReassessAi = async (e: React.MouseEvent, pk: string) => {
    e.preventDefault();
    e.stopPropagation();
    const aiResultsForRetry = { ...aiResults };
    delete aiResultsForRetry[pk];
    await assessContentRisk({
      pk,
      aiResults: aiResultsForRetry,
      aiLoadingSetRef,
      setAiLoadingPks,
      setAiResults,
      errorPrefix: "AI 评估失败",
      isMountedRef: mountedRef
    });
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
          <h1 className="page-title">关注答主</h1>
          <p
            className="page-subtitle"
            title={summary ? `默认自动抢救高危与高质回答；若全部 ${summary.total_followed_users} 人开启全量备份共需抓取 ${fmtNum(summary.total_zhihu_all_items)} 篇` : undefined}
          >
            {summary
              ? `共 ${summary.total_followed_users} 位答主 · 全量备份 ${summary.full_mode_users} 人 · 已收录 ${fmtNum(summary.total_backed_up_items)} 篇内容`
              : "管理关注答主的精选抢救与全量备份策略"}
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn-ghost"
            onClick={handleRefresh}
            disabled={loading}
          >
            ↻ 刷新
          </button>
        </div>
      </div>

      <div className="tab-bar">
        <button
          className={`tab ${activeTab === "users" ? "active" : ""}`}
          onClick={() => {
            setActiveTab("users");
            followingStore.activeTab = "users";
          }}
        >
          关注答主{summary?.total_followed_users != null && <span style={{ marginLeft: 6, fontSize: 12, color: "var(--zhihu-meta)", fontWeight: 400 }}>{summary.total_followed_users}</span>}
        </button>
        <button
          className={`tab ${activeTab === "feed" ? "active" : ""}`}
          onClick={() => {
            setActiveTab("feed");
            followingStore.activeTab = "feed";
          }}
        >
          关注动态
        </button>
        <button
          className={`tab ${activeTab === "risk" ? "active" : ""}`}
          onClick={() => {
            setActiveTab("risk");
            followingStore.activeTab = "risk";
          }}
        >
          高危预警
        </button>

        {activeTab === "users" && (
          <div className="tab-right">
            <select
              className="toolbar-select"
              value={modeFilter}
              onChange={e => {
                const v = e.target.value as "" | "full" | "backed";
                if (userSearchTimerRef.current) {
                  clearTimeout(userSearchTimerRef.current);
                  userSearchTimerRef.current = null;
                }
                setModeFilter(v);
                modeFilterRef.current = v;
                followingStore.userModeFilter = v;
                followingStore.scrollPosition = 0;
                window.scrollTo(0, 0);
                loadUsers(userQRef.current, v);
              }}
            >
              <option value="">全部答主</option>
              <option value="backed">库内已有回答</option>
              <option value="full">已开启全量备份</option>
            </select>
            <input
              className="search-input"
              type="search"
              placeholder="搜索答主昵称或简介…"
              value={userQ}
              onChange={e => {
                const val = e.target.value;
                setUserQ(val);
                userQRef.current = val;
                followingStore.userQ = val;
                if (userSearchTimerRef.current) {
                  clearTimeout(userSearchTimerRef.current);
                  userSearchTimerRef.current = null;
                }
                if (val.trim() === "") {
                  followingStore.scrollPosition = 0;
                  window.scrollTo(0, 0);
                  loadUsers("", modeFilterRef.current);
                } else {
                  userSearchTimerRef.current = setTimeout(() => {
                    userSearchTimerRef.current = null;
                    followingStore.scrollPosition = 0;
                    window.scrollTo(0, 0);
                    loadUsers(val, modeFilterRef.current);
                  }, 300);
                }
              }}
              onKeyDown={e => {
                if (e.key === "Enter") {
                  if (userSearchTimerRef.current) clearTimeout(userSearchTimerRef.current);
                  followingStore.scrollPosition = 0;
                  window.scrollTo(0, 0);
                  loadUsers(userQRef.current, modeFilterRef.current);
                }
              }}
            />
          </div>
        )}
      </div>

      {activeTab === "users" && (
        <div className="cards">
          {loading && users.length === 0 ? (
            <FeedCardSkeleton count={5} />
          ) : (
            <VirtualList
              items={users}
              getKey={getFollowedUserKey}
              estimateHeight={132}
              className="cards"
              renderItem={u => {
                const isFull = u.sync_mode === "full";
                const totalZhihu = (u.answer_count || 0) + (u.articles_count || 0);
                return (
                  <div className="card" style={{ cursor: "default" }}>
                    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                      <Link
                        to={`/following/${encodeURIComponent(u.url_token)}`}
                        style={{ display: "flex", alignItems: "center", gap: 12, textDecoration: "none", color: "inherit", flex: "1 1 240px" }}
                      >
                        {u.avatar_url && (
                          <img
                            src={u.avatar_url}
                            alt=""
                            referrerPolicy="no-referrer"
                            loading="lazy"
                            decoding="async"
                            style={{ width: 44, height: 44, borderRadius: "50%", objectFit: "cover", flexShrink: 0 }}
                          />
                        )}
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 16, color: "var(--zhihu-blue)" }}>
                            {u.name}
                          </div>
                          {u.headline && (
                            <div style={{ fontSize: 13, color: "var(--zhihu-meta)", marginTop: 2 }}>
                              {u.headline}
                            </div>
                          )}
                        </div>
                      </Link>

                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          className={`card-action-btn ${isFull ? "is-active" : ""}`}
                          disabled={Boolean(togglingTokens[u.url_token])}
                          onClick={() => handleToggleMode(u)}
                          title={
                            isFull
                              ? `当前为全量备份（${u.answer_count} 回答 + ${u.articles_count} 文章），点击切回精选抢救模式`
                              : `当前为精选抢救模式，点击切换为全量备份（共 ${totalZhihu} 篇）`
                          }
                          style={{ height: 30, padding: "0 12px" }}
                        >
                          {togglingTokens[u.url_token]
                            ? "切换中…"
                            : isFull
                            ? "全量备份中 · 切回精选"
                            : "开启全量备份"}
                        </button>
                        <span style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>
                          知乎共 {fmtNum(totalZhihu)} 篇（{u.answer_count} 回答 / {u.articles_count} 文章）
                        </span>
                      </div>
                    </div>

                    <div className="card-footer" style={{ marginTop: 12, gap: 16 }}>
                      <Link
                        to={`/following/${encodeURIComponent(u.url_token)}`}
                        className="dash-more-link"
                        style={{ fontWeight: 500 }}
                      >
                        已备份 {u.backed_up_count} 篇 →
                      </Link>
                      {u.upvoted_count > 0 && (
                        <span className="stat">赞同 <span className="stat-num">{u.upvoted_count}</span></span>
                      )}
                      {u.faved_count > 0 && (
                        <span className="stat">收藏 <span className="stat-num">{u.faved_count}</span></span>
                      )}
                      <span className="footer-right">
                        关注者 {fmtNum(u.follower_count)}
                        {u.latest_content_time ? ` · 最近收录 ${fmtDate(u.latest_content_time)}` : ""}
                      </span>
                    </div>
                  </div>
                );
              }}
            />
          )}
          {loading && users.length > 0 && <p className="loading-state">加载中...</p>}
          {!loading && !error && users.length === 0 && (
            <p className="empty-state">暂无匹配的关注答主</p>
          )}
        </div>
      )}

      {(activeTab === "feed" || activeTab === "risk") && (() => {
        const isRiskTab = activeTab === "risk";
        const currentList = isRiskTab ? riskFeed : feed;
        const currentPage = isRiskTab ? riskFeedPage : feedPage;
        const currentTotal = isRiskTab ? riskFeedTotal : feedTotal;
        const currentHasMore = isRiskTab ? riskFeedHasMore : feedHasMore;
        return (
          <div className="cards">
            {loading && currentList.length === 0 ? (
              <FeedCardSkeleton count={4} />
            ) : (
              <VirtualList
                items={currentList}
                getKey={getFollowingContentKey}
                estimateHeight={184}
                className="cards"
                renderItem={item => {
                  const aiRes = aiResults[item.pk];
                  const isDegraded = Boolean(aiRes?.degraded);
                  const titleText = item.question_title || item.title;
                  return (
                    <article className="card">
                      <Link className="card-main-link" to={`/contents/${encodeURIComponent(item.pk)}`}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
                          <div className="card-author" style={{ marginBottom: 0 }}>
                            {item.author_avatar && <img src={item.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />}
                            <span className="author-name">{item.author_name}</span>
                            {item.author_headline && <span className="author-headline">{item.author_headline}</span>}
                          </div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            <RiskBadges item={item} />
                          </div>
                        </div>

                        <h3 style={{ margin: "6px 0" }}>{titleText}</h3>
                        {item.excerpt && !isDuplicateExcerpt(titleText, item.excerpt) && (
                          <p className="card-excerpt">{stripHtmlToText(item.excerpt, 150)}</p>
                        )}
                      </Link>

                      {aiRes && (
                        <div
                          style={{
                            marginTop: 10,
                            padding: "10px 14px",
                            borderRadius: 6,
                            background: isDegraded ? "var(--zhihu-orange-bg)" : "var(--zhihu-blue-bg)",
                            border: isDegraded ? "1px solid var(--zhihu-orange)" : "1px solid var(--zhihu-border)",
                            fontSize: 13,
                            lineHeight: 1.7,
                            whiteSpace: "pre-line"
                          }}
                        >
                          {isDegraded && aiRes.warning && (
                            <div
                              role="alert"
                              style={{
                                marginBottom: 8,
                                padding: "6px 10px",
                                borderRadius: 4,
                                background: "var(--zhihu-red-bg)",
                                color: "var(--zhihu-red)",
                                fontWeight: 600,
                                fontSize: 12
                              }}
                            >
                              {aiRes.warning}
                            </div>
                          )}
                          <div style={{ fontWeight: 600, color: isDegraded ? "var(--zhihu-orange)" : "var(--zhihu-blue)", marginBottom: 4 }}>
                            {isDegraded
                              ? "AI 引擎暂不可用（已降级为本地规则分析）"
                              : typeof aiRes.model === "string" && aiRes.model.startsWith("fallback:")
                              ? `备用 AI 风险与价值鉴定（${aiRes.model.slice("fallback:".length)}）`
                              : "AI 风险与价值鉴定"}
                          </div>
                          {aiRes.analysis}
                        </div>
                      )}

                      <div className="card-footer" style={{ marginTop: 12, gap: 14 }}>
                        <span className="card-vote-pill">▲ {fmtNum(item.voteup_count)}</span>
                        {item.upvote_time && <span className="stat">已赞同</span>}
                        {Boolean(item.in_favorites) && <span className="stat">已收藏</span>}
                        <span className="stat" style={{ fontSize: 12 }}>
                          {fmtDate(item.updated_time || item.created_time || item.last_seen_at)}
                        </span>
                        <div className="card-footer-actions">
                          <button
                            type="button"
                            className={`card-action-btn ${isDegraded ? "is-warn" : aiRes ? "is-active" : ""}`}
                            onClick={e => (isDegraded ? handleReassessAi(e, item.pk) : handleAiAssess(e, item.pk))}
                            disabled={Boolean(aiLoadingPks[item.pk])}
                          >
                            {aiLoadingPks[item.pk]
                              ? "鉴定中…"
                              : isDegraded
                              ? "重新鉴定"
                              : aiRes
                              ? "已鉴定"
                              : "AI 鉴定"}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                }}
              />
            )}
            {loading && currentList.length > 0 && <p className="loading-state">加载中...</p>}
            {currentHasMore && (
              <div style={{ textAlign: "center", padding: "12px 0" }}>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={loading}
                  onClick={() => loadFeed(isRiskTab, currentPage + 1)}
                >
                  {loading ? "加载中…" : `加载更多（已加载 ${currentList.length} / 共 ${currentTotal} 条）`}
                </button>
              </div>
            )}
            {!loading && !error && currentList.length === 0 && (
              <p className="empty-state">暂无相关回答记录</p>
            )}
          </div>
        );
      })()}
    </div>
  );
}

function FollowedUserDetail({ urlToken }: { urlToken: string }) {
  const handleBack = useSafeBack("/following");
  const cached = followingStore.userDetailCache[urlToken];
  const [data, setData] = useState<any>(cached?.data || null);
  const [page, setPage] = useState(cached?.page || 1);
  const [total, setTotal] = useState(cached?.total ?? (cached?.data?.total || 0));
  const [hasMore, setHasMore] = useState(Boolean(cached?.hasMore));
  const [onlyRisk, setOnlyRisk] = useState(false);
  const [loading, setLoading] = useState(!cached?.data);
  const [loadError, setLoadError] = useState("");
  const [toggling, setToggling] = useState(false);
  // 每次请求独立序号；onlyRisk 切换或 urlToken 改变后，旧响应不得覆盖新数据/loading/error
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const urlTokenRef = useRef(urlToken);
  urlTokenRef.current = urlToken;
  const onlyRiskRef = useRef(onlyRisk);
  onlyRiskRef.current = onlyRisk;
  const dataRef = useRef<any>(data);
  dataRef.current = data;

  useEffect(() => {
    const savedY = followingStore.userDetailCache[urlToken]?.scrollPosition || 0;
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
      if (followingStore.userDetailCache[urlToken]) {
        followingStore.userDetailCache[urlToken].scrollPosition = window.scrollY;
      }
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      window.removeEventListener("scroll", handleScroll);
    };
  }, [urlToken]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 卸载时作废在途请求，避免回包后继续 setState
      seqRef.current++;
    };
  }, []);

  const loadDetail = async (riskOnly = onlyRisk, targetPage = 1) => {
    const seq = ++seqRef.current;
    const gen = getStoreGeneration();
    const requestToken = urlToken;
    setLoading(true);
    setLoadError("");
    try {
      const res = await api<any>(
        `/api/following/users/${encodeURIComponent(requestToken)}?page=${targetPage}${riskOnly ? "&only_risk=1" : ""}`
      );
      if (seq !== seqRef.current || requestToken !== urlTokenRef.current) return;
      // 清除口令（clearAllStores）之后，旧响应不得回灌 userDetailCache
      if (gen !== getStoreGeneration()) return;
      // 网络错误走 catch；只有接口明确返回没有 user 时才提示未找到
      if (!res?.user) {
        delete followingStore.userDetailCache[requestToken];
        setData(null);
        setPage(1);
        setTotal(0);
        setHasMore(false);
        setLoadError("未找到该答主");
        return;
      }
      const incoming: any[] = Array.isArray(res.data) ? res.data : [];
      const prevItems: any[] = targetPage === 1 ? [] : (dataRef.current?.data || []);
      const seen = new Set(prevItems.map((x: any) => x.pk));
      const nextList =
        targetPage === 1
          ? incoming
          : [
              ...prevItems,
              ...incoming.filter((x: any) => {
                if (seen.has(x.pk)) return false;
                seen.add(x.pk);
                return true;
              })
            ];
      const nextTotal = typeof res.total === "number" ? res.total : nextList.length;
      const nextHasMore = incoming.length >= 50 && targetPage * 50 < nextTotal;
      const nextData = { ...res, data: nextList };
      dataRef.current = nextData;
      setData(nextData);
      setPage(targetPage);
      setTotal(nextTotal);
      setHasMore(nextHasMore);
      if (!riskOnly) {
        const existingEntry = followingStore.userDetailCache[requestToken];
        followingStore.userDetailCache[requestToken] = {
          data: nextData,
          page: targetPage,
          total: nextTotal,
          hasMore: nextHasMore,
          scrollPosition: existingEntry?.scrollPosition || 0,
          fetchedAt: targetPage === 1 ? Date.now() : (existingEntry?.fetchedAt ?? Date.now())
        };
      }
    } catch (e: any) {
      if (seq !== seqRef.current || requestToken !== urlTokenRef.current) return;
      setLoadError(e?.message || "加载答主详情失败");
    } finally {
      if (seq === seqRef.current && requestToken === urlTokenRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    const entry = followingStore.userDetailCache[urlToken];
    if (!onlyRisk && entry?.data) {
      // 命中缓存时先展示首屏，同时递增序号防旧请求覆写；若缓存已过期则后台重验证第 1 页（期间 loading=true 禁止分页并发交错）
      seqRef.current++;
      dataRef.current = entry.data;
      setData(entry.data);
      setPage(entry.page || 1);
      setTotal(entry.total ?? (entry.data?.total || 0));
      setHasMore(Boolean(entry.hasMore));
      setLoadError("");
      if (!isStoreFresh(entry.fetchedAt ?? 0)) {
        loadDetail(false, 1);
        return;
      }
      setLoading(false);
      return;
    }
    loadDetail(onlyRisk);
  }, [urlToken, onlyRisk]);

  const toggleFullMode = async () => {
    if (!data?.user) return;
    const u = data.user;
    const nextMode = u.sync_mode === "full" ? "default" : "full";
    const totalZhihu = (u.answer_count || 0) + (u.articles_count || 0);
    if (
      nextMode === "full" &&
      totalZhihu > 500 &&
      !window.confirm(
        `确定为「${u.name}」开启全量备份吗？\n\n该答主在知乎共有 ${u.answer_count} 篇回答 + ${u.articles_count} 篇文章（合计 ${totalZhihu} 篇），开启后后台计划任务将分批全量抓取。`
      )
    ) {
      return;
    }
    const requestToken = urlToken;
    setToggling(true);
    try {
      await postUserModeWithAuth(requestToken, nextMode);
      followingStore.users = [];
      followingStore.summary = null;
      followingStore.usersLoadedKey = "";
      delete followingStore.userDetailCache[requestToken];
      if (!mountedRef.current || requestToken !== urlTokenRef.current) return;
      // loadDetail 自己 catch 并展示 loadError，避免这里再弹一次“切换失败”
      await loadDetail(onlyRiskRef.current);
    } catch (e: any) {
      if (mountedRef.current && requestToken === urlTokenRef.current && e?.message !== "已取消密码验证") {
        alert(`切换失败: ${e?.message || e}`);
      }
    } finally {
      if (mountedRef.current && requestToken === urlTokenRef.current) {
        setToggling(false);
      }
    }
  };

  if (!data?.user) {
    if (loading) return <DetailSkeleton />;
    return (
      <div className="loading-state">
        <p style={{ marginBottom: 12 }}>{loadError || "未找到该答主"}</p>
        <ReadAuthNotice error={loadError} />
        <button
          type="button"
          className="btn-primary"
          onClick={() => loadDetail(onlyRisk)}
        >
          重试
        </button>
      </div>
    );
  }

  const u = data.user;
  const isFull = u.sync_mode === "full";
  const totalZhihu = (u.answer_count || 0) + (u.articles_count || 0);
  const backedTotal = data.backed_up_count ?? u.backed_up_count ?? data.total ?? 0;

  return (
    <div>
      <button type="button" className="back-fab" onClick={handleBack}>
        ← <span>返回</span>
      </button>

      {loadError && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 10 }}>
          <span>{loadError}</span>
          <button type="button" className="btn-ghost" disabled={loading} onClick={() => loadDetail(onlyRisk)}>
            {loading ? "重试中…" : "重试"}
          </button>
          {/* 已有缓存数据时受保护刷新返回 401，同样要给私有读引导 */}
          <ReadAuthNotice error={loadError} />
        </div>
      )}

      <div className="card" style={{ marginBottom: 10 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            {u.avatar_url && (
              <img
                src={u.avatar_url}
                alt=""
                referrerPolicy="no-referrer"
                loading="lazy"
                decoding="async"
                style={{ width: 56, height: 56, borderRadius: "50%", objectFit: "cover" }}
              />
            )}
            <div>
              <h1 style={{ fontSize: 20, margin: 0 }}>{u.name}</h1>
              {u.headline && <p style={{ margin: "4px 0 0", color: "var(--zhihu-meta)", fontSize: 13 }}>{u.headline}</p>}
              <p style={{ margin: "6px 0 0", color: "var(--zhihu-meta)", fontSize: 12 }}>
                知乎总计：{u.answer_count || 0} 篇回答 + {u.articles_count || 0} 篇文章（共 {totalZhihu} 篇） · 当前已备份 {backedTotal} 篇
              </p>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
            <button
              type="button"
              className={isFull ? "btn-secondary" : "btn-primary"}
              disabled={toggling}
              onClick={toggleFullMode}
            >
              {toggling
                ? "保存中…"
                : isFull
                ? `已设全量备份（共 ${totalZhihu} 篇）· 点击切回精选`
                : `开启全量备份（将抓取全部 ${totalZhihu} 篇）`}
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setPage(1);
                setHasMore(false);
                setData((prev: any) => (prev ? { ...prev, data: [] } : null));
                setOnlyRisk(v => !v);
              }}
              style={{ fontSize: 12, padding: "5px 10px" }}
            >
              {onlyRisk ? "显示全部已备份回答" : "只看该答主高危易和谐回答"}
            </button>
          </div>
        </div>
      </div>

      <div className="cards">
        <VirtualList
          items={data.data || []}
          getKey={getFollowingContentKey}
          estimateHeight={156}
          className="cards"
          renderItem={(item: any) => {
            const titleText = item.question_title || item.title;
            const excerptText = item.excerpt && !isDuplicateExcerpt(titleText, item.excerpt)
              ? stripHtmlToText(item.excerpt, 150)
              : "";
            return (
              <Link className="card" to={`/contents/${encodeURIComponent(item.pk)}`}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
                  <h3 style={{ margin: 0, flex: "1 1 240px" }}>{titleText}</h3>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <RiskBadges item={item} />
                  </div>
                </div>
                {excerptText && <p className="card-excerpt">{excerptText}</p>}
                <div className="card-footer">
                  <span className="card-vote-pill">
                    ▲ {fmtNum(item.voteup_count)}
                  </span>
                  {item.upvote_time && (
                    <span className="detail-tag blue">
                      我赞同于 {fmtDate(item.upvote_time)}
                    </span>
                  )}
                  {Boolean(item.in_favorites) && (
                    <span className="detail-tag" style={{ background: "var(--zhihu-green-bg)", color: "var(--zhihu-green)" }}>
                      收藏中
                    </span>
                  )}
                  <span className="footer-right">
                    {fmtDate(item.updated_time || item.created_time || item.last_seen_at)}
                  </span>
                </div>
              </Link>
            );
          }}
        />
        {loading && <p className="loading-state">加载中...</p>}
        {hasMore && (
          <div style={{ textAlign: "center", padding: "12px 0" }}>
            <button
              type="button"
              className="btn-primary"
              disabled={loading}
              onClick={() => loadDetail(onlyRisk, page + 1)}
            >
              {loading ? "加载中…" : `加载更多（已加载 ${(data.data || []).length} / 共 ${total} 条）`}
            </button>
          </div>
        )}
        {!loading && !loadError && (data.data || []).length === 0 && (
          <p className="empty-state">
            {onlyRisk ? "该答主暂无命中高危易和谐特征的已备份回答" : "暂未收录该答主的回答，下次自动同步时将按所选策略抓取"}
          </p>
        )}
      </div>
    </div>
  );
}
