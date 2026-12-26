import { useEffect, useRef, useState, type FormEvent } from "react";
import { registerPasswordPromptHandler } from "../lib/password-prompt.js";

type PromptTask = {
  message: string;
  resolve: (value: string | null) => void;
};

/**
 * 受控密码输入弹窗（掩码 input[type="password"]），替代浏览器明文 window.prompt。
 */
export default function PasswordPromptModal() {
  const [queue, setQueue] = useState<PromptTask[]>([]);
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // 打开弹窗前记录原焦点，弹窗全部关闭后归还
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const queueRef = useRef<PromptTask[]>([]);
  queueRef.current = queue;
  // 每个任务只允许被 resolve 一次：双击/连按 Escape 时不得串关队列里的下一个任务
  const resolvedTasksRef = useRef<WeakSet<PromptTask>>(new WeakSet());

  const current = queue[0] || null;

  useEffect(() => {
    const unregister = registerPasswordPromptHandler(
      (message: string) =>
        new Promise<string | null>(resolve => {
          setQueue(prev => [...prev, { message, resolve }]);
        })
    );
    return () => {
      unregister();
      for (const item of queueRef.current) {
        if (resolvedTasksRef.current.has(item)) continue;
        resolvedTasksRef.current.add(item);
        item.resolve(null);
      }
    };
  }, []);

  useEffect(() => {
    if (!current) {
      setValue("");
      // 弹窗全部关闭：把焦点还给打开前的元素
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && typeof prev.focus === "function") {
        try {
          prev.focus();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    // 打开前记录原焦点（队列里后续弹窗不覆盖最初的触发元素）
    if (!previousFocusRef.current) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
    }
    setValue("");
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeTask(current, null);
        return;
      }
      if (e.key !== "Tab") return;
      // 轻量焦点陷阱：aria-modal 声明了就必须把键盘焦点留在弹窗内，
      // 否则 Shift+Tab 会跑到下层导航/搜索控件上。
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = !!active && dialog.contains(active);
      if (e.shiftKey) {
        if (!inside || active === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(t);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [current]);

  const closeTask = (target: PromptTask | null, result: string | null) => {
    if (!target || resolvedTasksRef.current.has(target)) return;
    resolvedTasksRef.current.add(target);
    // resolve 与 setQueue 必须分开：updater 里做副作用会在 StrictMode 双调用时串关队列下一任务
    target.resolve(result);
    setQueue(prev => prev.filter(item => item !== target));
    setValue("");
  };

  if (!current) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    closeTask(current, value);
  };

  return (
    <div
      role="presentation"
      onClick={e => {
        if (e.target === e.currentTarget) closeTask(current, null);
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background: "rgba(15, 23, 42, 0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="password-prompt-title"
        aria-describedby="password-prompt-desc"
        className="card"
        style={{
          width: "100%",
          maxWidth: 420,
          margin: 0,
          padding: 20,
          boxShadow: "0 12px 32px rgba(0, 0, 0, 0.18)"
        }}
      >
        <h2 id="password-prompt-title" style={{ margin: "0 0 8px", fontSize: 16 }}>
          验证操作密码
        </h2>
        <p id="password-prompt-desc" style={{ margin: "0 0 12px", fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.6 }}>
          {current.message}
        </p>
        <form onSubmit={handleSubmit}>
          <input
            ref={inputRef}
            type="password"
            aria-label="操作密码"
            placeholder="请输入操作密码..."
            value={value}
            onChange={e => setValue(e.target.value)}
            autoComplete="current-password"
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "8px 12px",
              borderRadius: 6,
              border: "1px solid var(--zhihu-border, #d1d5db)",
              background: "var(--zhihu-input-bg)",
              color: "var(--zhihu-text)",
              fontSize: 14,
              marginBottom: 14
            }}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => closeTask(current, null)}
              style={{ padding: "6px 14px", fontSize: 13 }}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn-primary"
              style={{ padding: "6px 16px", fontSize: 13 }}
            >
              确认
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
