import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { FeedCardSkeleton } from "../components/Skeleton.js";
import { assessContentRisk } from "../lib/ai-assess.js";
import { formatDateZh, isDuplicateExcerpt, stripHtmlToText, stripLeadingEmoji } from "../lib/format.js";
import { getStoreGeneration, isStoreFresh, recommendStore } from "../lib/store.js";

const fmtNum = (n: any) => {
  const num = Number(n) || 0;
  if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
  return String(num);
};

const fmtDate = (val: any) => formatDateZh(val);

export default function RecommendPage() {
  const [channel, setChannel] = useState<"mix" | "risk" | "authors" | "classic">(recommendStore.channel);
  const [items, setItems] = useState<any[]>(recommendStore.items);
  const [stats, setStats] = useState<any>(recommendStore.stats);
  const [loading, setLoading] = useState(recommendStore.items.length === 0);
  const [error, setError] = useState("");
  const [aiResults, setAiResults] = useState<Record<string, any>>(() => ({ ...recommendStore.aiCache }));
  const [aiLoadingPks, setAiLoadingPks] = useState<Record<string, boolean>>({});
  const aiLoadingSetRef = useRef<Set<string>>(new Set());
  const [similarMap, setSimilarMap] = useState<Record<string, any[]>>(() => ({ ...recommendStore.similarCache }));
  const [similarLoadingPks, setSimilarLoadingPks] = useState<Record<string, boolean>>({});
  const [similarError, setSimilarError] = useState<Record<string, string>>({});
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);
  // 每个 pk 独立序号：并行查找不同条目时，旧响应/旧 finally 不得覆盖新结果或清掉别人的 loading
  const similarSeqRef = useRef<Record<string, number>>({});

  useEffect(() => {
    window.scrollTo(0, recommendStore.scrollPosition);
    const handleScroll = () => {
      recommendStore.scrollPosition = window.scrollY;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 卸载时作废在途请求：旧回包不得再 setState 或写回共享 store
      reqIdRef.current++;
      for (const pk of Object.keys(similarSeqRef.current)) {
        similarSeqRef.current[pk] += 1;
      }
    };
  }, []);

  const fetchRecommend = async (ch = channel, newSeed = Date.now()) => {
    const myReqId = ++reqIdRef.current;
    const gen = getStoreGeneration();
    setLoading(true);
    setError("");
    try {
      const res = await api<{ data: any[]; stats: any; seed: number }>(
        `/api/recommend?channel=${ch}&seed=${newSeed}&limit=20`
      );
      if (myReqId !== reqIdRef.current) return;
      // 清除口令（clearAllStores）之后，旧响应不得把数据回灌进共享 store
      if (gen !== getStoreGeneration()) return;
      setItems(res.data || []);
      setStats(res.stats || null);
      recommendStore.channel = ch;
      recommendStore.seed = newSeed;
      recommendStore.items = res.data || [];
      recommendStore.stats = res.stats || null;
      recommendStore.fetchedAt = Date.now();
    } catch (e: any) {
      if (myReqId !== reqIdRef.current) return;
      setError(e?.message || "加载推荐流失败");
    } finally {
      if (myReqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (items.length === 0 || !isStoreFresh(recommendStore.fetchedAt)) {
      fetchRecommend(channel, items.length === 0 ? recommendStore.seed : Date.now());
    }
  }, []);

  const handleChannelChange = (ch: "mix" | "risk" | "authors" | "classic") => {
    setChannel(ch);
    setItems([]);
    recommendStore.scrollPosition = 0;
    window.scrollTo(0, 0);
    fetchRecommend(ch, Date.now());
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
      errorPrefix: "AI 风险鉴定失败",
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
      errorPrefix: "AI 风险鉴定失败",
      isMountedRef: mountedRef
    });
  };

  const handleFindSimilar = async (e: React.MouseEvent, pk: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (similarMap[pk]) {
      delete recommendStore.similarCache[pk];
      setSimilarMap(prev => {
        const copy = { ...prev };
        delete copy[pk];
        return copy;
      });
      return;
    }
    if (similarLoadingPks[pk]) return;
    const seq = (similarSeqRef.current[pk] || 0) + 1;
    similarSeqRef.current[pk] = seq;
    const gen = getStoreGeneration();
    setSimilarLoadingPks(prev => ({ ...prev, [pk]: true }));
    setSimilarError(prev => {
      if (!prev[pk]) return prev;
      const next = { ...prev };
      delete next[pk];
      return next;
    });
    try {
      const res = await api<{ data: any[] }>(`/api/recommend/similar/${encodeURIComponent(pk)}`);
      if (similarSeqRef.current[pk] !== seq) return;
      // 清除口令（clearAllStores）之后，旧响应不得回灌 similarCache
      if (gen !== getStoreGeneration()) return;
      // store 写入必须在 updater 之外：updater 必须是纯函数（StrictMode 会双调用）
      const rows = Array.isArray(res?.data) ? res.data : [];
      recommendStore.similarCache[pk] = rows;
      setSimilarMap({ ...recommendStore.similarCache });
    } catch (err: any) {
      if (similarSeqRef.current[pk] !== seq) return;
      setSimilarError(prev => ({ ...prev, [pk]: err?.message || "查找相似回答失败" }));
    } finally {
      // 只结束自己这个 pk 的 loading；并行查找其它条目时不能被旧请求提前清掉
      if (similarSeqRef.current[pk] === seq) {
        setSimilarLoadingPks(prev => {
          if (!prev[pk]) return prev;
          const next = { ...prev };
          delete next[pk];
          return next;
        });
      }
    }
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
          <h1 className="page-title">推荐与风控</h1>
          <p className="page-subtitle">
            按赞同、收藏与关注偏好做规则召回
            {stats ? ` · 候选池高危 ${stats.high_risk_count} 篇 · 中危 ${stats.medium_risk_count} 篇` : ""}
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={loading}
            onClick={() => fetchRecommend(channel, Date.now())}
          >
            {loading ? "刷新中…" : "换一批"}
          </button>
        </div>
      </div>

      <div className="tab-bar">
        <button
          className={`tab ${channel === "mix" ? "active" : ""}`}
          onClick={() => handleChannelChange("mix")}
        >
          猜你想看
        </button>
        <button
          className={`tab ${channel === "risk" ? "active" : ""}`}
          onClick={() => handleChannelChange("risk")}
        >
          高危预警{stats?.high_risk_count ? ` (${stats.high_risk_count})` : ""}
        </button>
        <button
          className={`tab ${channel === "authors" ? "active" : ""}`}
          onClick={() => handleChannelChange("authors")}
        >
          关注偏爱
        </button>
        <button
          className={`tab ${channel === "classic" ? "active" : ""}`}
          onClick={() => handleChannelChange("classic")}
        >
          深度精选
        </button>
      </div>

      <div className="cards">
        {items.map(item => {
          const tags: string[] = Array.isArray(item.risk_tags)
            ? item.risk_tags.map((t: string) => stripLeadingEmoji(t)).filter(Boolean)
            : [];
          const reasonText = stripLeadingEmoji(item.recommend_reason);
          const titleText = item.question_title || item.title || item.pk;
          const excerptText = item.excerpt && !isDuplicateExcerpt(titleText, item.excerpt)
            ? stripHtmlToText(item.excerpt, 150)
            : "";
          const aiRes = aiResults[item.pk];
          const isDegraded = Boolean(aiRes?.degraded);
          return (
            <article className="card" key={item.pk}>
              <Link className="card-main-link" to={`/contents/${encodeURIComponent(item.pk)}`}>
                <div className="card-eyebrow">
                  {reasonText && (
                    <span className={`quiet-pill ${item.risk_level === "high" ? "is-red" : "is-blue"}`}>
                      {reasonText}
                    </span>
                  )}
                  {item.risk_score >= 28 && (
                    <span className={`quiet-pill ${item.risk_level === "high" ? "is-red" : "is-orange"}`}>
                      风险 {item.risk_score} 分
                    </span>
                  )}
                  {tags[0] && <span>{tags[0]}</span>}
                </div>

                <h3 style={{ marginBottom: 8 }}>{titleText}</h3>

                {item.author_name && (
                  <div className="card-author">
                    {item.author_avatar && <img src={item.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />}
                    <span className="author-name">{item.author_name}</span>
                    {item.author_headline && <span className="author-headline">{item.author_headline}</span>}
                  </div>
                )}

                {excerptText && <p className="card-excerpt">{excerptText}</p>}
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
                      : `AI 风险与价值鉴定${aiRes.model ? `（${aiRes.model}）` : ""}`}
                  </div>
                  {aiRes.analysis}
                </div>
              )}

              {similarMap[item.pk] && (
                <div
                  style={{
                    marginTop: 10,
                    padding: "10px 14px",
                    borderRadius: 6,
                    background: "var(--zhihu-surface-subtle)",
                    border: "1px solid var(--zhihu-border-light)",
                    fontSize: 13
                  }}
                >
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>库内关联 / 相似回答</div>
                  {similarMap[item.pk].length === 0 ? (
                    <div style={{ color: "var(--zhihu-meta)" }}>未找到其他相似回答</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {similarMap[item.pk].map((s: any) => {
                        const targetTo = `/contents/${encodeURIComponent(s.pk)}`;
                        return (
                          <Link
                            key={s.pk}
                            to={targetTo}
                            style={{ color: "var(--zhihu-blue)", cursor: "pointer", display: "flex", justifyContent: "space-between", gap: 8 }}
                          >
                            <span>
                              [{s.relation_type}] {s.question_title || s.title} — {s.author_name || "匿名"}
                            </span>
                            <span style={{ color: "var(--zhihu-meta)", flexShrink: 0 }}>▲ {fmtNum(s.voteup_count)}</span>
                          </Link>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {similarError[item.pk] && (
                <div
                  style={{
                    marginTop: 10,
                    padding: "10px 14px",
                    borderRadius: 6,
                    background: "var(--zhihu-red-bg)",
                    color: "var(--zhihu-red)",
                    fontSize: 13
                  }}
                >
                  找相似失败：{similarError[item.pk]}
                  <ReadAuthNotice error={similarError[item.pk]} />
                </div>
              )}

              <div className="card-footer" style={{ marginTop: 12, gap: 14 }}>
                <span className="card-vote-pill">▲ {fmtNum(item.voteup_count)}</span>
                {item.upvote_time && <span className="stat">已赞同</span>}
                {Boolean(item.in_favorites) && <span className="stat">已收藏</span>}
                <span className="stat" style={{ fontSize: 12 }}>
                  {fmtDate(item.upvote_time || item.updated_time || item.last_seen_at)}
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
                  <button
                    type="button"
                    className="card-action-btn"
                    onClick={e => handleFindSimilar(e, item.pk)}
                    disabled={Boolean(similarLoadingPks[item.pk])}
                  >
                    {similarLoadingPks[item.pk] ? "查找中…" : similarMap[item.pk] ? "收起相似" : "找相似"}
                  </button>
                </div>
              </div>
            </article>
          );
        })}
        {loading && items.length === 0 && <FeedCardSkeleton count={4} />}
        {loading && items.length > 0 && <p className="loading-state">正在智能召回推荐内容...</p>}
        {!loading && !error && items.length === 0 && (
          <p className="empty-state">当前频道暂无推荐内容</p>
        )}
      </div>
    </div>
  );
}
