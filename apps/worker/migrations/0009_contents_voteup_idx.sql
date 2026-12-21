-- 为推荐候选池的已删/折叠优先与全站高赞排序补充复合索引，避免每 60s 触发 CASE WHEN 全表排序
CREATE INDEX IF NOT EXISTS idx_contents_voteup_last_seen
  ON contents(voteup_count DESC, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_contents_deleted_collapsed_voteup
  ON contents(is_deleted, is_collapsed, voteup_count DESC, last_seen_at DESC);
