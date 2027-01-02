export type PasswordPromptHandler = (message: string) => Promise<string | null>;

let activeHandler: PasswordPromptHandler | null = null;
let pendingPrompt: Promise<string | null> | null = null;

/**
 * 注册全局密码弹窗处理器（由 Layout 中的 PasswordPromptModal 在挂载时注册）。
 */
export function registerPasswordPromptHandler(handler: PasswordPromptHandler | null): () => void {
  activeHandler = handler;
  return () => {
    if (activeHandler === handler) {
      activeHandler = null;
      pendingPrompt = null;
    }
  };
}

/**
 * 请求用户输入管理员操作密码（替代明文 window.prompt）。
 * 并发触发多个 401 时复用同一个在途弹窗 Promise，避免连续弹出多个重复密码框。
 */
export function requestWriteToken(message: string): Promise<string | null> {
  if (!activeHandler) return Promise.resolve(null);
  if (pendingPrompt) return pendingPrompt;
  const current = Promise.resolve(activeHandler(message)).finally(() => {
    if (pendingPrompt === current) {
      pendingPrompt = null;
    }
  });
  pendingPrompt = current;
  return current;
}
