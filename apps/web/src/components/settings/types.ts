import type React from "react";
import type { SyncConfig } from "../../lib/settings-sections.js";

export type SettingsStats = {
  my_answers_count?: number | null;
  total_collection_items?: number | null;
};

export type ExternalProviderType =
  | "turso"
  | "cloudflare_d1"
  | "supabase"
  | "backblaze_b2"
  | "cloudflare_r2"
  | "tigris"
  | "s3_r2"
  | "webhook";
export type ExternalSyncScope = "contents" | "comments" | "images" | "collections" | "upvotes";
export type ExternalStorageRole = "offload" | "overflow" | "archive" | "mirror";

export function isObjectStorageProvider(provider: ExternalProviderType): boolean {
  return (
    provider === "backblaze_b2" ||
    provider === "cloudflare_r2" ||
    provider === "tigris" ||
    provider === "s3_r2"
  );
}

export const DEFAULT_OVERFLOW_THRESHOLD_ROWS = 450_000;

export type ClientExternalStorageTarget = {
  id: string;
  name: string;
  provider: ExternalProviderType;
  enabled: boolean;
  syncScopes: ExternalSyncScope[];
  storageRole: ExternalStorageRole;
  overflowThresholdRows: number;
  endpointUrl: string;
  databaseId?: string;
  accessKeyId?: string;
  region?: string;
  hasToken: boolean;
  maskedToken: string;
  createdAt: string;
  updatedAt: string;
  lastTestAt?: string | null;
  lastTestOk?: boolean | null;
  lastTestMsg?: string | null;
};

export type ZhihuStatus = {
  hasCookie: boolean;
  source: "db" | "env" | "none";
  updatedAt: string | null;
  ageHours: number | null;
  cookieCount: number;
  hasZC0: boolean;
  writeTokenRequired?: boolean;
  readAuthRequired?: boolean;
  tokenSource?: "db" | "env" | "api_secret" | "none";
  lastRun?: {
    status: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    message: string | null;
  } | null;
  syncConfig?: SyncConfig;
  upvotesCursor?: string | null;
  externalTargetsCount?: number;
};

export function safeGetStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSetStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch { /* ignore */ }
}

export function safeRemoveStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch { /* ignore */ }
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { hour12: false });
}

export function extractErrText(e: any, fallback: string): string {
  const m = String(e?.message || "");
  let text = m.slice(0, 200) || fallback;
  const jsonStart = m.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(m.slice(jsonStart));
      const msg = parsed?.error || parsed?.message;
      if (msg) text = String(msg);
    } catch { /* ignore */ }
  }
  return text;
}

export const selectStyle: React.CSSProperties = {
  padding: "8px 12px",
  borderRadius: 6,
  border: "1px solid var(--zhihu-border)",
  background: "var(--zhihu-input-bg)",
  color: "var(--zhihu-text)",
  fontSize: 13,
  minWidth: 240
};

export const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "8px 12px",
  borderRadius: 6,
  border: "1px solid var(--zhihu-border)",
  background: "var(--zhihu-input-bg)",
  color: "var(--zhihu-text)",
  fontSize: 13
};

export const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: 12,
  fontWeight: 600,
  marginBottom: 4
};
