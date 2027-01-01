import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { FeedCardSkeleton, StatGridSkeleton, TimelineSkeleton } from "../components/Skeleton.js";
import { api, isReadAuthError } from "../lib/api.js";
import { formatDateTimeZh, formatSourceType, stripHtmlToText } from "../lib/format.js";
import { dashboardStore, getCollectionMutationGeneration, getStoreGeneration, isStoreFresh } from "../lib/store.js";

function fmtStatNum(val: unknown): { display: string; full: string } {
  const n = Number(val) || 0;
  const full = n.toLocaleString("zh-CN");
  if (n >= 1_000_000) {
    return { display: `${(n / 10_000).toFixed(1).replace(/\.0$/, "")} 万`, full };
  }
  return { display: full, full };
}

function fmtCompact(val: unknown): string {
  const n = Number(val) || 0;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, "")} 万`;
  return String(n);
}

function getEventTone(eventType: string): string {
  const t = String(eventType || "").toLowerCase();
  if (t.includes("delete") || t.includes("remove")) return "is-delete";
  if (t.includes("create") || t.includes("new") || t.includes("add")) return "is-add";
  if (t.includes("update") || t.includes("edit") || t.includes("collapse")) return "is-update";
  return "";
}

function getDateGroupLabel(raw: unknown): string {
  if (!raw) return "较早";
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) return "较早";
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const itemStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((todayStart - itemStart) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === now.getFullYear() ? `${mm}月${dd}日` : `${d.getFullYear()}-${mm}-${dd}`;
}

function fmtTimeShort(raw: unknown): string {
  if (raw == null || raw === "") return "";
  const d = typeof raw === "number" ? new Date(raw) : new Date(String(raw));
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export default function DashboardPage() {
  const [stats, setStats] = useState<any>(dashboardStore.stats);
  const [changes, setChanges] = useState<any[]>(dashboardStore.changes);
  const [recent, setRecent] = useState<any[]>(dashboardStore.recent);
  const [statsLoading, setStatsLoading] = useState(!dashboardStore.stats);
  const [changesLoading, setChangesLoading] = useState(dashboardStore.changes.length === 0);
  const [recentLoading, setRecentLoading] = useState(dashboardStore.recent.length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const [statsError, setStatsError] = useState("");
  const [changesError, setChangesError] = useState("");
  const [recentError, setRecentError] = useState("");
  const [updatedAt, setUpdatedAt] = useState(dashboardStore.fetchedAt);
  const reqSeqRef = useRef(0);

  const loadAll = useCallback((forceFresh = false, retriesLeft = 2) => {
    const seq = ++reqSeqRef.current;
    const gen = getStoreGeneration();
    const mutGen = getCollectionMutationGeneration();
    if (forceFresh) {
      setRefreshing(true);
    } else {
      if (!dashboardStore.stats) setStatsLoading(true);
      if (dashboardStore.changes.length === 0) setChangesLoading(true);
      if (dashboardStore.recent.length === 0) setRecentLoading(true);
    }
    setStatsError("");
    setChangesError("");
    setRecentError("");

    let pending = 3;
    let successCount = 0;
    let retried = false;
    const checkMutatedOrRetry = () => {
      if (mutGen === getCollectionMutationGeneration()) return false;
      if (!retried && reqSeqRef.current === seq) {
        retried = true;
        if (retriesLeft > 0) {
          loadAll(true, retriesLeft - 1);
        } else {
          setStatsError("收藏记录刚发生变化，请点击刷新");
        }
      }
      return true;
    };
    const doneOne = () => {
      pending -= 1;
      if (pending <= 0 && reqSeqRef.current === seq) {
        setRefreshing(false);
        if (successCount === 3 && gen === getStoreGeneration() && mutGen === getCollectionMutationGeneration()) {
          const ts = Date.now();
          dashboardStore.fetchedAt = ts;
          setUpdatedAt(ts);
        }
      }
    };

    api<any>(forceFresh ? "/api/stats?fresh=1" : "/api/stats")
      .then(res => {
        if (reqSeqRef.current !== seq || gen !== getStoreGeneration()) return;
        if (checkMutatedOrRetry()) return;
        successCount += 1;
        dashboardStore.stats = res;
        setStats(res);
      })
      .catch(e => {
        if (reqSeqRef.current === seq) setStatsError(e?.message || "统计数据加载失败");
      })
      .finally(() => {
        if (reqSeqRef.current === seq) setStatsLoading(false);
        doneOne();
      });

    api<{ data: any[] }>("/api/changes?limit=24&exclude_comments=true")
      .then(res => {
        if (reqSeqRef.current !== seq || gen !== getStoreGeneration()) return;
        if (checkMutatedOrRetry()) return;
        successCount += 1;
        const rows = Array.isArray(res?.data) ? res.data : [];
        dashboardStore.changes = rows;
        setChanges(rows);
      })
      .catch(e => {
        if (reqSeqRef.current === seq) setChangesError(e?.message || "变更记录加载失败");
      })
      .finally(() => {
        if (reqSeqRef.current === seq) setChangesLoading(false);
        doneOne();
      });

    api<{ data: any[] }>("/api/contents?limit=8&page=1")
      .then(res => {
        if (reqSeqRef.current !== seq || gen !== getStoreGeneration()) return;
        if (checkMutatedOrRetry()) return;
        successCount += 1;
        const rows = (Array.isArray(res?.data) ? res.data : []).slice(0, 8);
        dashboardStore.recent = rows;
        setRecent(rows);
      })
      .catch(e => {
        if (reqSeqRef.current === seq) setRecentError(e?.message || "最近收录加载失败");
      })
      .finally(() => {
        if (reqSeqRef.current === seq) setRecentLoading(false);
        doneOne();
      });
  }, []);

  useEffect(() => {
    const hasAll = Boolean(dashboardStore.stats) && dashboardStore.changes.length > 0 && dashboardStore.recent.length > 0;
    if (!hasAll || !isStoreFresh(dashboardStore.fetchedAt)) {
      loadAll(false);
    }
    return () => {
      reqSeqRef.current += 1;
    };
  }, [loadAll]);

  const groupedChanges = useMemo(() => {
    const groups: Array<{ label: string; items: any[] }> = [];
    const byLabel = new Map<string, any[]>();
    for (const item of changes) {
      const label = getDateGroupLabel(item.created_at);
      let list = byLabel.get(label);
      if (!list) {
        list = [];
        byLabel.set(label, list);
        groups.push({ label, items: list });
      }
      list.push(item);
    }
    return groups;
  }, [changes]);

  const errorList = [statsError, changesError, recentError].filter(Boolean);
  const firstAuthError = [statsError, changesError, recentError].find(isReadAuthError) || "";
  const needReadAuth = Boolean(firstAuthError);

  const statCards = useMemo(() => {
    if (!stats) return [];
    const totalContents = fmtStatNum(stats.total_contents);
    const totalComments = fmtStatNum(stats.total_comments);
    const totalCollections = fmtStatNum(stats.total_collections);
    const totalUpvotes = fmtStatNum(stats.total_upvotes);
    const totalFollowed = fmtStatNum(stats.total_followed_users);
    const totalContentsNum = Number(stats.total_contents) || 0;
    const totalAnswersNum = Number(stats.total_answers) || 0;
    const totalArticlesNum = Number(stats.total_articles) || 0;
    const totalPinsNum =
      stats.total_pins != null
        ? Number(stats.total_pins) || 0
        : Math.max(0, totalContentsNum - totalAnswersNum - totalArticlesNum);
    return [
      {
        to: "/contents",
        label: "总收录内容",
        num: totalContents.display,
        title: `总收录内容：${totalContents.full}`,
        sub: totalPinsNum > 0
          ? `回答 ${fmtCompact(totalAnswersNum)} · 文章 ${fmtCompact(totalArticlesNum)} · 想法 ${fmtCompact(totalPinsNum)}`
          : `回答 ${fmtCompact(totalAnswersNum)} · 文章 ${fmtCompact(totalArticlesNum)}`
      },
      {
        to: "/changes?tab=comments",
        label: "总评论数",
        num: totalComments.display,
        title: `总评论数：${totalComments.full}`,
        sub: "查看评论变更记录"
      },
      {
        to: "/collections",
        label: "追踪收藏夹",
        num: totalCollections.display,
        title: `追踪收藏夹：${totalCollections.full}`,
        sub: `含 ${fmtCompact(stats.total_collection_items)} 条收藏条目`
      },
      {
        to: "/contents?tab=upvotes",
        label: "赞同记录",
        num: totalUpvotes.display,
        title: `赞同记录：${totalUpvotes.full}`,
        sub: "浏览我赞同的内容"
      },
      {
        to: "/following",
        label: "关注答主",
        num: totalFollowed.display,
        title: `关注答主：${totalFollowed.full}`,
        sub: stats.my_answers_count != null
          ? `我的回答 ${fmtCompact(stats.my_answers_count)}`
          : "查看答主与动态流"
      }
    ];
  }, [stats]);

  return (
    <div>
      <div className="page-header">
        <div className="page-header-main">
          <h1 className="page-title">
            知识库概览
            {updatedAt > 0 && fmtTimeShort(updatedAt) && (
              <span className="dash-subtitle">更新于 {fmtTimeShort(updatedAt)}</span>
            )}
          </h1>
          <p className="page-subtitle">快速查看收录统计、最近更新内容与核心变更流水</p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn-ghost"
            disabled={refreshing || (statsLoading && changesLoading && recentLoading)}
            onClick={() => loadAll(true)}
          >
            {refreshing ? "刷新中…" : "↻ 刷新"}
          </button>
        </div>
      </div>

      {errorList.length > 0 && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14 }}>
          数据加载失败：{errorList.join("；")}
          {/* 私有读引导统一复用共享组件，避免各页文案/样式漂移 */}
          <ReadAuthNotice error={firstAuthError || errorList[0]} />
          {!needReadAuth && (
            <div style={{ color: "var(--zhihu-meta)", fontSize: 12, marginTop: 6 }}>
              常见原因是 Worker 未部署、D1 未初始化，或 CORS 里没放行当前域名。
            </div>
          )}
        </div>
      )}

      {statsLoading && !stats ? (
        <StatGridSkeleton count={5} />
      ) : stats ? (
        <div className="stat-grid">
          {statCards.map(card => (
            <Link key={card.label} to={card.to} className="stat-card" title={card.title}>
              <div className="stat-card-top">
                <span className="label">{card.label}</span>
                <span className="stat-arrow" aria-hidden="true">→</span>
              </div>
              <div className="num">{card.num}</div>
              <div className="sub">{card.sub}</div>
            </Link>
          ))}
        </div>
      ) : null}

      <div className="dash-columns">
        <section className="card">
          <div className="dash-section-head">
            <h2>最近收录内容</h2>
            <Link to="/contents" className="dash-more-link">全部内容 →</Link>
          </div>
          {recentLoading && recent.length === 0 ? (
            <FeedCardSkeleton count={4} compact />
          ) : recent.length > 0 ? (
            <ul className="recent-list">
              {recent.map(item => (
                <li key={item.pk} className="recent-item">
                  <Link to={`/contents/${encodeURIComponent(item.pk)}`}>
                    <div className="recent-title">
                      {item.title || item.question_title || item.pk}
                    </div>
                    <div className="recent-meta">
                      {item.source_type && (
                        <span className="detail-tag blue" style={{ marginRight: 0, fontSize: 11, padding: "1px 6px" }}>
                          {formatSourceType(item.source_type)}
                        </span>
                      )}
                      {item.is_deleted === 1 && (
                        <span className="detail-tag red" style={{ marginRight: 0, fontSize: 11, padding: "1px 6px" }}>
                          已删除
                        </span>
                      )}
                      {item.author_name && <span>{item.author_name}</span>}
                      <span>▲ {fmtCompact(item.voteup_count)}</span>
                      <span>评论 {fmtCompact(item.comment_count)}</span>
                      <span style={{ marginLeft: "auto" }}>
                        {formatDateTimeZh(item.updated_time || item.last_seen_at)}
                      </span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          ) : !recentError ? (
            <p className="empty-state" style={{ padding: "32px 12px" }}>暂无收录内容</p>
          ) : null}
        </section>

        <section className="card">
          <div className="dash-section-head">
            <h2>
              核心变更动态
              <span style={{ fontSize: 12, color: "var(--zhihu-meta)", fontWeight: 400 }}>不含评论</span>
            </h2>
            <Link to="/changes?tab=core" className="dash-more-link">全部变更 →</Link>
          </div>
          {changesLoading && changes.length === 0 ? (
            <TimelineSkeleton count={6} />
          ) : groupedChanges.length > 0 ? (
            <div>
              {groupedChanges.map(group => (
                <div key={group.label} className="timeline-group">
                  <div className="timeline-date-label">{group.label}</div>
                  <ul className="timeline">
                    {group.items.map(item => {
                      const tone = getEventTone(item.event_type);
                      const cleanSummary = stripHtmlToText(item.summary);
                      const rowBody = (
                        <>
                          <span className={`event-pill ${tone}`}>{item.event_type}</span>
                          <span className="event-summary" title={cleanSummary}>{cleanSummary}</span>
                          <span className="event-time">{fmtTimeShort(item.created_at)}</span>
                        </>
                      );
                      return (
                        <li key={item.id}>
                          {item.content_pk ? (
                            <Link
                              to={`/contents/${encodeURIComponent(item.content_pk)}`}
                              className="timeline-link"
                            >
                              {rowBody}
                            </Link>
                          ) : (
                            rowBody
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          ) : !changesError ? (
            <p className="empty-state" style={{ padding: "32px 12px" }}>暂无变更记录</p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
