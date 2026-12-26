import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api.js";
import { stripHtmlToText } from "../lib/format.js";
import ReadAuthNotice from "../components/ReadAuthNotice.js";
import { TimelineSkeleton } from "../components/Skeleton.js";
import VirtualList from "../components/VirtualList.js";

type ChangesTab = "all" | "core" | "comments";

type ChangeRow =
  | { kind: "date"; key: string; label: string }
  | { kind: "item"; key: string; item: any };

function parseTab(raw: string | null): ChangesTab {
  if (raw === "core" || raw === "comments" || raw === "all") return raw;
  return "all";
}

function getDateLabel(raw: unknown): string {
  const d = new Date(String(raw || ""));
  if (Number.isNaN(d.getTime())) return "较早";
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const itemStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((todayStart - itemStart) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === now.getFullYear() ? `${mm}月${dd}日` : `${d.getFullYear()}-${mm}-${dd}`;
}

function fmtClock(raw: unknown): string {
  const d = new Date(String(raw || ""));
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function getEventTone(eventType: string): string {
  const t = String(eventType || "").toLowerCase();
  if (t.includes("delete") || t.includes("remove")) return "is-delete";
  if (t.includes("create") || t.includes("new") || t.includes("add")) return "is-add";
  if (t.includes("update") || t.includes("edit") || t.includes("collapse")) return "is-update";
  return "";
}

export default function ChangesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [items, setItems] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState<ChangesTab>(() => parseTab(searchParams.get("tab")));
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");

  const urlTab = searchParams.get("tab");
  useEffect(() => {
    const parsed = parseTab(urlTab);
    if (urlTab && parsed !== activeTab) setActiveTab(parsed);
  }, [urlTab, activeTab]);

  const switchTab = (next: ChangesTab) => {
    setActiveTab(next);
    const params = new URLSearchParams(searchParams);
    if (next === "all") params.delete("tab");
    else params.set("tab", next);
    setSearchParams(params, { replace: true });
  };

  useEffect(() => {
    let alive = true;
    setIsLoading(true);
    setError("");
    let url = "/api/changes?limit=300";
    if (activeTab === "core") url += "&exclude_comments=true";
    if (activeTab === "comments") url += "&only_comments=true";

    api<{ data: any[] }>(url)
      .then(res => {
        if (alive) setItems(res.data || []);
      })
      .catch(e => {
        if (alive) setError(e?.message || "加载失败");
      })
      .finally(() => {
        if (alive) setIsLoading(false);
      });

    return () => { alive = false; };
  }, [activeTab]);

  const flatRows = useMemo<ChangeRow[]>(() => {
    const out: ChangeRow[] = [];
    let lastDate = "";
    for (const item of items) {
      const label = getDateLabel(item.created_at);
      if (label !== lastDate) {
        lastDate = label;
        out.push({ kind: "date", key: `date:${label}:${out.length}`, label });
      }
      out.push({ kind: "item", key: `item:${item.id}`, item });
    }
    return out;
  }, [items]);

  return (
    <div>
      <div className="page-header">
        <div className="page-header-main">
          <h1 className="page-title">变更记录</h1>
          <p className="page-subtitle">
            按日期归档展示内容与评论的新增、修改与删除流水{items.length > 0 ? ` · 最近 ${items.length} 条` : ""}
          </p>
        </div>
      </div>

      {error && (
        <div className="card" style={{ color: "var(--zhihu-red)", fontSize: 14 }}>
          变更列表加载失败：{error}
          <ReadAuthNotice error={error} />
        </div>
      )}

      <div className="tab-bar">
        <button className={`tab ${activeTab === "all" ? "active" : ""}`} onClick={() => switchTab("all")}>全部变更</button>
        <button className={`tab ${activeTab === "core" ? "active" : ""}`} onClick={() => switchTab("core")}>核心变更</button>
        <button className={`tab ${activeTab === "comments" ? "active" : ""}`} onClick={() => switchTab("comments")}>评论变更</button>
      </div>

      {isLoading ? (
        <div className="card">
          <TimelineSkeleton count={8} />
        </div>
      ) : flatRows.length === 0 ? (
        <p className="empty-state">暂无变更记录</p>
      ) : (
        <div className="changes-sheet">
          <VirtualList
            items={flatRows}
            getKey={row => row.key}
            estimateHeight={72}
            threshold={30}
            className="timeline"
            as="ul"
            renderItem={row => {
              if (row.kind === "date") {
                return <div className="changes-date-row">{row.label}</div>;
              }
              const item = row.item;
              const isComment = String(item.event_type || "").startsWith("comment.");
              const tone = getEventTone(item.event_type);
              const cleanSummary = stripHtmlToText(item.summary);
              const inner = (
                <>
                  <div className="changes-item-head">
                    <span className={`event-pill ${tone}`}>{item.event_type}</span>
                    <span className="event-time" style={{ marginLeft: "auto" }}>
                      {fmtClock(item.created_at)}
                    </span>
                  </div>
                  {cleanSummary && (
                    <div className="changes-item-summary" title={cleanSummary}>
                      {cleanSummary}
                    </div>
                  )}
                </>
              );
              return (
                <div className="changes-item-row">
                  {item.content_pk ? (
                    <Link
                      to={`/contents/${encodeURIComponent(item.content_pk)}${isComment ? `#comment-${item.entity_pk}` : ""}`}
                      style={{ display: "block" }}
                    >
                      {inner}
                    </Link>
                  ) : (
                    inner
                  )}
                </div>
              );
            }}
          />
        </div>
      )}
    </div>
  );
}
