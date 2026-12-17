// Clash / mihomo external-controller REST API 客户端

export class ClashApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "ClashApiError";
    this.status = status;
  }
}

export function normalizeApiBase(api) {
  let base = String(api || "").trim().replace(/\/+$/, "");
  if (!base) base = "http://127.0.0.1:9090";
  if (!/^https?:\/\//i.test(base)) base = "http://" + base;
  return base;
}

const GROUP_TYPES = new Set([
  "Selector", "URLTest", "Fallback", "LoadBalance", "Relay",
  "Direct", "Reject", "Compatible", "Pass", "Smart"
]);

export class ClashClient {
  constructor({ api = "http://127.0.0.1:9090", secret = "" } = {}, fetchImpl = null) {
    this.base = normalizeApiBase(api);
    this.secret = secret || "";
    this.fetch = fetchImpl || ((...args) => globalThis.fetch(...args));
  }

  async request(method, path, { body, query, timeoutMs = 10000 } = {}) {
    let url = this.base + path;
    if (query) url += "?" + new URLSearchParams(query).toString();
    const headers = {};
    if (this.secret) headers.Authorization = `Bearer ${this.secret}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        cache: "no-store"
      });
    } catch (err) {
      const aborted = controller.signal.aborted;
      throw new ClashApiError(aborted ? `请求超时（${timeoutMs}ms）` : `无法连接 ${this.base}：${err?.message || err}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const message = data?.message || data?.error || `HTTP ${res.status}`;
      throw new ClashApiError(message, res.status);
    }
    return data;
  }

  version() {
    return this.request("GET", "/version", { timeoutMs: 6000 });
  }

  async proxies() {
    const data = await this.request("GET", "/proxies", { timeoutMs: 10000 });
    if (!data || typeof data !== "object" || !data.proxies || typeof data.proxies !== "object") {
      throw new ClashApiError("/proxies 返回格式异常");
    }
    return data.proxies;
  }

  group(name) {
    return this.request("GET", `/proxies/${encodeURIComponent(name)}`, { timeoutMs: 8000 });
  }

  select(group, name) {
    return this.request("PUT", `/proxies/${encodeURIComponent(group)}`, {
      body: { name },
      timeoutMs: 8000
    });
  }

  async delay(name, url, timeoutMs = 5000) {
    const data = await this.request("GET", `/proxies/${encodeURIComponent(name)}/delay`, {
      query: { url, timeout: String(timeoutMs) },
      timeoutMs: timeoutMs + 5000
    });
    const delay = Number(data?.delay);
    if (!Number.isFinite(delay) || delay <= 0) throw new ClashApiError("节点无响应");
    return delay;
  }
}

export function isClashGroup(proxy) {
  return !!(proxy && GROUP_TYPES.has(proxy.type));
}

export function clashGroupNodes(proxies, groupName) {
  const group = proxies?.[groupName];
  if (!group || !Array.isArray(group.all)) return [];
  return group.all.filter((name) => {
    if (!name || name === "DIRECT" || name === "REJECT" || name === "REJECT-DROP" || name === "PASS" || name === "COMPATIBLE") return false;
    const node = proxies[name];
    if (node && GROUP_TYPES.has(node.type)) return false;
    return true;
  });
}

export function resolveClashCurrent(proxies, groupName) {
  let current = proxies?.[groupName]?.now;
  for (let depth = 0; depth < 4 && current; depth++) {
    const node = proxies?.[current];
    if (node && Array.isArray(node.all) && node.now) current = node.now;
    else break;
  }
  return current || "";
}
