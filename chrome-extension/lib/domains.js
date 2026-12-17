// 域名与 eTLD+1 归并，逻辑与 netguard 的 learn.awk 保持一致

const TWO_LEVEL = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "co.uk", "org.uk", "ac.uk", "com.hk", "com.tw", "co.jp",
  "com.au", "co.kr", "com.sg", "github.io", "vercel.app",
  "pages.dev", "netlify.app", "workers.dev", "cloudfront.net"
]);

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

export function hostFromUrl(value) {
  if (!value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return host || null;
}

export function isIpHost(host) {
  if (!host) return false;
  if (host.startsWith("[") || host.includes(":")) return true;
  return IPV4_RE.test(host);
}

export function etldPlus1(host) {
  if (!host) return null;
  const h = String(host).toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || isIpHost(h)) return null;
  const parts = h.split(".");
  if (parts.length < 2) return null;
  const suffix = parts.slice(-2).join(".");
  if (TWO_LEVEL.has(suffix)) {
    if (parts.length < 3) return null;
    return parts.slice(-3).join(".");
  }
  return suffix;
}

export function domainFromUrl(value) {
  const host = hostFromUrl(value);
  return host ? etldPlus1(host) : null;
}
