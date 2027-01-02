import { buildSubstringSearchClause, db } from "../db.js";
import { buildChangeStatement } from "./changes.js";
import { hasOffloadedComments } from "./comments.js";
import { ackCommentRefreshQueue } from "./refresh-queue.js";
import {
  deleteExternalObject,
  executeRemoteSql,
  executeRemoteSqlBatch,
  isNoSuchTableError,
  isObjectStorageProvider,
  listReadableCommentOffloadTargetsWithStatus,
  listReadableContentOffloadTargetsWithStatus,
  type ExternalStorageTarget,
  type ExternalTargetUrlPolicy,
  type RemoteSqlStatement
} from "./external-storage/index.js";
import { isAvatarUrlChanged, isSignificantCounterDelta } from "../utils/hash.js";
import { withKeyLock } from "./lock.js";
import { buildSearchText, computeContentHash, normalizeHtmlForHash, safeTruncate } from "shared";
import type { IngestContentInput } from "shared";
import { evictR2MemoryCache, purgeR2EdgeCache } from "../utils/r2-cache.js";

export { computeContentHash, normalizeHtmlForHash };

// D1 单行正文上限：正文原文存 R2，D1 只留纯文本供检索
const SEARCH_TEXT_LIMIT = 4000;

/**
 * 两阶段删除临时 hash 前缀：在删主 R2 对象之前先把 D1 的 content_hash 标记为
 * `__deleting__:<原hash>` 并清空 `content_md`，确保：
 * 1) 若后续 R2 或 D1 batch 失败且用户重试删除，仍可还原原 hash 完整清理所有对象；
 * 2) 若用户不再重试删除，后续普通同步看到的 `has_body=0` 且 hash 不匹配，会自动补写 R2 正文并恢复。
 */
export const DELETING_CONTENT_HASH_PREFIX = "__deleting__:";

/**
 * 占位 URL 识别：抓取端缺字段时会拼出 /question/undefined/、/answer/null 这类地址。
 * 只认整段恰为 undefined/null 的路径段，普通单词（如 nullable）不受影响。
 */
function hasPlaceholderPathSegment(url: string): boolean {
  try {
    return new URL(url).pathname
      .split("/")
      .some(segment => segment === "undefined" || segment === "null");
  } catch {
    return false;
  }
}

/** 判断 URL 是否为规范的 /question/<qid>/answer/<aid> 回答链接，避免弱载荷降级成 /answer/<aid> */
function isCanonicalQuestionAnswerUrl(url: string): boolean {
  if (hasPlaceholderPathSegment(url)) return false;
  try {
    return /\/question\/[^/]+\/answer\/[^/]+/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export type ExistingContentBeforeWrite = {
  content_hash: string | null;
  content_md: string | null;
  has_body: boolean;
};

export function upsertContent(
  input: IngestContentInput,
  bucket?: R2Bucket,
  opts?: {
    beforeWrite?: (existing: ExistingContentBeforeWrite | null) => Promise<void>;
    prepareExtraBatchStatements?: (existing: ExistingContentBeforeWrite | null) => Promise<unknown[]>;
  }
) {
  // 同 pk 写串行化：消除读-比-写的并发覆盖窗口（详见 lock.ts）
  return withKeyLock(`${input.sourceType}:${input.sourceId}`, () => upsertContentInner(input, bucket, opts));
}

async function upsertContentInner(
  input: IngestContentInput,
  bucket?: R2Bucket,
  opts?: {
    beforeWrite?: (existing: ExistingContentBeforeWrite | null) => Promise<void>;
    prepareExtraBatchStatements?: (existing: ExistingContentBeforeWrite | null) => Promise<unknown[]>;
  }
) {
  const now = new Date().toISOString();
  const pk = `${input.sourceType}:${input.sourceId}`;
  const isRealTime = (s?: string | null) => !!s && !s.startsWith("1970-01-01");
  // 保存原始正文：清空入库前，版本快照必须留有真实内容
  const rawHtml = input.contentHtml ?? "";
  const rawMd = input.contentMd ?? "";
  // 可搜索正文（HTML 原文存 R2，D1 保留纯文本，否则 content_md LIKE 永远匹配不到）
  const searchText = buildSearchText(rawMd, rawHtml, SEARCH_TEXT_LIMIT);
  // 哈希只吃归一化后的正文：图片 CDN 域名/签名抖动不应被判定为「正文已更新」。
  // 注意 htmlToStore / R2 里的原文不受影响，归一化结果仅在哈希比较中使用。
  const rawContentHash = await computeContentHash(rawMd, rawHtml, input.excerpt);

  // If excerpt is missing, extract from markdown/html into a local variable without mutating input.excerpt
  let effectiveExcerpt = input.excerpt ?? "";
  if (!effectiveExcerpt || effectiveExcerpt === "null" || effectiveExcerpt.trim() === "") {
    const raw = (rawMd || rawHtml).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (raw) {
      effectiveExcerpt = safeTruncate(raw, 300);
    }
  }

  // 注意：不能就地清空 input.contentHtml / input.contentMd。
  // 调用方（routes/ingest.ts）在 upsert 之后还要用这两个字段写 R2，
  // mutate 入参会让 R2 里存进空字符串。D1 侧只写空串的意图由下面的
  // safeContentHtml 单独控制。

  // 注意：下面这些列必须与后面 `existing.xxx || ""` 的兜底字段一一对应。
  // 之前漏了 author_name / content_html / content_md，导致兜底恒为 undefined：
  // 只要某次 ingest 不带正文（例如只更新点赞数），content_md（D1 里唯一的可搜索文本）
  // 就会被清空，全文搜索逐步失效且不可逆。
  const existing = await db.prepare(`
    SELECT pk, title, source_url, excerpt, question_id, question_title, author_url_token, created_time, updated_time,
           content_hash, voteup_count, comment_count, archived_comment_count, favorite_count, visit_count,
           author_name, author_avatar, author_headline,
           content_html, content_md,
           is_collapsed, collapse_reason, comment_status, comment_status_text,
           is_labeled, label_info, is_deleted,
           CASE WHEN (content_md IS NOT NULL AND content_md != '') OR EXISTS(SELECT 1 FROM content_versions cv WHERE cv.content_pk = contents.pk AND cv.version_hash = contents.content_hash) THEN 1 ELSE 0 END AS has_body
    FROM contents
    WHERE pk = ?
  `).get(pk) as any;

  // 在同 pk 的单层锁内先执行存储前写回调（确保与 deleteContentByPk 严格串行，杜绝锁外 TOCTOU）
  const existingSnapshot: ExistingContentBeforeWrite | null = existing
    ? {
        content_hash: existing.content_hash ?? null,
        content_md: existing.content_md ?? null,
        has_body: Number(existing.has_body ?? 0) === 1
      }
    : null;
  if (opts?.beforeWrite) {
    await opts.beforeWrite(existingSnapshot);
  }
  const extraStmts = opts?.prepareExtraBatchStatements
    ? await opts.prepareExtraBatchStatements(existingSnapshot)
    : [];

  if (!existing) {
    // D1 没有交互式事务：正文行、版本快照与 content.created 事件必须在同一个
    // batch 里原子提交，否则中途失败会留下「有正文没事件」等不可对账状态。
    const createStmts: any[] = [];
    const initCollapseReason = (input.collapseReason || "").trim() || null;
    const initCommentStatus = input.commentStatus || null;
    const initCommentStatusText = (input.commentStatusText || "").trim() || null;

    createStmts.push(db.prepare(`
      INSERT INTO contents (
        pk, source_type, source_id, source_url, title,
        author_name, author_url_token, author_avatar, author_headline,
        question_id, question_title, content_html, content_md, excerpt,
        voteup_count, comment_count, archived_comment_count, favorite_count, visit_count,
        is_collapsed, collapse_reason, comment_status, comment_status_text, is_labeled, label_info,
        created_time, updated_time, content_hash, first_seen_at, last_seen_at, is_deleted, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
    `).raw(
      pk,
      input.sourceType,
      input.sourceId,
      input.sourceUrl,
      input.title,
      input.author?.name ?? "",
      input.author?.urlToken || null,
      // 空串头像/简介存 null 而不是 ""：UPDATE 路径的 safe* 会把空串折叠成
      // null，首存 "" 与后续 null 比较恒不等，每次重同步都发一条假"头像更新"事件
      input.author?.avatarUrl || null,
      input.author?.headline || null,
      input.question?.id || null,
      input.question?.title || null,
      "",           // content_html 清空，原文在 R2
      searchText,   // content_md 存纯文本，供检索
      effectiveExcerpt,
      input.voteupCount,
      input.commentCount,
      input.commentCount,
      input.favoriteCount || 0,
      input.visitCount || 0,
      input.isCollapsed ? 1 : 0,
      initCollapseReason,
      initCommentStatus,
      initCommentStatusText,
      input.isLabeled ? 1 : 0,
      input.labelInfo || null,
      isRealTime(input.createdTime) ? input.createdTime : null,
      isRealTime(input.updatedTime) ? input.updatedTime : null,
      rawContentHash,
      now,
      now
    ));

    // 没有正文的入库（例如赞同动态里 target.content 为空）不插空版本，
    // 否则版本历史会被空行污染，后面对比"正文是否变化"也会失真。
    if (rawHtml || rawMd) {
      createStmts.push(db.prepare(`
        INSERT INTO content_versions (
          content_pk, version_hash, title, content_html, content_md, excerpt,
          voteup_count, comment_count, snapshot_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).raw(
        pk,
        rawContentHash,
        input.title,
        "", // 版本正文不写进 D1（原文在 R2 的 versions/{pk}/{hash}）
        "",
        effectiveExcerpt,
        input.voteupCount,
        input.commentCount,
        now
      ));
    }

    createStmts.push(buildChangeStatement({
      eventType: "content.created",
      entityType: "content",
      entityPk: pk,
      contentPk: pk,
      summary: input.title || pk,
      payload: { pk, sourceUrl: input.sourceUrl }
    }));
    if (extraStmts.length > 0) createStmts.push(...extraStmts);

    await db.batch(createStmts);

    return { pk, changed: true, created: true, prevCommentCount: 0, hash: rawContentHash };
  }

  // 无正文的更新（如赞同动态里 target.content 为空）不能覆盖正文哈希：
  // 空串哈希在 R2 里永远没有对应对象，详情读路径会指向不存在的键，
  // 正文会空窗到下次全量同步。计数仍正常更新，哈希沿用库里的旧值。
  const contentHash = (rawHtml || rawMd) ? rawContentHash : existing.content_hash;

  // 弱数据源（赞同动态等）常缺 question / 时间戳，且抓取端缺字段时会写
  // 1970-01-01 哨兵：空值与哨兵都不得覆盖库里的旧值（同 safeVoteupCount 思路）。
  // 1970 哨兵还会让 ORDER BY COALESCE(updated_time, ...) 恒命中假时间、排序跌底。
  // moments 等弱载荷缺 question 时会带非空占位串（"未知问题"、/question/undefined/）：
  // 非空但错误，同样不能覆盖库里的真实值，且这三个字段不参与 changes[] 比较、
  // 后续正确数据不会主动修复，必须在写入侧挡住
  const PLACEHOLDER_TITLES = new Set(["未知问题", "未知文章", "无标题"]);
  const safeTitle = (input.title && !PLACEHOLDER_TITLES.has(input.title))
    ? input.title
    : (existing.title || input.title || "");
  const safeSourceUrl =
    hasPlaceholderPathSegment(input.sourceUrl) ||
    (existing.source_url &&
      isCanonicalQuestionAnswerUrl(existing.source_url) &&
      !isCanonicalQuestionAnswerUrl(input.sourceUrl))
      ? (existing.source_url || input.sourceUrl)
      : input.sourceUrl;
  // 摘要在不同接口/兜底截断下长度可能略有差异：仅当库里摘要为空，或正文/标题确实更新时才覆盖摘要，
  // 避免未改动的同一条内容在不同抓取通道间来回覆盖摘要并触发无效 profileChanges UPDATE。
  const isContentOrTitleChanged = existing.content_hash !== contentHash || existing.title !== safeTitle;
  const safeExcerpt =
    (!existing.excerpt || isContentOrTitleChanged)
      ? (effectiveExcerpt || existing.excerpt || "")
      : existing.excerpt;
  const safeQuestionId = (input.question?.id || existing.question_id) || null;
  const incomingQuestionTitle =
    input.question?.title && !PLACEHOLDER_TITLES.has(input.question.title)
      ? input.question.title
      : "";
  const safeQuestionTitle = (incomingQuestionTitle || existing.question_title) || null;
  const safeUrlToken = (input.author?.urlToken || existing.author_url_token) || null;
  const safeLabelInfo = (input.labelInfo || existing.label_info) || null;
  const isLaterTime = (candidate?: string | null, baseline?: string | null) => {
    if (!isRealTime(candidate)) return false;
    if (!isRealTime(baseline)) return true;
    const candidateMs = Date.parse(candidate!);
    const baselineMs = Date.parse(baseline!);
    if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) {
      return candidateMs > baselineMs;
    }
    return candidate! > baseline!;
  };
  // 创建时间一旦为真实时间则锁定，更新时间只向前推进（或修复缺失/1970 哨兵），避免弱数据源/旧缓存回退
  const safeCreatedTime = isRealTime(existing.created_time)
    ? existing.created_time
    : (isRealTime(input.createdTime) ? input.createdTime : existing.created_time);
  const safeUpdatedTime = isLaterTime(input.updatedTime, existing.updated_time)
    ? input.updatedTime
    : existing.updated_time;

  // Preserve existing stats if incoming are 0 to prevent data loss from faulty API responses.
  const safeVoteupCount = (input.voteupCount === 0 && existing.voteup_count > 0) ? existing.voteup_count : input.voteupCount;
  // 评论数是例外：弱数据源（本次载荷不带正文，如收藏夹条目/赞同动态）里的 0 常常是
  // 「未提供」而非「真的被删光」，必须沿用旧值；但带正文的完整载荷里 0 是真实观测，
  // 若也锁死旧值，原站评论被删光后计数会永远停在旧数字。此时如实落 0，
  // 并由 replaceCommentsByRoot 的全量清零对账兜底（见 services/comments.ts）。
  const isWeakCommentPayload = !rawHtml && !rawMd;
  const safeCommentCount =
    (input.commentCount === 0 && existing.comment_count > 0 && isWeakCommentPayload)
      ? existing.comment_count
      : input.commentCount;
  const nextArchivedCommentCount = Math.max(
    Number(existing.archived_comment_count ?? 0) || 0,
    Number(existing.comment_count ?? 0) || 0,
    safeCommentCount
  );
  const safeFavoriteCount = (!input.favoriteCount && existing.favorite_count > 0) ? existing.favorite_count : (input.favoriteCount || 0);
  const safeVisitCount = (!input.visitCount && existing.visit_count > 0) ? existing.visit_count : (input.visitCount || 0);

  const avatarChanged = isAvatarUrlChanged(existing.author_avatar, input.author?.avatarUrl);
  const safeAuthorAvatar = (avatarChanged ? input.author?.avatarUrl : existing.author_avatar) || null;
  const safeAuthorHeadline = (input.author?.headline || existing.author_headline) || null;
  const rawAuthorName = input.author?.name || "";
  const safeAuthorName =
    rawAuthorName === "匿名" && existing.author_name && existing.author_name !== "匿名"
      ? existing.author_name
      : (rawAuthorName || existing.author_name) || "";
  // D1 不存正文原文（原文在 R2），只保留历史行里可能存在的旧值
  const safeContentHtml = existing.content_html || "";
  // 优先用本次生成的可搜索正文，否则保留库里的旧值
  const safeContentMd = searchText || existing.content_md || "";

  // 变更分两组：body 组必须整行落库并留版本/发事件；counter 组只是热度数字在动，
  // 用一条轻量 UPDATE 落库即可（不写版本、不发事件、不计 changed），
  // 否则每次同步都追加 content_versions + 事件，D1 每日写入额度被计数抖动打满，
  // 爬虫也永远等不到 changed=false 而无法早停。
  const bodyChanges: string[] = [];
  // profile 组是装饰性元数据（作者头像/简介）：头像 CDN 域名会轮换，同一头像每次
  // URL 字符串都不同，不能参与「内容是否变更」判定，否则每轮都误判变更、写入放大
  // 且爬虫永远等不到 changed=false。
  const profileChanges: string[] = [];
  const counterChanges: string[] = [];
  let isBodyChanged = false;
  let isRecoveringDeletedBody = false;

  // title 参与变更检测：否则"仅改标题"的更新走零事件分支，标题根本不落库
  if (existing.title !== safeTitle) {
    bodyChanges.push(`标题(${existing.title || "无"} -> ${safeTitle || "无"})`);
  }
  if (existing.content_hash !== contentHash) {
    const rawDeletingHash =
      typeof existing.content_hash === "string" && existing.content_hash.startsWith(DELETING_CONTENT_HASH_PREFIX)
        ? existing.content_hash.slice(DELETING_CONTENT_HASH_PREFIX.length)
        : null;
    if (rawDeletingHash !== null && rawDeletingHash === contentHash) {
      // 从中断的删除中恢复同一版正文：走 bodyChanges 更新写回 content_hash/content_md，但不记为正文改写
      bodyChanges.push("正文已修复");
      isRecoveringDeletedBody = true;
    } else {
      bodyChanges.push("正文已更新");
      isBodyChanged = true;
    }
  }
  if (isSignificantCounterDelta(existing.voteup_count, safeVoteupCount)) {
    counterChanges.push(`点赞数(${existing.voteup_count} -> ${safeVoteupCount})`);
  }
  if (existing.comment_count !== safeCommentCount) {
    counterChanges.push(`评论数(${existing.comment_count} -> ${safeCommentCount})`);
  }
  if (isSignificantCounterDelta(existing.favorite_count, safeFavoriteCount)) {
    counterChanges.push(`收藏数(${existing.favorite_count} -> ${safeFavoriteCount})`);
  }
  if (isSignificantCounterDelta(existing.visit_count, safeVisitCount)) {
    counterChanges.push(`浏览量(${existing.visit_count} -> ${safeVisitCount})`);
  }
  if (avatarChanged) {
    profileChanges.push("作者头像更新");
  }
  if ((existing.author_headline || null) !== safeAuthorHeadline) {
    profileChanges.push("作者简介更新");
  }
  if ((existing.author_name || "") !== safeAuthorName) {
    profileChanges.push("作者名更新");
  }
  if ((existing.author_url_token || null) !== safeUrlToken) {
    profileChanges.push("作者标识更新");
  }
  if ((existing.source_url || "") !== safeSourceUrl) {
    profileChanges.push("来源链接更新");
  }
  if ((existing.question_id || null) !== safeQuestionId) {
    profileChanges.push("问题ID更新");
  }
  if ((existing.question_title || null) !== safeQuestionTitle) {
    profileChanges.push("问题标题更新");
  }
  if ((existing.label_info || null) !== safeLabelInfo) {
    profileChanges.push("标签详情更新");
  }
  if ((existing.created_time || null) !== (safeCreatedTime || null)) {
    profileChanges.push("创建时间修复");
  }
  if ((existing.updated_time || null) !== (safeUpdatedTime || null)) {
    profileChanges.push("更新时间修复");
  }
  if ((existing.excerpt || "") !== safeExcerpt) {
    profileChanges.push("摘要更新");
  }
  // 未传（弱数据源）时保留库里的既有值；显式 false 才置 0
  if (existing.is_deleted === 1) {
    bodyChanges.push("内容恢复");
  }
  if (!existing.content_md && searchText) {
    // 弱载荷首次建行后补全短正文时（即使 hash 与摘要一致），必须落库 content_md 保证全文检索有效
    profileChanges.push("补全检索正文");
  }
  const nextCollapsed = input.isCollapsed !== undefined ? (input.isCollapsed ? 1 : 0) : existing.is_collapsed;
  if (existing.is_collapsed !== nextCollapsed) {
    bodyChanges.push("折叠状态更新");
  }
  const safeCollapseReason =
    nextCollapsed === 0
      ? null
      : (input.collapseReason !== undefined
          ? ((input.collapseReason || "").trim() || null)
          : (existing.collapse_reason || null));
  const collapseReasonChanged = (existing.collapse_reason || null) !== safeCollapseReason;
  if (collapseReasonChanged) {
    profileChanges.push("折叠原因更新");
  }
  const safeCommentStatus = input.commentStatus !== undefined ? input.commentStatus : (existing.comment_status || null);
  const commentStatusChanged = (existing.comment_status || null) !== safeCommentStatus;
  const safeCommentStatusText =
    safeCommentStatus === "open"
      ? null
      : input.commentStatusText !== undefined
      ? ((input.commentStatusText || "").trim() || null)
      : commentStatusChanged
      ? null
      : (existing.comment_status_text || null);
  const commentStatusTextChanged = (existing.comment_status_text || null) !== safeCommentStatusText;
  const statusMetadataChanged = collapseReasonChanged || commentStatusChanged || commentStatusTextChanged;
  if (commentStatusChanged) {
    // 只有切入或切出「闭评(closed)」才发变更事件；限评(restricted)/open 静默落库，避免赞同流首次回填刷屏事件
    if (safeCommentStatus === "closed" || existing.comment_status === "closed") {
      bodyChanges.push(`评论区状态(${existing.comment_status || "open"} -> ${safeCommentStatus || "open"})`);
    } else {
      profileChanges.push("评论权限更新");
    }
  } else if (commentStatusTextChanged) {
    profileChanges.push("评论状态提示更新");
  }
  const nextLabeled = input.isLabeled !== undefined ? (input.isLabeled ? 1 : 0) : existing.is_labeled;
  if (existing.is_labeled !== nextLabeled) {
    bodyChanges.push("标签更新");
  }
  const profileMetadataChanged = profileChanges.length > 0;

  // comments 表尚无评论时先查外部评论分流库，仍无评论才强制返回 0 触发爬虫补抓；
  // 两条「无 body 变更」的返回路径与有变更路径共用同一逻辑。
  const resolvePrevCommentCount = async () => {
    let prevCommentCount = existing.comment_count;
    if (prevCommentCount > 0) {
      // 只需判断「有没有评论」：COUNT(*) 会扫全量评论行，热门内容每轮同步都是读放大
      const cStat = await db.prepare(
        `SELECT 1 AS has_any FROM comments WHERE content_pk = ? LIMIT 1`
      ).get<{ has_any: number }>(pk);
      // 只有「一条评论都没入库」才强制补抓。此前用 author_avatar IS NULL 判定
      // 「旧格式未迁移」，但知乎匿名/注销用户的头像本来就是空，导致这些内容
      // 永远被判为未抓全、每轮全量重抓评论，早停被反复清零。
      if (!cStat) {
        const hasRemote = bucket ? await hasOffloadedComments(bucket, pk).catch(() => false) : false;
        if (!hasRemote) {
          prevCommentCount = 0;
        }
      }
    }
    return prevCommentCount;
  };

  if (bodyChanges.length > 0) {
    const changes = bodyChanges.concat(profileChanges, counterChanges);
    // D1 没有交互式事务，batch 是唯一的原子手段：
    // 「更新 contents」「写 content_versions」「发 content.updated 事件」必须同生共死。
    const stmts: any[] = [];

    stmts.push(db.prepare(`
      UPDATE contents
      SET title = ?, author_name = ?, author_url_token = ?, author_avatar = ?, author_headline = ?,
          source_url = ?, question_id = ?, question_title = ?, content_html = ?, content_md = ?, excerpt = ?,
          voteup_count = ?, comment_count = ?, archived_comment_count = MAX(COALESCE(archived_comment_count, 0), comment_count, ?), favorite_count = ?, visit_count = ?,
          is_collapsed = ?, collapse_reason = ?, comment_status = ?, comment_status_text = ?, is_labeled = ?, label_info = ?,
          created_time = ?, updated_time = ?, content_hash = ?, last_seen_at = ?, is_deleted = 0, deleted_at = NULL
      WHERE pk = ?
    `).raw(
      safeTitle,
      safeAuthorName,
      safeUrlToken ?? null,
      safeAuthorAvatar,
      safeAuthorHeadline,
      safeSourceUrl,
      safeQuestionId ?? null,
      safeQuestionTitle ?? null,
      safeContentHtml,
      safeContentMd,
      safeExcerpt,
      safeVoteupCount,
      safeCommentCount,
      nextArchivedCommentCount,
      safeFavoriteCount,
      safeVisitCount,
      nextCollapsed,
      safeCollapseReason,
      safeCommentStatus,
      safeCommentStatusText,
      nextLabeled,
      safeLabelInfo ?? null,
      safeCreatedTime ?? null,
      safeUpdatedTime ?? null,
      contentHash,
      now,
      pk
    ));

    // 同样：无正文的更新不写版本，只更新计数；从删除中断恢复同一版正文时仅在缺失版本行时补齐（避免重复版本快照）
    if (isBodyChanged && (rawHtml || rawMd)) {
      stmts.push(db.prepare(`
        INSERT INTO content_versions (
          content_pk, version_hash, title, content_html, content_md, excerpt,
          voteup_count, comment_count, snapshot_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).raw(
        pk,
        contentHash,
        safeTitle,
        "", // 版本正文不写进 D1（原文在 R2 的 versions/{pk}/{hash}）
        "",
        safeExcerpt,
        safeVoteupCount,
        safeCommentCount,
        now
      ));
    } else if (isRecoveringDeletedBody && (rawHtml || rawMd)) {
      stmts.push(db.prepare(`
        INSERT INTO content_versions (
          content_pk, version_hash, title, content_html, content_md, excerpt,
          voteup_count, comment_count, snapshot_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM content_versions WHERE content_pk = ? AND version_hash = ?
        )
      `).raw(
        pk,
        contentHash,
        safeTitle,
        "",
        "",
        safeExcerpt,
        safeVoteupCount,
        safeCommentCount,
        now,
        pk,
        contentHash
      ));
    }

    // content.updated 事件并入同一个 batch：D1 batch 内整体成功或整体失败，
    // 不能再在 batch 之外单独 emitChange，否则会出现「正文已改但事件丢失」。
    stmts.push(buildChangeStatement({
      eventType: "content.updated",
      entityType: "content",
      entityPk: pk,
      contentPk: pk,
      summary: `[数据更新] ${safeTitle || pk} - ${changes.join(", ")}`,
      payload: { pk, sourceUrl: safeSourceUrl }
    }));
    if (extraStmts.length > 0) stmts.push(...extraStmts);

    await db.batch(stmts);

    const prevCommentCount = await resolvePrevCommentCount();
    return { pk, changed: true, created: false, prevCommentCount, hash: contentHash };
  } else if (profileChanges.length > 0 && counterChanges.length === 0) {
    // 仅作者资料/元数据变化：轻量更新，不写版本、不发事件、
    // changed 保持 false，让爬虫的早停判定正常工作
    const profileUpdateSql = `
      UPDATE contents
      SET author_name = ?, author_url_token = ?, author_avatar = ?, author_headline = ?,
          source_url = ?, question_id = ?, question_title = ?,
          collapse_reason = ?, comment_status = ?, comment_status_text = ?, label_info = ?,
          excerpt = ?, content_md = ?, created_time = ?, updated_time = ?, last_seen_at = ?
      WHERE pk = ?
    `;
    const profileParams = [
      safeAuthorName,
      safeUrlToken ?? null,
      safeAuthorAvatar,
      safeAuthorHeadline,
      safeSourceUrl,
      safeQuestionId ?? null,
      safeQuestionTitle ?? null,
      safeCollapseReason,
      safeCommentStatus,
      safeCommentStatusText,
      safeLabelInfo ?? null,
      safeExcerpt,
      safeContentMd,
      safeCreatedTime ?? null,
      safeUpdatedTime ?? null,
      now,
      pk
    ];
    if (extraStmts.length > 0) {
      await db.batch([db.prepare(profileUpdateSql).raw(...profileParams), ...extraStmts]);
    } else {
      await db.prepare(profileUpdateSql).run(...profileParams);
    }

    return {
      pk,
      changed: false,
      created: false,
      metadataUpdated: true,
      profileMetadataChanged,
      statusMetadataChanged,
      prevCommentCount: await resolvePrevCommentCount(),
      hash: contentHash
    };
  } else if (counterChanges.length > 0) {
    // 只更新计数字段：单条 UPDATE（4 个数字 + last_seen_at），不写版本、不发事件、
    // changed 保持 false，让爬虫的早停判定生效。
    // 若同时有 profileChanges，在同一句里顺带写作者与元数据列，避免资料或修复字段不落库
    const counterUpdateSql = `
      UPDATE contents
      SET voteup_count = ?, comment_count = ?, archived_comment_count = MAX(COALESCE(archived_comment_count, 0), comment_count, ?), favorite_count = ?, visit_count = ?,
          author_name = ?, author_url_token = ?, author_avatar = ?, author_headline = ?,
          source_url = ?, question_id = ?, question_title = ?,
          collapse_reason = ?, comment_status = ?, comment_status_text = ?, label_info = ?,
          excerpt = ?, content_md = ?, created_time = ?, updated_time = ?, last_seen_at = ?
      WHERE pk = ?
    `;
    const counterParams = [
      safeVoteupCount,
      safeCommentCount,
      nextArchivedCommentCount,
      safeFavoriteCount,
      safeVisitCount,
      safeAuthorName,
      safeUrlToken ?? null,
      safeAuthorAvatar,
      safeAuthorHeadline,
      safeSourceUrl,
      safeQuestionId ?? null,
      safeQuestionTitle ?? null,
      safeCollapseReason,
      safeCommentStatus,
      safeCommentStatusText,
      safeLabelInfo ?? null,
      safeExcerpt,
      safeContentMd,
      safeCreatedTime ?? null,
      safeUpdatedTime ?? null,
      now,
      pk
    ];
    if (extraStmts.length > 0) {
      await db.batch([db.prepare(counterUpdateSql).raw(...counterParams), ...extraStmts]);
    } else {
      await db.prepare(counterUpdateSql).run(...counterParams);
    }

    return {
      pk,
      changed: false,
      created: false,
      metadataUpdated: true,
      profileMetadataChanged,
      statusMetadataChanged,
      prevCommentCount: await resolvePrevCommentCount(),
      hash: contentHash
    };
  }

  if (extraStmts.length > 0) {
    await db.batch(extraStmts);
  }

  // 什么都没变：不执行任何 UPDATE（无谓的 last_seen_at 写入同样是每日额度黑洞）
  return { pk, changed: false, created: false, metadataUpdated: false, profileMetadataChanged: false, statusMetadataChanged: false, prevCommentCount: await resolvePrevCommentCount(), hash: contentHash };
}

export async function listContents(params: { type?: string; q?: string; author?: string; sort?: string; page?: number }) {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.type) {
    conditions.push(`c.source_type = ?`);
    values.push(params.type);
  }

  if (params.author) {
    conditions.push(`(c.author_name = ? OR c.author_url_token = ?)`);
    values.push(params.author, params.author);
  }

  if (params.q) {
    // q 钳制并规避 D1 LIKE 模式字节上限（长中文/转义串自动切到 instr(lower(col), ?) > 0）
    const search = buildSubstringSearchClause(["c.title", "c.question_title", "c.content_md"], params.q, 100);
    if (search) {
      conditions.push(search.clause);
      values.push(...search.params);
    }
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  // page 钳制：NaN/负数回落第 1 页；超大值会让 OFFSET 超出 SQLite int64 直接 500
  const parsedPage = Number(params.page ?? 1);
  const page = Number.isFinite(parsedPage) ? Math.min(Math.max(Math.trunc(parsedPage), 1), 100000) : 1;
  const limit = 50;
  const offset = (page - 1) * limit;

  const orderBy =
    params.sort === "vote"
      // 与迁移 0009 的 idx_contents_voteup_last_seen(voteup_count DESC, last_seen_at DESC) 完全对齐，避免全表 TEMP B-TREE 排序
      ? `c.voteup_count DESC, c.last_seen_at DESC`
      : params.sort === "time" || params.author
      ? `COALESCE(NULLIF(c.created_time, ''), NULLIF(c.updated_time, ''), '1970-01-01') DESC, CAST(c.source_id AS INTEGER) DESC`
      : `c.last_seen_at DESC`;

  // 仅第 1 页需要 total 计数；瀑布流翻页（page > 1，含搜索翻页）跳过冗余 COUNT(*) 全表扫描
  const needTotal = page === 1;
  const totalRow = needTotal
    ? (await db.prepare(`SELECT count(*) as c FROM contents c ${where}`).get(...values) as { c: number })
    : null;

  const rows = await db.prepare(`
    SELECT c.pk, c.source_type, c.source_id, c.title, c.question_title, c.source_url,
           c.author_name, c.author_url_token, c.author_avatar, c.author_headline, c.excerpt,
           c.voteup_count, MAX(c.comment_count, COALESCE(c.archived_comment_count, 0)) AS comment_count,
           c.archived_comment_count, c.favorite_count, c.visit_count,
           c.created_time, c.updated_time, c.last_seen_at,
           c.is_deleted, c.is_collapsed, c.collapse_reason, c.comment_status, c.comment_status_text,
           u.upvote_time
    FROM contents c
    LEFT JOIN upvotes u ON u.content_pk = c.pk
    ${where}
    ORDER BY ${orderBy}
    LIMIT ${limit} OFFSET ${offset}
  `).all(...values);

  return { rows, total: totalRow?.c };
}

export async function getContentDetail(pk: string) {
  const content = await db.prepare(`
    SELECT *
    FROM contents
    WHERE pk = ?
  `).get(pk) as any;

  if (!content) {
    return { content: null, versions: [] };
  }

  const liveCount = Number(content.comment_count ?? 0) || 0;
  const archivedCount = Number(content.archived_comment_count ?? 0) || 0;
  content.live_comment_count = liveCount;
  content.archived_comment_count = Math.max(liveCount, archivedCount);
  content.comment_count = content.archived_comment_count;

  const versions = await db.prepare(`
    SELECT id, version_hash, snapshot_at, voteup_count, comment_count
    FROM content_versions
    WHERE content_pk = ?
    ORDER BY snapshot_at DESC
  `).all(pk);

  return { content, versions };
}

/**
 * 显式删除单篇备份内容及其关联数据（仅由网页端用户确认后触发，绝不被自动同步调用）。
 */
export async function deleteContentByPk(
  pk: string,
  bucket?: R2Bucket,
  cacheOrigins?: string[],
  policy?: ExternalTargetUrlPolicy
): Promise<{
  deleted: boolean;
  notFound?: boolean;
  partialCleanup?: boolean;
  tooManyThreads?: boolean;
}> {
  return withKeyLock(pk, () => withKeyLock(`comments:${pk}`, async () => {
    // 动态估算已消耗的 Workers 子请求数（覆盖 authorizeWrite + 初始 2 次 D1 查询），
    // 为免费版 50 子请求上限预留安全余量，避免大帖删完主库后清理外部库撞 Too many subrequests
    let usedSubrequests = 3;
    const existing = await db.prepare(`SELECT pk, title, content_hash, content_md FROM contents WHERE pk = ?`)
      .get<{ pk: string; title: string | null; content_hash: string | null; content_md: string | null }>(pk);
    if (!existing) return { deleted: false, notFound: true };

    const versionRows = await db.prepare(
      `SELECT DISTINCT version_hash FROM content_versions WHERE content_pk = ?`
    ).all<{ version_hash: string }>(pk);

    const threadR2Keys: string[] = [];
    const threadEdgePurgeEntries: Array<{ key: string; cacheVersion?: string }> = [];
    const seenThreadEdgeEntries = new Set<string>();
    let lastRootId = "";
    let scannedThreads = 0;
    let lastBatchSize = 0;
    const THREAD_PAGE_SIZE = 2000;
    const THREAD_SAFETY_CAP = 20_000;
    while (scannedThreads < THREAD_SAFETY_CAP) {
      usedSubrequests++;
      const batchRows = await db.prepare(
        lastRootId
          ? `SELECT root_id, r2_key, thread_hash FROM comment_threads WHERE content_pk = ? AND root_id > ? ORDER BY root_id ASC LIMIT ?`
          : `SELECT root_id, r2_key, thread_hash FROM comment_threads WHERE content_pk = ? ORDER BY root_id ASC LIMIT ?`
      ).all<{ root_id: string; r2_key: string; thread_hash?: string | null }>(
        ...(lastRootId ? [pk, lastRootId, THREAD_PAGE_SIZE] : [pk, THREAD_PAGE_SIZE])
      );
      lastBatchSize = batchRows.length;
      if (batchRows.length === 0) break;
      scannedThreads += batchRows.length;
      for (const t of batchRows) {
        if (t.r2_key) {
          threadR2Keys.push(t.r2_key);
          if (!seenThreadEdgeEntries.has(t.r2_key)) {
            seenThreadEdgeEntries.add(t.r2_key);
            threadEdgePurgeEntries.push({ key: t.r2_key });
          }
          const ver = typeof t.thread_hash === "string" ? t.thread_hash.trim() : "";
          if (ver) {
            const verKey = `${t.r2_key}?v=${ver}`;
            if (!seenThreadEdgeEntries.has(verKey)) {
              seenThreadEdgeEntries.add(verKey);
              threadEdgePurgeEntries.push({ key: t.r2_key, cacheVersion: ver });
            }
          }
        }
      }
      lastRootId = batchRows[batchRows.length - 1].root_id;
      if (batchRows.length < THREAD_PAGE_SIZE) break;
    }
    if (scannedThreads >= THREAD_SAFETY_CAP && lastBatchSize === THREAD_PAGE_SIZE && lastRootId) {
      usedSubrequests++;
      const overflowRow = await db.prepare(
        `SELECT 1 AS has_more FROM comment_threads WHERE content_pk = ? AND root_id > ? LIMIT 1`
      ).get<{ has_more: number }>(pk, lastRootId);
      if (overflowRow) {
        return { deleted: false, tooManyThreads: true };
      }
    }

    const rawExistingHash =
      typeof existing.content_hash === "string" && existing.content_hash.startsWith(DELETING_CONTENT_HASH_PREFIX)
        ? existing.content_hash.slice(DELETING_CONTENT_HASH_PREFIX.length)
        : (existing.content_hash || "");
    const hashes = new Set<string>();
    if (rawExistingHash) hashes.add(rawExistingHash);
    for (const v of versionRows) {
      if (v.version_hash) hashes.add(v.version_hash);
    }

    // 两阶段安全删除：在删除主 R2 对象之前，先将 D1 的 content_md 置空并把
    // content_hash 标记为 `__deleting__:<rawHash>`，同时重置 comment_threads 哈希/完成态（保留 r2_key）。
    // - 若后续 R2 删除或 D1 batch 失败且用户重试删除：可从前缀还原原 hash 且保留全部 thread r2_key，不丢失待清理对象；
    // - 若用户放弃重试删除：后续普通同步看到 `has_body=0` / hash 不匹配与 thread_hash 为空，会自动重新补写正文与楼中楼 R2。
    if (bucket) {
      const deletingHash = `${DELETING_CONTENT_HASH_PREFIX}${rawExistingHash}`;
      const phase1Stmts: any[] = [];
      if (existing.content_hash !== deletingHash || existing.content_md) {
        phase1Stmts.push(
          db.prepare(`UPDATE contents SET content_md = '', content_hash = ? WHERE pk = ?`).raw(deletingHash, pk)
        );
      }
      if (threadR2Keys.length > 0) {
        phase1Stmts.push(
          db.prepare(
            `UPDATE comment_threads SET thread_hash = '', incoming_hash = '', preview_json = '[]', is_complete = 0 WHERE content_pk = ?`
          ).raw(pk)
        );
      }
      if (phase1Stmts.length === 1 && (existing.content_hash !== deletingHash || existing.content_md)) {
        usedSubrequests++;
        await db.prepare(`UPDATE contents SET content_md = '', content_hash = ? WHERE pk = ?`).run(deletingHash, pk);
      } else if (phase1Stmts.length > 0) {
        usedSubrequests++;
        await db.batch(phase1Stmts);
      }

      const r2Keys: string[] = [`html/${pk}`, `md/${pk}`];
      for (const h of hashes) {
        r2Keys.push(`html/${pk}/${h}`, `md/${pk}/${h}`);
      }
      for (const k of threadR2Keys) {
        r2Keys.push(k);
      }
      const uniqueR2Keys = Array.from(new Set(r2Keys));
      for (let i = 0; i < uniqueR2Keys.length; i += 1000) {
        usedSubrequests++;
        const chunk = uniqueR2Keys.slice(i, i + 1000);
        await bucket.delete(chunk);
        // 零子请求成本：主 R2 删除成功后立即驱逐进程内正文与楼中楼（含 ?v= 版本键）缓存，
        // 即使后续 D1 batch 失败、子请求预算耗尽或本地 HTTP 无 cacheOrigins 也不会继续返回已删对象。
        for (const k of chunk) evictR2MemoryCache(k);
      }
    }

    // 显式删除所有外键子表并留存一条 content.deleted 审计事件；
    // 不全表扫描无 content_pk 索引的 change_events 表（3.4GB 库保护）。
    usedSubrequests++;
    await db.batch([
      db.prepare(`DELETE FROM collection_items WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM upvotes WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM image_tasks WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM comment_versions WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM comment_threads WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM comments WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM content_versions WHERE content_pk = ?`).raw(pk),
      db.prepare(`DELETE FROM contents WHERE pk = ?`).raw(pk),
      buildChangeStatement({
        eventType: "content.deleted",
        entityType: "content",
        entityPk: pk,
        contentPk: pk,
        summary: `手动删除备份：${existing.title || pk}`,
        payload: { pk, manual: true }
      })
    ]);

    usedSubrequests += 2;
    await ackCommentRefreshQueue([pk]).catch(() => {});

    let partialCleanup = false;
    if (bucket) {
      const urgentHtmlKeys = [`html/${pk}`];
      for (const h of hashes) urgentHtmlKeys.push(`html/${pk}/${h}`);

      // 覆盖全部可读外部存储目标（SQL + S3/R2 对象存储，含 archive 归档库），严格检查配置发现状态。
      // 注：storageRole="mirror"（含 Webhook）按设计作为单向只增灾备镜像，不随主库删除自动撤回，前端删除确认文案已明确告知用户。
      usedSubrequests += 2;
      const [commentDiscovery, contentDiscovery] = await Promise.all([
        listReadableCommentOffloadTargetsWithStatus(bucket, policy),
        listReadableContentOffloadTargetsWithStatus(bucket, policy)
      ]);
      if (
        commentDiscovery.failed ||
        commentDiscovery.partialFailure ||
        contentDiscovery.failed ||
        contentDiscovery.partialFailure
      ) {
        partialCleanup = true;
        console.warn(`[deleteContentByPk] external target discovery degraded (${pk})`, {
          commentFailed: commentDiscovery.failed,
          commentPartial: commentDiscovery.partialFailure,
          contentFailed: contentDiscovery.failed,
          contentPartial: contentDiscovery.partialFailure
        });
      }

      const sqlTargetMeta = new Map<
        string,
        { target: ExternalStorageTarget; hasComments: boolean; hasContents: boolean }
      >();
      for (const t of commentDiscovery.targets) {
        if (t.provider === "turso" || t.provider === "cloudflare_d1") {
          sqlTargetMeta.set(t.id, { target: t, hasComments: true, hasContents: false });
        }
      }
      const objectTargetsMap = new Map<string, ExternalStorageTarget>();
      for (const t of contentDiscovery.targets) {
        if (t.provider === "turso" || t.provider === "cloudflare_d1") {
          const prev = sqlTargetMeta.get(t.id);
          if (prev) {
            prev.hasContents = true;
          } else {
            sqlTargetMeta.set(t.id, { target: t, hasComments: false, hasContents: true });
          }
        } else if (isObjectStorageProvider(t.provider)) {
          objectTargetsMap.set(t.id, t);
        }
      }

      const WORKER_FREE_SAFE_SUBREQUEST_LIMIT = 46;
      let remainingBudget = Math.max(0, WORKER_FREE_SAFE_SUBREQUEST_LIMIT - usedSubrequests);

      const sqlTasksToRun: Array<{
        target: ExternalStorageTarget;
        coreStatements: RemoteSqlStatement[];
        cleanVersionedBlobs: boolean;
      }> = [];
      for (const meta of sqlTargetMeta.values()) {
        const coreStatements: RemoteSqlStatement[] = [];
        if (meta.hasComments) {
          coreStatements.push(
            { sql: `DELETE FROM child_comment_blobs WHERE content_pk = ?`, params: [pk] },
            { sql: `DELETE FROM comment_threads WHERE content_pk = ?`, params: [pk] },
            { sql: `DELETE FROM comments WHERE content_pk = ?`, params: [pk] }
          );
        }
        if (meta.hasContents) {
          coreStatements.push({ sql: `DELETE FROM content_blobs WHERE pk = ?`, params: [pk] });
        }
        if (coreStatements.length === 0) continue;
        const coreCost = meta.target.provider === "cloudflare_d1" ? coreStatements.length : 1;
        const versionedCost = meta.hasContents ? 1 : 0;
        if (coreCost + versionedCost > remainingBudget) {
          partialCleanup = true;
          console.warn(
            `[deleteContentByPk] skipped external SQL cleanup for ${meta.target.name || meta.target.id} (${pk}): subrequest budget exceeded`
          );
          continue;
        }
        remainingBudget -= coreCost + versionedCost;
        sqlTasksToRun.push({
          target: meta.target,
          coreStatements,
          cleanVersionedBlobs: meta.hasContents
        });
      }

      const objectTasksToRun: Array<{ target: ExternalStorageTarget; keys: string[] }> = [];
      for (const target of objectTargetsMap.values()) {
        const cost = urgentHtmlKeys.length;
        if (cost > remainingBudget) {
          partialCleanup = true;
          console.warn(
            `[deleteContentByPk] skipped external object cleanup for ${target.name || target.id} (${pk}): subrequest budget exceeded`
          );
          continue;
        }
        remainingBudget -= cost;
        objectTasksToRun.push({ target, keys: urgentHtmlKeys });
      }

      const sqlResults = await Promise.allSettled(
        sqlTasksToRun.map(async task => {
          await executeRemoteSqlBatch(task.target, task.coreStatements, {
            timeoutMs: 4_000,
            allowLocalLoopback: policy?.allowLocalLoopback
          });
          if (task.cleanVersionedBlobs) {
            try {
              // content_blob_versions 在旧/归档库中可能不存在：独立执行并忽略缺表错误，
              // 绝不阻断前面的 content_blobs 删除，也不误报 partialCleanup
              await executeRemoteSql(
                task.target,
                `DELETE FROM content_blob_versions WHERE pk = ?`,
                [pk],
                { timeoutMs: 4_000, allowLocalLoopback: policy?.allowLocalLoopback }
              );
            } catch (err) {
              if (!isNoSuchTableError(err)) throw err;
            }
          }
        })
      );
      sqlResults.forEach((res, idx) => {
        if (res.status === "rejected") {
          partialCleanup = true;
          const target = sqlTasksToRun[idx]?.target;
          console.warn(`[deleteContentByPk] external SQL cleanup failed (${target?.name || target?.id}, ${pk}):`, res.reason);
        }
      });

      if (objectTasksToRun.length > 0) {
        const objectDeletes = objectTasksToRun.flatMap(task =>
          task.keys.map(key => ({
            target: task.target,
            key,
            promise: deleteExternalObject(task.target, key, { policy, timeoutMs: 4_000 })
          }))
        );
        const objResults = await Promise.allSettled(objectDeletes.map(item => item.promise));
        objResults.forEach((res, idx) => {
          if (res.status === "rejected") {
            partialCleanup = true;
            const item = objectDeletes[idx];
            console.warn(
              `[deleteContentByPk] external object cleanup failed (${item?.target.name || item?.target.id}, ${item?.key}):`,
              res.reason
            );
          }
        });
      }

      // 优先保障外部持久存储清理后，再用剩余子请求预算清理 R2 边缘缓存（cacheOrigins 为空时仍回落默认 EDGE_CACHE_ORIGIN）；
      // 预算不足时截断并标记 partialCleanup。进程内内存缓存已在 bucket.delete 后无条件驱逐。
      const effectiveOrigins = cacheOrigins && cacheOrigins.length > 0 ? cacheOrigins : undefined;
      const perKeyCost = effectiveOrigins ? effectiveOrigins.length : 1;
      if (urgentHtmlKeys.length > 0) {
        const allowedKeys = Math.min(urgentHtmlKeys.length, Math.floor(remainingBudget / perKeyCost));
        if (allowedKeys > 0) {
          remainingBudget -= allowedKeys * perKeyCost;
          const keysToPurge = urgentHtmlKeys.slice(0, allowedKeys);
          await Promise.allSettled(keysToPurge.map(k => purgeR2EdgeCache(k, { cacheOrigins: effectiveOrigins })));
        }
        if (allowedKeys < urgentHtmlKeys.length) {
          partialCleanup = true;
          console.warn(
            `[deleteContentByPk] skipped ${urgentHtmlKeys.length - allowedKeys}/${urgentHtmlKeys.length} edge cache purge(s) for ${pk}: subrequest budget exceeded`
          );
        }
      }
      if (threadEdgePurgeEntries.length > 0) {
        const allowedThreads = Math.min(threadEdgePurgeEntries.length, Math.floor(remainingBudget / perKeyCost));
        if (allowedThreads > 0) {
          remainingBudget -= allowedThreads * perKeyCost;
          await Promise.allSettled(
            threadEdgePurgeEntries
              .slice(0, allowedThreads)
              .map(entry =>
                purgeR2EdgeCache(entry.key, {
                  cacheOrigins: effectiveOrigins,
                  cacheVersion: entry.cacheVersion
                })
              )
          );
        }
        if (allowedThreads < threadEdgePurgeEntries.length) {
          partialCleanup = true;
          console.warn(
            `[deleteContentByPk] skipped ${threadEdgePurgeEntries.length - allowedThreads}/${threadEdgePurgeEntries.length} thread edge cache purge(s) for ${pk}: subrequest budget exceeded`
          );
        }
      }
    }

    return partialCleanup ? { deleted: true, partialCleanup: true } : { deleted: true };
  }));
}
