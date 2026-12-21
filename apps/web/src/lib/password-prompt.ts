export type PasswordPromptHandler = (message: string) => Promise<string | null>;

let activeHandler: PasswordPromptHandler | null = null;

/**
 * 注册全局密码弹窗处理器（由 Layout 中的 PasswordPromptModal 在挂载时注册）。
 */
export function registerPasswordPromptHandler(handler: PasswordPromptHandler | null): () => void {
  activeHandler = handler;
  return () => {
    if (activeHandler === handler) {
      activeHandler = null;
    }
  };
}

/**
 * 请求用户输入管理员操作密码（替代明文 window.prompt）。
 */
export async function requestWriteToken(message: string): Promise<string | null> {
  if (!activeHandler) return null;
  return activeHandler(message);
}
