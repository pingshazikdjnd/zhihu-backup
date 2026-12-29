import type {
  CfgSection,
  CommentSyncMode,
  ImageQuality,
  SyncConfig
} from "../../lib/settings-sections.js";
import {
  fmtTime,
  inputStyle,
  labelStyle,
  selectStyle,
  type SettingsStats,
  type ZhihuStatus
} from "./types.js";

type Props = {
  cfg: SyncConfig;
  stats: SettingsStats | null;
  status: ZhihuStatus | null;
  savingCfg: boolean;
  cfgMsg: { section: CfgSection; type: "ok" | "err"; text: string } | null;
  fallbackKeyInput: string;
  clearFallbackKey: boolean;
  onUpdateCfg: (patch: Partial<SyncConfig>) => void;
  onSaveConfig: (section: CfgSection) => void;
  onFallbackKeyChange: (value: string) => void;
  onClearFallbackKeyChange: (value: boolean) => void;
};

export default function SyncStrategyCards({
  cfg,
  stats,
  status,
  savingCfg,
  cfgMsg,
  fallbackKeyInput,
  clearFallbackKey,
  onUpdateCfg,
  onSaveConfig,
  onFallbackKeyChange,
  onClearFallbackKeyChange
}: Props) {
  return (
    <>
      <div className="card">
        <div className="settings-card-head">
          <h3>评论抓取与同步策略</h3>
          {cfg.updatedAt && (
            <span style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>
              上次保存：{fmtTime(cfg.updatedAt)}
            </span>
          )}
        </div>
        <div style={{ fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.7, marginBottom: 16 }}>
          可按不同板块独立控制评论抓取深度。<strong>「抓取前 20 条高赞热评 + 回复」</strong>既能保留神评、答主补充与打脸反转现场，又不会因为万评水贴触发知乎风控或占满免费 D1 每日 10 万行写入额度；<strong>「全量抓取全部评论」</strong>则会翻遍所有评论分页。
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-comments-my-answers" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                1. 「我的回答」评论区抓取策略
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>
                {stats?.my_answers_count != null
                  ? `你自己的回答（共 ${stats.my_answers_count.toLocaleString("zh-CN")} 篇）下的读者评论与你的回复`
                  : "你自己的回答下的读者评论与你的回复"}
              </div>
            </div>
            <select
              id="cfg-comments-my-answers"
              style={selectStyle}
              value={cfg.commentsMyAnswers}
              onChange={e => onUpdateCfg({ commentsMyAnswers: e.target.value as CommentSyncMode })}
            >
              <option value="full">全量抓取全部评论 + 楼中楼回复（默认推荐）</option>
              <option value="hot">仅抓取前 20 条高赞热评 + 回复</option>
              <option value="none">不抓取评论</option>
            </select>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-comments-collections" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                2. 「我的收藏夹」回答/文章评论策略
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>
                {stats?.total_collection_items != null
                  ? `你收藏的 ${stats.total_collection_items.toLocaleString("zh-CN")} 篇内容下的评论区抓取范围`
                  : "你收藏的内容下的评论区抓取范围"}
              </div>
            </div>
            <select
              id="cfg-comments-collections"
              style={selectStyle}
              value={cfg.commentsCollections}
              onChange={e => onUpdateCfg({ commentsCollections: e.target.value as CommentSyncMode })}
            >
              <option value="full">全量抓取全部评论 + 楼中楼回复（默认）</option>
              <option value="hot">抓取前 20 条高赞/置顶热评 + 回复（云端省额度推荐）</option>
              <option value="none">不抓取评论</option>
            </select>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-comments-upvotes" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                3. 「我赞同的内容」评论策略
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>你点赞的回答/文章下的评论区抓取范围</div>
            </div>
            <select
              id="cfg-comments-upvotes"
              style={selectStyle}
              value={cfg.commentsUpvotes}
              onChange={e => onUpdateCfg({ commentsUpvotes: e.target.value as CommentSyncMode })}
            >
              <option value="hot">抓取前 20 条高赞/置顶热评 + 回复（推荐）</option>
              <option value="full">全量抓取全部评论（不建议，赞同基数大易超每日限额）</option>
              <option value="none">不抓取评论</option>
            </select>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-comments-following" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                4. 「关注的人」回答评论策略
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>自动抢救或全量备份关注答主回答时的评论抓取范围</div>
            </div>
            <select
              id="cfg-comments-following"
              style={selectStyle}
              value={cfg.commentsFollowing}
              onChange={e => onUpdateCfg({ commentsFollowing: e.target.value as CommentSyncMode })}
            >
              <option value="hot">抓取前 20 条高赞/置顶热评 + 回复（推荐）</option>
              <option value="full">全量抓取全部评论</option>
              <option value="none">不抓取评论</option>
            </select>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-following-sensitivity" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                5. 「关注的人」高危易和谐自动抢救灵敏度
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>未开启单人全量备份时，按风险与质量分数自动筛选入库的门槛</div>
            </div>
            <select
              id="cfg-following-sensitivity"
              style={selectStyle}
              value={cfg.followingSensitivity}
              onChange={e => onUpdateCfg({ followingSensitivity: e.target.value as any })}
            >
              <option value="standard">标准模式（风险≥25分 或 质量≥38分 自动抢救，推荐）</option>
              <option value="relaxed">宽松模式（风险≥18分 或 质量≥24分，多收录优质回答）</option>
              <option value="strict">严格模式（风险≥40分 或 质量≥50分，只存极高危与神贴）</option>
            </select>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-upvotes-window" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                6. 「我赞同的内容」增量复查窗口
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>
                默认纯追新（连撞 3 条已赞同即停，最省额度）；本地同步可开启 30 天窗口顺带复查近期正文与评论更新
              </div>
            </div>
            <select
              id="cfg-upvotes-window"
              style={selectStyle}
              value={String(cfg.upvotesIncrementalDays ?? 0)}
              onChange={e => onUpdateCfg({ upvotesIncrementalDays: Number(e.target.value) === 30 ? 30 : 0 })}
            >
              <option value="0">0 天 · 纯追新（默认，连撞 3 条已入库即停）</option>
              <option value="30">30 天 · 追新 + 复查近 30 天赞同的正文与评论</option>
            </select>
          </div>
        </div>

        <div className="settings-card-footer">
          {cfgMsg?.section === "comments" && (
            <span className="status-msg" style={{ color: cfgMsg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
              {cfgMsg.text}
            </span>
          )}
          <button type="button" className="btn-primary" onClick={() => onSaveConfig("comments")} disabled={savingCfg}>
            {savingCfg ? "保存中…" : "保存同步与评论策略"}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="settings-card-head">
          <h3>图片备份质量</h3>
        </div>
        <div style={{ fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.7, marginBottom: 16 }}>
          正文配图在入库时会自动下载进 R2 备份。<strong>「高质量 / 省空间」</strong>会优先抓取知乎图床官方的
          <code> _1440w </code>/<code> _720w </code>尺寸版本，图床没有对应尺寸时自动回退原图。该设置<strong>只影响之后新下载的图片</strong>，已备份图片按内容哈希命中。
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <div>
            <label htmlFor="cfg-image-quality" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
              图片备份质量
            </label>
            <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>
              默认原图，备份完整度最高；空间紧张时可选省空间
            </div>
          </div>
          <select
            id="cfg-image-quality"
            style={selectStyle}
            value={cfg.imageQuality}
            onChange={e => onUpdateCfg({ imageQuality: e.target.value as ImageQuality })}
          >
            <option value="original">原图（不压缩，最大备份完整度，默认）</option>
            <option value="high">高质量（图床 1440w，视觉接近无损）</option>
            <option value="compressed">省空间（图床 720w，体积明显更小，轻微画质损失）</option>
          </select>
        </div>

        <div className="settings-card-footer">
          {cfgMsg?.section === "image" && (
            <span className="status-msg" style={{ color: cfgMsg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
              {cfgMsg.text}
            </span>
          )}
          <button type="button" className="btn-primary" onClick={() => onSaveConfig("image")} disabled={savingCfg}>
            {savingCfg ? "保存中…" : "保存图片备份质量"}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="settings-card-head">
          <h3>AI 引擎与系统扩展</h3>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <label htmlFor="cfg-preferred-ai-model" style={{ display: "block", fontWeight: 600, fontSize: 14 }}>
                Cloudflare Workers AI 首选鉴定模型
              </label>
              <div style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>用于「推荐页」与「关注页」的单篇回答和谐风险与核心看点深度评估</div>
            </div>
            <select
              id="cfg-preferred-ai-model"
              style={selectStyle}
              value={cfg.preferredAiModel}
              onChange={e => onUpdateCfg({ preferredAiModel: e.target.value })}
            >
              <option value="@cf/qwen/qwen3-30b-a3b-fp8">通义千问 Qwen3-30B-A3B-FP8（中文最佳且最省额度）</option>
              <option value="@cf/deepseek-ai/deepseek-v4.1-flash-1017">DeepSeek-V4.1-Flash（深度求索·观点提炼犀利）</option>
              <option value="@cf/zai-org/glm-5.3-flash">智谱 GLM-5.3-Flash（中文语境自然）</option>
              <option value="@cf/meta/llama-3.3-70b-instruct-fp8-fast">Meta Llama-3.3-70B-FP8-Fast（700亿参数）</option>
            </select>
          </div>

          <div style={{ paddingTop: 10, borderTop: "1px dashed var(--zhihu-border-light)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 14 }}>备用 AI 引擎（OpenAI 兼容接口）</div>
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", lineHeight: 1.6, maxWidth: 760 }}>
                  Workers AI 未绑定或调用失败时，自动改走这里配置的 OpenAI 兼容接口完成风险鉴定与关注答主复核；全部留空则读取环境变量 FALLBACK_AI_BASE_URL / FALLBACK_AI_API_KEY / FALLBACK_AI_MODEL。
                </div>
              </div>
              <span className={`quiet-pill ${cfg.hasFallbackAiKey ? "is-green" : ""}`} style={{ whiteSpace: "nowrap" }}>
                {cfg.hasFallbackAiKey ? "已保存 Key（脱敏）" : "未配置 Key"}
              </span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10, marginTop: 10 }}>
              <div>
                <label htmlFor="cfg-fallback-base-url" style={labelStyle}>Base URL</label>
                <input
                  id="cfg-fallback-base-url"
                  type="text"
                  placeholder="例如 https://api.deepseek.com/v1 或 http://127.0.0.1:8788/v1"
                  value={cfg.fallbackAiBaseUrl || ""}
                  onChange={e => onUpdateCfg({ fallbackAiBaseUrl: e.target.value })}
                  style={inputStyle}
                />
              </div>
              <div>
                <label htmlFor="cfg-fallback-model" style={labelStyle}>模型名称</label>
                <input
                  id="cfg-fallback-model"
                  type="text"
                  placeholder="deepseek-v4.1-flash"
                  value={cfg.fallbackAiModel || ""}
                  onChange={e => onUpdateCfg({ fallbackAiModel: e.target.value })}
                  style={inputStyle}
                />
              </div>
              <div>
                <label htmlFor="cfg-fallback-key" style={labelStyle}>API Key</label>
                <input
                  id="cfg-fallback-key"
                  type="password"
                  placeholder={cfg.hasFallbackAiKey ? "已保存密钥，留空则保持不变" : "本地免 Key 可留空"}
                  value={fallbackKeyInput}
                  onChange={e => onFallbackKeyChange(e.target.value)}
                  disabled={clearFallbackKey}
                  style={{ ...inputStyle, opacity: clearFallbackKey ? 0.5 : 1 }}
                />
                <label htmlFor="cfg-clear-fallback-key" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 6, color: "var(--zhihu-meta)" }}>
                  <input
                    id="cfg-clear-fallback-key"
                    type="checkbox"
                    checked={clearFallbackKey}
                    onChange={e => onClearFallbackKeyChange(e.target.checked)}
                  />
                  保存时清除已保存的 Key
                </label>
              </div>
            </div>
          </div>

          <div style={{ paddingTop: 10, borderTop: "1px dashed var(--zhihu-border-light)" }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>赞同历史断点续传游标状态</div>
            <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 2 }}>
              {status?.upvotesCursor
                ? `当前断点位于：${status.upvotesCursor}`
                : "当前无未完成断点（已全量追平或从头扫描）"}
            </div>
          </div>
        </div>
        <div className="settings-card-footer">
          {cfgMsg?.section === "ai" && (
            <span className="status-msg" style={{ color: cfgMsg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
              {cfgMsg.text}
            </span>
          )}
          <button type="button" className="btn-primary" onClick={() => onSaveConfig("ai")} disabled={savingCfg}>
            {savingCfg ? "保存中…" : "保存 AI 与扩展设置"}
          </button>
        </div>
      </div>
    </>
  );
}
