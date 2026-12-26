export const EXTERNAL_TARGETS_KEY = "external_storage_targets";
export const R2_EXTERNAL_TARGETS_KEY = "meta/external_storage_targets.json";

export type ExternalProviderType = "turso" | "cloudflare_d1" | "supabase" | "s3_r2" | "webhook";
export type ExternalSyncScope = "contents" | "comments" | "collections" | "upvotes";

/**
 * 外部库工作模式：
 * - offload  ：直接分流扩容（主 D1 / 主 R2 零写入，读时透明回源）
 * - overflow ：主库满额溢出（主 D1 comments 行数达到阈值后切换为 offload）
 * - mirror   ：双写灾备（主库照写，异步复制一份到外部库）
 */
export type ExternalStorageRole = "offload" | "overflow" | "mirror";

export const DEFAULT_STORAGE_ROLE: ExternalStorageRole = "offload";
export const DEFAULT_OVERFLOW_THRESHOLD_ROWS = 1_500_000;
const MAX_OVERFLOW_THRESHOLD_ROWS = 1_000_000_000;

export type ExternalStorageTarget = {
  id: string;
  name: string;
  provider: ExternalProviderType;
  enabled: boolean;
  syncScopes: ExternalSyncScope[];
  storageRole: ExternalStorageRole;
  overflowThresholdRows: number;
  endpointUrl: string;
  databaseId?: string;
  authToken?: string;
  createdAt: string;
  updatedAt: string;
  lastTestAt?: string | null;
  lastTestOk?: boolean | null;
  lastTestMsg?: string | null;
};

export type ClientExternalStorageTarget = Omit<ExternalStorageTarget, "authToken"> & {
  hasToken: boolean;
  maskedToken: string;
};

export type ExternalTargetUrlPolicy = {
  allowLocalLoopback?: boolean;
};

export type RemoteSqlResult = { rows: Record<string, any>[]; changes: number };
export type RemoteSqlStatement = { sql: string; params?: unknown[] };
export type RemoteSqlOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  allowLocalLoopback?: boolean;
};

export const VALID_PROVIDERS = new Set<ExternalProviderType>([
  "turso",
  "cloudflare_d1",
  "supabase",
  "s3_r2",
  "webhook"
]);

export const VALID_SYNC_SCOPES = new Set<ExternalSyncScope>([
  "contents",
  "comments",
  "collections",
  "upvotes"
]);

export const VALID_STORAGE_ROLES = new Set<ExternalStorageRole>(["offload", "overflow", "mirror"]);

export function normalizeStorageRole(
  value: unknown,
  fallback: ExternalStorageRole = DEFAULT_STORAGE_ROLE
): ExternalStorageRole {
  return VALID_STORAGE_ROLES.has(value as ExternalStorageRole) ? (value as ExternalStorageRole) : fallback;
}

export function normalizeOverflowThreshold(
  value: unknown,
  fallback = DEFAULT_OVERFLOW_THRESHOLD_ROWS
): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(Math.max(Math.trunc(num), 1), MAX_OVERFLOW_THRESHOLD_ROWS);
}

export function maskTargetForClient(t: ExternalStorageTarget): ClientExternalStorageTarget {
  const { authToken, ...rest } = t;
  const token = authToken || "";
  return {
    ...rest,
    hasToken: Boolean(token),
    maskedToken: token ? (token.length > 6 ? "••••••••" + token.slice(-4) : "••••••••") : ""
  };
}

export class ExternalTargetsConflictError extends Error {
  readonly code = "CONFLICT";
  constructor(message = "外部存储配置已被并发修改，请刷新后重试") {
    super(message);
    this.name = "ExternalTargetsConflictError";
  }
}
