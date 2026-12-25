import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import type { ReactNode } from "react";
import { useState, useEffect, useRef, type FormEvent } from "react";
import PasswordPromptModal from "./PasswordPromptModal.js";

export default function Layout({ children }: { children: ReactNode }) {
  const [searchKw, setSearchKw] = useState("");
  const [syncInfoOpen, setSyncInfoOpen] = useState(false);
  const syncMenuRef = useRef<HTMLDivElement | null>(null);
  const syncToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const navigate = useNavigate();
  const location = useLocation();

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

  return (
    <div className="layout">
      <header className="zhihu-header">
        <div className="zhihu-header-inner">
          <h1 className="zhihu-logo">
            知乎<span>备份</span>
          </h1>
          <nav className="zhihu-nav" ref={navRef} aria-label="主导航">
            <NavLink to="/" end className={({ isActive }) => isActive ? "active" : ""}>概览</NavLink>
            <NavLink to="/recommend" className={({ isActive }) => isActive ? "active" : ""}>推荐</NavLink>
            <NavLink to="/contents" className={({ isActive }) => isActive ? "active" : ""}>内容</NavLink>
            <NavLink to="/collections" className={({ isActive }) => isActive ? "active" : ""}>收藏夹</NavLink>
            <NavLink to="/questions" className={({ isActive }) => isActive ? "active" : ""}>问题</NavLink>
            <NavLink to="/following" className={({ isActive }) => isActive ? "active" : ""}>关注</NavLink>
            <NavLink to="/changes" className={({ isActive }) => isActive ? "active" : ""}>变更</NavLink>
            <NavLink to="/settings" className={({ isActive }) => isActive ? "active" : ""}>设置</NavLink>
          </nav>
          <form className="header-search" role="search" onSubmit={submitSearch}>
            <input
              type="search"
              className="header-search-input"
              value={searchKw}
              onChange={e => setSearchKw(e.target.value)}
              placeholder="搜索知乎内容"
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
            <div className="sync-dropdown">
              <button
                ref={syncToggleBtnRef}
                type="button"
                className="btn-secondary"
                aria-expanded={syncInfoOpen}
                aria-controls="sync-info-panel"
                onClick={() => setSyncInfoOpen(v => !v)}
              >
                🔄 同步说明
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
