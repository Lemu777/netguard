// 隐私獾状态机：观测 → 聚合 → 分级（site / block / track / obs）
// 口径与 netguard 的 learn.awk + compile.awk 一致：
//   - 同一 (第三方, 第一方) 组合在窗口内经过去重后，只算 1 个第一方站点
//   - 被直接访问过的站点（nav / 手动信任）永不自动拦截
//   - 达到阈值 → block；>=2 → track；1 → obs；过期则移除

export function createBadger() {
  return { nav: {}, observations: {}, manual: {}, state: {}, updatedAt: 0 };
}

export function sanitizeBadger(raw) {
  const b = createBadger();
  if (!raw || typeof raw !== "object") return b;
  if (raw.nav && typeof raw.nav === "object") {
    for (const [k, v] of Object.entries(raw.nav)) {
      if (k) b.nav[k] = Number(v) || 0;
    }
  }
  if (raw.observations && typeof raw.observations === "object") {
    for (const [k, v] of Object.entries(raw.observations)) {
      if (!k.includes("\t")) continue;
      if (typeof v === "number") b.observations[k] = { ts: v, n: 1 };
      else if (v && typeof v === "object") b.observations[k] = { ts: Number(v.ts) || 0, n: Number(v.n) || 1 };
    }
  }
  if (raw.manual && typeof raw.manual === "object") {
    for (const [k, v] of Object.entries(raw.manual)) {
      if (v === "block" || v === "site") b.manual[k] = v;
    }
  }
  if (raw.state && typeof raw.state === "object") {
    for (const [k, v] of Object.entries(raw.state)) {
      if (!v || typeof v !== "object") continue;
      b.state[k] = {
        fpCount: Number(v.fpCount) || 0,
        hits: Number(v.hits) || 0,
        lastSeen: Number(v.lastSeen) || 0,
        status: String(v.status || "obs")
      };
    }
  }
  b.updatedAt = Number(raw.updatedAt) || 0;
  return b;
}

export function recordObservation(badger, { fp, tp, now, minInterval = 300 }) {
  if (!fp || !tp || fp === tp) return { changed: false, isNew: false };
  if (badger.nav && badger.nav[tp]) return { changed: false, isNew: false };
  if (badger.manual && badger.manual[tp] === "site") return { changed: false, isNew: false };

  const key = `${tp}\t${fp}`;
  const prev = badger.observations[key];
  if (prev && now - prev.ts < minInterval) return { changed: false, isNew: false };

  const isNew = !prev;
  badger.observations[key] = { ts: now, n: (prev?.n || 0) + 1 };
  badger.updatedAt = now;
  return { changed: true, isNew };
}

export function pruneObservations(badger, { now, windowDays }) {
  const cut = now - windowDays * 86400;
  let removed = 0;
  for (const [key, val] of Object.entries(badger.observations)) {
    if (!val || val.ts < cut) {
      delete badger.observations[key];
      removed++;
    }
  }
  return removed;
}

export function pruneNav(badger, { maxEntries = 20000 } = {}) {
  const keys = Object.keys(badger.nav);
  if (keys.length <= maxEntries) return 0;
  keys.sort((a, b) => (badger.nav[a] || 0) - (badger.nav[b] || 0));
  const drop = keys.slice(0, keys.length - maxEntries);
  for (const k of drop) delete badger.nav[k];
  return drop.length;
}

export function compileBadger(badger, { now, threshold = 3, windowDays = 7, expireDays = 30, allowSet = null }) {
  const cut = now - windowDays * 86400;
  const acc = new Map();

  for (const [key, val] of Object.entries(badger.observations)) {
    if (!val || val.ts < cut) continue;
    const idx = key.indexOf("\t");
    if (idx < 1) continue;
    const tp = key.slice(0, idx);
    const fp = key.slice(idx + 1);
    if (!tp || !fp) continue;
    let item = acc.get(tp);
    if (!item) {
      item = { fps: new Set(), hits: 0, last: 0 };
      acc.set(tp, item);
    }
    item.fps.add(fp);
    item.hits += val.n || 1;
    if (val.ts > item.last) item.last = val.ts;
  }

  for (const [domain, state] of Object.entries(badger.manual || {})) {
    if (!state) continue;
    if (!acc.has(domain)) acc.set(domain, { fps: new Set(), hits: 0, last: now });
  }

  const state = {};
  for (const [domain, item] of acc) {
    if (allowSet && allowSet.has(domain)) continue;
    const manual = badger.manual?.[domain];
    const last = item.last || now;
    let fpCount = item.fps.size;
    let status;

    if (badger.nav?.[domain] || manual === "site") {
      status = "site";
    } else if (manual === "block") {
      status = "block";
      fpCount = Math.max(fpCount, 99);
    } else if (fpCount >= threshold) {
      status = "block";
    } else if (fpCount >= 2) {
      status = "track";
    } else {
      status = "obs";
    }

    if (status !== "site" && manual !== "block" && now - last > expireDays * 86400) continue;

    state[domain] = { fpCount, hits: item.hits, lastSeen: last, status };
  }
  return state;
}

export function stateBlockDomains(state) {
  const out = new Set();
  for (const [domain, info] of Object.entries(state || {})) {
    if (info.status === "block") out.add(domain);
  }
  return out;
}

export function summarizeBadger(state) {
  const summary = { total: 0, block: 0, track: 0, obs: 0, site: 0 };
  for (const info of Object.values(state || {})) {
    summary.total++;
    if (info.status in summary) summary[info.status]++;
  }
  return summary;
}

export function addNav(badger, domain, now) {
  if (!domain) return false;
  const isNew = badger.nav[domain] == null;
  badger.nav[domain] = now;
  return isNew;
}

export function removeObservationsFor(badger, domain) {
  let removed = 0;
  for (const key of Object.keys(badger.observations)) {
    if (key.startsWith(domain + "\t")) {
      delete badger.observations[key];
      removed++;
    }
  }
  return removed;
}
