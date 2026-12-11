-- 查询计划优化索引：消除问题详情/同问题推荐全表扫描与根评论分页 TEMP B-TREE 排序
-- 全部使用 IF NOT EXISTS，保证对既有库重复 apply 幂等

CREATE INDEX IF NOT EXISTS idx_contents_question_id
  ON contents(question_id);

CREATE INDEX IF NOT EXISTS idx_comments_root_rank
  ON comments(content_pk, parent_comment_id, is_top DESC, likes DESC, id DESC);
