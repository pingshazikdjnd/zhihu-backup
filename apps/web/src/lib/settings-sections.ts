export type CfgSection = "comments" | "image" | "ai";

export type CommentSyncMode = "full" | "hot" | "none";
// 图片备份质量：original=原图，high=图床 1440w 官方尺寸，compressed=图床 720w 官方尺寸
export type ImageQuality = "original" | "high" | "compressed";

export type SyncConfig = {
  commentsMyAnswers: CommentSyncMode;
  commentsCollections: CommentSyncMode;
  commentsUpvotes: CommentSyncMode;
  commentsFollowing: CommentSyncMode;
  followingSensitivity: "strict" | "standard" | "relaxed";
  upvotesIncrementalDays: 0 | 30;
  preferredAiModel: string;
  // 正文图片备份质量（Worker 端 processContentImages 读取）
  imageQuality: ImageQuality;
  // Workers AI 额度耗尽/不可用时的替补引擎（OpenAI 兼容，反代 DeepSeek）
  fallbackAiBaseUrl?: string;
  fallbackAiModel?: string;
  // 只读标记：后端只返回「有没有配 Key」，明文 Key 永不下发
  hasFallbackAiKey?: boolean;
  updatedAt?: string | null;
};

export const DEFAULT_CFG: SyncConfig = {
  commentsMyAnswers: "full",
  commentsCollections: "full",
  commentsUpvotes: "hot",
  commentsFollowing: "hot",
  followingSensitivity: "standard",
  upvotesIncrementalDays: 0,
  preferredAiModel: "@cf/qwen/qwen3-30b-a3b-fp8",
  imageQuality: "original",
  fallbackAiBaseUrl: "",
  fallbackAiModel: "",
  hasFallbackAiKey: false
};

export const CFG_SECTION_FIELDS: Record<CfgSection, readonly (keyof SyncConfig)[]> = {
  comments: ["commentsMyAnswers", "commentsCollections", "commentsUpvotes", "commentsFollowing", "followingSensitivity", "upvotesIncrementalDays"],
  image: ["imageQuality"],
  ai: ["preferredAiModel", "fallbackAiBaseUrl", "fallbackAiModel", "hasFallbackAiKey"]
};

export const ALL_CFG_SECTIONS: readonly CfgSection[] = ["comments", "image", "ai"];

export function getDirtySectionsFromPatch(patch: Partial<SyncConfig>): CfgSection[] {
  const keys = Object.keys(patch) as (keyof SyncConfig)[];
  return ALL_CFG_SECTIONS.filter(section =>
    keys.some(k => CFG_SECTION_FIELDS[section].includes(k))
  );
}

export function mergeCleanSections(
  prev: SyncConfig,
  incoming: SyncConfig,
  sectionsToApply: readonly CfgSection[]
): SyncConfig {
  const sanitizedIncoming: Partial<SyncConfig> = {};
  for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
    if (v !== undefined) (sanitizedIncoming as Record<string, unknown>)[k] = v;
  }
  const mergedIncoming: SyncConfig = {
    ...DEFAULT_CFG,
    ...sanitizedIncoming,
    upvotesIncrementalDays: Number(sanitizedIncoming.upvotesIncrementalDays) === 30 ? 30 : 0
  };
  const next: SyncConfig = { ...prev };
  for (const section of sectionsToApply) {
    for (const field of CFG_SECTION_FIELDS[section]) {
      (next as Record<string, unknown>)[field] = mergedIncoming[field];
    }
  }
  if (incoming.updatedAt !== undefined) {
    next.updatedAt = incoming.updatedAt;
  }
  if (incoming.hasFallbackAiKey !== undefined) {
    next.hasFallbackAiKey = incoming.hasFallbackAiKey;
  }
  return next;
}
