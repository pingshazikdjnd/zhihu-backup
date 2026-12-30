-- 1) 清理 comments 表 5 条冗余/死索引（本地 280 万行实测可回收 ~550-600 MB，写入维护 B-tree 从 7 棵降到 2 棵）
-- idx_comments_content_pk 已被 idx_comments_root_rank(content_pk, parent_comment_id, ...) 最左前缀完全覆盖
DROP INDEX IF EXISTS idx_comments_content_pk;
-- 无任何线上查询使用 last_seen_at / is_deleted 单列或旧扁平 (content_pk, first_seen_at) 索引
DROP INDEX IF EXISTS idx_comments_last_seen;
DROP INDEX IF EXISTS idx_comments_deleted;
DROP INDEX IF EXISTS idx_comments_content_seen;
-- 旧全量索引给 280 万条 parent_comment_id IS NULL 根评论建了空壳索引（~70 MB）；
-- 改为部分索引，仅索引旧版 D1 扁平子评论（0 字节开销，同时保留历史回读性能）
DROP INDEX IF EXISTS idx_comments_parent;
CREATE INDEX IF NOT EXISTS idx_comments_parent_nonnull
  ON comments(parent_comment_id)
  WHERE parent_comment_id IS NOT NULL;

-- 2) 补齐知乎接口原生返回的显式状态标签（SQLite ALTER TABLE ADD COLUMN 为 O(1) 纯元数据操作，不重写历史行）
-- contents：折叠原因 + 评论区状态（open / closed / restricted）与原文提示
ALTER TABLE contents ADD COLUMN collapse_reason TEXT;
ALTER TABLE contents ADD COLUMN comment_status TEXT;
ALTER TABLE contents ADD COLUMN comment_status_text TEXT;

-- comments：知乎 comment_v5 原生返回的折叠/审核中标记
ALTER TABLE comments ADD COLUMN is_collapsed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE comments ADD COLUMN is_reviewing INTEGER NOT NULL DEFAULT 0;
