import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api } from "./api.js";
import { requestWriteToken } from "./password-prompt.js";
import { getStoreGeneration, recommendStore } from "./store.js";

export function safeSetWriteToken(token: string) {
  try {
    localStorage.setItem("cookie_write_token", token);
  } catch {
    // 禁用存储/隐私模式不阻断当前请求
  }
}

export interface AssessContentRiskParams {
  pk: string;
  aiResults: Record<string, any>;
  aiLoadingSetRef: MutableRefObject<Set<string>>;
  setAiLoadingPks: Dispatch<SetStateAction<Record<string, boolean>>>;
  setAiResults: Dispatch<SetStateAction<Record<string, any>>>;
  errorPrefix?: string;
  /** 可选组件存活 ref：切走页面卸载后仍可将有效结果写入共享缓存，但不再跨页弹密码框/alert/setState */
  isMountedRef?: MutableRefObject<boolean>;
}

/**
 * 共享 AI 风险鉴定调用逻辑：
 * - 首次请求不主动读取 localStorage 拼 Authorization，交由 api() 同源策略控制；
 * - 仅 401/403 弹窗输入非空口令重试后，才传入 Authorization 并写入 cookie_write_token；
 * - 按 pk 维度防止双击重入并同步更新 recommendStore.aiCache。
 */
export async function assessContentRisk({
  pk,
  aiResults,
  aiLoadingSetRef,
  setAiLoadingPks,
  setAiResults,
  errorPrefix = "AI 风险鉴定失败",
  isMountedRef
}: AssessContentRiskParams): Promise<void> {
  // 代次隔离：清除口令（clearAllStores）之后，旧响应不得回灌 store、也不得再弹窗
  const gen = getStoreGeneration();
  const isAlive = () => !isMountedRef || isMountedRef.current;
  if (aiResults[pk] || aiLoadingSetRef.current.has(pk)) return;
  aiLoadingSetRef.current.add(pk);
  if (isAlive()) setAiLoadingPks(prev => ({ ...prev, [pk]: true }));
  const callAssess = (tokenStr?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (tokenStr && tokenStr.trim()) headers.authorization = `Bearer ${tokenStr.trim()}`;
    return api<any>(`/api/recommend/ai-assess`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pk })
    });
  };
  try {
    let res: any;
    try {
      res = await callAssess();
    } catch (err: any) {
      const msg = String(err?.message || "");
      const needAuth = msg.startsWith("401") || (msg.startsWith("403") && !/Forbidden origin/i.test(msg));
      if (!needAuth) throw err;
      // 清除口令或页面卸载后，旧的 401/403 不得再跨页突弹密码框
      if (gen !== getStoreGeneration() || !isAlive()) return;
      const input = await requestWriteToken("AI 风险鉴定需验证操作密码（验证后本浏览器自动记住）：");
      const trimmed = input?.trim() || "";
      if (!trimmed) return;
      // 等待用户输入期间口令可能已被清除或页面已卸载：不得再发出带旧口令的重试请求
      if (gen !== getStoreGeneration() || !isAlive()) return;
      res = await callAssess(trimmed);
      if (gen !== getStoreGeneration()) return;
      safeSetWriteToken(trimmed);
    }
    if (gen !== getStoreGeneration()) return;
    if (res?.ai) {
      // 即使已切走页面，也把已花配额得到的有效鉴定结果写入共享缓存，但卸载后不再 setState
      recommendStore.aiCache[pk] = res.ai;
      if (isAlive()) {
        setAiResults(prev => ({ ...prev, [pk]: res.ai }));
      }
    } else {
      if (gen !== getStoreGeneration() || !isAlive()) return;
      alert(`${errorPrefix}: ${res?.error || res?.message || "AI 服务未返回有效鉴定结果，请稍后重试"}`);
    }
  } catch (err: any) {
    if (gen !== getStoreGeneration() || !isAlive()) return;
    alert(`${errorPrefix}: ${err?.message || err}`);
  } finally {
    aiLoadingSetRef.current.delete(pk);
    if (isAlive()) {
      setAiLoadingPks(prev => {
        if (!prev[pk]) return prev;
        const next = { ...prev };
        delete next[pk];
        return next;
      });
    }
  }
}
