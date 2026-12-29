import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { api, fetchRootComments } from "../lib/api.js";
import { formatDateTimeZh, formatSourceType } from "../lib/format.js";
import { useSafeBack } from "../lib/navigation.js";
import { sanitizeHtml } from "../lib/sanitize.js";
import CommentTree from "../components/CommentTree.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { DetailSkeleton, TimelineSkeleton } from "../components/Skeleton.js";

const fmtNum = (n: any) => {
  const num = Number(n) || 0;
  if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, "") + " 万";
  return String(num);
};

function formatCommentStatusTag(status: "closed" | "restricted", rawText: unknown): string {
  const base = status === "closed" ? "评论区已关闭" : "评论权限受限";
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text || text === base) return base;
  return `${base}：${text}`;
}

export default function ContentDetailPage() {
  const { pk = "" } = useParams();
  const handleBack = useSafeBack("/contents");
  const [detail, setDetail] = useState<any>(null);
  const [comments, setComments] = useState<any[]>([]);
  const [commentsHasMore, setCommentsHasMore] = useState<boolean | undefined>(undefined);
  // 多源扫描护栏截断时首页可能返回空页 + nextCursor：必须透传给 CommentTree 才能继续推进
  const [commentsNextCursor, setCommentsNextCursor] = useState<string | undefined>(undefined);
  // 首页本身是降级页时，CommentTree 必须把主库行当临时行（不计入已确认基线）
  const [commentsDegraded, setCommentsDegraded] = useState(false);
  const [syncMsg, setSyncMsg] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // 评论单独维护错误/加载态：评论接口挂了不能把整篇正文一起判死
  const [commentError, setCommentError] = useState("");
  const [commentLoading, setCommentLoading] = useState(false);
  // 每次切换 pk 自增，旧请求回来时据此丢弃，避免串台
  const requestIdRef = useRef(0);
  // 评论重试独立序号：避免连续点击“重试加载评论”时并发竞态覆写
  const commentReqSeqRef = useRef(0);

  // 云端 /sync-comments-live 已加 Bearer 鉴权（浏览器不该持有 API_SECRET），
  // 而且 Cloudflare 的出站 IP 抓知乎会被风控。抓取统一交给 Apify。
  // 这里不再发请求，避免必然 401 被误读成「Cookie 失效」。
  const syncCommentsLive = async () => {
    setSyncMsg("评论由 Apify 同步。需要立即刷新，请在 Apify 控制台运行 Actor。");
  };

  // 实时刷新统计数字已移除：云端 /sync-live 需要 Bearer 鉴权，
  // 且 CF 出站抓知乎不可用。统计由 Apify 同步时一并更新。

  const loadRootComments = useCallback(async (reqId: number, signal?: AbortSignal) => {
    const commentSeq = ++commentReqSeqRef.current;
    setCommentError("");
    setCommentLoading(true);
    try {
      const res = await fetchRootComments(pk, { limit: 20, offset: 0, signal });
      if (requestIdRef.current !== reqId || commentReqSeqRef.current !== commentSeq) return;
      setComments(res.data || []);
      setCommentsHasMore(typeof res.hasMore === "boolean" ? res.hasMore : undefined);
      // degraded 时后端本就不签发 nextCursor，这里自然为 undefined
      setCommentsNextCursor(typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined);
      setCommentsDegraded(Boolean(res.degraded));
    } catch (e: any) {
      if (requestIdRef.current !== reqId || commentReqSeqRef.current !== commentSeq || signal?.aborted) return;
      setCommentError(e?.message || "评论加载失败");
    } finally {
      if (requestIdRef.current === reqId && commentReqSeqRef.current === commentSeq) setCommentLoading(false);
    }
  }, [pk]);

  useEffect(() => {
    if (!pk) return;
    const reqId = ++requestIdRef.current;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    setDetail(null);
    setComments([]);
    setCommentsHasMore(undefined);
    setCommentsNextCursor(undefined);
    setCommentsDegraded(false);
    setSyncMsg("");
    setLoading(true);
    setError("");
    setCommentError("");

    // 正文与评论解耦：任一失败只影响自己那一块
    api(`/api/contents/${encodeURIComponent(pk)}`, controller ? { signal: controller.signal } : undefined)
      .then(res => {
        if (requestIdRef.current === reqId) setDetail(res);
      })
      .catch(e => {
        if (requestIdRef.current === reqId && !controller?.signal.aborted) {
          setError(e?.message || "加载失败");
        }
      })
      .finally(() => {
        if (requestIdRef.current === reqId) setLoading(false);
      });

    loadRootComments(reqId, controller?.signal);
    return () => {
      requestIdRef.current++;
      commentReqSeqRef.current++;
      controller?.abort();
    };
  }, [pk, loadRootComments]);

  // 不再自动触发实时同步：
  // 1) 云端 /sync-live 现在要求 Bearer 鉴权，浏览器不该持有 API_SECRET；
  // 2) Cloudflare 的出站 IP 抓知乎基本会被风控，这条路本来就不通。
  // 抓取统一交给 Apify（右上角「同步」按钮触发），这里只做展示。
  // 需要手动刷新时用页面上的按钮。

  useEffect(() => {
    if (comments.length === 0 || !window.location.hash) return;
    const id = window.location.hash.slice(1);
    if (!id.startsWith("comment-")) return;
    let cancelled = false;
    let attempts = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const scheduleTimer = (fn: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!cancelled) fn();
      }, ms);
      timers.add(timer);
    };

    const tryScroll = () => {
      if (cancelled) return;
      const el = document.getElementById(id);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.style.backgroundColor = "var(--zhihu-blue-bg)";
        el.style.transition = "background-color 0.5s";
        scheduleTimer(() => {
          el.style.backgroundColor = "transparent";
        }, 2000);
      } else if (attempts < 20) {
        attempts++;
        scheduleTimer(tryScroll, 100);
      }
    };

    scheduleTimer(tryScroll, 300);
    return () => {
      cancelled = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, [comments]);

  if (loading) return <DetailSkeleton />;
  if (error) {
    return (
      <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14 }}>
        内容加载失败：{error}
        <ReadAuthNotice error={error} />
      </div>
    );
  }
  if (!detail?.content) return <div className="empty-state">内容不存在，或已被删除。</div>;

  const c = detail.content;
  const editTime = formatDateTimeZh(c.updated_time);

  return (
    <>
      <button type="button" className="back-fab" onClick={handleBack}>
        ← <span>返回</span>
      </button>

      <div className="card">
        <h1 className="question-title">{c.title || c.question_title || c.pk}</h1>

        <div style={{ marginBottom: 12, display: "flex", flexWrap: "wrap", gap: "6px 0" }}>
          <span className="detail-tag blue">{formatSourceType(c.source_type)}</span>
          {c.is_deleted === 1 && <span className="detail-tag red">已删除</span>}
          {c.is_collapsed === 1 && (
            <span className="detail-tag orange" title={c.collapse_reason || undefined}>
              {c.collapse_reason ? `已折叠：${c.collapse_reason}` : "该回答被建议折叠"}
            </span>
          )}
          {c.comment_status === "closed" && (
            <span className="detail-tag red">{formatCommentStatusTag("closed", c.comment_status_text)}</span>
          )}
          {c.comment_status === "restricted" && (
            <span className="detail-tag orange">{formatCommentStatusTag("restricted", c.comment_status_text)}</span>
          )}
          {c.is_labeled === 1 && <span className="detail-tag orange">存在争议/特定标签</span>}
        </div>

        {c.author_name && (
          <div className="author-card">
            {c.author_avatar && <img src={c.author_avatar} alt="" referrerPolicy="no-referrer" />}
            <div className="author-info">
              <div className="author-name">{c.author_name}</div>
              {c.author_headline && <div className="author-headline">{c.author_headline}</div>}
            </div>
          </div>
        )}

        <div 
          className="content-body"
          dangerouslySetInnerHTML={{ __html: sanitizeHtml(c.content_html) }} 
        />
        {!c.content_html && c.content_md ? (
          <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit" }}>{c.content_md}</pre>
        ) : null}

        {editTime && <div className="edit-time">编辑于 {editTime}</div>}

        <div className="action-bar">
          <span className="vote-btn">▲ 赞同 <span className="stat-num">{fmtNum(c.voteup_count)}</span></span>
          <span className="stat">评论 <span className="stat-num">{fmtNum(c.comment_count)}</span></span>
          <span className="stat">收藏 <span className="stat-num">{fmtNum(c.favorite_count)}</span></span>
          {Number(c.visit_count) > 0 && <span className="stat">浏览 <span className="stat-num">{fmtNum(c.visit_count)}</span></span>}
        </div>
      </div>

      {detail.versions && detail.versions.length > 1 && (
        <div className="card">
          <h2 style={{ fontSize: 18, margin: "0 0 12px" }}>版本历史</h2>
          <ul className="version-list">
            {detail.versions.map((v: any) => (
              <li key={v.id}>
                {new Date(v.snapshot_at).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).replace(/\//g, "-")}
                {" · "}
                <span className="version-hash">hash: {String(v.version_hash).slice(0, 12)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="card">
        <div className="comment-section-title">
          <span>评论区</span>
          {c.comment_status === "closed" && (
            <span className="detail-tag red" style={{ marginRight: 0 }}>{formatCommentStatusTag("closed", c.comment_status_text)}</span>
          )}
          {c.comment_status === "restricted" && (
            <span className="detail-tag orange" style={{ marginRight: 0 }}>{formatCommentStatusTag("restricted", c.comment_status_text)}</span>
          )}
          <button className="btn-ghost" onClick={() => syncCommentsLive()} style={{ padding: "4px 10px", fontSize: 12 }}>
            如何刷新
          </button>
          {syncMsg && <span style={{ fontSize: 13, color: "var(--zhihu-meta)", fontWeight: 400 }}>{syncMsg}</span>}
        </div>
        {commentError && (
          <div style={{ fontSize: 13, color: "var(--zhihu-red)", marginBottom: 10, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span>评论加载失败：{commentError}</span>
            <button
              type="button"
              className="btn-ghost"
              disabled={commentLoading}
              onClick={() => loadRootComments(requestIdRef.current)}
            >
              {commentLoading ? "加载中…" : "重试加载评论"}
            </button>
            <ReadAuthNotice error={commentError} />
          </div>
        )}
        {commentLoading && comments.length === 0 && (
          <div style={{ marginTop: 12 }}>
            <TimelineSkeleton count={4} />
          </div>
        )}
        {!(commentLoading && comments.length === 0) && !(commentError && comments.length === 0) && (
          <CommentTree
            key={pk}
            comments={comments}
            contentPk={pk}
            initialHasMore={commentsHasMore}
            initialNextCursor={commentsNextCursor}
            initialDegraded={commentsDegraded}
          />
        )}
      </div>
    </>
  );
}
