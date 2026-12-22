-- 为推荐候选池的已删/折叠优先与全站高赞排序补充复合索引，避免每 60s 触发 CASE WHEN 全表排序
CREATE INDEX IF NOT EXISTS idx_contents_voteup_last_seen
  ON contents(voteup_count DESC, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_contents_deleted_collapsed_voteup
  ON contents(is_deleted, is_collapsed, voteup_count DESC, last_seen_at DESC);

-- 已删候选查询（WHERE c.is_deleted = 1 ORDER BY voteup_count DESC, last_seen_at DESC）
-- 不带 is_collapsed 过滤，上面的三列索引只能定位到 is_deleted 前缀、排序仍需临时 B-tree，
-- 因此单独补一条 (is_deleted, voteup_count DESC, last_seen_at DESC) 让 ORDER BY 直接走索引。
CREATE INDEX IF NOT EXISTS idx_contents_deleted_voteup
  ON contents(is_deleted, voteup_count DESC, last_seen_at DESC);
