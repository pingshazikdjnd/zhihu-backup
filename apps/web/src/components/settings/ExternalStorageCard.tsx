import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.js";
import { getStoreGeneration } from "../../lib/store.js";
import {
  DEFAULT_OVERFLOW_THRESHOLD_ROWS,
  extractErrText,
  fmtTime,
  inputStyle,
  isObjectStorageProvider,
  labelStyle,
  selectStyle,
  type ClientExternalStorageTarget,
  type ExternalProviderType,
  type ExternalStorageRole,
  type ExternalSyncScope
} from "./types.js";

type Props = {
  targets: ClientExternalStorageTarget[];
  loadingTargets: boolean;
  targetsError?: string | null;
  needToken: boolean;
  token: string;
  buildHeaders: (reqToken?: string) => Record<string, string>;
  persistTokenIfUnchanged: (reqToken: string) => boolean;
  onTargetsMutated: (nextTargets: ClientExternalStorageTarget[]) => void;
  onReloadTargets: () => void;
  onReloadStatus: () => void;
};

const PROVIDER_META: Record<ExternalProviderType, { name: string; tag: string }> = {
  turso: { name: "Turso (LibSQL)", tag: "SQLite 数据库" },
  cloudflare_d1: { name: "Cloudflare D1（同账号分库 / 跨账号）", tag: "SQLite 数据库" },
  supabase: { name: "Supabase Postgres", tag: "Postgres" },
  backblaze_b2: { name: "Backblaze B2", tag: "10GB 对象存储" },
  cloudflare_r2: { name: "外部 Cloudflare R2", tag: "10GB 对象存储" },
  tigris: { name: "Tigris", tag: "5GB 对象存储" },
  s3_r2: { name: "通用 S3 兼容存储", tag: "对象存储" },
  webhook: { name: "自定义 Webhook", tag: "HTTP 镜像" }
};

const SCOPE_LABELS: Record<ExternalSyncScope, string> = {
  images: "正文图片 (R2)",
  contents: "回答/文章",
  comments: "评论与楼中楼",
  collections: "收藏夹",
  upvotes: "赞同记录"
};

export default function ExternalStorageCard({
  targets,
  loadingTargets,
  targetsError,
  needToken,
  token,
  buildHeaders,
  persistTokenIfUnchanged,
  onTargetsMutated,
  onReloadTargets,
  onReloadStatus
}: Props) {
  const aliveRef = useRef(true);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showTargetForm, setShowTargetForm] = useState(false);
  const [editingTargetId, setEditingTargetId] = useState<string | null>(null);
  const editingTargetIdRef = useRef<string | null>(null);
  const setEditingTarget = (id: string | null) => {
    editingTargetIdRef.current = id;
    setEditingTargetId(id);
  };
  const [targetName, setTargetName] = useState("");
  const [targetProvider, setTargetProvider] = useState<ExternalProviderType>("turso");
  const [targetEndpoint, setTargetEndpoint] = useState("");
  const [targetDatabaseId, setTargetDatabaseId] = useState("");
  const [targetAccessKeyId, setTargetAccessKeyId] = useState("");
  const [targetRegion, setTargetRegion] = useState("");
  const [targetAuthToken, setTargetAuthToken] = useState("");
  const [targetSyncScopes, setTargetSyncScopes] = useState<ExternalSyncScope[]>(["comments"]);
  const [targetStorageRole, setTargetStorageRole] = useState<ExternalStorageRole>("offload");
  const [targetOverflowThreshold, setTargetOverflowThreshold] = useState(String(DEFAULT_OVERFLOW_THRESHOLD_ROWS));
  const [targetEnabled, setTargetEnabled] = useState(true);
  const [savingTarget, setSavingTarget] = useState(false);
  const [testingTarget, setTestingTarget] = useState(false);
  const [targetActionMsg, setTargetActionMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [testingTargets, setTestingTargets] = useState<Record<string, boolean>>({});
  const [mutatingTarget, setMutatingTarget] = useState<{ id: string; action: "toggle" | "archive" | "delete" } | null>(null);

  const clearResetTimer = () => {
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearResetTimer();
    };
  }, []);

  const resetTargetForm = () => {
    clearResetTimer();
    setShowTargetForm(false);
    setEditingTarget(null);
    setTargetName("");
    setTargetProvider("turso");
    setTargetEndpoint("");
    setTargetDatabaseId("");
    setTargetAccessKeyId("");
    setTargetRegion("");
    setTargetAuthToken("");
    setTargetSyncScopes(["comments"]);
    setTargetStorageRole("offload");
    setTargetOverflowThreshold(String(DEFAULT_OVERFLOW_THRESHOLD_ROWS));
    setTargetEnabled(true);
    setTargetActionMsg(null);
  };

  const isActionBusy = savingTarget || mutatingTarget !== null;

  const openAddTargetForm = () => {
    if (isActionBusy) return;
    resetTargetForm();
    setShowTargetForm(true);
  };

  const openEditTargetForm = (t: ClientExternalStorageTarget) => {
    if (isActionBusy) return;
    clearResetTimer();
    setEditingTarget(t.id);
    setTargetName(t.name);
    setTargetProvider(t.provider);
    setTargetEndpoint(t.endpointUrl);
    setTargetDatabaseId(t.databaseId || "");
    setTargetAccessKeyId(t.accessKeyId || "");
    setTargetRegion(t.region || "");
    setTargetAuthToken("");
    setTargetSyncScopes(t.syncScopes || ["contents", "comments"]);
    const initialRole = isObjectStorageProvider(t.provider) && t.storageRole === "overflow"
      ? "offload"
      : (t.storageRole || "offload");
    setTargetStorageRole(initialRole);
    setTargetOverflowThreshold(String(t.overflowThresholdRows || DEFAULT_OVERFLOW_THRESHOLD_ROWS));
    setTargetEnabled(t.enabled);
    setTargetActionMsg(null);
    setShowTargetForm(true);
  };

  const toggleTargetScope = (scope: ExternalSyncScope) => {
    setTargetSyncScopes(prev => {
      if (prev.includes(scope)) {
        return prev.length === 1 ? prev : prev.filter(s => s !== scope);
      }
      return [...prev, scope];
    });
  };

  const saveTarget = async () => {
    if (savingTarget || mutatingTarget !== null) return;
    const name = targetName.trim();
    if (!name) return setTargetActionMsg({ type: "err", text: "请输入存储源名称" });

    let endpoint = targetEndpoint.trim();
    if (targetProvider === "cloudflare_d1" && !endpoint) endpoint = "https://api.cloudflare.com";
    if (targetProvider === "tigris" && !endpoint) endpoint = "https://fly.storage.tigris.dev";
    if (targetProvider === "turso" && /^libsql:\/\//i.test(endpoint)) {
      endpoint = endpoint.replace(/^libsql:\/\//i, "https://");
    }
    if (!endpoint) return setTargetActionMsg({ type: "err", text: "请输入连接地址" });
    if (isObjectStorageProvider(targetProvider) && !targetDatabaseId.trim()) {
      return setTargetActionMsg({ type: "err", text: "请填写 Bucket 名称" });
    }
    if (needToken && !token.trim()) {
      return setTargetActionMsg({ type: "err", text: "请在上方操作密码框中输入密码" });
    }

    const overflowThresholdRows = Math.trunc(Number(targetOverflowThreshold));
    if (
      targetStorageRole === "overflow" &&
      (!Number.isFinite(overflowThresholdRows) || overflowThresholdRows <= 0)
    ) {
      return setTargetActionMsg({ type: "err", text: "请填写有效的主库溢出水位线（评论行数）" });
    }

    const isObjStorage = isObjectStorageProvider(targetProvider);
    const reqToken = token.trim();
    const gen = getStoreGeneration();
    setSavingTarget(true);
    setTargetActionMsg(null);
    try {
      const res = await api<{ ok: boolean; targets: ClientExternalStorageTarget[] }>("/api/auth/external-targets", {
        method: "POST",
        headers: buildHeaders(reqToken),
        body: JSON.stringify({
          id: editingTargetId || undefined,
          name,
          provider: targetProvider,
          endpointUrl: endpoint,
          databaseId: targetDatabaseId.trim() || undefined,
          // 对象存储显式传 trim 后的字符串（含 ""），确保编辑清空 Access Key ID 时后端清除旧值而非沿用
          accessKeyId: isObjStorage ? targetAccessKeyId.trim() : undefined,
          region: isObjStorage ? targetRegion.trim() : undefined,
          authToken: targetAuthToken.trim() || undefined,
          syncScopes: targetSyncScopes,
          storageRole: targetStorageRole,
          overflowThresholdRows:
            Number.isFinite(overflowThresholdRows) && overflowThresholdRows > 0
              ? overflowThresholdRows
              : DEFAULT_OVERFLOW_THRESHOLD_ROWS,
          enabled: targetEnabled
        })
      });
      if (!aliveRef.current) return;
      if (gen !== getStoreGeneration()) return;
      persistTokenIfUnchanged(reqToken);
      onTargetsMutated(res.targets || []);
      setTargetActionMsg({ type: "ok", text: "外部存储源保存成功！" });
      clearResetTimer();
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null;
        if (aliveRef.current) resetTargetForm();
      }, 1000);
      onReloadStatus();
    } catch (e: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      setTargetActionMsg({ type: "err", text: extractErrText(e, "保存外部存储源失败") });
    } finally {
      if (aliveRef.current) setSavingTarget(false);
    }
  };

  const testConnection = async (targetId?: string) => {
    clearResetTimer();
    const reqToken = token.trim();
    if (needToken && !reqToken) {
      if (targetId) {
        alert("测试连接需要先输入操作密码");
      } else {
        setTargetActionMsg({ type: "err", text: "测试连接需要先输入操作密码" });
      }
      return;
    }
    const gen = getStoreGeneration();
    if (targetId) {
      setTestingTargets(prev => ({ ...prev, [targetId]: true }));
    } else {
      setTestingTarget(true);
      setTargetActionMsg(null);
    }

    try {
      let reqBody: any;
      if (targetId) {
        reqBody = { id: targetId };
      } else {
        let endpoint = targetEndpoint.trim();
        if (targetProvider === "cloudflare_d1" && !endpoint) endpoint = "https://api.cloudflare.com";
        if (targetProvider === "tigris" && !endpoint) endpoint = "https://fly.storage.tigris.dev";
        if (targetProvider === "turso" && /^libsql:\/\//i.test(endpoint)) {
          endpoint = endpoint.replace(/^libsql:\/\//i, "https://");
        }
        if (!endpoint) {
          setTargetActionMsg({ type: "err", text: "请输入连接地址后再测试" });
          return;
        }
        const isObjStorage = isObjectStorageProvider(targetProvider);
        // 编辑表单测试显式传 ""（而非 undefined），避免清空字段时后端误回退到旧值
        reqBody = {
          id: editingTargetId || undefined,
          provider: targetProvider,
          endpointUrl: endpoint,
          databaseId: targetDatabaseId.trim(),
          accessKeyId: isObjStorage ? targetAccessKeyId.trim() : "",
          region: isObjStorage ? targetRegion.trim() : "",
          authToken: targetAuthToken.trim() || undefined
        };
      }

      const res = await api<{ ok: boolean; latencyMs: number; message: string }>(
        "/api/auth/external-targets/test",
        {
          method: "POST",
          headers: buildHeaders(reqToken),
          body: JSON.stringify(reqBody)
        }
      );
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      persistTokenIfUnchanged(reqToken);

      const msgText = `${res.ok ? "连接成功" : "连接失败"} (${res.latencyMs}ms): ${res.message}`;
      if (targetId) {
        onReloadTargets();
        alert(msgText);
      } else {
        setTargetActionMsg({ type: res.ok ? "ok" : "err", text: msgText });
      }
    } catch (e: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      const errText = extractErrText(e, "测试连接失败");
      if (targetId) alert("测试连接失败: " + errText);
      else setTargetActionMsg({ type: "err", text: errText });
    } finally {
      if (!aliveRef.current) return;
      if (targetId) {
        setTestingTargets(prev => {
          if (!prev[targetId]) return prev;
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      } else {
        setTestingTarget(false);
      }
    }
  };

  const toggleTargetEnabled = async (t: ClientExternalStorageTarget) => {
    if (savingTarget || mutatingTarget !== null) return;
    const reqToken = token.trim();
    if (needToken && !reqToken) return alert("操作需要先输入操作密码");
    const nextEnabled = !t.enabled;
    if (!nextEnabled && t.storageRole !== "mirror") {
      if (
        !window.confirm(
          `确定暂停【${t.name}】吗？暂停后该库将同时停止写入和网页透明回读，已存入其中的历史评论/正文/图片将暂时不可见（若只想停止写入并保留回读，请使用「封存只读」）。`
        )
      ) {
        return;
      }
    }
    const gen = getStoreGeneration();
    setMutatingTarget({ id: t.id, action: "toggle" });
    try {
      const res = await api<{ ok: boolean; targets: ClientExternalStorageTarget[] }>("/api/auth/external-targets", {
        method: "POST",
        headers: buildHeaders(reqToken),
        body: JSON.stringify({
          id: t.id,
          name: t.name,
          provider: t.provider,
          endpointUrl: t.endpointUrl,
          databaseId: t.databaseId,
          accessKeyId: t.accessKeyId,
          region: t.region,
          syncScopes: t.syncScopes,
          storageRole: isObjectStorageProvider(t.provider) && t.storageRole === "overflow" ? "offload" : t.storageRole,
          overflowThresholdRows: t.overflowThresholdRows,
          enabled: nextEnabled
        })
      });
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      persistTokenIfUnchanged(reqToken);
      onTargetsMutated(res.targets || []);
      if (editingTargetIdRef.current === t.id) setTargetEnabled(nextEnabled);
      onReloadStatus();
    } catch (e: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      alert("切换失败: " + extractErrText(e, "未知错误"));
    } finally {
      if (aliveRef.current) setMutatingTarget(prev => (prev?.id === t.id ? null : prev));
    }
  };

  const toggleTargetArchive = async (t: ClientExternalStorageTarget) => {
    if (savingTarget || mutatingTarget !== null) return;
    const reqToken = token.trim();
    if (needToken && !reqToken) return alert("操作需要先输入操作密码");
    const nextRole: ExternalStorageRole = t.storageRole === "archive" ? "offload" : "archive";
    let nextEnabled = t.enabled;
    if (nextRole === "archive" && !t.enabled) {
      if (!window.confirm(`【${t.name}】当前已暂停，封存为只读归档后需要保持「启用」状态才会参与网页透明回读。是否同时启用并封存为只读？`)) {
        return;
      }
      nextEnabled = true;
    } else if (nextRole === "archive" && t.storageRole === "overflow") {
      if (!window.confirm(`确定将【${t.name}】从「满额溢出」封存为只读归档吗？后续若恢复写入将切换为「直接分流」，如需改回满额溢出可在编辑中调整。`)) {
        return;
      }
    }
    const gen = getStoreGeneration();
    setMutatingTarget({ id: t.id, action: "archive" });
    try {
      const res = await api<{ ok: boolean; targets: ClientExternalStorageTarget[] }>("/api/auth/external-targets", {
        method: "POST",
        headers: buildHeaders(reqToken),
        body: JSON.stringify({
          id: t.id,
          name: t.name,
          provider: t.provider,
          endpointUrl: t.endpointUrl,
          databaseId: t.databaseId,
          accessKeyId: t.accessKeyId,
          region: t.region,
          syncScopes: t.syncScopes,
          storageRole: nextRole,
          overflowThresholdRows: t.overflowThresholdRows,
          enabled: nextEnabled
        })
      });
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      persistTokenIfUnchanged(reqToken);
      onTargetsMutated(res.targets || []);
      if (editingTargetIdRef.current === t.id) {
        setTargetStorageRole(nextRole);
        setTargetEnabled(nextEnabled);
      }
      onReloadStatus();
    } catch (e: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      alert("切换归档状态失败: " + extractErrText(e, "未知错误"));
    } finally {
      if (aliveRef.current) setMutatingTarget(prev => (prev?.id === t.id ? null : prev));
    }
  };

  const deleteTarget = async (t: ClientExternalStorageTarget) => {
    if (savingTarget || mutatingTarget !== null) return;
    const reqToken = token.trim();
    if (needToken && !reqToken) return alert("删除外部存储源需要先输入操作密码");
    const warnMsg =
      t.storageRole === "mirror"
        ? `确定删除外部存储源【${t.name}】吗？删除后将停止向其双写镜像。`
        : `确定删除外部存储源【${t.name}】吗？删除后网页将无法再透明回读已存入其中的历史数据（外部库里的文件不会被删，但需重新添加才能恢复读取）。`;
    if (!window.confirm(warnMsg)) return;
    const gen = getStoreGeneration();
    setMutatingTarget({ id: t.id, action: "delete" });
    try {
      const res = await api<{ ok: boolean; targets: ClientExternalStorageTarget[] }>("/api/auth/external-targets/delete", {
        method: "POST",
        headers: buildHeaders(reqToken),
        body: JSON.stringify({ id: t.id })
      });
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      persistTokenIfUnchanged(reqToken);
      onTargetsMutated(res.targets || []);
      if (editingTargetIdRef.current === t.id) resetTargetForm();
      onReloadStatus();
    } catch (e: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      alert("删除失败: " + extractErrText(e, "未知错误"));
    } finally {
      if (aliveRef.current) setMutatingTarget(prev => (prev?.id === t.id ? null : prev));
    }
  };

  return (
    <div className="card">
      <div className="settings-card-head" style={{ alignItems: "flex-start" }}>
        <div>
          <h3 style={{ margin: "0 0 6px 0" }}>
            <span>外部数据库与多云存储扩展</span>
            <span className="quiet-pill is-green">分流扩容 · 透明回读</span>
          </h3>
          <div style={{ fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.6, maxWidth: 760 }}>
            同时支持<strong>纯 Cloudflare 多 D1 分库</strong>与<strong>多云免费额度拼装</strong>：可挂载同账号第 2~10 个 D1 或 Turso (5GB) 扩充评论/正文库，或挂载 <strong>Backblaze B2 (10GB) / 外部 Cloudflare R2 (10GB) / Tigris (5GB)</strong> 分流新增正文图片；写满的库一键切换为「已满只读归档」即可封存停写、浏览时自动透明回读。
          </div>
        </div>
        <button
          type="button"
          className="btn-primary"
          onClick={openAddTargetForm}
          disabled={isActionBusy}
        >
          添加外部存储源
        </button>
      </div>

      <div
        style={{
          marginTop: 14,
          padding: "10px 14px",
          borderRadius: 8,
          background: "var(--zhihu-green-bg)",
          border: "1px solid var(--zhihu-border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 10,
          fontSize: 13
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--zhihu-green)", flexShrink: 0 }} aria-hidden="true" />
          <span>
            <strong>主存储状态：</strong>Cloudflare D1（免费单库 500MB，同账号可建 10 库共 5GB）+ R2（免费 10GB）已绑定并正常运行
          </span>
        </div>
        <div style={{ color: "var(--zhihu-meta)", fontSize: 12 }}>
          已启用 {targets.filter(t => t.enabled).length} / {targets.length} 个外部存储节点
        </div>
      </div>

      {showTargetForm && (
        <div style={{ marginTop: 16, padding: 16, borderRadius: 8, background: "var(--zhihu-surface-subtle)", border: "1px solid var(--zhihu-border)" }}>
          <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 14, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span>{editingTargetId ? "编辑外部存储源" : "添加外部数据库 / 存储源"}</span>
            <button type="button" className="btn-ghost" onClick={resetTargetForm} style={{ padding: "3px 8px", fontSize: 12 }}>
              取消
            </button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 14 }}>
            <div>
              <label htmlFor="ext-target-provider" style={labelStyle}>存储源类型 (Provider)</label>
              <select
                id="ext-target-provider"
                style={{ ...selectStyle, width: "100%", minWidth: "auto", boxSizing: "border-box" }}
                value={targetProvider}
                onChange={e => {
                  const p = e.target.value as ExternalProviderType;
                  setTargetProvider(p);
                  const isAutoDefault =
                    !targetEndpoint ||
                    targetEndpoint === "https://api.cloudflare.com" ||
                    targetEndpoint === "https://fly.storage.tigris.dev";
                  if (p === "cloudflare_d1" && isAutoDefault) {
                    setTargetEndpoint("https://api.cloudflare.com");
                  } else if (p === "tigris" && isAutoDefault) {
                    setTargetEndpoint("https://fly.storage.tigris.dev");
                  } else if (isAutoDefault) {
                    setTargetEndpoint("");
                  }
                  if (!isObjectStorageProvider(p)) {
                    setTargetAccessKeyId("");
                    setTargetRegion("");
                  } else if (targetStorageRole === "overflow") {
                    setTargetStorageRole("offload");
                  }
                  if (p === "supabase" || p === "webhook") {
                    setTargetStorageRole("mirror");
                  } else if (isObjectStorageProvider(p) && targetStorageRole === "overflow") {
                    setTargetStorageRole("offload");
                  }
                  if (!editingTargetId) {
                    if (isObjectStorageProvider(p)) {
                      setTargetSyncScopes(["images"]);
                      setTargetStorageRole("offload");
                    } else if (p === "turso" || p === "cloudflare_d1") {
                      setTargetSyncScopes(["comments"]);
                      setTargetStorageRole("offload");
                    } else {
                      setTargetSyncScopes(["contents", "comments"]);
                      setTargetStorageRole("mirror");
                    }
                  }
                }}
              >
                <optgroup label="对象存储（扩充 R2 图片 / 正文空间）">
                  <option value="backblaze_b2">Backblaze B2（免费 10GB · 免信用卡 · CF 带宽联盟免流量，推荐）</option>
                  <option value="cloudflare_r2">外部 Cloudflare R2（跨账号免费 10GB · 无限出站流量）</option>
                  <option value="tigris">Tigris 对象存储（免费 5GB · 免信用卡 · 全球边缘）</option>
                  <option value="s3_r2">其他 S3 兼容存储（MinIO / RustFS / 阿里云 OSS / 自定义网关）</option>
                </optgroup>
                <optgroup label="关系数据库（扩充 D1 评论 / 正文库）">
                  <option value="turso">Turso / LibSQL（SQLite 兼容云数据库 · 免费 5GB，推荐）</option>
                  <option value="cloudflare_d1">Cloudflare D1 REST API（同账号第 2~10 个 500MB 分库 / 跨账号 D1）</option>
                  <option value="supabase">Supabase / PostgreSQL（REST API 模式）</option>
                </optgroup>
                <optgroup label="其他">
                  <option value="webhook">自定义 Webhook / 自建同步镜像节点（HTTP Ingest 转发）</option>
                </optgroup>
              </select>
            </div>

            <div>
              <label htmlFor="ext-target-name" style={labelStyle}>存储源名称 (Name)</label>
              <input
                id="ext-target-name"
                type="text"
                placeholder={
                  isObjectStorageProvider(targetProvider)
                    ? "例如：Backblaze B2 图片扩展桶 / 二号 R2 图床"
                    : "例如：备用 Turso 评论库 / CF D1 评论分片 #2"
                }
                value={targetName}
                onChange={e => setTargetName(e.target.value)}
                style={inputStyle}
              />
            </div>

            <div style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="ext-target-endpoint" style={labelStyle}>连接地址 (Endpoint URL)</label>
              <input
                id="ext-target-endpoint"
                type="text"
                placeholder={
                  targetProvider === "turso"
                    ? "https://your-db-org.turso.io（支持直接粘贴 libsql://...）"
                    : targetProvider === "cloudflare_d1"
                    ? "https://api.cloudflare.com（默认即可）"
                    : targetProvider === "supabase"
                    ? "https://your-project.supabase.co"
                    : targetProvider === "backblaze_b2"
                    ? "https://s3.us-west-004.backblazeb2.com（在 B2 Bucket 详情页复制 Endpoint）"
                    : targetProvider === "cloudflare_r2"
                    ? "https://<你的账号ID>.r2.cloudflarestorage.com"
                    : targetProvider === "tigris"
                    ? "https://fly.storage.tigris.dev（默认即可）"
                    : targetProvider === "s3_r2"
                    ? "https://<endpoint-host>（S3 兼容 Endpoint）"
                    : "https://your-nas.example.com/api/webhook"
                }
                value={targetEndpoint}
                onChange={e => setTargetEndpoint(e.target.value)}
                style={{ ...inputStyle, fontFamily: "ui-monospace, monospace" }}
              />
              {targetProvider === "turso" && (
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
                  建库建议选 Tokyo (nrt) 或 Singapore (sin) 区域；免费额度 5GB 单库 + 每月 1,000 万行写，建议优先勾选「评论与楼中楼」分流。
                </div>
              )}
              {targetProvider === "cloudflare_d1" && (
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
                  纯 Cloudflare 免费版支持同账号建 10 个 D1（单库 500MB，总计 5GB，全账号共享每日 10 万行写）；填入 AccountID/DatabaseID 与具备 D1 Edit 权限的 API Token 即可热插拔扩容，无需改 wrangler.toml。
                </div>
              )}
              {targetProvider === "backblaze_b2" && (
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
                  在 Backblaze 控制台新建 Private Bucket → App Keys 创建密钥（拿到 keyID 与 applicationKey），Region 会自动从 Endpoint 提取。
                </div>
              )}
              {targetProvider === "cloudflare_r2" && (
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
                  在第二个 Cloudflare 账号的 R2 → 管理 R2 API 令牌 → 创建「对象读与写」令牌，复制 Access Key ID 与 Secret Access Key。
                </div>
              )}
              {targetProvider === "tigris" && (
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
                  Endpoint 默认 https://fly.storage.tigris.dev 即可；在 Tigris 控制台创建 Bucket 与 Access Keys（tid_ / tsec_）填入下方。
                </div>
              )}
            </div>

            <div>
              <label htmlFor="ext-target-db-id" style={labelStyle}>
                {targetProvider === "cloudflare_d1"
                  ? "数据库标识 (AccountId/DatabaseId)"
                  : isObjectStorageProvider(targetProvider)
                  ? "Bucket 名称 (Bucket Name，必填)"
                  : "数据库标识 / 前缀 (可选)"}
              </label>
              <input
                id="ext-target-db-id"
                type="text"
                placeholder={
                  targetProvider === "cloudflare_d1"
                    ? "例如：4a9b.../d1-database-uuid"
                    : isObjectStorageProvider(targetProvider)
                    ? "例如：zhihu-images-ext"
                    : "可选，库名或前缀"
                }
                value={targetDatabaseId}
                onChange={e => setTargetDatabaseId(e.target.value)}
                style={inputStyle}
              />
            </div>

            {isObjectStorageProvider(targetProvider) && (
              <div>
                <label htmlFor="ext-target-access-key" style={labelStyle}>
                  {targetProvider === "backblaze_b2"
                    ? "Access Key ID（B2 keyID）"
                    : targetProvider === "tigris"
                    ? "Access Key ID（tid_...）"
                    : "Access Key ID（S3 SigV4 签名必填）"}
                </label>
                <input
                  id="ext-target-access-key"
                  type="text"
                  placeholder={
                    targetProvider === "backblaze_b2"
                      ? "例如：004a1b2c3d4e5f0000000001"
                      : targetProvider === "tigris"
                      ? "例如：tid_xxxxxxxx"
                      : "R2 / S3 Access Key ID（自定义 Bearer 网关可留空）"
                  }
                  value={targetAccessKeyId}
                  onChange={e => setTargetAccessKeyId(e.target.value)}
                  style={{ ...inputStyle, fontFamily: "ui-monospace, monospace" }}
                />
              </div>
            )}

            <div>
              <label htmlFor="ext-target-token" style={labelStyle}>
                {targetProvider === "backblaze_b2"
                  ? "Secret Access Key（B2 applicationKey）"
                  : targetProvider === "tigris"
                  ? "Secret Access Key（tsec_...）"
                  : isObjectStorageProvider(targetProvider)
                  ? "Secret Access Key（或 Bearer Token）"
                  : "访问凭据 / Token (Auth Token / Secret)"}
              </label>
              <input
                id="ext-target-token"
                type="password"
                placeholder={
                  editingTargetId
                    ? "已保存密钥，留空则保持不变"
                    : isObjectStorageProvider(targetProvider)
                    ? "S3 Secret Access Key（将加密脱敏保存）"
                    : "Database Auth Token / CF API Token / Bearer Secret"
                }
                value={targetAuthToken}
                onChange={e => setTargetAuthToken(e.target.value)}
                style={inputStyle}
              />
            </div>

            {isObjectStorageProvider(targetProvider) && (
              <div>
                <label htmlFor="ext-target-region" style={labelStyle}>Region 区域（可选）</label>
                <input
                  id="ext-target-region"
                  type="text"
                  placeholder="留空自动识别（B2 从 Endpoint 提取，R2 / Tigris 默认 auto）"
                  value={targetRegion}
                  onChange={e => setTargetRegion(e.target.value)}
                  style={inputStyle}
                />
              </div>
            )}
          </div>

          <fieldset style={{ marginTop: 14, border: 0, padding: 0, marginInline: 0 }}>
            <legend style={{ ...labelStyle, marginBottom: 6, padding: 0 }}>
              工作模式 (storageRole) — 决定这个外部库是「真扩容」还是「只备份」
            </legend>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {[
                {
                  role: "offload" as const,
                  title: "直接分流扩容（推荐）",
                  desc: "勾选的数据直接存入外部库，不再写入主 D1 / 主 R2，网页读取时自动透明回源拉取",
                  disabled: targetProvider === "supabase" || targetProvider === "webhook"
                },
                {
                  role: "overflow" as const,
                  title: "主库满额自动溢出",
                  desc: "主 D1 评论行数达到设定水位后，新数据自动切入该外部库接力存储；未达水位前不启用（仅 SQLite 数据库支持）",
                  disabled: targetProvider !== "turso" && targetProvider !== "cloudflare_d1"
                },
                {
                  role: "archive" as const,
                  title: "已满只读归档（封存旧库，继续回读）",
                  desc: "停止向该库写入任何新数据，但网页浏览时继续透明回读里面的历史评论/图片；适合 500MB D1 或 10GB 桶写满后平滑切入下一库",
                  disabled: targetProvider === "supabase" || targetProvider === "webhook"
                },
                {
                  role: "mirror" as const,
                  title: "双写灾备镜像",
                  desc: "主库与外部库同时写入，只做异地防丢备份，不节省主库空间",
                  disabled: false
                }
              ]
                .filter(item => !(isObjectStorageProvider(targetProvider) && item.role === "overflow"))
                .map(item => (
                <label
                  key={item.role}
                  htmlFor={`ext-role-${item.role}`}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: 6,
                    border: targetStorageRole === item.role ? "1px solid var(--zhihu-green)" : "1px solid var(--zhihu-border)",
                    background: targetStorageRole === item.role ? "var(--zhihu-green-bg)" : "var(--zhihu-card)",
                    opacity: item.disabled ? 0.5 : 1,
                    cursor: item.disabled ? "not-allowed" : "pointer"
                  }}
                >
                  <input
                    id={`ext-role-${item.role}`}
                    type="radio"
                    name="storageRole"
                    disabled={item.disabled}
                    checked={targetStorageRole === item.role}
                    onChange={() => setTargetStorageRole(item.role)}
                    style={{ marginTop: 3 }}
                  />
                  <span>
                    <span style={{ display: "block", fontSize: 13, fontWeight: 600 }}>{item.title}</span>
                    <span style={{ display: "block", fontSize: 12, color: "var(--zhihu-meta)", marginTop: 2 }}>{item.desc}</span>
                  </span>
                </label>
              ))}
            </div>

            {targetStorageRole === "overflow" && !isObjectStorageProvider(targetProvider) && (
              <div style={{ marginTop: 10 }}>
                <label htmlFor="ext-overflow-threshold" style={labelStyle}>主库溢出水位线（评论行数）</label>
                <input
                  id="ext-overflow-threshold"
                  type="number"
                  min={1}
                  step={1}
                  value={targetOverflowThreshold}
                  onChange={e => setTargetOverflowThreshold(e.target.value)}
                  style={{ ...inputStyle, width: 220 }}
                />
                <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
                  默认 450,000 条 ≈ 约 350~400MB（适配 Cloudflare D1 免费单库 500MB 上限并留足余量）；本地库或付费版可调高，想验证切换可临时改为 100。
                </div>
              </div>
            )}
          </fieldset>

          <div style={{ marginTop: 14 }}>
            <div style={{ ...labelStyle, marginBottom: 6 }}>同步分流范围 (Sync Scopes)</div>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
              {(["images", "contents", "comments", "collections", "upvotes"] as ExternalSyncScope[]).map(scope => (
                <label key={scope} htmlFor={`ext-scope-${scope}`} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer" }}>
                  <input
                    id={`ext-scope-${scope}`}
                    type="checkbox"
                    checked={targetSyncScopes.includes(scope)}
                    onChange={() => toggleTargetScope(scope)}
                  />
                  <span>{SCOPE_LABELS[scope]} ({scope})</span>
                </label>
              ))}
            </div>
          </div>

          <div style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 8 }}>
            <label htmlFor="ext-target-enabled" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer" }}>
              <input
                id="ext-target-enabled"
                type="checkbox"
                checked={targetEnabled}
                onChange={e => setTargetEnabled(e.target.checked)}
              />
              <span style={{ fontWeight: 500 }}>
                {targetStorageRole === "archive"
                  ? "保持启用（只读归档节点需保持启用才会参与网页透明回读）"
                  : "立即启用此备份节点"}
              </span>
            </label>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 16, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn-primary"
              onClick={saveTarget}
              disabled={isActionBusy || testingTarget}
              style={{ padding: "7px 16px", fontSize: 13 }}
            >
              {savingTarget ? "保存中…" : "保存外部存储源"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => testConnection()}
              disabled={isActionBusy || testingTarget}
              style={{ padding: "7px 14px", fontSize: 13 }}
            >
              {testingTarget ? "测试中…" : "先测试连接"}
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={resetTargetForm}
              disabled={isActionBusy || testingTarget}
              style={{ padding: "7px 12px", fontSize: 13 }}
            >
              取消
            </button>
            {targetActionMsg && (
              <span
                role="status"
                aria-live="polite"
                style={{ fontSize: 13, color: targetActionMsg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}
              >
                {targetActionMsg.text}
              </span>
            )}
          </div>
        </div>
      )}

      <div style={{ marginTop: 16 }}>
        {loadingTargets && targets.length === 0 ? (
          <div style={{ textAlign: "center", padding: 20, color: "var(--zhihu-meta)", fontSize: 13 }}>
            加载外部存储列表中…
          </div>
        ) : targetsError && targets.length === 0 ? (
          <div
            role="alert"
            style={{
              textAlign: "center",
              padding: "20px 16px",
              border: "1px dashed var(--zhihu-border)",
              borderRadius: 8,
              color: "var(--zhihu-red)",
              fontSize: 13
            }}
          >
            <div style={{ marginBottom: 10 }}>无法加载外部存储列表：{targetsError}</div>
            <button type="button" className="btn-ghost" onClick={onReloadTargets}>
              重试加载
            </button>
          </div>
        ) : targets.length === 0 ? (
          <div
            style={{
              textAlign: "center",
              padding: "28px 16px",
              border: "1px dashed var(--zhihu-border)",
              borderRadius: 8,
              color: "var(--zhihu-meta)",
              fontSize: 13
            }}
          >
            尚未添加任何外部存储目标。点击右上角「添加外部存储源」，即可挂载同账号第 2~10 个 Cloudflare D1，或免费的 Turso 5GB / Backblaze B2 / Tigris / 外部 R2。
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {targetsError && (
              <div
                role="alert"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                  padding: "10px 12px",
                  border: "1px dashed var(--zhihu-border)",
                  borderRadius: 8,
                  color: "var(--zhihu-red)",
                  fontSize: 13
                }}
              >
                <span>刷新外部存储列表失败（当前展示缓存列表）：{targetsError}</span>
                <button type="button" className="btn-ghost" onClick={onReloadTargets}>
                  重试刷新
                </button>
              </div>
            )}
            {targets.map(t => {
              const isTesting = Boolean(testingTargets[t.id]);
              const isMutating = mutatingTarget?.id === t.id;
              const mutatingAction = isMutating ? mutatingTarget?.action : null;
              const pInfo = PROVIDER_META[t.provider] || { name: t.provider, tag: "外部存储" };
              const supportsArchiveToggle = t.provider !== "supabase" && t.provider !== "webhook" && t.storageRole !== "mirror";
              const roleInfo = !t.enabled
                ? { label: "已停用（不参与读写）", pillClass: "" }
                : t.storageRole === "overflow"
                ? {
                    label: `满额溢出待命 (阈值 ${(t.overflowThresholdRows || DEFAULT_OVERFLOW_THRESHOLD_ROWS).toLocaleString("zh-CN")} 行)`,
                    pillClass: "is-orange"
                  }
                : t.storageRole === "archive"
                ? { label: "已满只读归档", pillClass: "is-blue" }
                : t.storageRole === "mirror"
                ? { label: "双写镜像", pillClass: "is-blue" }
                : { label: "分流扩容中", pillClass: "is-green" };

              return (
                <div
                  key={t.id}
                  style={{
                    border: "1px solid var(--zhihu-border)",
                    borderRadius: 8,
                    padding: "14px 16px",
                    background: t.enabled ? "var(--zhihu-card)" : "var(--zhihu-surface-subtle)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span className="quiet-pill">{pInfo.tag}</span>
                      <strong style={{ fontSize: 15 }}>{t.name}</strong>
                      <span style={{ fontSize: 12, color: "var(--zhihu-meta)" }}>（{pInfo.name}）</span>
                      <span className={`quiet-pill ${t.enabled ? "is-green" : "is-red"}`}>
                        {t.enabled ? "运行中" : "已暂停"}
                      </span>
                      <span className={`quiet-pill ${roleInfo.pillClass}`}>
                        {roleInfo.label}
                      </span>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <button type="button" className="btn-ghost" onClick={() => testConnection(t.id)} disabled={isTesting || isActionBusy} style={{ minHeight: 32, padding: "4px 10px", fontSize: 12 }}>
                        {isTesting ? "测试中…" : "测试连接"}
                      </button>
                      {supportsArchiveToggle && (
                        <button type="button" className="btn-ghost" onClick={() => toggleTargetArchive(t)} disabled={isActionBusy} style={{ minHeight: 32, padding: "4px 10px", fontSize: 12 }}>
                          {mutatingAction === "archive" ? "处理中…" : t.storageRole === "archive" ? "恢复写入" : "封存只读"}
                        </button>
                      )}
                      <button type="button" className="btn-ghost" onClick={() => toggleTargetEnabled(t)} disabled={isActionBusy} style={{ minHeight: 32, padding: "4px 10px", fontSize: 12 }}>
                        {mutatingAction === "toggle" ? "处理中…" : t.enabled ? "暂停" : "启用"}
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => openEditTargetForm(t)} disabled={isActionBusy} style={{ minHeight: 32, padding: "4px 10px", fontSize: 12 }}>
                        编辑
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => deleteTarget(t)} disabled={isActionBusy} style={{ minHeight: 32, padding: "4px 10px", fontSize: 12, color: "var(--zhihu-red)" }}>
                        {mutatingAction === "delete" ? "删除中…" : "删除"}
                      </button>
                    </div>
                  </div>

                  <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 20px", fontSize: 12, color: "var(--zhihu-meta)" }}>
                    <div>
                      <strong>地址：</strong>
                      <code style={{ fontSize: 11, background: "var(--zhihu-code-bg)", padding: "2px 6px", borderRadius: 4, wordBreak: "break-all" }}>{t.endpointUrl}</code>
                    </div>
                    {t.databaseId && (
                      <div>
                        <strong>{isObjectStorageProvider(t.provider) ? "Bucket：" : "标识："}</strong>
                        <code style={{ fontSize: 11, background: "var(--zhihu-code-bg)", padding: "2px 6px", borderRadius: 4, wordBreak: "break-all" }}>{t.databaseId}</code>
                      </div>
                    )}
                    {t.accessKeyId && (
                      <div>
                        <strong>Key ID：</strong>
                        <code style={{ fontSize: 11, background: "var(--zhihu-code-bg)", padding: "2px 6px", borderRadius: 4, wordBreak: "break-all" }}>{t.accessKeyId}</code>
                      </div>
                    )}
                    {t.region && (
                      <div>
                        <strong>Region：</strong>
                        <span>{t.region}</span>
                      </div>
                    )}
                    <div>
                      <strong>密钥：</strong>
                      <span>{t.hasToken ? (t.maskedToken || "已配置密钥") : "无密钥"}</span>
                    </div>
                    <div>
                      <strong>分流范围：</strong>
                      <span>{t.syncScopes.map(s => SCOPE_LABELS[s] || s).join("、")}</span>
                    </div>
                  </div>

                  <div style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 6, paddingTop: 6, borderTop: "1px dashed var(--zhihu-border-light)" }}>
                    <strong>连通状态：</strong>
                    {t.lastTestAt ? (
                      <span style={{ color: t.lastTestOk ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
                        {t.lastTestOk ? "正常" : "失败"} · {t.lastTestMsg || (t.lastTestOk ? "探测正常" : "探测失败")}
                        <span style={{ color: "var(--zhihu-meta)", marginLeft: 6 }}>({fmtTime(t.lastTestAt)})</span>
                      </span>
                    ) : (
                      <span style={{ color: "var(--zhihu-meta)" }}>尚未进行连通性测试</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
