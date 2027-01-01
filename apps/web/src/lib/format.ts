function parseDateValue(val: unknown): Date | null {
  if (val == null || val === "") return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    const d = new Date(val * (val < 10_000_000_000 ? 1000 : 1));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num)) return null;
    const d = new Date(num * (num < 10_000_000_000 ? 1000 : 1));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDateZh(val: unknown): string {
  const d = parseDateValue(val);
  return d ? d.toLocaleDateString("zh-CN") : "";
}

export function formatDateTimeZh(val: unknown): string {
  const d = parseDateValue(val);
  return d ? d.toLocaleString("zh-CN", { hour12: false }) : "";
}

export function formatSourceType(sourceType: string | null | undefined): string {
  if (!sourceType) return "";
  if (sourceType === "answer") return "回答";
  if (sourceType === "article") return "文章";
  if (sourceType === "pin") return "想法";
  return sourceType;
}

/** 去除字符串中的装饰性 Emoji/符号（保留后端字段原样，仅前端展示降噪） */
export function stripLeadingEmoji(text: unknown): string {
  return String(text ?? "")
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 清洗正文或变更摘要中的残留 HTML 标签（含末尾被截断的半截标签）与常见实体 */
export function stripHtmlToText(raw: unknown, maxLen = 0): string {
  const cleaned = String(raw ?? "")
    .replace(/<!--[\s\S]*?-->|<\/?[a-z][^>]*>/gi, " ")
    .replace(/<[a-z!/][^>]*$/i, "")
    .replace(/&(?:nbsp|lt|gt|quot|#39|amp);/gi, m => {
      switch (m.toLowerCase()) {
        case "&nbsp;": return " ";
        case "&lt;": return "<";
        case "&gt;": return ">";
        case "&quot;": return "\"";
        case "&#39;": return "'";
        case "&amp;": return "&";
        default: return m;
      }
    })
    .replace(/\s+/g, " ")
    .trim();
  if (maxLen > 0 && cleaned.length > maxLen) {
    // UTF-16 代理对保护：若截断点恰好落在高代理码元（0xD800..0xDBFF），回退一格避免末尾产生孤立乱码
    let cut = maxLen;
    const lastCode = cleaned.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
    return `${cleaned.slice(0, cut)}…`;
  }
  return cleaned;
}

/** 判断摘要是否与标题高度重复（常见于「想法」条目） */
export function isDuplicateExcerpt(title: unknown, excerpt: unknown): boolean {
  const t = stripHtmlToText(title).replace(/[….\s]+$/g, "");
  const e = stripHtmlToText(excerpt).replace(/[….\s]+$/g, "");
  if (!t || !e) return false;
  return e === t || (t.length >= 8 && e.startsWith(t) && e.length <= t.length + 6);
}
