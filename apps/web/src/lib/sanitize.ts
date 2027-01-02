import DOMPurify from "dompurify";

/**
 * 知乎正文/评论是第三方 HTML，直接 dangerouslySetInnerHTML 会被注入
 * <img onerror=...> 这类 payload。这里做白名单清洗。
 */
const CONFIG = {
  ALLOWED_TAGS: [
    "p", "br", "b", "strong", "i", "em", "u", "s", "del", "ins",
    "a", "img", "blockquote", "pre", "code",
    "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6",
    "table", "thead", "tbody", "tr", "th", "td", "hr",
    "figure", "figcaption", "span", "div", "sub", "sup"
  ],
  ALLOWED_ATTR: ["href", "src", "alt", "title", "colspan", "rowspan", "target", "rel", "referrerpolicy", "loading", "decoding"],
  // 显式禁掉，双保险
  FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "style", "srcset"],
  ALLOW_DATA_ATTR: false,
  // 不允许 javascript: 协议
  ALLOW_UNKNOWN_PROTOCOLS: false
} as const;

// 正文图片直连知乎图床时不要带 Referer（部分图床校验来源会 403），
// 外链统一新窗口打开并切断 window.opener。
// 模块级只注册一次，避免 HMR / 多次 import 重复挂 hook。
let hookInstalled = false;
if (!hookInstalled) {
  DOMPurify.addHook("afterSanitizeAttributes", (node: Element) => {
    if (node.tagName === "IMG") {
      const src = (node.getAttribute("src") || "").trim();
      // 协议相对地址（//picx.zhimg.com/a）是图片管线明确支持的既有形态：
      // 先归一化为 https: 再走白名单校验，避免把存量/未本地化图片整片删掉。
      const normalizedSrc = /^\/\/[^/\s]/.test(src) ? `https:${src}` : src;
      if (normalizedSrc !== src) {
        node.setAttribute("src", normalizedSrc);
      }
      const isSafeImgSrc =
        /^https?:\/\//i.test(normalizedSrc) || normalizedSrc.startsWith("/api/images/");
      if (!isSafeImgSrc) {
        node.removeAttribute("src");
      }
      node.setAttribute("referrerpolicy", "no-referrer");
      node.setAttribute("loading", "lazy");
      node.setAttribute("decoding", "async");
    }
    if (node.tagName === "A") {
      const href = (node.getAttribute("href") || "").trim();
      // 拦截 WHATWG 会归一化为跨源导航的反斜杠协议相对链接（/\evil.com、\/evil.com、\\evil.com）
      if (/^[\\/]{2}/.test(href) && !href.startsWith("//")) {
        node.removeAttribute("href");
      }
      const safeHref = (node.getAttribute("href") || "").trim();
      const isExternal =
        /^(https?:)?\/\//i.test(safeHref) ||
        (/^[a-z][a-z0-9+.-]*:/i.test(safeHref) && !/^mailto:/i.test(safeHref));
      if (isExternal) {
        node.setAttribute("target", "_blank");
      } else {
        const rawTarget = (node.getAttribute("target") || "").trim().toLowerCase();
        if (rawTarget && rawTarget !== "_self" && rawTarget !== "_blank") {
          node.removeAttribute("target");
        }
      }
      const effectiveTarget = (node.getAttribute("target") || "").trim().toLowerCase();
      if (isExternal || (effectiveTarget !== "" && effectiveTarget !== "_self")) {
        node.setAttribute("rel", "noopener noreferrer nofollow");
      }
    }
  });
  hookInstalled = true;
}

const BIDI_CONTROL_RE = /[\u061C\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;

export function sanitizeHtml(html?: string | null): string {
  if (!html) return "";
  // DOMPurify 不剥双向控制符，且会把 &#x202E; / &#8238; / &rlm; 等实体解码还原为控制符；
  // 若实体原本嵌在 href="java&#x202E;script:..." 中，首次清洗会因控制符绕过协议识别而保留 href，
  // 剥离控制符后必须再次执行 DOMPurify 清洗，确保不会拼接出 javascript: 等危险协议链接。
  const stripped = html.replace(BIDI_CONTROL_RE, "");
  // dompurify 在启用 Trusted Types 的环境下返回 TrustedHTML，统一收敛成 string
  const firstPass = DOMPurify.sanitize(stripped, CONFIG as any);
  const cleaned = (typeof firstPass === "string" ? firstPass : String(firstPass)).replace(BIDI_CONTROL_RE, "");
  const secondPass = DOMPurify.sanitize(cleaned, CONFIG as any);
  return typeof secondPass === "string" ? secondPass : String(secondPass);
}
