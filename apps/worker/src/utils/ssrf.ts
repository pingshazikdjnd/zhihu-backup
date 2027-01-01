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
  "metadata.goog",
  "metadata"
]);

/** 归一化 SSRF 检查用 host：小写、剥离 IPv6 方括号及域名尾点，并经 WHATWG URL 规范化八进制/十六进制/整数 IPv4 */
export function normalizeHostForSsrf(host: string): string {
  const raw = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!raw) return "";
  if (!raw.includes(":") && !/[\s/?#@]/.test(raw)) {
    try {
      const canonical = new URL(`http://${raw}`).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      if (canonical) return canonical;
    } catch {
      // keep raw
    }
  }
  return raw;
}

const INTERNAL_HOST_SUFFIXES = [".localhost", ".internal", ".local", ".home.arpa", ".localdomain"];

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

/**
 * 完整解析 IPv6 字面量为 8 组 16-bit 整数，支持压缩写法（::）与内嵌 IPv4 尾段。
 */
export function parseIpv6Groups(rawHost: string): number[] | null {
  const stripped = normalizeHostForSsrf(rawHost).split("%")[0];
  if (!stripped || !stripped.includes(":")) return null;

  let ipv6Part = stripped;
  let embeddedV4Groups: number[] = [];
  const lastColon = stripped.lastIndexOf(":");
  const tail = stripped.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    embeddedV4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    ipv6Part = stripped.slice(0, lastColon);
    if (ipv6Part.endsWith(":")) {
      // 形如 ::127.0.0.1 或 ::ffff:127.0.0.1 时保留 :: 标记
      if (!ipv6Part.endsWith("::")) ipv6Part += ":";
    } else if (!ipv6Part) {
      return null;
    }
  }

  const dblParts = ipv6Part.split("::");
  if (dblParts.length > 2) return null;

  const parseHexList = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(":");
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  if (dblParts.length === 2) {
    const left = parseHexList(dblParts[0]);
    const right = parseHexList(dblParts[1]);
    if (!left || !right) return null;
    const totalExplicit = left.length + right.length + embeddedV4Groups.length;
    if (totalExplicit >= 8) return null;
    const zeros = new Array<number>(8 - totalExplicit).fill(0);
    return [...left, ...zeros, ...right, ...embeddedV4Groups];
  }

  const groups = parseHexList(ipv6Part);
  if (!groups) return null;
  const full = [...groups, ...embeddedV4Groups];
  return full.length === 8 ? full : null;
}

function isAlwaysBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

/** 任何环境（含本地开发）都一律拦截的高危地址：云元数据、链路本地、未指定地址、IPv6 回环及映射形式 */
export function isAlwaysBlockedHost(host: string): boolean {
  const h = normalizeHostForSsrf(host);
  if (!h) return true;
  if (ALWAYS_BLOCKED_HOSTS.has(h)) return true;

  if (h.includes(":")) {
    const groups = parseIpv6Groups(h);
    // 含冒号却无法按 IPv6 解析：fail-closed，避免畸形字面量绕过校验
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    // 未指定地址 :: 与 IPv6 回环 ::1
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    // AWS IPv6 元数据 fd00:ec2::254（含展开写法）
    if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x0254) {
      return true;
    }
    // IPv6 链路本地 fe80::/10 (0xfe80..0xfebf)
    if (g0 >= 0xfe80 && g0 <= 0xfebf) return true;
    // IPv4-compatible (::/96)、IPv4-mapped (::ffff:0:0/96)、SIIT IPv4-translated (::ffff:0:0:0/96) 与 NAT64 (64:ff9b::/96)
    const isV4Compat = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
    const isV4Mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
    const isV4Translated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
    const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
    if (isV4Compat || isV4Mapped || isV4Translated || isNat64) {
      const a = (g6 >> 8) & 0xff;
      const b = g6 & 0xff;
      const c = (g7 >> 8) & 0xff;
      const d = g7 & 0xff;
      if (a === 127 || isAlwaysBlockedIpv4(a, b, c, d)) return true;
    }
    // 6to4 (2002::/16) 内嵌 IPv4 位于 g1, g2
    if (g0 === 0x2002) {
      const a = (g1 >> 8) & 0xff;
      const b = g1 & 0xff;
      const c = (g2 >> 8) & 0xff;
      const d = g2 & 0xff;
      if (a === 127 || isAlwaysBlockedIpv4(a, b, c, d)) return true;
    }
    return false;
  }

  const ipv4 = parseIpv4Octets(h);
  if (ipv4) {
    return isAlwaysBlockedIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }
  return false;
}

/** 是否为私有内网 / 回环 / 链路本地 / 保留与多播地址 */
export function isPrivateOrLoopbackHost(host: string): boolean {
  const h = normalizeHostForSsrf(host);
  if (!h) return true;
  if (h === "localhost" || INTERNAL_HOST_SUFFIXES.some(suffix => h.endsWith(suffix))) return true;
  if (isAlwaysBlockedHost(h)) return true;

  // IPv6 字面量必须带冒号：否则 "fc-xxx.turso.io" 这类正常域名会被误判
  if (h.includes(":")) {
    const groups = parseIpv6Groups(h);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5] = groups;
    // ::/96 (IPv4-compatible IPv6 / :: / ::1)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    // ::ffff:0:0/96 (全部 IPv4-mapped IPv6，含 0.0.0.0/8 映射)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return true;
    // ::ffff:0:0:0/96 (RFC 2765 SIIT IPv4-translated)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
    // fc00::/7 唯一本地地址 (0xfc00..0xfdff，不误拦 fc::1)
    if (g0 >= 0xfc00 && g0 <= 0xfdff) return true;
    // fe80::/10 链路本地 (0xfe80..0xfebf，不误拦 fe8::1)
    if (g0 >= 0xfe80 && g0 <= 0xfebf) return true;
    // fec0::/10 弃用站点本地 (0xfec0..0xfeff)
    if (g0 >= 0xfec0 && g0 <= 0xfeff) return true;
    // ff00::/8 多播地址
    if (g0 >= 0xff00 && g0 <= 0xffff) return true;
    // 0100::/64 丢弃前缀 (RFC 6666)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // 64:ff9b::/96 与 64:ff9b:1::/48 NAT64 前缀
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
    // 2002::/16 6to4 过渡前缀 (RFC 3056)
    if (g0 === 0x2002) return true;
    // 2001::/32 Teredo 隧道前缀 (RFC 4380)
    if (g0 === 0x2001 && g1 === 0) return true;
    // 2001:db8::/32 文档/示例保留网段 (RFC 3849)
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    return false;
  }

  const ipv4 = parseIpv4Octets(h);
  if (!ipv4) {
    // 拦截无点号的单标签内网主机名（如 redis / postgres / metadata）
    if (!h.includes(".")) return true;
    return false;
  }
  const [a, b, c] = ipv4;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 (IETF Protocol Assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 Relay Anycast)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 基准测试保留网段
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 多播与 240.0.0.0/4 保留地址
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
