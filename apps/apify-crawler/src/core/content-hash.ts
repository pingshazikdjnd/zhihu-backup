/**
 * 纯 Web Crypto 内容哈希与知乎图片路径确定性改写模块（零 Node/Playwright/Apify 依赖）。
 * 算法与 packages/shared/src/content-hash.ts（Worker 端）保持 100% 逐字节一致，
 * 并由 scripts/core-crawler-and-web-regression.test.mjs 做双向一致性锁死测试。
 * 保持独立自包含是为了兼容 Apify Docker 独立构建上下文与未来浏览器插件直接打包。
 */

export const IMAGE_KEY_PREFIX = "images/";
export const IMAGE_API_PREFIX = "/api/images/";
export const MAX_IMAGES_PER_CONTENT = 50;

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "svg", "heic", "heif"
]);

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

export function normalizeHtmlForHash(html: string): string {
  return html
    .replace(/https?:\/\/pic[0-9a-z-]*\.zhimg\.com/gi, "https://zhimg.com")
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

function toFetchableUrl(src: string): string | null {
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

function imageIdentity(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return url;
  }
  return pathname.replace(/^\/+/, "").replace(/_\d+w(?=\.[^./]+$)/i, "");
}

function extensionFromUrl(url: string): string | null {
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

function extractImgSources(html: string): string[] {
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

function rewriteImgSources(html: string, mapping: Map<string, string>): string {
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

export async function prepareContentImagesHtml(html: string): Promise<string> {
  if (!html || !/<img\b/i.test(html)) return html;
  try {
    const sources = extractImgSources(html);
    if (!sources.length) return html;
    const targets: Array<{ src: string; url: string }> = [];
    for (const src of sources) {
      const url = toFetchableUrl(src);
      if (url !== null) {
        targets.push({ src, url });
        if (targets.length >= MAX_IMAGES_PER_CONTENT) break;
      }
    }
    if (!targets.length) return html;
    const mapping = new Map<string, string>();
    for (const target of targets) {
      const urlExt = extensionFromUrl(target.url);
      if (!urlExt) continue;
      const hash = await sha256(imageIdentity(target.url));
      mapping.set(target.src, `${IMAGE_API_PREFIX}${hash}.${urlExt}`);
    }
    if (!mapping.size) return html;
    return rewriteImgSources(html, mapping);
  } catch {
    return html;
  }
}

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
 * 抓取端/浏览器插件本地预判哈希：与 Worker POST /ingest/content 落库的 contents.content_hash 完全一致。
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
  const preparedHtml = html ? await prepareContentImagesHtml(html) : "";
  return computeContentHash("", preparedHtml, excerpt);
}
