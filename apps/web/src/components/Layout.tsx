import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import type { ReactNode } from "react";
import { useState, useEffect, useRef, type FormEvent } from "react";
import PasswordPromptModal from "./PasswordPromptModal.js";
import {
  cycleThemeMode,
  getThemeMode,
  resolveEffectiveTheme,
  subscribeTheme,
  type ThemeMode
} from "../lib/theme.js";

const THEME_LABEL: Record<ThemeMode, string> = {
  auto: "主题：跟随系统（点击切换暗色）",
  dark: "主题：深色模式（点击切换浅色）",
  light: "主题：浅色模式（点击跟随系统）"
};

export default function Layout({ children }: { children: ReactNode }) {
  const [searchKw, setSearchKw] = useState("");
  const [syncInfoOpen, setSyncInfoOpen] = useState(false);
  const [themeState, setThemeState] = useState<{ mode: ThemeMode; effective: "light" | "dark" }>(() => {
    const mode = getThemeMode();
    return { mode, effective: resolveEffectiveTheme(mode) };
  });
  const themeMode = themeState.mode;
  const effectiveTheme = themeState.effective;
  const syncMenuRef = useRef<HTMLDivElement | null>(null);
  const syncToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => subscribeTheme(() => {
    const mode = getThemeMode();
    setThemeState({ mode, effective: resolveEffectiveTheme(mode) });
  }), []);

  // 按 "/" 快捷键聚焦全站搜索框
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // 顶部搜索框跟随内容页 URL：内容页内搜索回写 ?q= 时这里同步显示，
  // 浏览器前进/后退切换关键词时输入框也不会残留旧值
  useEffect(() => {
    if (location.pathname === "/contents") {
      setSearchKw(new URLSearchParams(location.search).get("q") || "");
    }
  }, [location.pathname, location.search]);

  // 路由变化时收起同步说明面板，并确保窄屏导航栏中的当前激活项滚入可见区域
  useEffect(() => {
    setSyncInfoOpen(false);
    const activeLink = navRef.current?.querySelector("a.active") as HTMLElement | null;
    if (activeLink && typeof activeLink.scrollIntoView === "function") {
      activeLink.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }, [location.pathname]);

  // 点击外部或按 Escape 关闭同步说明弹窗
  useEffect(() => {
    if (!syncInfoOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (syncMenuRef.current && !syncMenuRef.current.contains(e.target as Node)) {
        setSyncInfoOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const shouldReturnFocus = Boolean(syncMenuRef.current?.contains(document.activeElement));
        setSyncInfoOpen(false);
        if (shouldReturnFocus) {
          syncToggleBtnRef.current?.focus();
        }
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [syncInfoOpen]);

  const submitSearch = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const kw = searchKw.trim();
    navigate(kw ? `/contents?q=${encodeURIComponent(kw)}` : "/contents");
  };

  const themeIcon = themeMode === "auto" ? (effectiveTheme === "dark" ? "◐" : "◑") : themeMode === "dark" ? "☾" : "☀";

  return (
    <div className="layout">
      <header className="zhihu-header">
        <div className="zhihu-header-inner">
          <Link to="/" className="zhihu-logo" aria-label="返回概览首页">
            知乎<span>备份</span>
          </Link>
          <nav className="zhihu-nav" ref={navRef} aria-label="主导航">
            <NavLink to="/" end className={({ isActive }) => isActive ? "active" : ""}>概览</NavLink>
            <NavLink to="/recommend" className={({ isActive }) => isActive ? "active" : ""}>推荐</NavLink>
            <NavLink to="/contents" className={({ isActive }) => isActive ? "active" : ""}>内容</NavLink>
            <NavLink to="/collections" className={({ isActive }) => isActive ? "active" : ""}>收藏夹</NavLink>
            <NavLink to="/questions" className={({ isActive }) => isActive ? "active" : ""}>问题</NavLink>
            <NavLink to="/following" className={({ isActive }) => isActive ? "active" : ""}>关注</NavLink>
            <span className="nav-divider" aria-hidden="true" />
            <NavLink to="/changes" className={({ isActive }) => isActive ? "active" : ""}>变更</NavLink>
            <NavLink to="/settings" className={({ isActive }) => isActive ? "active" : ""}>设置</NavLink>
          </nav>
          <form className="header-search" role="search" onSubmit={submitSearch}>
            <input
              ref={searchInputRef}
              type="search"
              className="header-search-input"
              value={searchKw}
              onChange={e => setSearchKw(e.target.value)}
              placeholder="搜索知乎内容 ( / )"
              aria-label="全站搜索"
            />
            <button type="submit" className="header-search-btn" aria-label="搜索">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="M21 21l-4.3-4.3" />
              </svg>
            </button>
          </form>
          <div className="header-actions" ref={syncMenuRef}>
            <button
              type="button"
              className="theme-toggle-btn"
              title={THEME_LABEL[themeMode]}
              aria-label={THEME_LABEL[themeMode]}
              onClick={() => {
                const next = cycleThemeMode();
                setThemeState({ mode: next, effective: resolveEffectiveTheme(next) });
              }}
            >
              <span aria-hidden="true">{themeIcon}</span>
            </button>
            <div className="sync-dropdown">
              <button
                ref={syncToggleBtnRef}
                type="button"
                className="btn-secondary"
                aria-expanded={syncInfoOpen}
                aria-controls="sync-info-panel"
                onClick={() => setSyncInfoOpen(v => !v)}
              >
                同步说明
              </button>
              {syncInfoOpen && (
                <div id="sync-info-panel" className="sync-dropdown-content open" role="region" aria-label="同步说明">
                  <p className="sync-info-text">
                    当前部署默认由本地同步脚本更新，Apify 云端任务需单独启用；已启用时可前往 Apify 控制台手动运行。
                  </p>
                  <Link
                    to="/settings"
                    className="sync-info-link"
                    onClick={() => setSyncInfoOpen(false)}
                  >
                    查看同步状态与策略 →
                  </Link>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>
      <main className="zhihu-main">
        <div className="zhihu-content-wrapper">
          {children}
        </div>
      </main>
      <PasswordPromptModal />
    </div>
  );
}
