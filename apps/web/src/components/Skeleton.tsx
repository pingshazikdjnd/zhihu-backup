export function StatGridSkeleton({ count = 5 }: { count?: number }) {
  return (
    <div className="stat-grid" aria-busy="true" aria-label="统计数据加载中">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="stat-card">
          <span className="skel skel-line" style={{ width: "48%" }} />
          <span className="skel" style={{ height: 28, width: "62%", margin: "10px 0 6px" }} />
          <span className="skel skel-line" style={{ width: "70%", height: 11 }} />
        </div>
      ))}
    </div>
  );
}

export function FeedCardSkeleton({ count = 4, compact = false }: { count?: number; compact?: boolean }) {
  return (
    <div className="cards" aria-busy="true" aria-label="列表加载中">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="card">
          {!compact && (
            <div className="skel-row" style={{ marginBottom: 10 }}>
              <span className="skel skel-avatar" />
              <span className="skel skel-line" style={{ width: "26%" }} />
              <span className="skel skel-line" style={{ width: "34%", height: 12 }} />
            </div>
          )}
          <span className="skel skel-title" style={{ width: i % 2 === 0 ? "78%" : "64%" }} />
          <span className="skel skel-line" style={{ width: "96%", marginBottom: 6 }} />
          {!compact && <span className="skel skel-line" style={{ width: "82%", marginBottom: 12 }} />}
          <div className="skel-row" style={{ marginTop: compact ? 8 : 4 }}>
            <span className="skel skel-chip" />
            <span className="skel skel-line" style={{ width: 64 }} />
            <span className="skel skel-line" style={{ width: 52, marginLeft: "auto" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function TimelineSkeleton({ count = 6 }: { count?: number }) {
  return (
    <ul className="timeline" aria-busy="true" aria-label="变更记录加载中">
      {Array.from({ length: count }).map((_, i) => (
        <li key={i} style={{ padding: "10px 0" }}>
          <span className="skel" style={{ width: 88, height: 20, flexShrink: 0 }} />
          <span className="skel skel-line" style={{ flex: 1, maxWidth: i % 2 === 0 ? "68%" : "54%" }} />
          <span className="skel skel-line" style={{ width: 76, marginLeft: "auto", flexShrink: 0 }} />
        </li>
      ))}
    </ul>
  );
}

export function DetailSkeleton() {
  return (
    <div className="card" aria-busy="true" aria-label="内容加载中">
      <span className="skel" style={{ height: 28, width: "74%", marginBottom: 14 }} />
      <div className="skel-row" style={{ marginBottom: 18 }}>
        <span className="skel skel-chip" style={{ width: 52 }} />
        <span className="skel skel-chip" style={{ width: 80 }} />
      </div>
      <div className="skel-row" style={{ marginBottom: 20, paddingBottom: 14, borderBottom: "1px solid var(--zhihu-border-light)" }}>
        <span className="skel" style={{ width: 40, height: 40, borderRadius: 4, flexShrink: 0 }} />
        <div style={{ flex: 1 }}>
          <span className="skel skel-line" style={{ width: "28%", marginBottom: 8 }} />
          <span className="skel skel-line" style={{ width: "52%", height: 12 }} />
        </div>
      </div>
      <span className="skel skel-line" style={{ width: "100%", marginBottom: 10 }} />
      <span className="skel skel-line" style={{ width: "95%", marginBottom: 10 }} />
      <span className="skel skel-line" style={{ width: "88%", marginBottom: 10 }} />
      <span className="skel skel-line" style={{ width: "92%", marginBottom: 10 }} />
      <span className="skel skel-line" style={{ width: "60%" }} />
    </div>
  );
}
