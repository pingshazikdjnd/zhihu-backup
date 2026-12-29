import { fmtTime, type ZhihuStatus } from "./types.js";

type Props = {
  status: ZhihuStatus | null;
  cookieInput: string;
  saving: boolean;
  msg: { type: "ok" | "err"; text: string } | null;
  onCookieInputChange: (value: string) => void;
  onSaveCookie: () => void;
  onClearCookie: () => void;
};

export default function CookieCard({
  status,
  cookieInput,
  saving,
  msg,
  onCookieInputChange,
  onSaveCookie,
  onClearCookie
}: Props) {
  const stale = typeof status?.ageHours === "number" && status.ageHours >= 24 * 20;
  const runFailed = !!status?.lastRun?.status &&
    ["FAILED", "ABORTED", "TIMED-OUT"].includes(status.lastRun.status);

  return (
    <>
      {status?.lastRun && (
        <div className="card" style={{ fontSize: 14 }}>
          上次云端 Apify 同步状态：
          <strong style={{ marginLeft: 6, color: runFailed ? "var(--zhihu-red)" : "var(--zhihu-green)" }}>
            {status.lastRun.status || "未知"}
          </strong>
          {status.lastRun.finishedAt && (
            <span style={{ color: "var(--zhihu-meta)", marginLeft: 10, fontSize: 13 }}>
              {fmtTime(status.lastRun.finishedAt)}
            </span>
          )}
          {status.lastRun.message && (
            <span style={{ color: "var(--zhihu-meta)", marginLeft: 10, fontSize: 13 }}>
              {status.lastRun.message.slice(0, 160)}
            </span>
          )}
        </div>
      )}

      {stale && (
        <div className="card" style={{ color: "var(--zhihu-orange)", fontSize: 14 }}>
          这份 cookie 已经快 20 天了，知乎登录态随时可能失效。建议现在换一份新的。
        </div>
      )}

      <div className="card">
        <div className="settings-card-head">
          <h3>知乎登录凭据（Cookie）</h3>
        </div>

        <div style={{ fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.9, marginBottom: 14 }}>
          获取方式（30 秒）：
          <br />
          1. 浏览器登录 <code>zhihu.com</code>，按 <code>F12</code> 打开开发者工具
          <br />
          2. 切到 <code>Network</code>，刷新页面，点列表里任意一条 <code>zhihu.com</code> 的请求
          <br />
          3. 右侧 <code>Headers</code> → <code>Request Headers</code> → 找到 <code>cookie:</code>，
          复制冒号后面<strong>整行</strong>粘贴到下面
        </div>

        <label htmlFor="zhihu-cookie-input" style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
          知乎 Cookie 内容
        </label>
        <textarea
          id="zhihu-cookie-input"
          placeholder="z_c0=...; _xsrf=...; d_c0=...; （整行粘贴，不用手动删减）"
          value={cookieInput}
          onChange={e => onCookieInputChange(e.target.value)}
          rows={5}
          spellCheck={false}
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: 12,
            borderRadius: 6,
            border: "1px solid var(--zhihu-border)",
            background: "var(--zhihu-input-bg)",
            color: "inherit",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            fontSize: 13,
            resize: "vertical"
          }}
        />

        <div className="settings-card-footer">
          {msg && (
            <span className="status-msg" style={{ color: msg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
              {msg.text}
            </span>
          )}
          <button type="button" className="btn-ghost" onClick={onClearCookie} disabled={saving}>
            清除已保存
          </button>
          <button type="button" className="btn-primary" onClick={onSaveCookie} disabled={saving}>
            {saving ? "保存中…" : "保存 Cookie"}
          </button>
        </div>
      </div>
    </>
  );
}
