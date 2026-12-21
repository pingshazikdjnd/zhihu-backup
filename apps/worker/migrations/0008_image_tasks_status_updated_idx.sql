-- 按状态、更新时间与自增 id 组合索引，消除 image_tasks 领取任务时的全队列 TEMP B-TREE 排序扫描
CREATE INDEX IF NOT EXISTS idx_image_tasks_status_updated
  ON image_tasks(status, updated_at ASC, id ASC);
