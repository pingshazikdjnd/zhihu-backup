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
