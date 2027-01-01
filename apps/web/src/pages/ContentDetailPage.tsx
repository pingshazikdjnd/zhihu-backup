import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, fetchRootComments, markApiDataMutated } from "../lib/api.js";
import { formatDateTimeZh, formatSourceType } from "../lib/format.js";
import { useSafeBack } from "../lib/navigation.js";
import { sanitizeHtml } from "../lib/sanitize.js";
import { clearAllStores } from "../lib/store.js";
import CommentTree from "../components/CommentTree.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { DetailSkeleton, TimelineSkeleton } from "../components/Skeleton.js";

function parseWriteApiErr(err: unknown, fallback: string): { text: string; needAuth: boolean } {
  const raw = String((err as any)?.message || "");
  const isAuth = /^401\b/.test(raw.trim()) || /"needToken"\s*:\s*true|密码错误|未填写/i.test(raw);
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      if (parsed?.error) return { text: String(parsed.error), needAuth: isAuth || Boolean(parsed?.needToken) };
    } catch { /* ignore */ }
  }
  if (isAuth) return { text: fallback, needAuth: true };
  return { text: raw ? raw.slice(0, 180) : fallback, needAuth: false };
}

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
  const [syncMsgIsError, setSyncMsgIsError] = useState(false);
  const [syncMsgNeedAuth, setSyncMsgNeedAuth] = useState(false);
  const [refreshQueued, setRefreshQueued] = useState(false);
  const [queueingRefresh, setQueueingRefresh] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");
  const [deleteNeedAuth, setDeleteNeedAuth] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // 评论单独维护错误/加载态：评论接口挂了不能把整篇正文一起判死
  const [commentSort, setCommentSort] = useState<"default" | "latest">("default");
  const [commentError, setCommentError] = useState("");
  const [commentLoading, setCommentLoading] = useState(false);
  // 每次切换 pk 自增，旧请求回来时据此丢弃，避免串台
  const requestIdRef = useRef(0);
  // 评论重试/切换排序独立序号：避免连续点击时并发竞态覆写
  const commentReqSeqRef = useRef(0);
  const commentSortRef = useRef<"default" | "latest">(commentSort);
  commentSortRef.current = commentSort;

  // 网页端手动加入本地爬虫「评论全量刷新队列」（云端 Worker 不直连知乎，防 40352 风控）
  const enqueueRefreshComments = async () => {
    if (!pk || queueingRefresh || deleting) return;
    const reqId = requestIdRef.current;
    setQueueingRefresh(true);
    setSyncMsg("");
    setSyncMsgIsError(false);
    setSyncMsgNeedAuth(false);
    try {
      const res = await api<{ ok: boolean; alreadyQueued?: boolean }>(
        `/api/contents/${encodeURIComponent(pk)}/refresh-comments`,
        { method: "POST" }
      );
      if (requestIdRef.current !== reqId) return;
      setRefreshQueued(true);
      setSyncMsg(
        res?.alreadyQueued
          ? "已在刷新队列中，下次运行本地同步（local-sync.mjs 或 --type=refresh-queue）将全量重抓本篇评论。"
          : "已加入评论刷新队列，下次运行本地同步（local-sync.mjs 或 --type=refresh-queue）将全量重抓本篇评论。"
      );
    } catch (e: unknown) {
      if (requestIdRef.current !== reqId) return;
      const parsed = parseWriteApiErr(e, "加入刷新队列失败，请先在设置页填写操作密码");
      setSyncMsgIsError(true);
      setSyncMsgNeedAuth(parsed.needAuth);
      setSyncMsg(parsed.text);
    } finally {
      if (requestIdRef.current === reqId) setQueueingRefresh(false);
    }
  };

  // 显式手动删除单篇备份（仅用户点击确认后触发，自动同步永不删除）
  const handleDeleteContent = async () => {
    if (!pk || deleting) return;
    const confirmed = window.confirm(
      "确定永久删除这篇本地备份（含正文快照与关联评论）？此操作不可撤销，知乎原站内容不受影响；如配置了单向外部镜像/Webhook 副本，镜像历史副本不会自动撤回。"
    );
    if (!confirmed) return;
    const reqId = requestIdRef.current;
    setDeleting(true);
    setDeleteErr("");
    setDeleteNeedAuth(false);
    try {
      const res = await api<{ deleted?: boolean; partialCleanup?: boolean }>(
        `/api/contents/${encodeURIComponent(pk)}/delete`,
        { method: "POST" }
      );
      clearAllStores();
      markApiDataMutated();
      if (requestIdRef.current !== reqId) return;
      if (res?.partialCleanup) {
        window.alert("主库备份已删除，部分外部副本未能清理，请检查外部存储");
      }
      handleBack();
    } catch (e: unknown) {
      if (requestIdRef.current !== reqId) return;
      const parsed = parseWriteApiErr(e, "删除失败，请先在设置页填写操作密码");
      setDeleteErr(parsed.text);
      setDeleteNeedAuth(parsed.needAuth);
      setDeleting(false);
    }
  };

  const loadRootComments = useCallback(async (
    reqId: number,
    sort: "default" | "latest" = commentSortRef.current,
    signal?: AbortSignal
  ) => {
    const commentSeq = ++commentReqSeqRef.current;
    setCommentError("");
    setCommentLoading(true);
    try {
      const res = await fetchRootComments(pk, { limit: 20, offset: 0, sort, signal });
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

  const handleCommentSortChange = (nextSort: "default" | "latest") => {
    if (nextSort === commentSort && !commentError) return;
    setCommentSort(nextSort);
    commentSortRef.current = nextSort;
    setComments([]);
    setCommentsHasMore(undefined);
    setCommentsNextCursor(undefined);
    setCommentsDegraded(false);
    void loadRootComments(requestIdRef.current, nextSort);
  };

  useEffect(() => {
    if (!pk) return;
    const reqId = ++requestIdRef.current;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    setDetail(null);
    setComments([]);
    setCommentSort("default");
    commentSortRef.current = "default";
    setCommentsHasMore(undefined);
    setCommentsNextCursor(undefined);
    setCommentsDegraded(false);
    setSyncMsg("");
    setSyncMsgIsError(false);
    setSyncMsgNeedAuth(false);
    setRefreshQueued(false);
    setQueueingRefresh(false);
    setDeleteErr("");
    setDeleteNeedAuth(false);
    setDeleting(false);
    setLoading(true);
    setError("");
    setCommentError("");

    // 正文与评论解耦：任一失败只影响自己那一块
    api<any>(`/api/contents/${encodeURIComponent(pk)}`, controller ? { signal: controller.signal } : undefined)
      .then(res => {
        if (requestIdRef.current === reqId) {
          setDetail(res);
          setRefreshQueued(Boolean(res?.commentRefreshQueued));
        }
      })
      .catch(e => {
        if (requestIdRef.current === reqId && !controller?.signal.aborted) {
          setError(e?.message || "加载失败");
        }
      })
      .finally(() => {
        if (requestIdRef.current === reqId) setLoading(false);
      });

    loadRootComments(reqId, "default", controller?.signal);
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
          <button
            type="button"
            className="btn-ghost btn-compact is-danger"
            onClick={handleDeleteContent}
            disabled={deleting}
            style={{ marginLeft: "auto" }}
          >
            {deleting ? "删除中…" : "删除备份"}
          </button>
        </div>
        {deleteErr && (
          <div style={{ marginTop: 8, fontSize: 12, color: "var(--zhihu-red)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }} role="alert">
            <span>{deleteErr}</span>
            {deleteNeedAuth && (
              <Link to="/settings" style={{ color: "var(--zhihu-blue)", fontWeight: 600 }}>
                前往设置页填写操作密码 →
              </Link>
            )}
          </div>
        )}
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
          {(c.source_type === "answer" || c.source_type === "article") && (
            <>
              <button
                type="button"
                className="btn-ghost btn-compact"
                onClick={enqueueRefreshComments}
                disabled={queueingRefresh || refreshQueued || deleting}
              >
                {queueingRefresh ? "提交中…" : refreshQueued ? "已排队待同步" : "刷新评论"}
              </button>
              {syncMsg && (
                <span
                  style={{
                    fontSize: 13,
                    color: syncMsgIsError ? "var(--zhihu-red)" : "var(--zhihu-meta)",
                    fontWeight: 400
                  }}
                  aria-live="polite"
                >
                  {syncMsg}
                  {syncMsgNeedAuth && (
                    <>
                      {" "}
                      <Link to="/settings" style={{ color: "var(--zhihu-blue)", fontWeight: 600 }}>
                        前往设置页 →
                      </Link>
                    </>
                  )}
                </span>
              )}
            </>
          )}
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className={`sort-chip ${commentSort === "default" ? "active" : ""}`}
              onClick={() => handleCommentSortChange("default")}
              aria-pressed={commentSort === "default"}
              disabled={commentLoading && commentSort === "default"}
            >
              默认
            </button>
            <button
              type="button"
              className={`sort-chip ${commentSort === "latest" ? "active" : ""}`}
              onClick={() => handleCommentSortChange("latest")}
              aria-pressed={commentSort === "latest"}
              disabled={commentLoading && commentSort === "latest"}
            >
              最新
            </button>
          </div>
        </div>
        {commentError && (
          <div style={{ fontSize: 13, color: "var(--zhihu-red)", marginBottom: 10, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span>评论加载失败：{commentError}</span>
            <button
              type="button"
              className="btn-ghost"
              disabled={commentLoading}
              onClick={() => loadRootComments(requestIdRef.current, commentSort)}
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
            key={`${pk}:${commentSort}`}
            comments={comments}
            contentPk={pk}
            sort={commentSort}
            initialHasMore={commentsHasMore}
            initialNextCursor={commentsNextCursor}
            initialDegraded={commentsDegraded}
          />
        )}
      </div>
    </>
  );
}
