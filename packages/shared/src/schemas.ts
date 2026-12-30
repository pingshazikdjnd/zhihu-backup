import { z } from "zod";

export const ContentTypeSchema = z.enum(["answer", "article", "pin"]);

// zod 的 .url() 是宽松校验：javascript:/data:/file:/无主机 URL 都能过。
// sourceUrl 会被读接口原样返回给前端渲染，非 http(s) 协议就是存储型 XSS 载荷
const HttpUrl = z.string().url().refine(
  (u) => {
    try {
      const parsed = new URL(u);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
      // 抓取端缺字段时会拼出 /question/undefined/、/answer/null 这类占位 URL。
      // 只拒绝整段恰为 undefined/null 的路径段，普通单词（如 nullable）照常通过。
      return !parsed.pathname
        .split("/")
        .some(segment => segment === "undefined" || segment === "null");
    } catch {
      return false;
    }
  },
  { message: "sourceUrl must be an http(s) URL without undefined/null path segments" }
);

const NullableStringToEmpty = z.string().nullable().optional().transform(v => v ?? "");
const NullableOptionalString = z.string().nullable().optional().transform(v => (v === null ? undefined : v));
const NullableOptionalBool = z.boolean().nullable().optional().transform(v => (v === null ? undefined : v));
export const CommentStatusSchema = z.enum(["open", "closed", "restricted"]);
const NullableOptionalCommentStatus = CommentStatusSchema.nullable().optional().transform(v => (v === null ? undefined : v));

export const IngestContentSchema = z.object({
  sourceType: ContentTypeSchema,
  sourceId: z.string().trim().min(1),
  title: NullableStringToEmpty,
  sourceUrl: HttpUrl,
  author: z.object({
    name: NullableStringToEmpty,
    urlToken: z.string().nullable().optional().default(null),
    avatarUrl: NullableStringToEmpty,
    headline: NullableStringToEmpty
  }).nullable().optional().transform(v => v ?? { name: "", urlToken: null, avatarUrl: "", headline: "" }),
  question: z.object({
    id: NullableStringToEmpty,
    title: NullableStringToEmpty
  }).nullable().optional().transform(v => (v === null ? undefined : v)),
  contentHtml: NullableStringToEmpty,
  contentMd: NullableStringToEmpty,
  excerpt: NullableStringToEmpty,
  voteupCount: z.number().int().nonnegative().optional().default(0),
  commentCount: z.number().int().nonnegative().optional().default(0),
  favoriteCount: z.number().int().nonnegative().optional().default(0),
  visitCount: z.number().int().nonnegative().optional().default(0),
  // 不给默认值：弱数据源（赞同/收藏动态）常不带这些状态字段，
  // 默认 false/空串会在更新路径把库里已有的折叠/闭评/黄标状态冲掉
  isCollapsed: NullableOptionalBool,
  collapseReason: NullableOptionalString,
  commentStatus: NullableOptionalCommentStatus,
  commentStatusText: NullableOptionalString,
  isLabeled: NullableOptionalBool,
  labelInfo: NullableStringToEmpty,
  createdTime: NullableStringToEmpty,
  updatedTime: NullableStringToEmpty,
  // 修复损坏 blob 用：即使远端正文未变也强制重写 R2 正文，
  // 不复用 offload 副本、也不因 putIfAbsent 命中已有对象而跳过
  forceRewriteBody: z.boolean().optional()
});

export const IngestCommentSchema = z.object({
  id: z.string().trim().min(1),
  parentId: z.string().trim().transform(v => (v === "" ? null : v)).nullable().optional().default(null),
  author: z.string().optional().default(""),
  authorAvatar: z.string().optional().default(""),
  beReplied: z.string().nullable().optional().default(null),
  content: z.string().optional().default(""),
  img: z.string().optional().default(""),
  // 旧通道/新通道的图片字段归一：img 仍是标准字段，imageUrl 仅作兼容回退
  imageUrl: z.string().optional().default(""),
  time: z.string().optional().default(""),
  location: z.string().optional().default(""),
  likes: z.number().int().nonnegative().optional().default(0),
  // 不给默认值：弱数据源常省略这三个徽标，默认 false 会在更新路径把库里已有的
  // 答主/置顶/精选标记冲成 0。省略 = 保留库内现值，显式 false 才清除。
  isAuthor: z.boolean().optional(),
  isTop: z.boolean().optional(),
  isFeatured: z.boolean().optional()
});

export const IngestCommentsSchema = z.object({
  contentPk: z.string().trim().min(1),
  // 单请求上限 1500：×3 语句/条 ÷100 语句/批 = 45 个 D1 batch，
  // 刚好压在 Workers 免费版 50 子请求限制之内（2000 条会到 61 批必炸）
  comments: z.array(IngestCommentSchema).max(1500),
  // 分批提交时由最后一批附带本次抓取的全量评论 id：
  // 删除对账必须对全量做，否则前面批次刚插入的评论会被误判删除
  allIds: z.array(z.string().trim().min(1)).optional(),
  // true = 本次抓取不完整（中途失败），跳过删除检测，避免误标删除
  partial: z.boolean().optional().default(false)
});

// 按「根」分组的评论同步：根评论留 D1 comments，子评论写 R2 childcomments/{rootId}.json。
// 每请求 ≤20 个根：partial 合并最坏 20 GET + 20 PUT + D1 batch，压在 50 子请求限制内。
export const IngestCommentsByRootSchema = z.object({
  contentPk: z.string().trim().min(1),
  roots: z.array(z.object({
    id: z.string().trim().min(1),
    author: z.string(),
    authorAvatar: z.string().optional(),
    content: z.string(),
    img: z.string().optional(),
    imageUrl: z.string().optional(),
    time: z.string().optional(),
    location: z.string().optional(),
    likes: z.number().int().nonnegative(),
    isAuthor: z.boolean().optional(),
    isTop: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
    isCollapsed: z.boolean().optional(),
    isReviewing: z.boolean().optional(),
    isDeleted: z.boolean().optional(),
    childCount: z.number().int().nonnegative().default(0),
    children: z.array(z.object({
      id: z.string().trim().min(1),
      parentId: z.string().trim().min(1),
      author: z.string(),
      authorAvatar: z.string().optional(),
      beReplied: z.string().nullable().optional(),
      content: z.string(),
      img: z.string().optional(),
      imageUrl: z.string().optional(),
      time: z.string().optional(),
      location: z.string().optional(),
      likes: z.number().int().nonnegative(),
      isAuthor: z.boolean().optional(),
      isCollapsed: z.boolean().optional(),
      isReviewing: z.boolean().optional(),
      isDeleted: z.boolean().optional()
    })).default([]),
    isChildrenComplete: z.boolean().default(false),
    isChildrenClosed: z.boolean().optional()
  })).max(20),  // ≤20 根/请求，避免超 50 子请求限制
  // 评论区级别显式状态（来自 comment_v5 顶层 comment_status 或 403 闭评提示）
  commentStatus: CommentStatusSchema.optional(),
  commentStatusText: z.string().optional(),
  // 全量 root id 列表（分批时用于删除对账）
  allRootIds: z.array(z.string().trim().min(1)).optional(),
  partial: z.boolean().optional()
});
export type IngestCommentsByRootInput = z.infer<typeof IngestCommentsByRootSchema>;
export type IngestRootCommentInput = IngestCommentsByRootInput["roots"][number];
export type IngestChildCommentInput = IngestRootCommentInput["children"][number];

export const IngestCollectionItemSchema = z.object({
  sourceType: ContentTypeSchema,
  sourceId: z.string().trim().min(1),
  title: z.string().optional().default(""),
  authorName: z.string().optional().default(""),
  sourceUrl: HttpUrl
});

export const IngestCollectionSnapshotSchema = z.object({
  collection: z.object({
    id: z.string().trim().min(1),
    title: z.string(),
    ownerToken: z.string().optional().default(""),
    updatedTime: z.string().optional().default("")
  }),
  incremental: z.boolean().optional().default(false),
  // 单请求上限：5000 条实测会生成 101 个 batch（超免费版 50 子请求限制且半提交）
  items: z.array(IngestCollectionItemSchema).max(1000)
});

export type IngestContentInput = z.infer<typeof IngestContentSchema>;
export type IngestCommentsInput = z.infer<typeof IngestCommentsSchema>;
export type IngestCollectionSnapshotInput = z.infer<typeof IngestCollectionSnapshotSchema>;
