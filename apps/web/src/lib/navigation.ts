import { useCallback } from "react";
import { useNavigate } from "react-router-dom";

/**
 * 安全返回 Hook：仅当 React Router 历史栈存在站内上一页（history.state.idx > 0）时返回上一页，
 * 否则替换导航到 fallbackPath，避免直接打开详情页时点击返回跳出站点或失效。
 */
export function useSafeBack(fallbackPath: string) {
  const navigate = useNavigate();
  return useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx;
    if (typeof idx === "number" && idx > 0) {
      navigate(-1);
    } else {
      navigate(fallbackPath, { replace: true });
    }
  }, [navigate, fallbackPath]);
}
