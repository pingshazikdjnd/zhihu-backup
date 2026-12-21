/** 将裸 ZHIHU_COOKIE_Z_C0 统一归一化为带 z_c0= 前缀的 Cookie 串 */
export function normalizeFallbackZc0Cookie(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  return trimmed.includes("=") ? trimmed : `z_c0=${trimmed}`;
}

/** 校验赞同断点游标 URL：仅允许 https://zhihu.com 或 https://*.zhihu.com（禁止内嵌凭据） */
export function isValidZhihuCursorUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "zhihu.com" || host.endsWith(".zhihu.com");
}
