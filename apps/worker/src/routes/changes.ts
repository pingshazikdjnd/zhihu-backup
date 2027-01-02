import { Hono } from "hono";
import { db } from "../db.js";
import type { Bindings } from "../types.js";

export const changeRoutes = new Hono<{ Bindings: Bindings }>();

changeRoutes.get("/", async c => {
  // 公开无鉴权端点：limit 必须钳制。NaN 会把绑定参数变非法（500），
  // 负数在 SQLite 里 LIMIT -1 = 无上限，一次请求就能拉全表
  const parsed = Number(c.req.query("limit") || 100);
  const limit = Number.isFinite(parsed) ? Math.min(Math.max(Math.trunc(parsed), 1), 500) : 100;
  const excludeComments = c.req.query("exclude_comments") === "true";
  const onlyComments = c.req.query("only_comments") === "true";
  const setCacheHeader = () => {
    if (c.env.READ_AUTH_REQUIRED !== "true") {
      c.header("Cache-Control", "private, max-age=15, stale-while-revalidate=120");
    }
  };

  if (excludeComments && onlyComments) {
    setCacheHeader();
    return c.json({ data: [] });
  }

  const cols = `id, event_type, entity_type, entity_pk, content_pk, summary, created_at`;
  if (excludeComments) {
    // `NOT LIKE 'comment.%'` 无法走索引，规划器会沿时间索引扫过数十万条评论事件（实测 2.7s）。
    // 改写为 event_type 范围（'comment.' ~ 'comment/' 之外）并强制走 (event_type, created_at) 索引，实测 30ms。
    try {
      const fast = await db.prepare(
        `SELECT ${cols} FROM change_events INDEXED BY idx_change_events_type_time
         WHERE event_type < 'comment.' OR event_type >= 'comment/'
         ORDER BY created_at DESC LIMIT ?`
      ).all(limit);
      setCacheHeader();
      return c.json({ data: fast });
    } catch (err: any) {
      // 仅在索引缺失（未跑迁移 0002）时回落通用查询；D1 瞬时超时/过载直接抛错，避免雪崩回退 2.7s 全表扫描
      const msg = String(err?.message || err || "");
      if (!/no such index/i.test(msg)) throw err;
    }
  }
  if (onlyComments) {
    // change_events.event_type 受 CHECK 约束固定为 comment.added / comment.updated / comment.deleted。
    // 范围谓词 `event_type >= 'comment.' AND event_type < 'comment/'` 在复合索引 (event_type, created_at DESC)
    // 上无法按 created_at 顺序扫描，会触发全量 comment.* 行的 TEMP B-TREE 排序；
    // 拆成 3 路等值查询 UNION ALL，每路仅按索引流式取前 LIMIT 条，合并最多 3*limit 行。
    const rows = await db.prepare(`
      SELECT ${cols} FROM (
        SELECT * FROM (SELECT ${cols} FROM change_events WHERE event_type = 'comment.added' ORDER BY created_at DESC LIMIT ?)
        UNION ALL
        SELECT * FROM (SELECT ${cols} FROM change_events WHERE event_type = 'comment.updated' ORDER BY created_at DESC LIMIT ?)
        UNION ALL
        SELECT * FROM (SELECT ${cols} FROM change_events WHERE event_type = 'comment.deleted' ORDER BY created_at DESC LIMIT ?)
      )
      ORDER BY created_at DESC
      LIMIT ?
    `).all(limit, limit, limit, limit);
    setCacheHeader();
    return c.json({ data: rows });
  }
  let query = `SELECT ${cols} FROM change_events`;
  // 不返回 payload_json：评论事件会把整条原文（可到 10KB/条）存进 payload，
  // 500 条事件就是 5MB+ 的匿名响应放大面；前端也从不消费这个字段
  if (excludeComments) {
    query += ` WHERE event_type NOT LIKE 'comment.%'`;
  }
  query += ` ORDER BY created_at DESC LIMIT ?`;

  const rows = await db.prepare(query).all(limit);
  setCacheHeader();
  return c.json({ data: rows });
});

changeRoutes.get("/sync-runs", async c => {
  const rows = await db.prepare(`
    SELECT *
    FROM sync_runs
    ORDER BY started_at DESC
    LIMIT 50
  `).all();

  return c.json({ data: rows });
});
