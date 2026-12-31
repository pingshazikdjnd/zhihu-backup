/**
 * 爬虫核心平台无关类型定义。
 * 严格禁止导入任何 node:* / playwright / apify 模块，确保未来可直接打包进浏览器扩展（Chrome/Edge Extension）。
 */

export type RunType =
  | "all"
  | "answers"
  | "articles"
  | "collections"
  | "upvotes"
  | "following"
  | "following-list"
  | "repair-comments"
  | "refresh-queue";

export type CommentSyncMode = "full" | "hot" | "none";
export type FollowingSensitivity = "strict" | "standard" | "relaxed";

export interface SyncConfigInput {
  commentsMyAnswers?: CommentSyncMode;
  commentsCollections?: CommentSyncMode;
  commentsUpvotes?: CommentSyncMode;
  commentsFollowing?: CommentSyncMode;
  followingSensitivity?: FollowingSensitivity;
  upvotesIncrementalDays?: 0 | 30;
}

export interface FollowedUserProgress {
  resumeOffset: number;
  historyDone: boolean;
  syncMode: "default" | "full";
  lastCheckedAnswerId?: string;
}

export interface InputSchema {
  runType: RunType;
  isFast: boolean;
  apiUrl: string;
  apiSecret?: string;
  zhihuUsername: string;
  cookieString?: string;
  upvotesCursor?: string;
  fullModeUsers?: string[];
  repairTargets?: string[];
  commentRefreshQueue?: string[];
  followedProgress?: Record<string, FollowedUserProgress>;
  syncOwnerId?: string;
  syncConfig?: SyncConfigInput;
}

export interface NormalizedSyncConfig {
  commentsMyAnswers: CommentSyncMode;
  commentsCollections: CommentSyncMode;
  commentsUpvotes: CommentSyncMode;
  commentsFollowing: CommentSyncMode;
  followingSensitivity: FollowingSensitivity;
  upvotesIncrementalDays: 0 | 30;
}

export interface ZhihuGetJsonOptions {
  label?: string;
  countStats?: boolean;
  maxRetries?: number;
  allow404?: boolean;
  allowEmptyPage?: boolean;
}

/**
 * 知乎请求传输层抽象：
 * - Node/Apify 环境由 runtime/playwright-transport.ts 注入（复用 Playwright context.request + 风控重试）
 * - 未来浏览器插件环境可直接用扩展后台 fetch(..., { credentials: "include" }) 实现同一接口
 */
export interface ZhihuTransport {
  getJson(url: string, opts?: ZhihuGetJsonOptions): Promise<{ json: any; status: number }>;
  close?(): Promise<void>;
}

export interface CrawlerStats {
  saved: number;
  checked: number;
  skippedUnchanged: number;
  failed: number;
  authRejected: number;
  riskEmpty: number;
  zhihuRejected: number;
  riskFailStreak: number;
  riskExhausted: boolean;
  riskPaused: boolean;
  riskPauseMs: number;
  consecutiveFailures: number;
  circuitBroken: boolean;
  estimatedWrites: number;
  r2ThreadWrites: number;
}

export interface RepairCommentSummary {
  total: number;
  ok: number;
  skipped: number;
  failed: number;
  stopped: boolean;
}

export interface ExistingContentSummary {
  contentHash: string;
  title: string;
  commentCount: number;
  archivedCommentCount: number;
  voteupCount: number;
  favoriteCount?: number;
  visitCount?: number;
  authorName?: string;
  authorUrlToken?: string | null;
  authorHeadline?: string | null;
  authorAvatar?: string | null;
  updatedTime: string | null;
  isCollapsed: boolean;
  collapseReason: string | null;
  commentStatus: string | null;
  commentStatusText: string | null;
  isLabeled: boolean;
  isDeleted?: boolean;
  hasBody?: boolean;
  hasMainComments: boolean;
  mainRootCount?: number;
  hasIncompleteMainComments?: boolean;
  hasRetryableFailedImages?: boolean;
}

export interface CheckExistingResponse {
  existing: Record<string, ExistingContentSummary>;
  upvotes?: Record<string, string>;
  commentOffloadActive?: boolean;
}

export interface ChildComment {
  id: string;
  parentId: string;
  author: string;
  authorAvatar?: string;
  beReplied?: string;
  content: string;
  img?: string;
  imageUrl?: string;
  time?: string;
  location?: string;
  likes: number;
  isAuthor?: boolean;
  isCollapsed?: boolean;
  isReviewing?: boolean;
  isDeleted?: boolean;
}

export interface RootCommentGroup {
  id: string;
  author: string;
  authorAvatar?: string;
  content: string;
  img?: string;
  imageUrl?: string;
  time?: string;
  location?: string;
  likes: number;
  isAuthor?: boolean;
  isTop?: boolean;
  isFeatured?: boolean;
  isCollapsed?: boolean;
  isReviewing?: boolean;
  isDeleted?: boolean;
  childCount: number;
  children: ChildComment[];
  isChildrenComplete: boolean;
  isChildrenClosed?: boolean;
}

export interface CachedFollowedUser {
  urlToken: string;
  userId: string;
  name: string;
  avatarUrl: string;
  headline: string;
  answerCount: number;
  articlesCount: number;
  followerCount: number;
}

export interface FollowingAiCandidate {
  sourceType: "answer" | "article";
  sourceId: string;
  title: string;
  questionTitle: string;
  excerpt: string;
  voteupCount: number;
  commentCount: number;
  explicitCommentCount?: number;
  favoriteCount: number;
  isCollapsed: boolean;
  isLabeled: boolean;
  riskScore: number;
  riskTags: string[];
  contentInput: Record<string, unknown>;
}

export interface CrawlerLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}
