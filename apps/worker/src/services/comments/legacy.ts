import { db } from "../../db.js";
import { buildChangeStatement } from "../changes.js";
import { isAvatarUrlChanged, normalizeForHash, sha256 } from "../../utils/hash.js";
import { withKeyLock } from "../lock.js";
import type { IngestCommentsInput } from "shared";
import { BATCH_SIZE, MAX_ROOT_COMMENT_OFFSET, clampInt } from "./shared.js";

/**
 * 评论同步。
 *
 * 原来每条评论按「INSERT comments / INSERT comment_versions / emitChange」逐条 await，
 * 300 条评论 ≈ 900 次 D1 往返，会撞 Workers 子请求上限。
 * 现在先把所有语句按顺序拼好，再分批 batch 提交：
 *   - 每批内部是原子的（D1 batch 语义）
 *   - 往返次数从 O(n) 降到 O(n/100)
 */
export function replaceComments(input: IngestCommentsInput) {
  // 同 pk 写串行化：并发评论同步的对账互相看不见对方刚插入的行，
  // 会产生批量假删除事件（详见 lock.ts）
  return withKeyLock(`comments:${input.contentPk}`, () => replaceCommentsInner(input));
}

async function replaceCommentsInner(input: IngestCommentsInput) {
  const now = new Date().toISOString();

  const existingRows = await db.prepare(`
    SELECT id, comment_hash, is_deleted, author_name, author_avatar, likes, time_text, location, is_author, is_top, is_featured
    FROM comments
    WHERE content_pk = ?
  `).all(input.contentPk) as Array<{
    id: string;
    comment_hash: string;
    is_deleted: number;
    author_name: string | null;
    author_avatar: string | null;
    likes: number;
    time_text: string | null;
    location: string | null;
    is_author: number;
    is_top: number;
    is_featured: number;
  }>;

  const existingMap = new Map(existingRows.map(row => [row.id, row]));
  // 知乎评论按点赞序+offset 分页，抓取期间点赞变化会让同一条评论漂移到
  // 相邻页，payload 里出现重复 id：不去重的话两条同 id INSERT 撞主键，
  // 整批原子失败且重试（同 payload）必然再失败（同 collections 的去重方案）
  const uniqueComments = new Map<string, typeof input.comments[number]>();
  for (const c of input.comments) {
    uniqueComments.set(c.id, c);
  }
  // 图片与 hash 在写语句循环外一次算好：
  // - img 是标准字段，imageUrl 是旧通道兼容字段，标准 img 优先；
  // - hash 输入仍是 `${content}|${img}|${likes}`，同一评论换通道不会因字段名不同而反复产生版本/事件。
  const preparedComments = new Map<string, {
    comment: typeof input.comments[number];
    img: string;
    hash: string;
  }>();
  for (const c of uniqueComments.values()) {
    const img = c.img || c.imageUrl || "";
    const hash = await sha256(normalizeForHash(`${c.content}|${img}|${c.likes}`));
    preparedComments.set(c.id, { comment: c, img, hash });
  }
  // 分批提交时对账基准是 allIds（全量），单发时是本批 comments 的 id
  const incomingIds = new Set(input.allIds ?? input.comments.map(c => c.id));

  let added = 0;
  let updated = 0;
  let deleted = 0;

  // 语句统一收集后按序 batch 提交（不再写 comment_versions）
  const stmts: any[] = [];

  for (const { comment: c, img, hash } of preparedComments.values()) {
    const exists = existingMap.get(c.id);

    if (!exists) {
      stmts.push(db.prepare(`
        INSERT INTO comments (
          id, content_pk, parent_comment_id, author_name, author_avatar, be_replied,
          content_md, img_url, time_text, location, likes, is_author, is_top, is_featured, comment_hash,
          first_seen_at, last_seen_at, is_deleted, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
      `).raw(
        c.id,
        input.contentPk,
        c.parentId ?? null,
        c.author,
        c.authorAvatar,
        c.beReplied ?? null,
        c.content,
        img,
        c.time,
        c.location,
        c.likes,
        c.isAuthor ? 1 : 0,
        c.isTop ? 1 : 0,
        c.isFeatured ? 1 : 0,
        hash,
        now,
        now
      ));

      // 评论快照不再写 comment_versions（D1 写放大主要来源），表保留仅作历史归档
      stmts.push(buildChangeStatement({
        eventType: "comment.added",
        entityType: "comment",
        entityPk: c.id,
        contentPk: input.contentPk,
        summary: `${c.author}: ${c.content.slice(0, 30)}`,
        payload: { commentId: c.id, contentPk: input.contentPk }
      }));

      added++;
      continue;
    }

    if (exists.comment_hash !== hash || exists.is_deleted === 1) {
      // 入参省略徽标字段时保留库内已有值：不能把「没传」当成 false 冲掉已有的答主/置顶/精选标记
      const updateIsAuthor = c.isAuthor !== undefined ? (c.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
      const updateIsTop = c.isTop !== undefined ? (c.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
      const updateIsFeatured = c.isFeatured !== undefined ? (c.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
      stmts.push(db.prepare(`
        UPDATE comments
        SET parent_comment_id = ?,
            author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            be_replied = ?,
            content_md = COALESCE(NULLIF(?, ''), content_md),
            img_url = COALESCE(NULLIF(?, ''), img_url),
            time_text = COALESCE(NULLIF(?, ''), time_text),
            location = COALESCE(NULLIF(?, ''), location),
            likes = ?, is_author = ?, is_top = ?, is_featured = ?, comment_hash = ?, last_seen_at = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `).raw(
        c.parentId ?? null,
        c.author,
        c.authorAvatar,
        c.beReplied ?? null,
        c.content,
        img,
        c.time,
        c.location,
        c.likes,
        updateIsAuthor,
        updateIsTop,
        updateIsFeatured,
        hash,
        now,
        c.id
      ));

      stmts.push(buildChangeStatement({
        eventType: "comment.updated",
        entityType: "comment",
        entityPk: c.id,
        contentPk: input.contentPk,
        summary: `${c.author}: ${c.content.slice(0, 30)}`,
        payload: { commentId: c.id, contentPk: input.contentPk }
      }));

      updated++;
      continue;
    }

    // 内容没变，只在头像/时间/位置确有变化时才刷新；
    // 点赞数已纳入 comment_hash，不再单独判断。删除态复活由上面的更新分支处理。
    // 旧行 time_text/location 可能是 NULL，本次抓取缺失时是空串：二者视为相同，
    // 否则每次同步都会因 NULL !== "" 再发一条刷新 UPDATE。
    const nextAuthor = c.author || "";
    // 入参省略徽标字段时保留库内已有值；显式传 false 仍允许清除为 0
    const nextIsAuthor = c.isAuthor !== undefined ? (c.isAuthor ? 1 : 0) : Number(exists.is_author ?? 0);
    const nextIsTop = c.isTop !== undefined ? (c.isTop ? 1 : 0) : Number(exists.is_top ?? 0);
    const nextIsFeatured = c.isFeatured !== undefined ? (c.isFeatured ? 1 : 0) : Number(exists.is_featured ?? 0);
    const nextTime = c.time || "";
    const nextLocation = c.location || "";
    const needsRefresh =
      isAvatarUrlChanged(exists.author_avatar, c.authorAvatar) ||
      (nextTime !== "" && (exists.time_text || "") !== nextTime) ||
      (nextLocation !== "" && (exists.location || "") !== nextLocation) ||
      (nextAuthor !== "" && (exists.author_name || "") !== nextAuthor) ||
      Number(exists.is_author ?? 0) !== nextIsAuthor ||
      Number(exists.is_top ?? 0) !== nextIsTop ||
      Number(exists.is_featured ?? 0) !== nextIsFeatured;

    if (needsRefresh) {
      stmts.push(db.prepare(`
        UPDATE comments
        SET author_name = COALESCE(NULLIF(?, ''), author_name),
            author_avatar = COALESCE(NULLIF(?, ''), author_avatar),
            last_seen_at = ?, likes = ?,
            time_text = COALESCE(NULLIF(?, ''), time_text),
            location = COALESCE(NULLIF(?, ''), location),
            is_author = ?, is_top = ?, is_featured = ?,
            is_deleted = 0, deleted_at = NULL
        WHERE id = ?
      `).raw(
        c.author,
        c.authorAvatar,
        now,
        c.likes,
        nextTime,
        nextLocation,
        nextIsAuthor,
        nextIsTop,
        nextIsFeatured,
        c.id
      ));
    }
  }

  // 删除检测：抓取不完整时整段跳过，避免误标
  if (!input.partial) {
    for (const row of existingRows) {
      if (!incomingIds.has(row.id) && row.is_deleted === 0) {
        stmts.push(db.prepare(`
          UPDATE comments
          SET is_deleted = 1, deleted_at = ?, last_seen_at = ?
          WHERE id = ?
        `).raw(now, now, row.id));

        stmts.push(buildChangeStatement({
          eventType: "comment.deleted",
          entityType: "comment",
          entityPk: row.id,
          contentPk: input.contentPk,
          summary: row.id,
          payload: { commentId: row.id }
        }));

        deleted++;
      }
    }
  }

  for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
    await db.batch(stmts.slice(i, i + BATCH_SIZE));
  }

  return { added, updated, deleted };
}

export const MAX_LIST_COMMENTS_LIMIT = 500;

export async function listComments(
  contentPk: string,
  opts: { limit?: number; offset?: number } = {}
) {
  const limit = clampInt(opts.limit, MAX_LIST_COMMENTS_LIMIT, 1, MAX_LIST_COMMENTS_LIMIT);
  const offset = clampInt(opts.offset, 0, 0, MAX_ROOT_COMMENT_OFFSET);
  return await db.prepare(`
    SELECT *
    FROM comments
    WHERE content_pk = ?
    ORDER BY first_seen_at ASC
    LIMIT ? OFFSET ?
  `).all(contentPk, limit, offset);
}
