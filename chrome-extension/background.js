// netguard Chrome 扩展后台（Manifest V3 service worker）
// 负责：DNR 名单拦截、隐私獾学习、Chrome 代理控制、Clash 测速选优

import { hostFromUrl, etldPlus1, domainFromUrl } from "./lib/domains.js";
import { normalizeList, normalizeDomainInput } from "./lib/normalize.js";
import {
  createBadger, sanitizeBadger, recordObservation, pruneObservations, pruneNav,
  compileBadger, stateBlockDomains, summarizeBadger, addNav, removeObservationsFor
} from "./lib/badger.js";
import { ClashClient, clashGroupNodes, resolveClashCurrent, normalizeApiBase } from "./lib/clash.js";
import { scoreProbes, applySpeed } from "./lib/score.js";
import { buildDnrRules } from "./lib/dnr.js";
import { DEFAULT_SETTINGS, DEFAULT_RULES } from "./lib/defaults.js";

const STORAGE_KEYS = ["settings", "rules", "badger", "bench", "rulesMeta", "stats"];
const BENCH_ALARM = "ng-bench";
const TICK_ALARM = "ng-tick";

let S = {
  settings: structuredClone(DEFAULT_SETTINGS),
  rules: { ...DEFAULT_RULES },
  badger: createBadger(),
  bench: { results: [], history: [], lastRun: 0, lastError: "", speedSkipped: null },
  rulesMeta: {},
  stats: { day: "", blocked: 0, total: 0 }
};

let effective = { block: new Set(), allow: new Set(), staticSet: new Set(), autoSet: new Set() };
let ruleIdMeta = new Map();
let lastAutoBlock = new Set();
let proxyStatus = { mode: null, levelOfControl: "", error: null, appliedAt: 0 };
let tabFirstParty = new Map();
let tabStats = new Map();

let initPromise = null;
let initialized = false;
let badgerDirty = false;
let compilePending = false;
let updatingRules = Promise.resolve();
let saveChains = new Map();
let timers = { compile: null, badger: null, stats: null };
let matchedCache = new Map();

let benchRunning = false;
let benchProgress = null;
let keepAliveTimer = null;

// ---------- 基础工具 ----------

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function dateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setEquals(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function mergeSettings(raw) {
  const out = structuredClone(DEFAULT_SETTINGS);
  if (raw && typeof raw === "object") {
    for (const key of Object.keys(out)) {
      if (key === "proxy" || key === "clash" || key === "bench") {
        if (raw[key] && typeof raw[key] === "object") Object.assign(out[key], raw[key]);
      } else if (raw[key] !== undefined) {
        out[key] = raw[key];
      }
    }
  }
  return out;
}

function sanitizeSettings(raw) {
  const s = mergeSettings(raw);
  s.enabled = !!s.enabled;
  s.badgerEnabled = !!s.badgerEnabled;
  s.badgerLearn = !!s.badgerLearn;
  s.badgerAutoblock = !!s.badgerAutoblock;
  s.badgerThreshold = clampInt(s.badgerThreshold, 1, 20, 3);
  s.badgerWindowDays = clampInt(s.badgerWindowDays, 1, 90, 7);
  s.badgerExpireDays = clampInt(s.badgerExpireDays, 1, 365, 30);

  s.proxy.mode = ["system", "direct", "fixed", "pac"].includes(s.proxy.mode) ? s.proxy.mode : "system";
  s.proxy.scheme = ["http", "https", "socks4", "socks5"].includes(s.proxy.scheme) ? s.proxy.scheme : "socks5";
  s.proxy.host = String(s.proxy.host ?? "").trim();
  s.proxy.port = clampInt(s.proxy.port, 1, 65535, 7891);
  s.proxy.bypass = String(s.proxy.bypass ?? "");
  s.proxy.pacUrl = String(s.proxy.pacUrl ?? "").trim();

  s.clash.api = normalizeApiBase(s.clash.api);
  s.clash.secret = String(s.clash.secret ?? "");
  s.clash.group = String(s.clash.group ?? "").trim() || "PROXY";

  const b = s.bench;
  b.enabled = !!b.enabled;
  b.intervalHours = clampInt(b.intervalHours, 1, 168, 24);
  b.rounds = clampInt(b.rounds, 1, 10, 5);
  b.concurrency = clampInt(b.concurrency, 1, 8, 4);
  b.url = String(b.url ?? "").trim() || "http://www.gstatic.com/generate_204";
  b.speed = !!b.speed;
  b.speedUrl = String(b.speedUrl ?? "").trim();
  b.top = clampInt(b.top, 1, 20, 3);
  b.minScore = clampInt(b.minScore, 0, 100, 40);
  b.tolerance = clampInt(b.tolerance, 0, 100, 5);
  b.autoSwitch = !!b.autoSwitch;
  return s;
}

function sanitizeBench(raw) {
  const out = { results: [], history: [], lastRun: 0, lastError: "", speedSkipped: null };
  if (!raw || typeof raw !== "object") return out;
  if (Array.isArray(raw.results)) out.results = raw.results;
  if (Array.isArray(raw.history)) out.history = raw.history.slice(-50);
  out.lastRun = Number(raw.lastRun) || 0;
  out.lastError = String(raw.lastError || "");
  out.speedSkipped = raw.speedSkipped ? String(raw.speedSkipped) : null;
  return out;
}

function sanitizeStats(raw) {
  const out = { day: "", blocked: 0, total: 0 };
  if (!raw || typeof raw !== "object") return out;
  out.day = String(raw.day || "");
  out.blocked = Number(raw.blocked) || 0;
  out.total = Number(raw.total) || 0;
  return out;
}

function saveKey(key, value = S[key]) {
  const prev = saveChains.get(key) || Promise.resolve();
  const next = prev
    .then(() => chrome.storage.local.set({ [key]: value }))
    .catch((err) => console.error(`[netguard] 保存 ${key} 失败`, err));
  saveChains.set(key, next);
  return next;
}

function broadcast(event, extra = {}) {
  try {
    const result = chrome.runtime.sendMessage({ type: "ng:event", event, ...extra });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // 没有打开的扩展页面时忽略
  }
}

// ---------- 代理 ----------

function proxyGet() {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.get({}, (details) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(details || {});
    });
  });
}

function proxySet(value) {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.set({ value, scope: "regular" }, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve();
    });
  });
}

async function applyProxySetting({ silent = false } = {}) {
  const p = S.settings.proxy;
  let value;
  try {
    if (p.mode === "direct") {
      value = { mode: "direct" };
    } else if (p.mode === "pac") {
      const url = String(p.pacUrl || "").trim();
      if (!url) throw new Error("请填写 PAC 脚本地址");
      value = { mode: "pac_script", pacScript: { url } };
    } else if (p.mode === "fixed") {
      const host = String(p.host || "").trim();
      const port = Number(p.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("代理地址或端口无效");
      const scheme = ["http", "https", "socks4", "socks5"].includes(p.scheme) ? p.scheme : "socks5";
      const bypassList = String(p.bypass || "")
        .split(/[;,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      value = {
        mode: "fixed_servers",
        rules: { singleProxy: { scheme, host, port }, bypassList }
      };
    } else {
      value = { mode: "system" };
    }
    await proxySet(value);
    const current = await proxyGet();
    proxyStatus = {
      mode: current?.value?.mode || value.mode,
      levelOfControl: current?.levelOfControl || "",
      error: null,
      appliedAt: Date.now()
    };
  } catch (err) {
    proxyStatus = {
      ...proxyStatus,
      error: err?.message || String(err),
      appliedAt: Date.now()
    };
    if (!silent) console.warn("[netguard] 代理设置失败", err);
  }
  return proxyStatus;
}

// ---------- 规则与隐私獾 ----------

function computeLists() {
  const allowArr = normalizeList(S.rules.allow);
  const allowSet = new Set(allowArr);
  const staticArr = normalizeList([S.rules.ads, S.rules.trackers, S.rules.custom].join("\n"));
  const staticSet = new Set(staticArr);
  const now = Math.floor(Date.now() / 1000);

  const state = compileBadger(S.badger, {
    now,
    threshold: S.settings.badgerThreshold,
    windowDays: S.settings.badgerWindowDays,
    expireDays: S.settings.badgerExpireDays,
    allowSet
  });
  S.badger.state = state;

  const autoSet = new Set();
  if (S.settings.enabled && S.settings.badgerEnabled && S.settings.badgerAutoblock) {
    for (const d of stateBlockDomains(state)) {
      if (!allowSet.has(d)) autoSet.add(d);
    }
  }

  const blockSet = new Set();
  for (const d of staticSet) if (!allowSet.has(d)) blockSet.add(d);
  for (const d of autoSet) blockSet.add(d);

  return { allowArr, allowSet, staticArr, staticSet, autoSet, blockSet };
}

async function rebuildRules() {
  const lists = computeLists();
  const enabled = !!S.settings.enabled;

  effective = {
    block: enabled ? lists.blockSet : new Set(),
    allow: lists.allowSet,
    staticSet: lists.staticSet,
    autoSet: lists.autoSet
  };
  lastAutoBlock = new Set(lists.autoSet);

  const built = buildDnrRules({
    block: [...lists.blockSet],
    allow: [...lists.allowSet],
    enabled
  });
  ruleIdMeta = built.ruleMeta;
  matchedCache.clear();

  let error = null;
  try {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = (old || []).map((r) => r.id);
    const update = { removeRuleIds };
    if (built.rules.length) update.addRules = built.rules;
    if (removeRuleIds.length || built.rules.length) {
      await chrome.declarativeNetRequest.updateDynamicRules(update);
    }
  } catch (err) {
    error = err?.message || String(err);
    console.error("[netguard] DNR 规则更新失败", err);
  }

  S.rulesMeta = {
    staticCount: lists.staticSet.size,
    autoBlockCount: [...lists.autoSet].filter((d) => !lists.staticSet.has(d)).length,
    allowCount: lists.allowSet.size,
    effectiveCount: lists.blockSet.size,
    ruleCount: built.rules.length,
    truncated: built.truncated,
    error,
    updatedAt: Date.now()
  };
  await saveKey("rulesMeta");
  return S.rulesMeta;
}

function queueRebuild() {
  updatingRules = updatingRules.then(() => rebuildRules()).catch((err) => {
    console.error("[netguard] rebuildRules 失败", err);
  });
  return updatingRules;
}

function scheduleCompile(delay = 1200) {
  compilePending = true;
  clearTimeout(timers.compile);
  timers.compile = setTimeout(() => {
    compileAndApply().catch((err) => console.error("[netguard] compile 失败", err));
  }, delay);
}

function markBadgerDirty({ compile = false, delay = 1500 } = {}) {
  badgerDirty = true;
  clearTimeout(timers.badger);
  timers.badger = setTimeout(() => {
    if (badgerDirty) {
      badgerDirty = false;
      saveKey("badger");
    }
  }, 5000);
  if (compile) scheduleCompile(delay);
}

async function compileAndApply({ forceRebuild = false, saveNow = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  pruneObservations(S.badger, { now, windowDays: S.settings.badgerWindowDays });
  pruneNav(S.badger, { maxEntries: 20000 });

  const allowSet = new Set(normalizeList(S.rules.allow));
  const state = compileBadger(S.badger, {
    now,
    threshold: S.settings.badgerThreshold,
    windowDays: S.settings.badgerWindowDays,
    expireDays: S.settings.badgerExpireDays,
    allowSet
  });
  S.badger.state = state;
  compilePending = false;

  const autoActive = S.settings.enabled && S.settings.badgerEnabled && S.settings.badgerAutoblock;
  const nextAuto = new Set();
  if (autoActive) {
    for (const d of stateBlockDomains(state)) if (!allowSet.has(d)) nextAuto.add(d);
  }

  if (forceRebuild) {
    await queueRebuild();
  } else if (autoActive && !setEquals(lastAutoBlock, nextAuto)) {
    await queueRebuild();
  }

  if (saveNow || badgerDirty) {
    badgerDirty = false;
    await saveKey("badger");
  }
  broadcast("state");
  return state;
}

// ---------- 统计 ----------

function bumpBlockedStat() {
  const today = dateKey();
  if (S.stats.day !== today) {
    S.stats.day = today;
    S.stats.blocked = 0;
  }
  S.stats.blocked++;
  S.stats.total = (S.stats.total || 0) + 1;
  clearTimeout(timers.stats);
  timers.stats = setTimeout(() => saveKey("stats"), 5000);
}

async function matchedBlockCount(filter) {
  const key = JSON.stringify(filter || {});
  const cached = matchedCache.get(key);
  if (cached && Date.now() - cached.at < 1500) return cached.value;
  let value = null;
  try {
    if (chrome.declarativeNetRequest?.getMatchedRules) {
      const res = filter
        ? await chrome.declarativeNetRequest.getMatchedRules(filter)
        : await chrome.declarativeNetRequest.getMatchedRules();
      const list = res?.rulesMatchedInfo || [];
      value = 0;
      for (const item of list) {
        const id = item?.rule?.ruleId;
        const meta = ruleIdMeta.get(id);
        if (!meta || meta.action === "block") value++;
      }
    }
  } catch {
    value = null;
  }
  matchedCache.set(key, { at: Date.now(), value });
  if (matchedCache.size > 30) matchedCache.clear();
  return value;
}

// ---------- 请求观测（隐私獾） ----------

async function handleRequest(details) {
  await init();
  if (!initialized) return;
  const tabId = details.tabId;
  if (tabId == null || tabId < 0) return;

  const host = hostFromUrl(details.url);
  if (!host) return;
  const tp = etldPlus1(host);
  if (!tp) return;

  const now = Math.floor(Date.now() / 1000);

  if (details.type === "main_frame") {
    tabFirstParty.set(tabId, tp);
    tabStats.set(tabId, { fp: tp, requests: 0, thirdParty: 0, blocked: 0, hosts: new Map() });
    if (S.settings.badgerEnabled && addNav(S.badger, tp, now)) {
      markBadgerDirty({ compile: true, delay: 800 });
    }
    return;
  }

  let st = tabStats.get(tabId);
  let fp = tabFirstParty.get(tabId);
  if (!fp) {
    try {
      const tab = await chrome.tabs.get(tabId);
      fp = domainFromUrl(tab?.url);
      if (fp) {
        tabFirstParty.set(tabId, fp);
        if (!st) {
          st = { fp, requests: 0, thirdParty: 0, blocked: 0, hosts: new Map() };
          tabStats.set(tabId, st);
        }
      }
    } catch {
      // 标签页可能已关闭
    }
    if (!fp) return;
  }
  if (!st) {
    st = { fp, requests: 0, thirdParty: 0, blocked: 0, hosts: new Map() };
    tabStats.set(tabId, st);
  }

  st.requests++;
  if (tp === fp) return;
  st.thirdParty++;

  if (effective.block.has(tp) && !effective.allow.has(tp)) {
    st.blocked++;
    st.hosts.set(tp, (st.hosts.get(tp) || 0) + 1);
    bumpBlockedStat();
    return;
  }

  if (!(S.settings.enabled && S.settings.badgerEnabled && S.settings.badgerLearn)) return;
  if (effective.allow.has(tp)) return;
  if (S.badger.nav[tp]) return;
  if (S.badger.manual[tp] === "site") return;

  const res = recordObservation(S.badger, { fp, tp, now });
  if (res.changed) {
    markBadgerDirty({ compile: res.isNew, delay: 1500 });
  }
}

function onBeforeRequest(details) {
  handleRequest(details).catch((err) => console.warn("[netguard] 请求观测失败", err));
}

// ---------- 代理与 Clash 操作 ----------

async function clashTest() {
  const client = new ClashClient(S.settings.clash);
  try {
    const version = await client.version();
    const proxies = await client.proxies();
    const grp = S.settings.clash.group;
    const group = proxies?.[grp];
    if (!group) {
      return { ok: false, error: `已连接 Clash，但未找到策略组「${grp}」` };
    }
    const nodes = clashGroupNodes(proxies, grp);
    return {
      ok: true,
      api: client.base,
      version: version?.version || "unknown",
      group: {
        name: grp,
        type: group.type || "",
        now: resolveClashCurrent(proxies, grp),
        nodes: nodes.length,
        all: Array.isArray(group.all) ? group.all.length : 0
      }
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function clashNodes() {
  const client = new ClashClient(S.settings.clash);
  const proxies = await client.proxies();
  const grp = S.settings.clash.group;
  const group = proxies?.[grp];
  if (!group) throw new Error(`未找到策略组「${grp}」，请检查 Clash 配置与策略组名`);
  const nodes = clashGroupNodes(proxies, grp).map((name) => ({
    name,
    type: proxies[name]?.type || ""
  }));
  return {
    ok: true,
    api: client.base,
    group: grp,
    now: resolveClashCurrent(proxies, grp),
    rawNow: group.now || "",
    nodes
  };
}

async function selectClashNode(name) {
  const client = new ClashClient(S.settings.clash);
  const grp = S.settings.clash.group;
  if (!name) throw new Error("节点名不能为空");
  await client.select(grp, name);
  return { ok: true, now: name, group: grp };
}

// ---------- 测速与自动选优 ----------

function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch {
      // ignore
    }
  }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

async function measureDownloadKbps(url, timeoutMs = 15000) {
  if (!url) throw new Error("未配置速度测试地址");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const res = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = await res.arrayBuffer();
    const seconds = (performance.now() - started) / 1000;
    if (seconds <= 0) return 0;
    return Math.round(buffer.byteLength / 1024 / seconds);
  } finally {
    clearTimeout(timer);
  }
}

async function runBench({ trigger = "manual" } = {}) {
  if (benchRunning) throw new Error("测速正在进行中，请稍候");
  const b = S.settings.bench;
  const client = new ClashClient(S.settings.clash);
  const grp = S.settings.clash.group;
  const proxies = await client.proxies();
  const group = proxies?.[grp];
  if (!group) throw new Error(`Clash API 未返回策略组「${grp}」`);
  const nodes = clashGroupNodes(proxies, grp);
  if (!nodes.length) throw new Error("策略组内没有可测节点");

  const rounds = clampInt(b.rounds, 1, 10, 5);
  const concurrency = clampInt(b.concurrency, 1, 8, 4);
  const url = String(b.url || "").trim() || "http://www.gstatic.com/generate_204";
  const rawCurrent = group.now || "";
  const curLeaf = resolveClashCurrent(proxies, grp);

  benchRunning = true;
  benchProgress = { done: 0, total: nodes.length, phase: "latency", message: `正在探测延迟 0/${nodes.length}` };
  broadcast("bench", { progress: benchProgress });
  startKeepAlive();

  try {
    const results = [];
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= nodes.length) return;
        const name = nodes[index];
        const probes = [];
        for (let r = 0; r < rounds; r++) {
          try {
            probes.push(await client.delay(name, url, 5000));
          } catch {
            probes.push(-1);
          }
        }
        const scored = scoreProbes(probes);
        results.push({
          name,
          probes,
          loss: scored.loss,
          median: scored.median,
          jitter: scored.jitter,
          base: scored.base,
          score: scored.score,
          kbps: 0
        });
        benchProgress = {
          done: results.length,
          total: nodes.length,
          phase: "latency",
          message: `已完成延迟探测 ${results.length}/${nodes.length}`
        };
        broadcast("bench", { progress: benchProgress });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, nodes.length) }, () => worker()));
    results.sort((x, y) => y.score - x.score || x.median - y.median || x.name.localeCompare(y.name));

    // 速度复测：依赖 Chrome 代理已指向 Clash，否则跳过
    let speedSkipped = null;
    if (b.speed) {
      if (S.settings.proxy.mode !== "fixed") {
        speedSkipped = "Chrome 代理未设为本地代理，已跳过下载速度测试";
      } else {
        const top = Math.min(clampInt(b.top, 1, 20, 3), results.length);
        try {
          for (let i = 0; i < top; i++) {
            const item = results[i];
            benchProgress = {
              done: i,
              total: top,
              phase: "speed",
              message: `下载测速 ${i + 1}/${top} · ${item.name}`
            };
            broadcast("bench", { progress: benchProgress });
            try {
              await client.select(grp, item.name);
              await sleep(900);
              const kbps = await measureDownloadKbps(b.speedUrl, 15000);
              item.kbps = kbps;
              item.score = applySpeed(item, kbps).score;
            } catch {
              item.kbps = 0;
            }
          }
        } finally {
          if (rawCurrent) {
            try {
              await client.select(grp, rawCurrent);
            } catch (err) {
              console.warn("[netguard] 还原节点失败", err);
            }
          }
        }
        results.sort((x, y) => y.score - x.score || x.median - y.median || x.name.localeCompare(y.name));
      }
    }

    const ts = Date.now();
    const best = results[0];
    const curRes = results.find((r) => r.name === curLeaf);
    const curScore = curRes ? curRes.score : 0;

    let switched = false;
    let reason = "";
    let decisionError = null;
    if (!b.autoSwitch) {
      reason = "自动切换已关闭";
    } else if (best.name === curLeaf) {
      reason = "当前已是最优节点";
    } else if (best.score < Number(b.minScore)) {
      reason = `最优分 ${best.score.toFixed(2)} 低于最低分 ${b.minScore}`;
    } else if (best.score - curScore <= Number(b.tolerance)) {
      reason = `领先分差 ${(best.score - curScore).toFixed(2)} 未超过容差 ${b.tolerance}`;
    } else {
      try {
        await client.select(grp, best.name);
        switched = true;
        reason = `切换到 ${best.name}（+${(best.score - curScore).toFixed(2)} 分）`;
      } catch (err) {
        decisionError = `切换节点失败：${err?.message || err}`;
        reason = decisionError;
      }
    }

    S.bench.lastRun = ts;
    S.bench.lastError = decisionError || "";
    S.bench.speedSkipped = speedSkipped;
    S.bench.results = results.map(({ name, loss, median, jitter, score, kbps, probes }) => ({
      name,
      loss,
      median,
      jitter,
      score,
      kbps: kbps || 0,
      probesCount: probes.length,
      at: ts
    }));
    S.bench.history = [
      ...(S.bench.history || []),
      {
        ts,
        trigger,
        best: best.name,
        bestScore: best.score,
        cur: curLeaf || "-",
        curScore,
        switched,
        reason
      }
    ].slice(-50);
    await saveKey("bench");
    return {
      ok: true,
      benchRun: { switched, reason, speedSkipped, best: best.name, bestScore: best.score },
      state: await buildSnapshot()
    };
  } catch (err) {
    S.bench.lastError = err?.message || String(err);
    await saveKey("bench");
    throw err;
  } finally {
    benchRunning = false;
    benchProgress = null;
    stopKeepAlive();
    broadcast("bench", { progress: null });
  }
}

// ---------- 定时任务 ----------

function alarmsGet(name) {
  return new Promise((resolve) => {
    try {
      chrome.alarms.get(name, (alarm) => resolve(alarm || null));
    } catch {
      resolve(null);
    }
  });
}

function alarmsCreate(name, info) {
  return new Promise((resolve) => {
    try {
      const ret = chrome.alarms.create(name, info);
      if (ret && typeof ret.then === "function") ret.then(resolve, resolve);
      else resolve();
    } catch {
      resolve();
    }
  });
}

function alarmsClear(name) {
  return new Promise((resolve) => {
    try {
      chrome.alarms.clear(name, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function syncAlarms({ forceBench = false } = {}) {
  const tick = await alarmsGet(TICK_ALARM);
  if (!tick) await alarmsCreate(TICK_ALARM, { periodInMinutes: 1 });

  const b = S.settings.bench;
  const existing = await alarmsGet(BENCH_ALARM);
  if (!b.enabled) {
    if (existing) await alarmsClear(BENCH_ALARM);
    return;
  }
  const minutes = Math.max(1, b.intervalHours) * 60;
  if (forceBench || !existing || existing.periodInMinutes !== minutes) {
    await alarmsClear(BENCH_ALARM);
    await alarmsCreate(BENCH_ALARM, { delayInMinutes: minutes, periodInMinutes: minutes });
  }
}

async function periodicTick() {
  await init();
  const today = dateKey();
  if (S.stats.day !== today) {
    S.stats.day = today;
    S.stats.blocked = 0;
    await saveKey("stats");
  }
  if (compilePending || badgerDirty) {
    await compileAndApply();
  }
  if (badgerDirty) {
    badgerDirty = false;
    await saveKey("badger");
  }
}

// ---------- 快照与消息 ----------

async function buildSnapshot({ tabId } = {}) {
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  const todayMatched = await matchedBlockCount({ minTimeStamp: startOfDay });
  const tabMatched = tabId != null ? await matchedBlockCount({ tabId }) : null;
  const blockedToday = todayMatched != null
    ? todayMatched
    : (S.stats.day === dateKey() ? S.stats.blocked : 0);

  let tab = tabId != null ? tabStats.get(tabId) : null;
  if (!tab && tabId != null) {
    try {
      const t = await chrome.tabs.get(tabId);
      const fp = domainFromUrl(t?.url);
      if (fp) tab = { fp, requests: 0, thirdParty: 0, blocked: 0, hosts: new Map() };
    } catch {
      // tab 不存在
    }
  }

  const list = Object.entries(S.badger.state).map(([domain, info]) => ({ domain, ...info }));
  list.sort((a, b) => b.fpCount - a.fpCount || b.lastSeen - a.lastSeen || a.domain.localeCompare(b.domain));

  return {
    version: chrome.runtime.getManifest().version,
    settings: S.settings,
    rules: S.rules,
    rulesMeta: S.rulesMeta,
    proxyInfo: { config: S.settings.proxy, status: proxyStatus },
    badger: {
      summary: summarizeBadger(S.badger.state),
      list,
      navCount: Object.keys(S.badger.nav).length
    },
    bench: {
      ...S.bench,
      running: benchRunning,
      progress: benchProgress
    },
    stats: {
      blockedToday,
      totalBlocked: S.stats.total || 0,
      tab: tab
        ? {
            fp: tab.fp,
            requests: tab.requests,
            thirdParty: tab.thirdParty,
            blocked: tabMatched != null ? tabMatched : tab.blocked,
            hosts: [...tab.hosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
          }
        : null
    }
  };
}

async function updateSettings(patch) {
  const before = structuredClone(S.settings);
  const merged = mergeSettings({
    ...S.settings,
    ...(patch || {}),
    proxy: { ...S.settings.proxy, ...(patch?.proxy || {}) },
    clash: { ...S.settings.clash, ...(patch?.clash || {}) },
    bench: { ...S.settings.bench, ...(patch?.bench || {}) }
  });
  S.settings = sanitizeSettings(merged);

  const rulesAffecting =
    before.enabled !== S.settings.enabled ||
    before.badgerEnabled !== S.settings.badgerEnabled ||
    before.badgerAutoblock !== S.settings.badgerAutoblock ||
    before.badgerThreshold !== S.settings.badgerThreshold ||
    before.badgerWindowDays !== S.settings.badgerWindowDays ||
    before.badgerExpireDays !== S.settings.badgerExpireDays;
  const proxyChanged = JSON.stringify(before.proxy) !== JSON.stringify(S.settings.proxy);
  const benchScheduleChanged =
    before.bench.enabled !== S.settings.bench.enabled ||
    before.bench.intervalHours !== S.settings.bench.intervalHours;

  if (rulesAffecting) {
    await compileAndApply({ forceRebuild: true, saveNow: true });
  }
  if (proxyChanged) {
    await applyProxySetting();
  }
  if (benchScheduleChanged) {
    await syncAlarms({ forceBench: true });
  }
  await saveKey("settings");
  broadcast("state");
  return { ok: true, state: await buildSnapshot() };
}

async function saveRules(rulesPatch) {
  for (const key of ["ads", "trackers", "custom", "allow"]) {
    if (rulesPatch && typeof rulesPatch[key] === "string") S.rules[key] = rulesPatch[key];
  }
  await saveKey("rules");
  await compileAndApply({ forceRebuild: true, saveNow: true });
  await saveKey("badger");
  return { ok: true, state: await buildSnapshot() };
}

async function resetRules() {
  S.rules = { ...DEFAULT_RULES };
  await saveKey("rules");
  await compileAndApply({ forceRebuild: true, saveNow: true });
  await saveKey("badger");
  return { ok: true, state: await buildSnapshot() };
}

async function badgerAction(action, rawDomain) {
  const domain = normalizeDomainInput(rawDomain);
  if (!domain) throw new Error("域名无效");
  let message = "";

  if (action === "block") {
    S.badger.manual[domain] = "block";
    message = `已手动拦截 ${domain}`;
    if (normalizeList(S.rules.allow).includes(domain)) {
      message += "（该域名在白名单中，白名单优先）";
    }
  } else if (action === "trust") {
    S.badger.manual[domain] = "site";
    message = `已信任 ${domain}，永不自动拦截`;
  } else if (action === "allow") {
    const allowList = normalizeList(S.rules.allow);
    if (!allowList.includes(domain)) {
      const base = !S.rules.allow || S.rules.allow.endsWith("\n") ? S.rules.allow : S.rules.allow + "\n";
      S.rules.allow = base + domain + "\n";
    }
    delete S.badger.manual[domain];
    removeObservationsFor(S.badger, domain);
    await saveKey("rules");
    message = `已加入白名单 ${domain}`;
  } else if (action === "forget") {
    delete S.badger.manual[domain];
    removeObservationsFor(S.badger, domain);
    delete S.badger.state[domain];
    message = `已清除 ${domain} 的学习记录`;
  } else {
    throw new Error("未知操作");
  }

  await compileAndApply({ forceRebuild: true, saveNow: true });
  await saveKey("badger");
  return { ok: true, message, state: await buildSnapshot() };
}

async function resetBadger() {
  S.badger = createBadger();
  await compileAndApply({ forceRebuild: true, saveNow: true });
  await saveKey("badger");
  return { ok: true, message: "隐私獾学习数据已清空", state: await buildSnapshot() };
}

async function handleMessage(msg) {
  try {
    switch (msg?.type) {
      case "getState": {
        return { ok: true, state: await buildSnapshot({ tabId: msg.tabId }) };
      }
      case "updateSettings": {
        return await updateSettings(msg.patch || {});
      }
      case "saveRules": {
        return await saveRules(msg.rules || {});
      }
      case "resetRules": {
        return await resetRules();
      }
      case "badgerAction": {
        return await badgerAction(msg.action, msg.domain);
      }
      case "resetBadger": {
        return await resetBadger();
      }
      case "recompile": {
        await compileAndApply({ forceRebuild: true, saveNow: true });
        return { ok: true, state: await buildSnapshot() };
      }
      case "clashTest": {
        return await clashTest();
      }
      case "clashNodes": {
        return await clashNodes();
      }
      case "selectNode": {
        return await selectClashNode(msg.name);
      }
      case "runBench": {
        return await runBench({ trigger: msg.trigger || "manual" });
      }
      case "ng:event": {
        return { ok: true };
      }
      default:
        return { ok: false, error: "未知消息类型：" + String(msg?.type) };
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// ---------- 初始化 ----------

function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const got = await chrome.storage.local.get(STORAGE_KEYS);
      S.settings = sanitizeSettings(got.settings || {});
      S.rules = { ...DEFAULT_RULES, ...(got.rules || {}) };
      S.badger = sanitizeBadger(got.badger);
      S.bench = sanitizeBench(got.bench);
      S.rulesMeta = got.rulesMeta || {};
      S.stats = sanitizeStats(got.stats);
      if (S.stats.day !== dateKey()) {
        S.stats.day = dateKey();
        S.stats.blocked = 0;
      }

      const now = Math.floor(Date.now() / 1000);
      pruneObservations(S.badger, { now, windowDays: S.settings.badgerWindowDays });
      pruneNav(S.badger, { maxEntries: 20000 });

      await rebuildRules();
      await applyProxySetting({ silent: true });
      await syncAlarms();

      await Promise.all([
        saveKey("settings"),
        saveKey("rules"),
        saveKey("badger"),
        saveKey("stats")
      ]);
    } catch (err) {
      console.error("[netguard] 初始化失败", err);
    } finally {
      initialized = true;
    }
  })();
  return initPromise;
}

// ---------- 事件注册（顶层同步注册，满足 MV3 service worker 要求） ----------

chrome.webRequest.onBeforeRequest.addListener(onBeforeRequest, { urls: ["<all_urls>"] });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  init().then(() => handleMessage(msg)).then(sendResponse).catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TICK_ALARM) {
    init().then(periodicTick).catch((err) => console.error("[netguard] tick 失败", err));
  } else if (alarm.name === BENCH_ALARM) {
    init()
      .then(() => {
        if (S.settings.bench.enabled) return runBench({ trigger: "auto" });
        return null;
      })
      .catch((err) => console.warn("[netguard] 自动测速失败", err));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabFirstParty.delete(tabId);
  tabStats.delete(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  init().then(() => {
    broadcast("state");
  });
});

chrome.runtime.onStartup.addListener(() => {
  init();
});

init();
