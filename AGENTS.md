# AGENTS.md — 项目边界与协作规范

本文件为 `zhihu-backup-local` 仓库的常驻 Agent 规则，适用于后续所有开发、重构、性能优化与功能扩展。任何改动必须先遵守以下红线与边界。

---

## 1. 仓库结构与职责边界

本项目为 `pnpm` Workspace Monorepo（知乎个人内容本地/云端防删备份系统）：

- `apps/worker` — Cloudflare Worker + Hono 后端（D1 绑定 `DB`、R2 绑定 `BUCKET`、可选 Workers `AI`）
  - `src/routes/` — HTTP 路由层（`ingest.ts`、`contents.ts`、`comments`、`collections.ts`、`questions.ts`、`following.ts`、`recommend.ts`、`changes.ts`、`stats.ts`、`upvotes.ts`、`auth.ts`、`sync.ts`）
  - `src/services/comments/` — 双层评论模块化目录（`shared.ts` / `legacy.ts` / `write-main.ts` / `write-offload.ts` / `read.ts`，由 `src/services/comments.ts` 统一 re-export）
  - `src/services/external-storage/` — 外部多云存储联邦（严格无环依赖 DAG：`types.ts` → `http-utils.ts` → `s3-client.ts` → `remote-sql.ts` → `store.ts` → `mirror.ts`，由 `index.ts` 汇总导出）
  - `src/services/recommend-feed.ts` / `recommend-ai.ts` — 推荐打分与精简 AI 鉴定（Workers AI → OpenAI 兼容备用 → 规则降级）
  - `src/services/images.ts` / `image-tasks.ts` — 知乎正文图片确定性改写与异步队列本地化
- `apps/web` — React 19 + Vite + React Router 前端（零重型 UI 框架，纯 CSS 变量设计系统；Cloudflare Pages 网关在 `public/_worker.js`）
  - `src/components/settings/` — 设置页拆分模块（`CookieCard`、`SyncStrategyCards`、`ExternalStorageCard`、`types.ts`）
  - `src/components/Skeleton.tsx` / `VirtualList.tsx` — 全站统一骨架屏与零依赖虚拟滚动
  - `src/lib/theme.ts` / `store.ts` / `format.ts` / `sanitize.ts` — 主题、客户端缓存、文本清洗与 HTML 消毒
- `apps/apify-crawler` — Playwright 爬虫（独立 `package-lock.json` 供 Docker `npm ci` 使用）
- `packages/shared` — Zod 共享数据契约
- `scripts/` — 本地同步/修复脚本与精简核心回归测试（`core-*-regression.test.mjs`）

---

## 2. 不可逾越的红线（Hard Boundaries）

### 2.1 数据库（D1 / R2）与用户本地资产红线
1. **禁止破坏绑定与历史迁移**：严禁重命名或移除 `apps/worker/wrangler.toml` 中的 `DB` / `BUCKET` 绑定；严禁修改或删除既有迁移文件 `0000`–`0009`。新增表或索引只能追加新编号迁移，且必须**先向用户说明影响并征得同意**。
2. **禁止破坏既有 R2 Key 契约**：
   - `html/{pk}/{hash}`（及历史只读回落 `html/{pk}`）、`md/{pk}/{hash}`
   - `childcomments/{rootId}.json`
   - `images/{sha256}.{ext}`
   - `meta/*`（控制面配置与 SWR 快照，**永远固定存在主 `BUCKET`**，禁止迁移到外部桶）
3. **真实本地数据只读保护**：`apps/worker/.wrangler/state/` 存放用户真实生产级数据（约 3.4GB D1 + 近 10GB R2，未全量上云）。**默认一律只读**，严禁删除、清空、覆盖或写入测试脏数据；对真实本地库执行任何迁移或写操作前必须明确请示用户。

### 2.2 爬虫与入库接口红线
1. **默认不触碰爬虫**：除非用户明确要求，禁止修改 `apps/apify-crawler/`。
2. **契约完全向后兼容**：以下接口的路径、入参结构、返回字段语义与 Bearer `API_SECRET` 鉴权方式严禁破坏：
   - `POST /ingest/content`、`POST /ingest/comments-by-root`、`POST /ingest/collection-snapshot`
   - `POST /ingest/image-batch`、`POST /ingest/followed-users`、`POST /ingest/followed-user-progress`
   - `POST /ingest/sync-state`、`POST /ingest/sync-lock/acquire`、`POST /ingest/sync-lock/release`
   - `GET /api/contents/:pk/root-comments?live_only=1`
   - `POST /api/recommend/evaluate-following`

### 2.3 安全与隐私红线
1. **CSP 严格合规**：`apps/web/public/_worker.js` 维持 `script-src 'self'`，**严禁在 `apps/web/index.html` 中添加内联 `<script>`**（主题初始化等逻辑必须放在打包脚本 `src/main.tsx` 中）；`/ingest/*` 无 Bearer 凭据必须继续返回 `404`。
2. **SSRF 与凭据脱敏**：所有外部存储/AI/图床出站请求必须经过 `validateOutboundUrl` 校验且 `redirect: "manual"`；响应体、报错信息和日志严禁泄露 `authToken`、`API_SECRET`、`zhihu_cookie` 或备用 AI Key。
3. **图片与正文安全**：`/api/images/*` 必须维持正则白名单防目录穿越，`.svg` 强制 `Content-Disposition: attachment` 与 `Content-Security-Policy: default-src 'none'; sandbox`；前端渲染正文 HTML 必须经过 `sanitizeHtml`，纯文本摘要/变更列表必须经过 `stripHtmlToText`（含清理末尾被截断的未闭合标签）。

---

## 3. 性能与外部扩容架构约束

### 3.1 大表查询红线（针对 3.4GB D1 / 280 万+ 评论实测）
1. **严禁在热路径执行无缓存全表 `COUNT(*)`**：`comments` 表已达数百万行，`/api/stats` 必须保留 `db.batch()` + 内存/R2 SWR 缓存 + 评论总数节流；分页列表（如 `listContents`）在 `page > 1` 且无关键词搜索时跳过 `COUNT(*)`。
2. **严禁引入索引失效写法**：例如 `/api/changes` 的 `exclude_comments=true` 必须保持范围查询 + `INDEXED BY idx_change_events_type_time`（不可退回 `NOT LIKE 'comment.%'`）。
3. **保护外部库行读配额**：Turso 等按 row reads 计费的外部 SQLite 建表必须保留根评论排序复合索引 `idx_ext_comments_root_rank` 与未完成线程索引 `idx_ext_comment_threads_incomplete`。

### 3.2 外部多云存储扩展原则
1. **零重型云 SDK**：保持 `apps/worker` 精简，严禁引入 `@aws-sdk/client-s3`、`@libsql/client` 等重型依赖；Turso 继续走原生 Hrana `/v2/pipeline`（自动兼容 `libsql://` → `https://`），S3/R2 兼容对象存储（`backblaze_b2` / `cloudflare_r2` / `tigris` / `s3_r2`）继续走 `s3-client.ts` 的纯 Web Crypto `AWS4-HMAC-SHA256`（`UNSIGNED-PAYLOAD`）。
2. **「只切写、不搬旧 + 透明回读 + 失败降级」**：
   - 严禁采用 `hash % N` 分片（避免加桶触发 10GB 历史数据迁移）；
   - 新图片/正文按配置写入外部活跃桶，写入失败必须**无损降级回写主 R2 / 主 D1**；
   - 读取路径优先命中主 R2（保护历史旧数据低延迟），未命中再透明回读外部对象存储，并附带 1 年 `immutable` 缓存头。
3. **无环模块边界**：`services/external-storage/` 内禁止引入循环依赖（否则会破坏 Node 测试加载器与静态分析）。

---

## 4. 前端视觉与交互边界（`apps/web`）

1. **零 UI 框架与统一设计系统**：保持仅依赖 `react` / `react-router-dom` / `dompurify`；所有颜色必须使用 `src/index.css` 语义变量（`--zhihu-*`），**严禁硬编码 `#fff` / `#f8fafc` / `#121212` 等破坏暗色模式的色值**。
2. **全站一致页面语法**：
   - 所有页面统一使用无框 `.page-header`（`.page-title` + `.page-subtitle` + 右对齐 `.page-actions`）；
   - 统一圆角与控件高度（卡片 `8px`、按钮/输入框/下拉框 `6px`、高度 `32px`）；
   - **禁止在标题、Tab、按钮和状态标签中堆砌彩色 Emoji**；
   - 只读指标（`.card-vote-pill` / `.stat`）与可点击操作（`.card-action-btn`）必须保持清晰视觉区分；
   - 详情页 `.back-fab` 在 `< 1280px` 视口下保持文档流定位，严禁悬浮压住正文标题。
3. **性能与流畅度**：列表首屏加载使用 `Skeleton.tsx` 骨架屏；可能超过 40 条的长列表接入 `VirtualList.tsx` 窗口化渲染；高频页保持 `store.ts` 客户端缓存并在 `clearAllStores()` 中同步清理。

---

## 5. 协作方式与交付验证

1. **拿不准先问，不臆测意图**：重构或调整旧模块时，不要假设所有历史设计都必须照搬，也不要擅自砍掉用户仍在使用的能力；遇到边界模糊或方案分叉时，用清晰选项请用户拍板。
2. **包管理器约定**：仓库根目录、`apps/worker`、`apps/web` 统一使用 `pnpm`（`pnpm exec` / `pnpm dlx`，不用 `npx`）；仅 `apps/apify-crawler` Docker 构建沿用其独立 `package-lock.json`。
3. **反测试膨胀**：回归测试聚焦真实契约、数据库读写、外部存储与安全边界，**严禁重新编写数万行源码正则/字符串匹配型脆弱测试**。
4. **每次改动交付前必跑验证**：
   ```powershell
   pnpm --dir apps/worker exec tsc --noEmit
   pnpm --dir apps/web run build
   node --test scripts/core-db-regression.test.mjs scripts/core-crawler-and-web-regression.test.mjs
   ```
   涉及前端页面或热路径接口改动时，须基于生产构建（`vite preview` + 本地 Worker）做实机浏览器核验，确保 **0 console error**、**0 个 `>=400` 失败请求**，且桌面/窄屏/暗色模式均正常。
