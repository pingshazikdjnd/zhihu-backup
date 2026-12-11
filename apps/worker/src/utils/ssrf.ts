// 统一出站 URL SSRF 校验模块（外部存储目标与替补 AI 引擎共用）

// 云厂商元数据地址：任何环境都必须拦截（包括本地开发，没有任何合法用途）
export const ALWAYS_BLOCKED_HOSTS = new Set([
  "169.254.169.254",        // AWS / GCP / Azure / 阿里云元数据
  "100.100.100.200",        // 阿里云元数据
  "fd00:ec2::254",          // AWS IPv6 元数据
  "::ffff:a9fe:a9fe",       // 169.254.169.254 的 IPv4-mapped IPv6 归一化形式
  "::ffff:169.254.169.254",
  "::ffff:6464:64c8",       // 100.100.100.200 的 IPv4-mapped IPv6 归一化形式
  "::ffff:100.100.100.200",
  "metadata.google.internal",
  "metadata"
]);

/** 归一化 SSRF 检查用 host：小写、剥离 IPv6 方括号及域名尾点 */
export function normalizeHostForSsrf(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

/** 任何环境（含本地开发）都一律拦截的高危地址：云元数据、链路本地、未指定地址、IPv6 回环及映射形式 */
export function isAlwaysBlockedHost(host: string): boolean {
  const h = normalizeHostForSsrf(host);
  if (!h) return true;
  if (ALWAYS_BLOCKED_HOSTS.has(h)) return true;

  if (h.includes(":")) {
    // 未指定地址 :: 与 IPv6 回环 ::1（含展开写法）
    if (h === "::" || h === "::1") return true;
    if (/^(0+:){7}0+$/.test(h) || /^(0+:){7}0*1$/.test(h)) return true;
    // IPv6 链路本地 fe80::/10
    if (/^fe[89ab][0-9a-f]*:/i.test(h)) return true;
    // IPv4-mapped IPv6 中的元数据 / 链路本地 / 回环 / 未指定地址
    if (
      /^::ffff:(a9fe:|169\.254\.|6464:64c8|100\.100\.100\.200|7f[0-9a-f]{2}:|127\.|0+:0+$|0\.0\.0\.0$)/i.test(h)
    ) {
      return true;
    }
  }

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // 0.0.0.0/8 未指定网段 & 169.254.0.0/16 链路本地网段
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

/** 是否为私有内网 / 回环 / 链路本地地址 */
export function isPrivateOrLoopbackHost(host: string): boolean {
  const h = normalizeHostForSsrf(host);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  // IPv6 字面量必须带冒号：否则 "fc-xxx.turso.io" 这类正常域名会被误判为 fc00::/7
  if (h.includes(":")) {
    if (h === "::1" || h === "::") return true;
    if (/^::ffff:/i.test(h)) return true;
    if (/^(fc|fd|fe[89ab]|64:ff9b:)/.test(h)) return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

/** 本地开发环境仅允许 IPv4 本地联调回环（127.0.0.1 / localhost） */
export function isLocalDevLoopbackHost(host: string): boolean {
  const h = normalizeHostForSsrf(host);
  return h === "127.0.0.1" || h === "localhost";
}

/**
 * 统一校验出站 URL（SSRF 防护）。
 * 合法返回 null，不合法返回面向用户的中文错误文案。
 */
export function validateOutboundUrl(
  rawUrl: string,
  opts: { allowLocalLoopback: boolean; allowHttpPublic?: boolean }
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "无效的 URL 格式";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "连接地址必须是合法的 http:// 或 https:// URL";
  }
  if (parsed.username || parsed.password) {
    return "连接地址不能包含账号密码，请把凭据填写到访问凭据( authToken )中";
  }
  const host = normalizeHostForSsrf(parsed.hostname);
  if (!host) {
    return "无效的 URL 格式";
  }
  if (isAlwaysBlockedHost(host)) {
    return "不允许访问云元数据、链路本地或 IPv6 回环地址";
  }
  if (isPrivateOrLoopbackHost(host)) {
    if (opts.allowLocalLoopback && isLocalDevLoopbackHost(host)) {
      return null;
    }
    return "不允许访问内网/回环地址（仅本地开发环境允许 127.0.0.1 / localhost）";
  }
  const allowHttpPublic = opts.allowHttpPublic ?? false;
  if (parsed.protocol !== "https:" && !allowHttpPublic) {
    return "公网地址仅允许使用 https:// 协议";
  }
  return null;
}
