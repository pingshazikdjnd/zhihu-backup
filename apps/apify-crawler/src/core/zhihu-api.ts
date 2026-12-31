/**
 * 知乎 API 纯解析与数据清洗工具（零 Node/Playwright/Apify 依赖）。
 */

import { computeIngestContentHash } from "./content-hash.js";
import type {
  ChildComment,
  ExistingContentSummary,
  RootCommentGroup,
  ZhihuTransport
} from "./types.js";

export const KNOWN_CONTENT_TYPES = new Set(["answer", "article", "pin"]);
export const PLACEHOLDER_TITLES = new Set(["未知问题", "未知文章", "无标题"]);

export function jitterSleep(minMs: number, maxMs: number): Promise<void> {
  const ms = Math.floor(minMs + Math.random() * (maxMs - minMs));
  return new Promise(r => setTimeout(r, ms));
}

export function toIsoOrNull(sec?: number): string {
  return sec ? new Date(sec * 1000).toISOString() : "";
}

export function explicitCommentCount(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : undefined;
}

export function isSignificantCounterDelta(prevRaw: number | null | undefined, nextRaw: number | null | undefined): boolean {
  const prev = Number(prevRaw ?? 0) || 0;
  const next = Number(nextRaw ?? 0) || 0;
  if (prev === next) return false;
  const delta = Math.abs(next - prev);
  const threshold = Math.max(10, Math.floor(Math.abs(prev) * 0.1));
  return delta >= threshold;
}

/**
 * 归一化作者头像 URL，与 Worker apps/worker/src/utils/hash.ts 保持完全一致：
 * 忽略 pic*.zhimg.com 子域轮换与签名 query，避免 CDN 参数抖动触发重复上传。
 */
export function normalizeAvatarUrlForCompare(url?: string | null): string {
  const raw = (url || "").trim();
  if (!raw) return "";
  const candidate = raw.startsWith("//") ? `https:${raw}` : raw;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    const isZhimgPic = /^pic[0-9a-z-]*\.zhimg\.com$/i.test(host) || host === "zhimg.com";
    const canonicalProtocol = isZhimgPic ? "https:" : parsed.protocol.toLowerCase();
    const canonicalHost = isZhimgPic ? "zhimg.com" : parsed.host.toLowerCase();
    return `${canonicalProtocol}//${canonicalHost}${parsed.pathname}${isZhimgPic ? "" : parsed.search}`;
  } catch {
    if (/^https?:\/\/(?:pic[0-9a-z-]*\.)?zhimg\.com(?:[/:?#]|$)/i.test(candidate)) {
      return candidate
        .replace(/^https?:\/\/pic[0-9a-z-]*\.zhimg\.com/i, "https://zhimg.com")
        .replace(/[?#].*$/, "");
    }
    return candidate;
  }
}

/** 仅当入参非空且「原值为空或归一化路径确有变化」时返回 true（与 Worker 一致） */
export function isAvatarUrlChanged(existing?: string | null, incoming?: string | null): boolean {
  const next = (incoming || "").trim();
  if (!next) return false;
  const prev = (existing || "").trim();
  if (!prev) return true;
  return normalizeAvatarUrlForCompare(prev) !== normalizeAvatarUrlForCompare(next);
}

export function sanitizeReasonForLog(reason: unknown): string {
  return String(reason ?? "").replace(/[\r\n\t\x00-\x1f]/g, " ").slice(0, 120);
}

/** 校验并补全知乎 API/分页 URL：仅放行 https://*.zhihu.com */
export function resolveZhihuApiUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed, "https://www.zhihu.com");
    if (parsed.protocol !== "https:") return "";
    const host = parsed.hostname.toLowerCase();
    if (host !== "zhihu.com" && !host.endsWith(".zhihu.com")) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

/** 从知乎 API 的 question 对象提取规范回答链接，避免拼出 /question/undefined/... */
export function resolveAnswerQuestionMeta(question: any, answerId: string | number) {
  const rawId = question?.id;
  const qId = rawId == null ? "" : String(rawId).trim();
  const hasQuestionId = qId !== "" && qId !== "undefined" && qId !== "null";
  return {
    sourceUrl: hasQuestionId
      ? `https://www.zhihu.com/question/${qId}/answer/${answerId}`
      : `https://www.zhihu.com/answer/${answerId}`,
    question: hasQuestionId
      ? { id: qId, title: typeof question?.title === "string" ? question.title : "" }
      : undefined
  };
}

export function cleanHtml(html: unknown): string {
  if (typeof html !== "string") return "";
  const DATA_SRC_RE = /data-(?:original|actualsrc)=(?:"([^"]+)"|'([^']+)')/i;
  const SRC_ATTR_RE = /\ssrc=(?:"[^"]*"|'[^']*')/i;
  const isSelfClosing = (attrs: string): boolean => {
    const tail = attrs.match(/\/\s*$/);
    if (!tail || tail.index === undefined) return false;
    let quote: string | null = null;
    for (const ch of attrs.slice(0, tail.index)) {
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      }
    }
    return quote === null;
  };
  const decodeAttrEntities = (value: string): string =>
    value
      .replace(/&(?:amp|#38|#x0*26);/gi, "&")
      .replace(/&(?:quot|#34|#x0*22);/gi, '"')
      .replace(/&(?:apos|#39|#x0*27);/gi, "'")
      .replace(/&(?:lt|#60|#x0*3c);/gi, "<")
      .replace(/&(?:gt|#62|#x0*3e);/gi, ">");
  const escapeAttrValue = (value: string): string =>
    value
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  let cleaned = html.replace(/<img([^>]*)>/gi, (match, attrs) => {
    const realSrc = attrs.match(DATA_SRC_RE);
    if (!realSrc) return match;
    const rawSrc = realSrc[1] !== undefined ? realSrc[1] : realSrc[2];
    const src = escapeAttrValue(decodeAttrEntities(rawSrc));
    if (SRC_ATTR_RE.test(attrs)) {
      return `<img${attrs.replace(SRC_ATTR_RE, () => ` src="${src}"`)}>`;
    }
    if (isSelfClosing(attrs)) {
      return `<img${attrs.replace(/\/\s*$/, "")} src="${src}" />`;
    }
    return `<img${attrs} src="${src}">`;
  });
  cleaned = cleaned.replace(/\sdata-pid=(?:"[^"]*"|'[^']*')/gi, "");
  return cleaned;
}

export function extractContentStatusTags(item: any): {
  collapseReason?: string;
  commentStatus?: "open" | "closed" | "restricted";
  commentStatusText?: string;
} {
  if (!item || typeof item !== "object") return {};
  const out: {
    collapseReason?: string;
    commentStatus?: "open" | "closed" | "restricted";
    commentStatusText?: string;
  } = {};
  if (typeof item.collapse_reason === "string" && item.collapse_reason.trim()) {
    out.collapseReason = item.collapse_reason.trim();
  }
  const canComment = item.can_comment;
  const reason = typeof canComment?.reason === "string" ? canComment.reason.trim() : "";
  if (item.admin_closed_comment === true || item.comment_permission === "nobody") {
    out.commentStatus = "closed";
    out.commentStatusText = reason || "评论区已关闭";
  } else if (canComment && typeof canComment === "object" && canComment.status === false) {
    out.commentStatus = /已关闭|关闭评论|禁止评论/.test(reason) ? "closed" : "restricted";
    out.commentStatusText = reason || "评论权限受限";
  } else if (
    (canComment && typeof canComment === "object" && canComment.status === true) ||
    item.admin_closed_comment === false
  ) {
    out.commentStatus = "open";
    out.commentStatusText = "";
  }
  return out;
}

export function pickCommentImageUrl(comment: { img?: unknown; imageUrl?: unknown; image_url?: unknown }): string {
  for (const value of [comment.img, comment.imageUrl, comment.image_url]) {
    if (typeof value === "string" && value) return value;
  }
  return "";
}

export function normalizeCommentImage(
  rawContent: unknown,
  comment: { img?: unknown; imageUrl?: unknown; image_url?: unknown }
): { content: string; img: string; imageUrl: string } {
  let text = typeof rawContent === "string" ? rawContent : "";
  let contentImg = "";
  const imgMatch = text.match(/<a\b[^>]*?\bhref=["']([^"']+)["'][^>]*>\s*查看图片\s*<\/a>/i);
  if (imgMatch) {
    contentImg = imgMatch[1];
    text = text.replace(imgMatch[0], "").trim();
  }
  const img = pickCommentImageUrl(comment) || contentImg;
  return { content: cleanHtml(text), img, imageUrl: img };
}

export function toChildComment(child: any, rootId: string): ChildComment {
  const normalizedImage = normalizeCommentImage(child.content, child);
  return {
    id: String(child.id),
    parentId: rootId,
    author: child.author?.member?.name || child.author?.name || "匿名",
    authorAvatar: child.author?.member?.avatar_url || child.author?.avatar_url || "",
    beReplied: child.reply_to_author?.member?.name || child.reply_to_author?.name || undefined,
    content: normalizedImage.content,
    img: normalizedImage.img,
    imageUrl: normalizedImage.imageUrl,
    time: toIsoOrNull(child.created_time),
    location: child.address_text || "",
    likes: Number(child.vote_count ?? child.like_count ?? child.reaction?.statistics?.like_count ?? 0) || 0,
    isAuthor: child.is_author === true || child.is_author === 1 || child.author?.role === "author",
    ...(child.collapsed === true ? { isCollapsed: true } : {}),
    ...(child.reviewing === true ? { isReviewing: true } : {}),
    ...(child.is_delete === true ? { isDeleted: true } : {})
  };
}

export function toRootCommentGroup(
  root: any,
  children: ChildComment[],
  isChildrenComplete: boolean,
  isChildrenClosed = false
): RootCommentGroup {
  const normalizedImage = normalizeCommentImage(root.content, root);
  return {
    id: String(root.id),
    author: root.author?.member?.name || root.author?.name || "匿名",
    authorAvatar: root.author?.member?.avatar_url || root.author?.avatar_url || "",
    content: normalizedImage.content,
    img: normalizedImage.img,
    imageUrl: normalizedImage.imageUrl,
    time: toIsoOrNull(root.created_time),
    location: root.address_text || "",
    likes: Number(root.vote_count ?? root.like_count ?? root.reaction?.statistics?.like_count ?? 0) || 0,
    isAuthor: root.is_author === true || root.is_author === 1 || root.author?.role === "author",
    isTop: root.top === true || root.top === 1,
    isFeatured: root.featured === true || root.featured === 1,
    ...(typeof root.collapsed === "boolean" ? { isCollapsed: root.collapsed } : {}),
    ...(typeof root.reviewing === "boolean" ? { isReviewing: root.reviewing } : {}),
    ...(root.is_delete === true ? { isDeleted: true } : {}),
    childCount: Number(root.child_comment_count) || 0,
    children,
    isChildrenComplete,
    ...(isChildrenClosed ? { isChildrenClosed: true } : {})
  };
}

/**
 * 本地预判内容是否需要 POST /ingest/content：
 * 使用与 Worker 完全一致的纯 Web Crypto computeIngestContentHash，
 * 未变更内容直接 0 上传、0 D1 写、0 R2 写。
 */
export async function inspectContentDiff(
  existing: ExistingContentSummary | undefined,
  candidate: {
    title: string;
    contentHtml: string;
    contentMd?: string;
    excerpt?: string;
    voteupCount?: number;
    favoriteCount?: number;
    visitCount?: number;
    commentCount?: number;
    explicitCommentCount?: number;
    authorName?: string;
    authorUrlToken?: string;
    authorHeadline?: string;
    authorAvatar?: string;
    isCollapsed?: boolean;
    collapseReason?: string;
    commentStatus?: "open" | "closed" | "restricted";
    commentStatusText?: string;
    isLabeled?: boolean;
  },
  opts?: { checkVoteupDelta?: boolean; checkVisitDelta?: boolean }
): Promise<{
  needsUpload: boolean;
  bodyOrStatusChanged: boolean;
  commentCountIncreased: boolean;
  commentCountDecreased: boolean;
  localHash: string;
}> {
  const localHash = await computeIngestContentHash(
    candidate.contentMd || "",
    candidate.contentHtml || "",
    candidate.excerpt || ""
  );
  if (!existing) {
    return {
      needsUpload: true,
      bodyOrStatusChanged: true,
      commentCountIncreased: (candidate.commentCount ?? 0) > 0,
      commentCountDecreased: false,
      localHash
    };
  }
  const hasBody = Boolean((candidate.contentHtml || "").trim() || (candidate.contentMd || "").trim());
  const missingStoredBody = hasBody && existing.hasBody === false;
  const restoredFromDelete = existing.isDeleted === true;
  const hashChanged = hasBody && existing.contentHash !== localHash;
  const titleChanged =
    Boolean(candidate.title) &&
    !PLACEHOLDER_TITLES.has(candidate.title) &&
    existing.title !== candidate.title;
  const collapsedChanged =
    candidate.isCollapsed !== undefined && Boolean(candidate.isCollapsed) !== existing.isCollapsed;
  const collapseReasonChanged =
    Boolean(candidate.collapseReason) &&
    candidate.collapseReason !== (existing.collapseReason || "");
  const labeledChanged =
    candidate.isLabeled !== undefined && Boolean(candidate.isLabeled) !== existing.isLabeled;
  const commentStatusChanged =
    candidate.commentStatus !== undefined &&
    candidate.commentStatus !== (existing.commentStatus || null);
  const commentStatusTextChanged =
    candidate.commentStatus !== "open" &&
    Boolean(candidate.commentStatusText) &&
    candidate.commentStatusText !== (existing.commentStatusText || "");

  const bodyOrStatusChanged =
    missingStoredBody ||
    restoredFromDelete ||
    hashChanged ||
    titleChanged ||
    collapsedChanged ||
    collapseReasonChanged ||
    labeledChanged ||
    commentStatusChanged ||
    commentStatusTextChanged;

  const incomingComments = candidate.explicitCommentCount;
  const commentCountIncreased =
    incomingComments !== undefined && incomingComments > existing.commentCount;
  const commentCountDecreased =
    incomingComments !== undefined && incomingComments < existing.commentCount;
  const commentCountChanged = commentCountIncreased || commentCountDecreased;

  const voteupChanged =
    Boolean(opts?.checkVoteupDelta) &&
    typeof candidate.voteupCount === "number" &&
    candidate.voteupCount > 0 &&
    isSignificantCounterDelta(existing.voteupCount, candidate.voteupCount);

  const visitChanged =
    Boolean(opts?.checkVisitDelta) &&
    typeof candidate.visitCount === "number" &&
    candidate.visitCount > 0 &&
    isSignificantCounterDelta(existing.visitCount ?? 0, candidate.visitCount);

  const favoriteChanged =
    existing.favoriteCount !== undefined &&
    typeof candidate.favoriteCount === "number" &&
    candidate.favoriteCount > 0 &&
    isSignificantCounterDelta(existing.favoriteCount, candidate.favoriteCount);

  const incomingAuthorName = candidate.authorName || "";
  const safeIncomingAuthorName =
    incomingAuthorName === "匿名" && existing.authorName && existing.authorName !== "匿名"
      ? existing.authorName
      : (incomingAuthorName || existing.authorName || "");
  const authorNameChanged =
    existing.authorName !== undefined &&
    Boolean(incomingAuthorName) &&
    (existing.authorName || "") !== safeIncomingAuthorName;

  const authorUrlTokenChanged =
    existing.authorUrlToken !== undefined &&
    Boolean(candidate.authorUrlToken) &&
    (existing.authorUrlToken || null) !== candidate.authorUrlToken;

  const authorHeadlineChanged =
    existing.authorHeadline !== undefined &&
    Boolean(candidate.authorHeadline) &&
    (existing.authorHeadline || null) !== candidate.authorHeadline;

  const authorAvatarChanged =
    existing.authorAvatar !== undefined &&
    isAvatarUrlChanged(existing.authorAvatar, candidate.authorAvatar);

  const authorProfileChanged =
    authorNameChanged || authorUrlTokenChanged || authorHeadlineChanged || authorAvatarChanged;

  const retryableFailedImages = existing.hasRetryableFailedImages === true;

  return {
    needsUpload:
      bodyOrStatusChanged ||
      commentCountChanged ||
      voteupChanged ||
      visitChanged ||
      favoriteChanged ||
      authorProfileChanged ||
      retryableFailedImages,
    bodyOrStatusChanged,
    commentCountIncreased,
    commentCountDecreased,
    localHash
  };
}

/** 补全单篇回答的真实统计（赞同数 / 浏览量 / 评论数） */
export async function fetchAnswerTrueStats(
  transport: ZhihuTransport,
  answerId: string,
  sanitizeError: (err: unknown) => string
): Promise<{ voteupCount: number; visitCount: number; commentCount?: number } | null> {
  await jitterSleep(250, 550);
  try {
    const { json } = await transport.getJson(
      `https://www.zhihu.com/api/v4/answers/${answerId}?include=voteup_count,visit_count,comment_count`,
      { label: `回答详情统计 ${answerId}`, allow404: true }
    );
    return {
      voteupCount: Number(json.voteup_count ?? json.reaction?.statistics?.up_vote_count ?? 0) || 0,
      visitCount: Number(json.visit_count ?? json.reaction?.statistics?.pv_count ?? 0) || 0,
      commentCount: typeof json.comment_count === "number" ? json.comment_count : undefined
    };
  } catch (e: unknown) {
    console.warn(`⚠️ 回答真实统计获取失败 (${answerId})，回退列表字段: ${sanitizeError(e)}`);
    return null;
  }
}

/** 赞同动态截断检测 */
export function isUpvotesTargetTruncated(target: any, cleanedHtml: string): boolean {
  if (target?.content_need_truncated === true) return true;
  const plain = cleanedHtml
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const excerpt = String(target?.excerpt || "").replace(/\s+/g, " ").trim();
  if (!plain) return Boolean(excerpt);
  if (!excerpt || plain.length < 150) return false;

  const strippedPlain = plain.replace(/[.…]+$/, "").trim();
  const strippedExcerpt = excerpt.replace(/[.…]+$/, "").trim();
  const endsWithEllipsis = plain.endsWith("...") || plain.endsWith("…");
  const endsWithPunct = /[。！？.!?…）」』】"”'’]$/.test(plain);

  if (strippedPlain === strippedExcerpt && (endsWithEllipsis || !endsWithPunct)) {
    return true;
  }
  if (
    plain.length <= 250 &&
    endsWithEllipsis &&
    strippedExcerpt.length >= 50 &&
    strippedPlain.slice(0, 50) === strippedExcerpt.slice(0, 50)
  ) {
    return true;
  }
  if (
    plain.length >= 170 &&
    plain.length <= 235 &&
    !endsWithPunct &&
    strippedExcerpt.length >= 50 &&
    strippedPlain.slice(0, 50) === strippedExcerpt.slice(0, 50)
  ) {
    return true;
  }
  return false;
}

/** 赞同动态长正文截断时回源单篇详情接口 */
export async function fetchFullContentForUpvote(
  transport: ZhihuTransport,
  sourceType: "answer" | "article",
  sourceId: string,
  sanitizeError: (err: unknown) => string
): Promise<{
  contentHtml: string;
  excerpt: string;
  voteupCount?: number;
  commentCount?: number;
  favoriteCount?: number;
  visitCount?: number;
} | null> {
  await jitterSleep(250, 550);
  const url =
    sourceType === "answer"
      ? `https://www.zhihu.com/api/v4/answers/${sourceId}?include=content,excerpt,content_need_truncated,voteup_count,visit_count,comment_count,favorite_count`
      : `https://zhuanlan.zhihu.com/api/articles/${sourceId}`;
  try {
    const { json } = await transport.getJson(url, {
      label: `赞同全文回源 ${sourceType}:${sourceId}`,
      allow404: true
    });
    const contentHtml = cleanHtml(json?.content);
    if (!contentHtml) return null;
    return {
      contentHtml,
      excerpt: typeof json?.excerpt === "string" ? json.excerpt : "",
      voteupCount: typeof json?.voteup_count === "number" ? json.voteup_count : undefined,
      commentCount: typeof json?.comment_count === "number" ? json.comment_count : undefined,
      favoriteCount: typeof json?.favorite_count === "number" ? json.favorite_count : undefined,
      visitCount: typeof json?.visit_count === "number" ? json.visit_count : undefined
    };
  } catch (e: unknown) {
    console.warn(`⚠️ 赞同全文回源失败 (${sourceType}:${sourceId})，保留列表正文: ${sanitizeError(e)}`);
    return null;
  }
}
