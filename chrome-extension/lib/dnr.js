// declarativeNetRequest 规则构建
// 每条规则按 200 个域名分块，降低规则数占用；allow 优先级高于 block

export const RESOURCE_TYPES = [
  "main_frame", "sub_frame", "stylesheet", "script", "image", "font",
  "object", "xmlhttprequest", "ping", "csp_report", "media", "websocket",
  "webbundle", "webtransport", "other"
];

const CHUNK_SIZE = 200;
const MAX_BLOCK_DOMAINS = 20000;
const MAX_ALLOW_DOMAINS = 5000;

export function buildDnrRules({ block = [], allow = [], enabled = true } = {}) {
  const allowSet = new Set((allow || []).filter(Boolean));
  const allowArr = [...allowSet].sort();
  const blockArr = [...new Set((block || []).filter((d) => d && !allowSet.has(d)))].sort();

  const ruleMeta = new Map();
  const rules = [];
  if (!enabled) {
    return { rules, ruleMeta, truncated: false, blockCount: 0, allowCount: 0 };
  }

  const allowLimited = allowArr.slice(0, MAX_ALLOW_DOMAINS);
  const blockLimited = blockArr.slice(0, MAX_BLOCK_DOMAINS);
  const truncated = blockArr.length > MAX_BLOCK_DOMAINS || allowArr.length > MAX_ALLOW_DOMAINS;

  let id = 1;
  for (let i = 0; i < allowLimited.length; i += CHUNK_SIZE) {
    const chunk = allowLimited.slice(i, i + CHUNK_SIZE);
    rules.push({
      id,
      priority: 20,
      action: { type: "allow" },
      condition: { requestDomains: chunk, resourceTypes: RESOURCE_TYPES }
    });
    ruleMeta.set(id, { action: "allow", count: chunk.length });
    id++;
  }

  for (let i = 0; i < blockLimited.length; i += CHUNK_SIZE) {
    const chunk = blockLimited.slice(i, i + CHUNK_SIZE);
    rules.push({
      id,
      priority: 10,
      action: { type: "block" },
      condition: { requestDomains: chunk, resourceTypes: RESOURCE_TYPES }
    });
    ruleMeta.set(id, { action: "block", count: chunk.length });
    id++;
  }

  return {
    rules,
    ruleMeta,
    truncated,
    blockCount: blockLimited.length,
    allowCount: allowLimited.length
  };
}
