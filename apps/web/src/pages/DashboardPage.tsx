import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, isReadAuthError } from "../lib/api.js";
import { formatDateTimeZh } from "../lib/format.js";

export default function DashboardPage() {
  const [changes, setChanges] = useState<any[]>([]);
  const [stats, setStats] = useState<any>(null);
  const [changesLoading, setChangesLoading] = useState(true);
  const [changesError, setChangesError] = useState("");
  const [statsError, setStatsError] = useState("");

  useEffect(() => {
    let alive = true;
    api<{ data: any[] }>("/api/changes?limit=20&exclude_comments=true")
      .then(res => {
        if (alive) setChanges(res.data);
      })
      .catch(e => {
        if (alive) setChangesError(e?.message || "变更记录加载失败");
      })
      .finally(() => {
        if (alive) setChangesLoading(false);
      });
    api("/api/stats")
      .then(res => {
        if (alive) setStats(res);
      })
      .catch(e => {
        if (alive) setStatsError(e?.message || "统计数据加载失败");
      });
    return () => { alive = false; };
  }, []);

  const error = [changesError, statsError].filter(Boolean).join("；");
  const needReadAuth = isReadAuthError(changesError) || isReadAuthError(statsError);

  return (
    <div>
      {(changesError || statsError) && (
        <div className="card" style={{ color: "#dc2626", fontSize: 14 }}>
          数据加载失败：{error}
          {needReadAuth ? (
            <div style={{ color: "var(--zhihu-meta)", fontSize: 12, marginTop: 6 }}>
              当前站点已开启私有读保护，请前往{" "}
              <Link to="/settings" style={{ color: "var(--zhihu-blue)", fontWeight: 600 }}>
                设置页
              </Link>{" "}
              输入操作密码并点击「记住密码」后返回查看。
            </div>
          ) : (
            <div style={{ color: "var(--zhihu-meta)", fontSize: 12, marginTop: 6 }}>
              常见原因是 Worker 未部署、D1 未初始化，或 CORS 里没放行当前域名。
            </div>
          )}
        </div>
      )}
      {stats && (
        <div className="stat-grid">
          <div className="stat-card">
            <div className="num">{stats.total_contents}</div>
            <div className="label">总收录内容</div>
          </div>
          <div className="stat-card">
            <div className="num">{stats.total_comments}</div>
            <div className="label">总评论数</div>
          </div>
          <div className="stat-card">
            <div className="num">{stats.total_collections}</div>
            <div className="label">追踪收藏夹</div>
          </div>
          <div className="stat-card">
            <div className="num">{stats.total_collection_items}</div>
            <div className="label">收藏条目</div>
          </div>
          <div className="stat-card">
            <div className="num">{stats.total_upvotes}</div>
            <div className="label">赞同记录</div>
          </div>
        </div>
      )}

      <div className="card">
        <h2 style={{ fontSize: 18, margin: "0 0 12px" }}>核心变更记录 <span style={{ fontSize: 13, color: "var(--zhihu-meta)", fontWeight: 400 }}>（不含评论）</span></h2>
        {changes.length > 0 && (
          <ul className="timeline">
            {changes.map(item => (
              <li key={item.id}>
                <span className="event-pill">{item.event_type}</span>
                <span className="event-summary">{item.summary}</span>
                <span className="event-time">{formatDateTimeZh(item.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
        {changesLoading && changes.length === 0 && <p className="loading-state">加载中...</p>}
        {!changesLoading && !changesError && changes.length === 0 && <p className="empty-state">暂无变更记录</p>}
      </div>
    </div>
  );
}
