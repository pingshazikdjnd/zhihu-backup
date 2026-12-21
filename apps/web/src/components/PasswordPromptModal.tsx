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
  const queueRef = useRef<PromptTask[]>([]);
  queueRef.current = queue;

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
        item.resolve(null);
      }
    };
  }, []);

  useEffect(() => {
    if (!current) {
      setValue("");
      return;
    }
    setValue("");
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeCurrent(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(t);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [current]);

  const closeCurrent = (result: string | null) => {
    setQueue(prev => {
      const [head, ...rest] = prev;
      if (head) head.resolve(result);
      return rest;
    });
    setValue("");
  };

  if (!current) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    closeCurrent(value);
  };

  return (
    <div
      role="presentation"
      onClick={e => {
        if (e.target === e.currentTarget) closeCurrent(null);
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
        role="dialog"
        aria-modal="true"
        aria-labelledby="password-prompt-title"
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
        <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--zhihu-meta)", lineHeight: 1.6 }}>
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
              fontSize: 14,
              marginBottom: 14
            }}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => closeCurrent(null)}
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
