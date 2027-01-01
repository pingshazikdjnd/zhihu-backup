/**
 * 跨端共享的纯 Web Crypto 内容哈希与知乎正文图片确定性改写模块。
 * 零 Node / Worker / Playwright 依赖，可在 Cloudflare Workers、Node 爬虫与浏览器扩展中直接运行，
 * 保证三端对同一篇正文计算出的 content_hash 逐字节一致。
 */

export const IMAGE_KEY_PREFIX = "images/";
export const IMAGE_API_PREFIX = "/api/images/";
export const MAX_IMAGES_PER_CONTENT = 50;

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "svg", "heic", "heif"
]);

export interface PreparedImageTask {
  /** HTML 里归一化后的原始 <img src>：下载失败时读取路由回退 302 的目标 */
  imageUrl: string;
  /** R2 对象名（含 images/ 前缀）：入库时即确定，任务表据此去重 */
  objectKey: string;
}

export interface PreparedContentImages {
  /** 已把可本地化的 <img src> 换成站内路径的 HTML（其余标签原样保留） */
  html: string;
  /** 需要异步下载的图片任务（按 objectKey 去重，仅含前 MAX_IMAGES_PER_CONTENT 张） */
  tasks: PreparedImageTask[];
  /** 正文中全部可抓取且具合法扩展名图片的 objectKey（含第 51 张及以后） */
  referencedObjectKeys?: string[];
}

export function normalizeForHash(input: string): string {
  return (input || "")
    .replace(/\sdata-pid="[^"]*"/g, "")
    .replace(/\sdata-original-token="[^"]*"/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function sha256(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 用于哈希的 HTML 归一化：知乎图片 CDN 域名（pic1/picx/pic2...）与签名 query
 * 每次请求都可能不同，直接参与哈希会导致同一篇回答每轮都被判为「正文已更新」。
 */
export function normalizeHtmlForHash(html: string): string {
  return html
    .replace(/https?:\/\/pic[0-9a-z-]*\.zhimg\.com/gi, "https://zhimg.com")
    // 先锁定每个 <img> 标签，再对标签内所有 src / data-actualsrc / data-original 属性归一化，
    // 避免单次正则匹配完 src 后游标越过 <img 漏掉后续 data-actualsrc / data-original
    .replace(/<img\b[^>]*>/gi, tag =>
      tag.replace(
        /(\s(?:src|data-actualsrc|data-original)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
        (_m, prefix, doubleUrl, singleUrl) => {
          const quote = doubleUrl !== undefined ? '"' : "'";
          const url = doubleUrl ?? singleUrl ?? "";
          const cleanUrl = String(url).replace(/\?.*$/, "").replace(/_\d+w(?=\.[^./]+$)/i, "");
          return `${prefix}${quote}${cleanUrl}${quote}`;
        }
      )
    );
}

/**
 * 是否知乎图床域名（zhimg.com 及其子域，仅限 https 无端口无凭据）。
 */
export function isZhihuImageUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "zhimg.com" || host.endsWith(".zhimg.com");
}

/** 把 <img src> 归一成可抓取的绝对知乎图床 URL */
export function toFetchableUrl(src: string): string | null {
  const decoded = src.trim().replace(/&(?:amp|#0*38|#x0*26);/gi, "&");
  if (!decoded) return null;

  const absolute = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  if (!/^https?:\/\//i.test(absolute)) return null;

  try {
    if (!isZhihuImageUrl(absolute)) return null;
    return new URL(absolute).toString();
  } catch {
    return null;
  }
}

/** 图片身份串：只取 pathname，并剥掉知乎图床尺寸后缀（_720w 等） */
export function imageIdentity(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return url;
  }
  return pathname.replace(/^\/+/, "").replace(/_\d+w(?=\.[^./]+$)/i, "");
}

/** 从 URL 路径后缀推断扩展名 */
export function extensionFromUrl(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = pathname.match(/\.([a-z0-9]+)$/i);
  if (!match) return null;
  const ext = match[1].toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) return null;
  return ext === "jpeg" ? "jpg" : ext;
}

/** 按文档顺序提取 <img src>，相同 URL 只保留一次 */
export function extractImgSources(html: string): string[] {
  const seen = new Set<string>();
  const sources: string[] = [];
  const tagRe = /<img\b[^>]*>/gi;
  const srcAttrRe = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(html)) !== null) {
    const attrMatch = srcAttrRe.exec(tagMatch[0]);
    if (!attrMatch) continue;
    const src = (attrMatch[1] ?? attrMatch[2] ?? "").trim();
    if (!src || seen.has(src)) continue;
    seen.add(src);
    sources.push(src);
  }
  return sources;
}

/** 把已本地化的 src 替换成站内路径，未命中的标签原样保留 */
export function rewriteImgSources(html: string, mapping: Map<string, string>): string {
  const srcRe = /(<img\b[^>]*?\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;
  return html.replace(
    srcRe,
    (match: string, prefix: string, doubleQuoted: string, singleQuoted: string): string => {
      const original = (doubleQuoted ?? singleQuoted ?? "").trim();
      const localPath = mapping.get(original);
      if (!localPath) return match;
      return `${prefix}"${localPath}"`;
    }
  );
}

/**
 * 纯 CPU + Web Crypto 的确定性图片路径改写：
 * 将前 MAX_IMAGES_PER_CONTENT 张知乎图床 <img src> 改写为 /api/images/{sha256(identity)}.{ext}。
 */
export async function prepareContentImages(html: string): Promise<PreparedContentImages> {
  if (!html || !/<img\b/i.test(html)) return { html, tasks: [] };

  try {
    const sources = extractImgSources(html);
    if (!sources.length) return { html, tasks: [] };

    const targets: Array<{ src: string; url: string }> = [];
    const extraUrls: string[] = [];
    for (const src of sources) {
      const url = toFetchableUrl(src);
      if (url !== null) {
        if (targets.length < MAX_IMAGES_PER_CONTENT) {
          targets.push({ src, url });
        } else {
          extraUrls.push(url);
        }
      }
    }
    if (!targets.length) return { html, tasks: [] };

    const mapping = new Map<string, string>();
    const tasks = new Map<string, PreparedImageTask>();
    const referencedKeySet = new Set<string>();
    for (const target of targets) {
      const urlExt = extensionFromUrl(target.url);
      if (!urlExt) continue;
      const hash = await sha256(imageIdentity(target.url));
      mapping.set(target.src, `${IMAGE_API_PREFIX}${hash}.${urlExt}`);
      const objectKey = `${IMAGE_KEY_PREFIX}${hash}.${urlExt}`;
      referencedKeySet.add(objectKey);
      if (!tasks.has(objectKey)) {
        tasks.set(objectKey, { imageUrl: target.url, objectKey });
      }
    }
    for (const extraUrl of extraUrls) {
      const urlExt = extensionFromUrl(extraUrl);
      if (!urlExt) continue;
      const hash = await sha256(imageIdentity(extraUrl));
      referencedKeySet.add(`${IMAGE_KEY_PREFIX}${hash}.${urlExt}`);
    }
    if (!mapping.size) {
      return referencedKeySet.size
        ? { html, tasks: [], referencedObjectKeys: Array.from(referencedKeySet) }
        : { html, tasks: [] };
    }

    return {
      html: rewriteImgSources(html, mapping),
      tasks: Array.from(tasks.values()),
      referencedObjectKeys: Array.from(referencedKeySet)
    };
  } catch {
    return { html, tasks: [] };
  }
}

/** 对已改写好图片路径的正文计算确定性内容哈希（与 D1 contents.content_hash 一致） */
export async function computeContentHash(
  contentMd?: string | null,
  contentHtml?: string | null,
  excerpt?: string | null
): Promise<string> {
  return sha256(
    normalizeForHash(normalizeHtmlForHash((contentMd ?? "") || (contentHtml ?? "") || (excerpt ?? "")))
  );
}

/**
 * 抓取端/插件端本地预判哈希：完整复现 Worker /ingest/content 的
 * prepareContentImages(rawHtml) → computeContentHash 流水线。
 */
export async function computeIngestContentHash(
  contentMd?: string | null,
  rawHtml?: string | null,
  excerpt?: string | null
): Promise<string> {
  if (contentMd) {
    return computeContentHash(contentMd, "", excerpt);
  }
  const html = rawHtml ?? "";
  const preparedHtml = html ? (await prepareContentImages(html)).html : "";
  return computeContentHash("", preparedHtml, excerpt);
}
