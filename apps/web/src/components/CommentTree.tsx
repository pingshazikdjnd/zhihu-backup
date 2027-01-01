import { useState, useEffect, useMemo, useRef } from "react";
import { sanitizeHtml } from "../lib/sanitize.js";
import { fetchChildComments, fetchRootComments } from "../lib/api.js";
import {
  LATEST_ROOT_COMMENTS_MAX_WINDOW,
  applyRootCommentsPage,
  buildNextRootCommentsRequest,
  createRootCommentPagerState,
  isRootCommentsWindowReached
} from "../lib/root-comment-pager.js";

export type PreviewReply = {
  id: string;
  author: string;
  beReplied?: string | null;
  content: string;
  likes: number;
  isAuthor?: boolean;
  isDeleted?: boolean;
  isCollapsed?: boolean;
  isReviewing?: boolean;
};

export type RootComment = {
  id: string;
  content_pk: string;
  content_md: string;
  author_name: string;
  author_avatar?: string;
  img_url?: string;
  time_text?: string;
  location?: string;
  likes: number;
  is_author: number;
  is_top: number;
  is_featured: number;
  is_deleted: number;
  is_collapsed?: number;
  is_reviewing?: number;
  child_count: number;
  is_complete: number;
  preview_replies?: PreviewReply[];
};

export type ChildComment = {
  id: string;
  parentId?: string;
  author: string;
  authorAvatar?: string;
  beReplied?: string;
  content: string;
  img?: string;
  img_url?: string;
  time?: string;
  location?: string;
  likes: number;
  isAuthor?: boolean;
  isDeleted?: boolean;
  isCollapsed?: boolean;
  isReviewing?: boolean;
};

// 兼容旧接口扁平数据结构
type LegacyCommentItem = {
  id: string;
  parent_comment_id?: string | null;
  author_name?: string;
  content_md?: string;
  likes?: number;
  is_deleted?: number;
  time_text?: string;
  be_replied?: string | null;
  author_avatar?: string;
  location?: string;
  is_author?: number;
  is_top?: number;
  is_featured?: number;
};

interface CommentTreeProps {
  comments: (RootComment | LegacyCommentItem)[];
  contentPk?: string;
  sort?: "default" | "latest";
  initialHasMore?: boolean;
  initialNextCursor?: string;
  initialDegraded?: boolean;
}

const fmtTime = (t?: string) => {
  if (!t) return "";
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? t : d.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
};

// 楼中楼分批展示：展开先显示 5 条，每次「加载更多」再放 10 条
const INITIAL_CHILD_COUNT = 5;
const CHILD_LOAD_STEP = 10;

// 旧版扁平树状渲染组件（向后兼容）
function LegacyCommentTreeView({ comments }: { comments: LegacyCommentItem[] }) {
  const [visibleCount, setVisibleCount] = useState(50);

  useEffect(() => {
    setVisibleCount(50);
  }, [comments]);

  const flattenedComments = useMemo(() => {
    const map = new Map<string | null, LegacyCommentItem[]>();
    for (const c of comments) {
      const key = c.parent_comment_id || null;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(c);
    }

    const MAX_LEGACY_COMMENT_DEPTH = 20;
    const result: { item: LegacyCommentItem; depth: number }[] = [];
    const visited = new Set<string>();
    function traverse(parentId: string | null, depth: number) {
      if (depth > MAX_LEGACY_COMMENT_DEPTH) return;
      const list = map.get(parentId) || [];
      for (const item of list) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        result.push({ item, depth });
        traverse(item.id, depth + 1);
      }
    }
    traverse(null, 0);

    for (const c of comments) {
      if (!visited.has(c.id)) {
        visited.add(c.id);
        result.push({ item: c, depth: 0 });
      }
    }
    return result;
  }, [comments]);

  useEffect(() => {
    const totalLen = flattenedComments.length;
    const handleScroll = () => {
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 800) {
        setVisibleCount(v => {
          if (v >= totalLen) return v;
          return Math.min(v + 20, totalLen);
        });
      }
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, [flattenedComments.length]);

  return (
    <div>
      {flattenedComments.slice(0, visibleCount).map(({ item, depth }) => (
        <div
          id={`comment-${item.id}`}
          key={item.id}
          className={`comment ${item.is_deleted ? "is-deleted" : ""}`}
          style={depth > 0 ? { marginLeft: Math.min(depth, 4) * 18, paddingLeft: 12, borderLeft: "2px solid var(--zhihu-border-light)" } : undefined}
        >
          {item.author_avatar ? (
            <img className="comment-avatar" src={item.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />
          ) : (
            <div className="comment-avatar-placeholder">?</div>
          )}
          <div className="comment-body">
            <div className="comment-head">
              <span className="name">{item.author_name || "匿名"}</span>
              {item.is_author === 1 && <span className="comment-badge">答主</span>}
              {item.is_top === 1 && <span className="comment-badge top">置顶</span>}
              {item.is_featured === 1 && <span className="comment-badge featured">精选</span>}
              {item.is_deleted === 1 && <span className="comment-badge deleted">已删除</span>}
              <span className="time">{fmtTime(item.time_text)}</span>
              {item.location && <span className="loc">IP 属地 {item.location}</span>}
            </div>
            {item.be_replied && (
              <div className="comment-reply-to">回复 <strong>{item.be_replied}</strong></div>
            )}
            <div
              className="comment-content"
              dangerouslySetInnerHTML={{ __html: sanitizeHtml(item.content_md) }}
            />
            <div className="comment-actions">
              <span className="likes">赞 {item.likes || 0}</span>
            </div>
          </div>
        </div>
      ))}
      {visibleCount < flattenedComments.length && (
        <p className="loading-state">下拉加载更多评论…</p>
      )}
      {flattenedComments.length === 0 && (
        <p className="empty-state">暂无评论</p>
      )}
    </div>
  );
}

// 单条根评论项（包含懒加载子评论状态）
function RootCommentItemView({ comment, contentPk }: { comment: RootComment; contentPk: string }) {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<ChildComment[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  // 当前已展示的子评论条数（展开后分批递增）
  const [visibleChildCount, setVisibleChildCount] = useState(INITIAL_CHILD_COUNT);

  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);
  const loadedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const loadedCommentIdRef = useRef(comment.id);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadSeqRef.current++;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (loadedCommentIdRef.current !== comment.id) {
      loadedCommentIdRef.current = comment.id;
      loadSeqRef.current++;
      inFlightRef.current = false;
      loadedRef.current = false;
      setExpanded(false);
      setChildren([]);
      setLoading(false);
      setLoadError("");
      setVisibleChildCount(INITIAL_CHILD_COUNT);
    }
  }, [comment.id]);

  const childCount = comment.child_count || 0;

  const loadChildren = async () => {
    if (inFlightRef.current) return;
    const reqCommentId = comment.id;
    const reqSeq = ++loadSeqRef.current;
    inFlightRef.current = true;
    setLoading(true);
    setLoadError("");
    try {
      const res = await fetchChildComments(contentPk, reqCommentId);
      if (!aliveRef.current || reqSeq !== loadSeqRef.current || reqCommentId !== loadedCommentIdRef.current) return;
      setChildren(res.data || []);
      // 降级结果（R2/外部库读取失败、只有 D1 历史行）不锁死重试：下次展开仍会重新拉取
      if (!res.degraded) loadedRef.current = true;
    } catch (e: any) {
      if (!aliveRef.current || reqSeq !== loadSeqRef.current || reqCommentId !== loadedCommentIdRef.current) return;
      setLoadError(e?.message || "加载回复失败");
    } finally {
      if (reqSeq === loadSeqRef.current) {
        inFlightRef.current = false;
      }
      if (aliveRef.current && reqSeq === loadSeqRef.current && reqCommentId === loadedCommentIdRef.current) {
        setLoading(false);
      }
    }
  };

  const toggleExpand = () => {
    if (expanded) {
      setExpanded(false);
      // 收起时重置分批进度，再次展开回到前 5 条
      setVisibleChildCount(INITIAL_CHILD_COUNT);
      return;
    }

    setExpanded(true);
    // 每次展开都从首批条数开始
    setVisibleChildCount(INITIAL_CHILD_COUNT);
    // 已经拉取过（含空楼中楼）或请求在途时不再重复请求；
    // 降级返回的非空历史行不置 loadedRef，收起再展开必须能真正重试拉取完整楼中楼
    if (loadedRef.current || inFlightRef.current) return;

    loadChildren();
  };

  return (
    <div id={`comment-${comment.id}`} className={`comment ${comment.is_deleted ? "is-deleted" : ""}`}>
      {comment.author_avatar ? (
        <img className="comment-avatar" src={comment.author_avatar} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />
      ) : (
        <div className="comment-avatar-placeholder">?</div>
      )}
      <div className="comment-body">
        <div className="comment-head">
          <span className="name">{comment.author_name || "匿名"}</span>
          {comment.is_author === 1 && <span className="comment-badge">答主</span>}
          {comment.is_top === 1 && <span className="comment-badge top">置顶</span>}
          {comment.is_featured === 1 && <span className="comment-badge featured">精选</span>}
          {comment.is_collapsed === 1 && <span className="comment-badge collapsed">已折叠</span>}
          {comment.is_reviewing === 1 && <span className="comment-badge reviewing">审核中</span>}
          {comment.is_deleted === 1 && <span className="comment-badge deleted">已删除</span>}
          <span className="time">{fmtTime(comment.time_text)}</span>
          {comment.location && <span className="loc">IP 属地 {comment.location}</span>}
        </div>

        <div
          className="comment-content"
          dangerouslySetInnerHTML={{ __html: sanitizeHtml(comment.content_md) }}
        />

        {comment.img_url && (
          <div style={{ margin: "6px 0" }}>
            <img
              src={comment.img_url}
              alt=""
              referrerPolicy="no-referrer"
              loading="lazy"
              decoding="async"
              style={{ maxWidth: "240px", maxHeight: "240px", borderRadius: "4px" }}
            />
          </div>
        )}

        <div className="comment-actions" style={{ alignItems: "center" }}>
          <span className="likes">赞 {comment.likes || 0}</span>
          {childCount > 0 && (!comment.preview_replies || comment.preview_replies.length === 0 || expanded) && (
            <button
              type="button"
              onClick={toggleExpand}
              style={{
                background: "none",
                border: "none",
                padding: 0,
                fontSize: 13,
                color: "var(--zhihu-blue)",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px"
              }}
            >
              {loading ? (
                <>
                  <svg
                    style={{
                      width: 14,
                      height: 14,
                      animation: "spin 1s linear infinite",
                      display: "inline-block"
                    }}
                    viewBox="0 0 24 24"
                    fill="none"
                  >
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" strokeOpacity="0.25" />
                    <path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                  <span>加载中…</span>
                </>
              ) : expanded ? (
                `收起回复 (${childCount})`
              ) : (
                `展开 ${childCount} 条回复`
              )}
            </button>
          )}
        </div>

        {/* 未展开时的知乎 App 风格楼中楼预览框 */}
        {!expanded && childCount > 0 && comment.preview_replies && comment.preview_replies.length > 0 && (
          <div
            style={{
              marginTop: 8,
              padding: "8px 12px",
              backgroundColor: "var(--zhihu-border-light)",
              borderRadius: 6,
              fontSize: 13,
              lineHeight: 1.6
            }}
          >
            {comment.preview_replies.map(reply => (
              <div key={reply.id} style={{ margin: "3px 0", opacity: reply.isDeleted ? 0.72 : undefined }}>
                <span style={{ fontWeight: 600 }}>{reply.author || "匿名"}</span>
                {reply.isAuthor && <span className="comment-badge" style={{ marginLeft: 4 }}>作者</span>}
                {reply.isCollapsed && <span className="comment-badge collapsed" style={{ marginLeft: 4 }}>已折叠</span>}
                {reply.isReviewing && <span className="comment-badge reviewing" style={{ marginLeft: 4 }}>审核中</span>}
                {reply.isDeleted && <span className="comment-badge deleted" style={{ marginLeft: 4 }}>已删除</span>}
                {reply.beReplied && (
                  <span style={{ color: "var(--zhihu-meta)", margin: "0 2px" }}>
                    {" "}回复 @{reply.beReplied}
                  </span>
                )}
                <span>：</span>
                <span dangerouslySetInnerHTML={{ __html: sanitizeHtml(reply.content) }} />
              </div>
            ))}
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                onClick={toggleExpand}
                style={{
                  background: "none",
                  border: "none",
                  padding: 0,
                  fontSize: 13,
                  color: "var(--zhihu-blue)",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px"
                }}
              >
                {loading ? (
                  <>
                    <svg
                      style={{
                        width: 14,
                        height: 14,
                        animation: "spin 1s linear infinite",
                        display: "inline-block"
                      }}
                      viewBox="0 0 24 24"
                      fill="none"
                    >
                      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" strokeOpacity="0.25" />
                      <path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    <span>加载中…</span>
                  </>
                ) : childCount > comment.preview_replies.length ? (
                  `查看全部 ${childCount} 条回复`
                ) : (
                  `展开 ${childCount} 条回复`
                )}
              </button>
            </div>
          </div>
        )}

        {/* 展开的子评论列表 */}
        {expanded && (
          <div
            style={{
              marginTop: 10,
              padding: "10px 14px",
              backgroundColor: "var(--zhihu-border-light)",
              borderRadius: 6
            }}
          >
            {loading && children.length === 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--zhihu-meta)" }}>
                <svg
                  style={{
                    width: 14,
                    height: 14,
                    animation: "spin 1s linear infinite",
                    display: "inline-block"
                  }}
                  viewBox="0 0 24 24"
                  fill="none"
                >
                  <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" strokeOpacity="0.25" />
                  <path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                正在加载回复…
              </div>
            )}

            {loadError && (
              <div style={{ fontSize: 13, color: "var(--zhihu-red)" }}>
                {loadError}
                <button
                  type="button"
                  onClick={loadChildren}
                  style={{ marginLeft: 8, color: "var(--zhihu-blue)", background: "none", border: "none", cursor: "pointer" }}
                >
                  重试
                </button>
              </div>
            )}

            {!loading && children.length === 0 && !loadError && (
              <div style={{ fontSize: 13, color: "var(--zhihu-meta)" }}>暂无子回复</div>
            )}

            {children.slice(0, visibleChildCount).map(child => (
              <div
                id={`comment-${child.id}`}
                key={child.id}
                className={child.isDeleted ? "comment is-deleted" : undefined}
                style={{
                  display: "flex",
                  gap: 10,
                  padding: "8px 0",
                  borderBottom: "1px solid var(--zhihu-border)"
                }}
              >
                {child.authorAvatar ? (
                  <img
                    className="comment-avatar"
                    src={child.authorAvatar}
                    alt=""
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    decoding="async"
                    style={{ width: 24, height: 24 }}
                  />
                ) : (
                  <div
                    className="comment-avatar-placeholder"
                    style={{ width: 24, height: 24, fontSize: 11 }}
                  >
                    ?
                  </div>
                )}
                <div className="comment-body">
                  <div className="comment-head" style={{ fontSize: 13 }}>
                    <span className="name">{child.author || "匿名"}</span>
                    {child.isAuthor && <span className="comment-badge">答主</span>}
                    {child.isCollapsed && <span className="comment-badge collapsed">已折叠</span>}
                    {child.isReviewing && <span className="comment-badge reviewing">审核中</span>}
                    {child.isDeleted && <span className="comment-badge deleted">已删除</span>}
                    <span className="time">{fmtTime(child.time)}</span>
                    {child.location && <span className="loc">IP 属地 {child.location}</span>}
                  </div>
                  {child.beReplied && (
                    <div className="comment-reply-to" style={{ fontSize: 12 }}>
                      回复 <strong>@{child.beReplied}</strong>
                    </div>
                  )}
                  <div
                    className="comment-content"
                    style={{ fontSize: 14, margin: "4px 0" }}
                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(child.content) }}
                  />
                  {(() => {
                    const childImg = child.img_url || child.img;
                    return childImg ? (
                      <div style={{ margin: "4px 0" }}>
                        <img
                          src={childImg}
                          alt=""
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          decoding="async"
                          style={{ maxWidth: "200px", maxHeight: "200px", borderRadius: "4px" }}
                        />
                      </div>
                    ) : null;
                  })()}
                  <div className="comment-actions" style={{ fontSize: 12 }}>
                    <span className="likes">赞 {child.likes || 0}</span>
                  </div>
                </div>
              </div>
            ))}

            {/* 分批加载：默认只显示前 5 条，剩余可继续展开 */}
            {visibleChildCount < children.length && (
              <div style={{ textAlign: "center", paddingTop: 8 }}>
                <button
                  type="button"
                  onClick={() => setVisibleChildCount(v => v + CHILD_LOAD_STEP)}
                  style={{
                    background: "none",
                    border: "none",
                    padding: "4px 8px",
                    color: "var(--zhihu-blue)",
                    cursor: "pointer",
                    fontSize: 13
                  }}
                >
                  加载更多回复（还剩 {children.length - visibleChildCount} 条）
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default function CommentTree({
  comments: initialComments,
  contentPk = "",
  sort = "default",
  initialHasMore,
  initialNextCursor,
  initialDegraded
}: CommentTreeProps) {
  // 5. 向后兼容检测：如果数组元素有 parent_comment_id 字段，走旧的扁平 DFS 树形渲染
  const isLegacy = useMemo(() => {
    if (initialComments.length === 0) return false;
    const first: any = initialComments[0];
    return "parent_comment_id" in first;
  }, [initialComments]);

  if (isLegacy) {
    return <LegacyCommentTreeView comments={initialComments as LegacyCommentItem[]} />;
  }

  return (
    <RootCommentList
      initialComments={initialComments as RootComment[]}
      contentPk={contentPk}
      sort={sort}
      initialHasMore={initialHasMore}
      initialNextCursor={initialNextCursor}
      initialDegraded={initialDegraded}
    />
  );
}

function RootCommentList({
  initialComments,
  contentPk,
  sort = "default",
  initialHasMore,
  initialNextCursor,
  initialDegraded
}: {
  initialComments: RootComment[];
  contentPk: string;
  sort?: "default" | "latest";
  initialHasMore?: boolean;
  initialNextCursor?: string;
  initialDegraded?: boolean;
}) {
  // 分页进度合并为单个 pager state：items / committedCount / offset / cursor / hasMore
  // 一起原子转移，避免降级页与恢复页之间出现半推进的中间态。
  const [pager, setPager] = useState(() =>
    createRootCommentPagerState(initialComments, initialHasMore, initialNextCursor, initialDegraded)
  );
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const loadMoreSeqRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);

  useEffect(() => () => {
    loadMoreSeqRef.current++;
    loadMoreInFlightRef.current = false;
  }, []);

  useEffect(() => {
    loadMoreSeqRef.current++;
    loadMoreInFlightRef.current = false;
    setPager(createRootCommentPagerState(initialComments, initialHasMore, initialNextCursor, initialDegraded));
    setLoadError("");
    setLoadingMore(false);
  }, [initialComments, initialHasMore, initialNextCursor, initialDegraded, sort]);

  const rootComments = pager.items as RootComment[];
  const hasMore = pager.hasMore;
  const latestWindowReached = isRootCommentsWindowReached(pager, sort);
  const canLoadMore = hasMore && !latestWindowReached;

  const resolvedPk = contentPk || (rootComments[0]?.content_pk ?? "");
  // 异步返回后要拿最新的 pk 比对，闭包里的 resolvedPk 永远是发起时的旧值
  const resolvedPkRef = useRef(resolvedPk);
  resolvedPkRef.current = resolvedPk;

  const handleLoadMore = async (allowDegradedRetry = false) => {
    if (loadMoreInFlightRef.current || !resolvedPk || (latestWindowReached && !allowDegradedRetry)) return;
    const reqPk = resolvedPk;
    const reqSeq = ++loadMoreSeqRef.current;
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    setLoadError("");
    try {
      const limit = 20;
      const req = buildNextRootCommentsRequest(pager, limit, sort);
      const res = await fetchRootComments(reqPk, req);
      if (reqPk !== resolvedPkRef.current || reqSeq !== loadMoreSeqRef.current) return;
      setPager(prev => applyRootCommentsPage(prev, res, req.limit ?? limit, req.offset ?? 0));
    } catch (e: any) {
      if (reqPk !== resolvedPkRef.current || reqSeq !== loadMoreSeqRef.current) return;
      setLoadError(e?.message || "加载更多评论失败");
    } finally {
      if (reqSeq === loadMoreSeqRef.current) {
        loadMoreInFlightRef.current = false;
      }
      if (reqPk === resolvedPkRef.current && reqSeq === loadMoreSeqRef.current) {
        setLoadingMore(false);
      }
    }
  };

  return (
    <div>
      {rootComments.map(c => (
        <RootCommentItemView key={c.id} comment={c} contentPk={resolvedPk} />
      ))}

      {rootComments.length === 0 && (
        <p className="empty-state">暂无评论</p>
      )}

      {canLoadMore && (
        <div style={{ textAlign: "center", padding: "16px 0" }}>
          <button
            type="button"
            onClick={() => handleLoadMore(false)}
            disabled={loadingMore}
            className="btn-ghost"
            style={{
              cursor: loadingMore ? "not-allowed" : "pointer",
              padding: "8px 20px",
              borderRadius: "6px",
              border: "1px solid var(--zhihu-border)",
              background: "var(--zhihu-card)",
              color: "var(--zhihu-blue)",
              fontSize: "14px",
              fontWeight: 500,
              display: "inline-flex",
              alignItems: "center",
              gap: "6px"
            }}
          >
            {loadingMore ? (
              <>
                <svg
                  style={{
                    width: 14,
                    height: 14,
                    animation: "spin 1s linear infinite",
                    display: "inline-block"
                  }}
                  viewBox="0 0 24 24"
                  fill="none"
                >
                  <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" strokeOpacity="0.25" />
                  <path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                <span>正在加载…</span>
              </>
            ) : (
              "加载更多评论"
            )}
          </button>
          {loadError && (
            <div style={{ fontSize: 13, color: "var(--zhihu-red)", marginTop: 6 }}>
              {loadError}
            </div>
          )}
        </div>
      )}

      {hasMore && latestWindowReached && (
        <div style={{ textAlign: "center", padding: "12px 0", fontSize: 13, color: "var(--zhihu-meta)" }}>
          <div>
            按「最新」排序最多展示前 {LATEST_ROOT_COMMENTS_MAX_WINDOW} 条根评论，切换为「默认」排序可继续浏览更多评论。
          </div>
          {pager.degraded && (
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                onClick={() => handleLoadMore(true)}
                disabled={loadingMore}
                className="btn-ghost"
                style={{
                  cursor: loadingMore ? "not-allowed" : "pointer",
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid var(--zhihu-border)",
                  background: "var(--zhihu-card)",
                  color: "var(--zhihu-blue)",
                  fontSize: "13px",
                  fontWeight: 500
                }}
              >
                {loadingMore ? "正在重试…" : "外部库降级，重试当前页"}
              </button>
              {loadError && (
                <div style={{ fontSize: 13, color: "var(--zhihu-red)", marginTop: 6 }}>
                  {loadError}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
