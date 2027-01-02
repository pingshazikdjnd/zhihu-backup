import { useEffect, useRef, useState } from "react";
import { api, isSafeHeaderToken } from "../lib/api.js";
import { clearAllStores, getStoreGeneration } from "../lib/store.js";
import {
  ALL_CFG_SECTIONS,
  DEFAULT_CFG,
  getDirtySectionsFromPatch,
  mergeCleanSections,
  type CfgSection,
  type SyncConfig
} from "../lib/settings-sections.js";
import SyncStrategyCards from "../components/settings/SyncStrategyCards.js";
import ExternalStorageCard from "../components/settings/ExternalStorageCard.js";
import CookieCard from "../components/settings/CookieCard.js";
import {
  extractErrText,
  fmtTime,
  safeGetStorage,
  safeRemoveStorage,
  safeSetStorage,
  type ClientExternalStorageTarget,
  type SettingsStats,
  type ZhihuStatus
} from "../components/settings/types.js";

export default function AuthPage() {
  const [status, setStatus] = useState<ZhihuStatus | null>(null);
  const [stats, setStats] = useState<SettingsStats | null>(null);
  const [cfg, setCfg] = useState<SyncConfig>(DEFAULT_CFG);
  const cfgInitRef = useRef(false);
  const dirtySectionsRef = useRef<Set<CfgSection>>(new Set());
  const sectionRevRef = useRef<Record<CfgSection, number>>({ comments: 0, image: 0, ai: 0 });
  const aliveRef = useRef(true);
  const targetsReqSeqRef = useRef(0);
  const statusReqSeqRef = useRef(0);
  const targetsInFlightRef = useRef(false);
  const statusInFlightRef = useRef(false);

  const [savingCfg, setSavingCfg] = useState(false);
  const [cfgMsg, setCfgMsg] = useState<{ section: CfgSection; type: "ok" | "err"; text: string } | null>(null);
  const [fallbackKeyInput, setFallbackKeyInput] = useState("");
  const [clearFallbackKey, setClearFallbackKey] = useState(false);

  const [cookieInput, setCookieInput] = useState("");
  const [token, setToken] = useState(
    () => safeGetStorage("cookie_write_token") || safeGetStorage("zhihu_write_token") || ""
  );
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [showToken, setShowToken] = useState(false);
  const [needToken, setNeedToken] = useState(true);
  const [verifyingToken, setVerifyingToken] = useState(false);
  const [tokenMsg, setTokenMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [showPwdPanel, setShowPwdPanel] = useState(false);
  const [currentPwdInput, setCurrentPwdInput] = useState("");
  const [newPwdInput, setNewPwdInput] = useState("");
  const [savingPwd, setSavingPwd] = useState(false);
  const [pwdMsg, setPwdMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [targets, setTargets] = useState<ClientExternalStorageTarget[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const statusRef = useRef<ZhihuStatus | null>(null);
  statusRef.current = status;

  const loadTargets = (opts?: { skipIfInFlight?: boolean; isPoll?: boolean }) => {
    // 私有读取模式下未填密码时跳过 8s 后台轮询，避免持续打 401
    if (opts?.isPoll && statusRef.current?.readAuthRequired && !tokenRef.current.trim()) return;
    if (opts?.skipIfInFlight && targetsInFlightRef.current) return;
    const seq = ++targetsReqSeqRef.current;
    targetsInFlightRef.current = true;
    setLoadingTargets(true);
    api<{ targets: ClientExternalStorageTarget[] }>("/api/auth/external-targets")
      .then(res => {
        if (!aliveRef.current || seq !== targetsReqSeqRef.current) return;
        setTargets(res.targets || []);
        setTargetsError(null);
      })
      .catch((e: any) => {
        if (!aliveRef.current || seq !== targetsReqSeqRef.current) return;
        setTargetsError(extractErrText(e, "加载外部存储目标失败"));
      })
      .finally(() => {
        if (aliveRef.current && seq === targetsReqSeqRef.current) {
          targetsInFlightRef.current = false;
          setLoadingTargets(false);
        }
      });
  };

  const load = (syncForm = false, opts?: { skipIfInFlight?: boolean; isPoll?: boolean }) => {
    loadTargets(opts);
    if (opts?.skipIfInFlight && statusInFlightRef.current) return;
    const seq = ++statusReqSeqRef.current;
    statusInFlightRef.current = true;
    api<ZhihuStatus>("/api/auth/zhihu-status")
      .then(s => {
        if (!aliveRef.current || seq !== statusReqSeqRef.current) return;
        setStatus(s);
        setStatusError(null);
        setNeedToken(!!s.writeTokenRequired);
        if (s.syncConfig && (!cfgInitRef.current || syncForm)) {
          const cleanSections = ALL_CFG_SECTIONS.filter(sec => !dirtySectionsRef.current.has(sec));
          setCfg(prev => mergeCleanSections(prev, s.syncConfig!, cleanSections));
          cfgInitRef.current = true;
        }
      })
      .catch((e: any) => {
        if (!aliveRef.current || seq !== statusReqSeqRef.current) return;
        setStatusError(extractErrText(e, "加载服务器状态失败"));
      })
      .finally(() => {
        if (aliveRef.current && seq === statusReqSeqRef.current) {
          statusInFlightRef.current = false;
        }
      });
  };

  const updateCfg = (patch: Partial<SyncConfig>) => {
    for (const section of getDirtySectionsFromPatch(patch)) {
      dirtySectionsRef.current.add(section);
      sectionRevRef.current[section] += 1;
    }
    setCfg(prev => ({ ...prev, ...patch }));
  };

  const handleFallbackKeyChange = (val: string) => {
    // 备用 Key 保存在独立状态中，不把整个 ai 区段标脏，避免未完成首次配置加载时跳过服务端模型/URL 回填
    sectionRevRef.current.ai += 1;
    setFallbackKeyInput(val);
  };

  const handleClearFallbackKeyChange = (clear: boolean) => {
    sectionRevRef.current.ai += 1;
    setClearFallbackKey(clear);
  };

  const loadStats = () => {
    const gen = getStoreGeneration();
    api<SettingsStats>("/api/stats")
      .then(res => {
        if (aliveRef.current && gen === getStoreGeneration()) setStats(res);
      })
      .catch(() => {});
  };

  useEffect(() => {
    aliveRef.current = true;
    load(true);
    loadStats();
    const t = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      load(false, { skipIfInFlight: true, isPoll: true });
    }, 8000);
    return () => {
      aliveRef.current = false;
      clearInterval(t);
    };
  }, []);

  const buildHeaders = (reqToken = token.trim()) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (reqToken) headers.authorization = `Bearer ${reqToken}`;
    return headers;
  };

  const persistTokenIfUnchanged = (reqToken: string): boolean => {
    if (reqToken && tokenRef.current.trim() === reqToken) {
      safeSetStorage("cookie_write_token", reqToken);
      return true;
    }
    return false;
  };

  const rememberToken = async () => {
    const reqToken = token.trim();
    if (!reqToken) {
      setTokenMsg({ type: "err", text: "请先在密码框中输入操作密码" });
      return;
    }
    setVerifyingToken(true);
    setTokenMsg(null);
    try {
      const res = await api<{ ok: boolean }>("/api/auth/verify-token", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reqToken}` }
      });
      if (!aliveRef.current) return;
      if (res?.ok) {
        if (persistTokenIfUnchanged(reqToken)) {
          setTokenMsg({ type: "ok", text: "密码验证通过，已在本浏览器记住操作密码。" });
          loadStats();
          load(true);
        } else {
          setTokenMsg({ type: "err", text: "验证期间密码输入已变更，请重新验证当前输入。" });
        }
      } else {
        setTokenMsg({ type: "err", text: "操作密码错误，请重新核对" });
      }
    } catch (e: any) {
      if (!aliveRef.current) return;
      setTokenMsg({ type: "err", text: extractErrText(e, "操作密码错误，请重新核对") });
    } finally {
      if (aliveRef.current) setVerifyingToken(false);
    }
  };

  const clearSavedToken = () => {
    tokenRef.current = "";
    safeRemoveStorage("cookie_write_token");
    safeRemoveStorage("zhihu_write_token");
    clearAllStores();
    statusReqSeqRef.current++;
    targetsReqSeqRef.current++;
    targetsInFlightRef.current = false;
    statusInFlightRef.current = false;
    cfgInitRef.current = false;
    dirtySectionsRef.current.clear();
    setLoadingTargets(false);
    setTargets([]);
    setTargetsError(null);
    setStatusError(null);
    setStats(null);
    setStatus(null);
    setCfg(DEFAULT_CFG);
    setFallbackKeyInput("");
    setClearFallbackKey(false);
    setToken("");
    setTokenMsg({ type: "ok", text: "已清除本浏览器保存的操作密码。" });
    load(true);
  };

  const saveConfig = async (section: CfgSection) => {
    if (!cfgInitRef.current) {
      setCfgMsg({
        section,
        type: "err",
        text: status?.readAuthRequired
          ? "当前已开启私有读取保护，请先在页面顶部输入并验证操作密码以加载服务器配置"
          : "正在加载当前服务器配置，请稍候再保存"
      });
      return;
    }
    const reqToken = token.trim();
    if (needToken && !reqToken) {
      setCfgMsg({ section, type: "err", text: "请先在页面顶部【管理员操作密码验证】框中输入你设置的操作密码" });
      return;
    }
    const gen = getStoreGeneration();
    const startRev = sectionRevRef.current[section];
    setSavingCfg(true);
    setCfgMsg(null);
    try {
      const keyPatch = clearFallbackKey
        ? { fallbackAiApiKey: "__CLEAR__" }
        : fallbackKeyInput.trim()
        ? { fallbackAiApiKey: fallbackKeyInput.trim() }
        : {};
      const payload =
        section === "comments"
          ? {
              commentsMyAnswers: cfg.commentsMyAnswers,
              commentsCollections: cfg.commentsCollections,
              commentsUpvotes: cfg.commentsUpvotes,
              commentsFollowing: cfg.commentsFollowing,
              followingSensitivity: cfg.followingSensitivity,
              upvotesIncrementalDays: cfg.upvotesIncrementalDays === 30 ? 30 : 0
            }
          : section === "image"
          ? { imageQuality: cfg.imageQuality }
          : {
              preferredAiModel: cfg.preferredAiModel,
              fallbackAiBaseUrl: cfg.fallbackAiBaseUrl,
              fallbackAiModel: cfg.fallbackAiModel,
              ...keyPatch
            };
      const res = await api<{ ok: boolean; syncConfig: SyncConfig }>("/api/auth/settings", {
        method: "POST",
        headers: buildHeaders(reqToken),
        body: JSON.stringify(payload)
      });
      if (!aliveRef.current) return;
      if (gen !== getStoreGeneration()) {
        load(true);
        return;
      }
      persistTokenIfUnchanged(reqToken);
      const unchangedRev = sectionRevRef.current[section] === startRev;
      if (unchangedRev) {
        dirtySectionsRef.current.delete(section);
      }
      if (res.syncConfig) {
        setCfg(prev => mergeCleanSections(prev, res.syncConfig, unchangedRev ? [section] : []));
      }
      if (section === "ai" && unchangedRev) {
        setFallbackKeyInput("");
        setClearFallbackKey(false);
      }
      setCfgMsg({
        section,
        type: "ok",
        text: unchangedRev
          ? "设置已保存生效！下次自动或手动同步将按新策略执行。"
          : "提交的设置已保存，当前修改尚未保存，请再次保存。"
      });
      load(false);
    } catch (e: any) {
      if (!aliveRef.current || gen !== getStoreGeneration()) return;
      setCfgMsg({ section, type: "err", text: extractErrText(e, "保存设置失败") });
    } finally {
      if (aliveRef.current) setSavingCfg(false);
    }
  };

  const saveCookie = async () => {
    const value = cookieInput.trim();
    const reqToken = token.trim();
    if (!value) return setMsg({ type: "err", text: "先把 cookie 粘贴进来" });
    if (needToken && !reqToken) return setMsg({ type: "err", text: "请先在操作密码框中输入密码" });

    setSaving(true);
    setMsg(null);
    try {
      const r = await api<{ ok: boolean; cookieCount: number; updatedAt: string }>("/api/auth/zhihu-cookie", {
        method: "POST",
        headers: buildHeaders(reqToken),
        body: JSON.stringify({ cookieString: value })
      });
      if (!aliveRef.current) return;
      persistTokenIfUnchanged(reqToken);
      setMsg({ type: "ok", text: `已保存 ${r.cookieCount} 项 cookie，下次同步就会用它。` });
      setCookieInput("");
      load(false);
    } catch (e: any) {
      if (!aliveRef.current) return;
      const m = String(e?.message || "");
      if (m.startsWith("401")) {
        setNeedToken(true);
        setMsg({ type: "err", text: "操作密码错误或未填写，请核对操作密码后再提交。" });
      } else {
        setMsg({ type: "err", text: extractErrText(e, "保存失败") });
      }
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const clearCookie = async () => {
    if (saving) return;
    const reqToken = token.trim();
    if (needToken && !reqToken) return setMsg({ type: "err", text: "清除 Cookie 需要先输入操作密码" });
    if (!window.confirm("确定清除已保存的知乎 cookie？（环境变量里的不受影响）")) return;
    setSaving(true);
    setMsg(null);
    try {
      await api("/api/auth/zhihu-cookie/clear", { method: "POST", headers: buildHeaders(reqToken) });
      if (!aliveRef.current) return;
      persistTokenIfUnchanged(reqToken);
      setMsg({ type: "ok", text: "已清除。" });
      load(false);
    } catch (e: any) {
      if (!aliveRef.current) return;
      setMsg({ type: "err", text: extractErrText(e, "清除失败") });
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const saveNewPassword = async () => {
    const nextPwd = newPwdInput.trim();
    const curPwd = currentPwdInput.trim() || token.trim();
    if (needToken && !curPwd) return setPwdMsg({ type: "err", text: "请填写当前密码" });
    if (nextPwd.length < 8) return setPwdMsg({ type: "err", text: "新密码长度至少 8 位" });
    if (!isSafeHeaderToken(nextPwd)) {
      return setPwdMsg({ type: "err", text: "新密码仅支持 ASCII 可见字符（可含空格），请勿包含中文、emoji 或换行" });
    }

    const gen = getStoreGeneration();
    setSavingPwd(true);
    setPwdMsg(null);
    try {
      // 若历史保存的当前密码含非 ASCII 字符，不放进 Authorization 请求头（避免 Headers 校验报错），
      // 仅通过 JSON 请求体 currentToken 认证，确保用户仍能将旧密码改回合法 ASCII 密码。
      const authHeaderToken = isSafeHeaderToken(curPwd) ? curPwd : "";
      await api("/api/auth/write-token", {
        method: "POST",
        headers: buildHeaders(authHeaderToken),
        body: JSON.stringify({ currentToken: curPwd, newToken: nextPwd })
      });
      // 服务端已生效：在卸载检查之前先持久化新密码（保留 generation 检查防覆盖用户主动清除），
      // 防止提交后立即切页导致本地残留旧密码。
      const sameGen = getStoreGeneration() === gen;
      if (sameGen) {
        tokenRef.current = nextPwd;
        safeSetStorage("cookie_write_token", nextPwd);
      }
      if (!aliveRef.current) return;
      setCurrentPwdInput("");
      setNewPwdInput("");
      setNeedToken(true);
      if (sameGen) {
        setToken(nextPwd);
        setPwdMsg({ type: "ok", text: "新密码已保存生效，并已自动在本浏览器记住！" });
        load(false);
      } else {
        setPwdMsg({ type: "ok", text: "新密码已保存生效（提交期间已清除本地口令，本次未自动记住）。" });
      }
    } catch (e: any) {
      if (!aliveRef.current) return;
      setPwdMsg({ type: "err", text: extractErrText(e, "修改密码失败") });
    } finally {
      if (aliveRef.current) setSavingPwd(false);
    }
  };

  const handleTargetsMutated = (nextTargets: ClientExternalStorageTarget[]) => {
    targetsReqSeqRef.current++;
    targetsInFlightRef.current = false;
    setLoadingTargets(false);
    setTargetsError(null);
    setTargets(nextTargets);
  };

  const ok = !!status?.hasCookie && status?.hasZC0;

  return (
    <div>
      <div className="page-header">
        <div className="page-header-main">
          <h1 className="page-title">系统设置</h1>
          <p className="page-subtitle">
            管理访问凭据、评论与图片同步策略、AI 引擎及外部多云存储
          </p>
        </div>
      </div>

      {statusError && (
        <div
          className="card"
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            color: "var(--zhihu-red)",
            fontSize: 13
          }}
        >
          <span>服务器状态加载失败：{statusError}</span>
          <button type="button" className="btn-ghost" onClick={() => load(true)}>
            点击重试
          </button>
        </div>
      )}

      <div className="stat-grid">
        <div className="stat-card">
          <div className="label">知乎登录态</div>
          <div className="num" style={{ color: ok ? "var(--zhihu-green)" : "var(--zhihu-red)", fontSize: 22 }}>
            {status ? (ok ? "已登录" : "未登录") : "…"}
          </div>
          <div className="sub">凭据校验状态</div>
        </div>
        <div className="stat-card">
          <div className="label">Cookie 项数</div>
          <div className="num" style={{ fontSize: 22 }}>{status?.cookieCount ?? 0}</div>
          <div className="sub">当前有效键值对</div>
        </div>
        <div className="stat-card">
          <div className="label">密码保护</div>
          <div className="num" style={{ fontSize: 22, color: needToken ? "var(--zhihu-green)" : "var(--zhihu-meta)" }}>
            {needToken ? "已加锁" : "未设锁"}
          </div>
          <div className="sub">设置与凭据写保护</div>
        </div>
        <div className="stat-card">
          <div className="label">Cookie 更新</div>
          <div className="num" style={{ fontSize: 16 }}>
            {fmtTime(status?.updatedAt ?? null)}
          </div>
          <div className="sub">
            {typeof status?.ageHours === "number" ? `约 ${status.ageHours} 小时前` : "尚未更新"}
          </div>
        </div>
      </div>

      <div className="card">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>管理员操作密码验证</div>
            <div style={{ fontSize: 12, color: "var(--zhihu-meta)", marginTop: 4 }}>
              修改同步策略、切换全量备份或更新知乎 Cookie 均受此密码保护。输入一次点「记住密码」后本浏览器自动保存。
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <input
              id="auth-write-token"
              aria-label="管理员操作密码"
              type={showToken ? "text" : "password"}
              placeholder="输入操作密码..."
              value={token}
              onChange={e => {
                tokenRef.current = e.target.value;
                setToken(e.target.value);
              }}
              style={{
                width: 200,
                padding: "8px 12px",
                borderRadius: 6,
                border: "1px solid var(--zhihu-border)",
                background: "var(--zhihu-input-bg)",
                color: "var(--zhihu-text)",
                fontSize: 14
              }}
            />
            <button type="button" className="btn-ghost" onClick={() => setShowToken(v => !v)} style={{ padding: "7px 12px", fontSize: 13 }}>
              {showToken ? "隐藏" : "显示"}
            </button>
            <button type="button" className="btn-ghost" onClick={rememberToken} disabled={verifyingToken} style={{ padding: "7px 12px", fontSize: 13 }}>
              {verifyingToken ? "验证中…" : "记住密码"}
            </button>
            <button type="button" className="btn-ghost" onClick={clearSavedToken} disabled={verifyingToken} style={{ padding: "7px 12px", fontSize: 13 }}>
              清除密码
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setShowPwdPanel(v => !v)}
              style={{ padding: "7px 12px", fontSize: 13, color: "var(--zhihu-blue)", borderColor: "var(--zhihu-blue)" }}
            >
              {showPwdPanel ? "收起改密" : "修改密码"}
            </button>
          </div>
        </div>

        {tokenMsg && (
          <div role="status" style={{ marginTop: 10, fontSize: 13, color: tokenMsg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
            {tokenMsg.text}
          </div>
        )}

        {status?.tokenSource === "api_secret" && (
          <div
            style={{
              marginTop: 12,
              padding: "10px 12px",
              borderRadius: 6,
              background: "var(--zhihu-orange-bg)",
              border: "1px solid var(--zhihu-orange)",
              color: "var(--zhihu-orange)",
              fontSize: 12.5,
              lineHeight: 1.8
            }}
          >
            当前尚未单独设置网页操作密码，默认使用 Worker 的 API_SECRET 作为初始操作密码（如需设置独立密码，请在「修改密码」的当前密码框输入 API_SECRET）。
          </div>
        )}

        {showPwdPanel && (
          <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px dashed var(--zhihu-border-light)" }}>
            <div style={{ fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.7, marginBottom: 10 }}>
              • <strong>作用范围</strong>：锁定设置修改、全量开关、Cookie 更新与清除操作；日常浏览内容无需密码。
              <br />
              • <strong>忘记密码重置方法</strong>：在 Cloudflare Worker（<code>gemini-zhihu-api</code>）→ <code>Settings → Variables and Secrets</code> 重置 <code>COOKIE_WRITE_TOKEN</code>。
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              {needToken && (
                <input
                  id="auth-current-pwd"
                  aria-label="当前密码"
                  type={showToken ? "text" : "password"}
                  placeholder="当前密码"
                  value={currentPwdInput}
                  onChange={e => setCurrentPwdInput(e.target.value)}
                  style={{ padding: "8px 12px", borderRadius: 6, border: "1px solid var(--zhihu-border)", background: "var(--zhihu-input-bg)", color: "var(--zhihu-text)", fontSize: 13 }}
                />
              )}
              <input
                id="auth-new-pwd"
                aria-label="新密码（至少 8 位）"
                type={showToken ? "text" : "password"}
                placeholder="新密码（至少 8 位）"
                value={newPwdInput}
                onChange={e => setNewPwdInput(e.target.value)}
                style={{ padding: "8px 12px", borderRadius: 6, border: "1px solid var(--zhihu-border)", background: "var(--zhihu-input-bg)", color: "var(--zhihu-text)", fontSize: 13 }}
              />
              <button className="btn-primary" onClick={saveNewPassword} disabled={savingPwd}>
                {savingPwd ? "提交中…" : "保存新密码"}
              </button>
              {pwdMsg && (
                <span style={{ fontSize: 13, color: pwdMsg.type === "ok" ? "var(--zhihu-green)" : "var(--zhihu-red)" }}>
                  {pwdMsg.text}
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      <SyncStrategyCards
        cfg={cfg}
        stats={stats}
        status={status}
        savingCfg={savingCfg}
        cfgMsg={cfgMsg}
        fallbackKeyInput={fallbackKeyInput}
        clearFallbackKey={clearFallbackKey}
        onUpdateCfg={updateCfg}
        onSaveConfig={saveConfig}
        onFallbackKeyChange={handleFallbackKeyChange}
        onClearFallbackKeyChange={handleClearFallbackKeyChange}
      />

      <ExternalStorageCard
        targets={targets}
        loadingTargets={loadingTargets}
        targetsError={targetsError}
        needToken={needToken}
        token={token}
        buildHeaders={buildHeaders}
        persistTokenIfUnchanged={persistTokenIfUnchanged}
        onTargetsMutated={handleTargetsMutated}
        onReloadTargets={() => loadTargets()}
        onReloadStatus={() => load(false)}
      />

      <CookieCard
        status={status}
        cookieInput={cookieInput}
        saving={saving}
        msg={msg}
        onCookieInputChange={setCookieInput}
        onSaveCookie={saveCookie}
        onClearCookie={clearCookie}
      />
    </div>
  );
}
