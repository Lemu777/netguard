// 离线测试：纯逻辑与原 awk 对拍 + 模拟 Chrome API 跑后台端到端流程
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const REPO = process.env.NETGUARD_REPO || "/workspace/netguard-src";
const AWK_DIR = path.join(REPO, "files/usr/lib/netguard");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err?.stack || err}`);
    failed++;
  }
}

const lib = (name) => import(pathToFileURL(path.join(ROOT, "lib", name)).href);
const { normalizeList, normalizeDomainInput } = await lib("normalize.js");
const { etldPlus1: eTLDPlus1, hostFromUrl, domainFromUrl } = await lib("domains.js");
const { scoreProbes } = await lib("score.js");
const { buildDnrRules, RESOURCE_TYPES } = await lib("dnr.js");
const {
  createBadger, recordObservation, compileBadger, stateBlockDomains, addNav, summarizeBadger
} = await lib("badger.js");

// ---------- 1. 规则归一化：与 normalize.awk 对拍 ----------

await test("normalize.awk 对拍：真实规则文件 + 边界语料", async () => {
  const lines = [
    "0.0.0.0 ads.example.com",
    "127.0.0.1\ttrack.example.net # comment",
    "::1 localhost",
    "||ads.example.org^$third-party",
    "||Tracker.Example.COM^",
    "*.wild.example.com",
    ".dot.example.com.",
    "# comment", "! comment", "; comment", "[Adblock Plus 2.0]",
    "plain.example.com",
    "http://foo.example.com/path",
    "invalid",
    "foo_bar.example.com",
    "  spaced.example.com  ",
    "UPPER.EXAMPLE.COM",
    "sub.domain.example.com?x=1#y",
    "doubleclick.net",
    "0.0.0.0",
    "||foo.bar^|",
    "a..b.com",
    "a.b.com.",
    "-leading.example.com",
    ""
  ];
  for (const f of ["data/block.list", "data/trackers.list"]) {
    const p = path.join(REPO, f);
    if (fs.existsSync(p)) lines.push(...fs.readFileSync(p, "utf8").split("\n"));
  }
  const input = lines.join("\n") + "\n";
  const awk = spawnSync("awk", ["-f", path.join(AWK_DIR, "normalize.awk")], { input, encoding: "utf8" });
  assert.equal(awk.status, 0, awk.stderr);
  const awkOut = awk.stdout.split("\n").filter(Boolean);
  const jsOut = normalizeList(input);
  assert.deepEqual(jsOut, [...awkOut].sort());
  assert.equal(normalizeDomainInput("https://Ad.Example.com/path"), "ad.example.com");
  assert.equal(normalizeDomainInput("||x.example.com^"), "x.example.com");
  assert.equal(normalizeDomainInput("bad domain"), null);
});

// ---------- 2. 评分公式：与 score.awk 对拍 ----------

await test("score.awk 对拍：随机探测序列与不同 kbps", async () => {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const cases = [[], [-1, 0, -5], [100], [180, 200, 190], [50, -1, 80, -1, 60]];
  for (let i = 0; i < 25; i++) {
    const n = 1 + Math.floor(rand() * 8);
    const probes = [];
    for (let j = 0; j < n; j++) {
      probes.push(rand() < 0.25 ? -1 : Math.round(20 + rand() * 500));
    }
    cases.push(probes);
  }
  for (const kbps of [0, 150, 5000, 25000]) {
    for (const probes of cases) {
      const input = probes.join("\n") + (probes.length ? "\n" : "");
      const awk = spawnSync("awk", ["-v", `kbps=${kbps}`, "-f", path.join(AWK_DIR, "score.awk")],
        { input, encoding: "utf8" });
      assert.equal(awk.status, 0, awk.stderr);
      const [lossS, medS, jitS, finalS] = awk.stdout.trim().split("\t");
      const js = scoreProbes(probes, kbps);
      assert.ok(Math.abs(js.loss - Number(lossS)) < 1e-4, `loss ${probes} kbps=${kbps}`);
      assert.equal(Math.trunc(js.median), Number(medS), `median ${probes}`);
      assert.equal(Math.trunc(js.jitter), Number(jitS), `jitter ${probes}`);
      assert.ok(Math.abs(js.score - Number(finalS)) <= 0.011, `final ${js.score} vs ${finalS} for ${probes} kbps=${kbps}`);
    }
  }
});

// ---------- 3. eTLD+1 与 DNR 规则构建 ----------

await test("eTLD+1 / URL 解析", () => {
  assert.equal(eTLDPlus1("news.example.com"), "example.com");
  assert.equal(eTLDPlus1("shop.bbc.co.uk"), "bbc.co.uk");
  assert.equal(eTLDPlus1("a.b.com.cn"), "b.com.cn");
  assert.equal(eTLDPlus1("localhost"), null);
  assert.equal(eTLDPlus1("192.168.1.1"), null);
  assert.equal(hostFromUrl("https://User:Pass@Sub.Example.com:8443/a?b=1"), "sub.example.com");
  assert.equal(hostFromUrl("chrome://settings"), null);
  assert.equal(domainFromUrl("https://tracker.evil.net/x.js"), "evil.net");
  assert.equal(domainFromUrl("not a url"), null);
});

await test("DNR 规则：分块、白名单优先、关闭时清空", () => {
  const block = Array.from({ length: 450 }, (_, i) => `b${String(i).padStart(3, "0")}.example.com`);
  const allow = ["allowed.example.com", "b000.example.com"];
  const built = buildDnrRules({ block, allow, enabled: true });
  const blockRules = built.rules.filter((r) => r.action.type === "block");
  const allowRules = built.rules.filter((r) => r.action.type === "allow");
  assert.equal(blockRules.length, 3);
  assert.equal(blockRules.reduce((n, r) => n + r.condition.requestDomains.length, 0), 449);
  assert.equal(allowRules.length, 1);
  assert.deepEqual(allowRules[0].condition.requestDomains, ["allowed.example.com", "b000.example.com"]);
  assert.ok(allowRules[0].priority > blockRules[0].priority);
  const blockDomains = new Set(blockRules.flatMap((r) => r.condition.requestDomains));
  assert.ok(!blockDomains.has("allowed.example.com"));
  assert.ok(!blockDomains.has("b000.example.com"));
  for (const r of built.rules) {
    assert.ok(r.id > 0);
    assert.deepEqual(r.condition.resourceTypes, RESOURCE_TYPES);
    assert.ok(r.condition.requestDomains.length <= 200);
  }
  assert.equal(new Set(built.rules.map((r) => r.id)).size, built.rules.length);
  assert.equal(buildDnrRules({ block, allow, enabled: false }).rules.length, 0);
  assert.equal(buildDnrRules({ block, allow: ["evil.example.com"], enabled: true }).truncated, false);
  const many = Array.from({ length: 20050 }, (_, i) => `x${i}.example.com`);
  assert.equal(buildDnrRules({ block: many, enabled: true }).truncated, true);
});

// ---------- 4. 隐私獾纯逻辑 ----------

await test("隐私獾：阈值、第一方保护、手动操作、白名单、过期", () => {
  const now = 10_000;
  const b = createBadger();
  // 同一站点重复出现只算 1 个第一方
  for (let i = 0; i < 5; i++) recordObservation(b, { fp: "news.example.com", tp: "evil.net", now: now + i * 1000 });
  assert.equal(compileBadger(b, { now, threshold: 3, windowDays: 7, expireDays: 30 })["evil.net"].status, "obs");
  // 3 个不同第一方达到阈值
  recordObservation(b, { fp: "shop.other.org", tp: "evil.net", now: now + 10 });
  recordObservation(b, { fp: "blog.third.net", tp: "evil.net", now: now + 20 });
  recordObservation(b, { fp: "news.example.com", tp: "rare.net", now: now });
  recordObservation(b, { fp: "shop.other.org", tp: "rare.net", now: now });
  recordObservation(b, { fp: "news.example.com", tp: "trusted.example.com", now });
  recordObservation(b, { fp: "shop.other.org", tp: "trusted.example.com", now });
  recordObservation(b, { fp: "blog.third.net", tp: "trusted.example.com", now });
  addNav(b, "trusted.example.com", now);

  let state = compileBadger(b, { now, threshold: 3, windowDays: 7, expireDays: 30 });
  assert.equal(state["evil.net"].status, "block");
  assert.equal(state["evil.net"].fpCount, 3);
  assert.equal(state["rare.net"].status, "track");
  assert.equal(state["trusted.example.com"].status, "site");
  assert.deepEqual([...stateBlockDomains(state)], ["evil.net"]);

  // 白名单优先，被允许后不再出现在状态里
  const allowSet = new Set(["evil.net"]);
  state = compileBadger(b, { now, threshold: 3, windowDays: 7, expireDays: 30, allowSet });
  assert.equal(state["evil.net"], undefined);
  assert.ok(![...stateBlockDomains(state)].includes("evil.net"));

  // 手动拦截 / 信任
  b.manual["manual-block.net"] = "block";
  b.manual["manual-trust.net"] = "site";
  recordObservation(b, { fp: "news.example.com", tp: "manual-trust.net", now });
  recordObservation(b, { fp: "shop.other.org", tp: "manual-trust.net", now });
  recordObservation(b, { fp: "blog.third.net", tp: "manual-trust.net", now });
  state = compileBadger(b, { now, threshold: 3, windowDays: 7, expireDays: 30 });
  assert.equal(state["manual-block.net"].status, "block");
  assert.equal(state["manual-trust.net"].status, "site");

  // 窗口外观测不计入；过期自动清除
  const later = now + 31 * 86400;
  const expired = compileBadger(b, { now: later, threshold: 3, windowDays: 7, expireDays: 30 });
  assert.equal(expired["evil.net"], undefined);
  assert.equal(expired["manual-block.net"].status, "block");
  const sum = summarizeBadger(state);
  assert.ok(sum.block >= 2 && sum.track >= 1 && sum.site >= 1);
});

// ---------- 5. 静态审计：页面脚本引用的 DOM id 都存在 ----------

await test("DOM id / 资源引用一致性（options、popup、manifest）", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  for (const icon of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(ROOT, icon)), `missing ${icon}`);
  }
  for (const file of [manifest.background.service_worker, manifest.action.default_popup, manifest.options_ui.page]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `missing ${file}`);
  }
  const checks = [
    { html: "options.html", js: "options.js" },
    { html: "popup.html", js: "popup.js" }
  ];
  for (const { html, js } of checks) {
    const htmlText = fs.readFileSync(path.join(ROOT, html), "utf8");
    const jsText = fs.readFileSync(path.join(ROOT, js), "utf8");
    const ids = [...jsText.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
    const missing = [...new Set(ids)].filter((id) => !htmlText.includes(`id="${id}"`));
    assert.deepEqual(missing, [], `${js} 引用了不存在的 id: ${missing.join(", ")}`);
    // 模块脚本引用存在
    const scripts = [...htmlText.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    for (const src of scripts) {
      assert.ok(fs.existsSync(path.join(ROOT, src)), `${html} 缺少脚本 ${src}`);
    }
  }
  const optionsHtml = fs.readFileSync(path.join(ROOT, "options.html"), "utf8");
  for (const key of ["ads", "trackers", "custom", "allow"]) {
    assert.ok(optionsHtml.includes(`id="cnt-${key}"`), `missing cnt-${key}`);
  }
  for (const view of ["overview", "rules", "badger", "proxy", "about"]) {
    assert.ok(optionsHtml.includes(`id="view-${view}"`), `missing view-${view}`);
  }
});

// ---------- 6. 模拟 Chrome API 跑后台端到端 ----------

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

const storageData = new Map();
const dnrState = { rules: [], updates: 0, maxSeen: 0 };
let proxyValue = { mode: "system" };
const proxyCalls = [];
const alarms = new Map();
const runtimeEvents = [];
const selectCalls = [];
const clash = {
  PROXY: { name: "PROXY", type: "Selector", now: "HK-01", all: ["AUTO", "DIRECT", "HK-01", "SG-01", "US-01", "REJECT"] },
  AUTO: { name: "AUTO", type: "URLTest", now: "HK-01", all: ["HK-01", "SG-01", "US-01"] },
  "HK-01": { name: "HK-01", type: "Shadowsocks" },
  "SG-01": { name: "SG-01", type: "Shadowsocks" },
  "US-01": { name: "US-01", type: "Vmess" },
  DIRECT: { name: "DIRECT", type: "Direct" },
  REJECT: { name: "REJECT", type: "Reject" }
};
let authSeen = null;

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
    async text() { return JSON.stringify(body); }
  };
}

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes("speed.test")) {
    await sleep(60);
    return { ok: true, status: 200, async arrayBuffer() { return new ArrayBuffer(204800); } };
  }
  const auth = options.headers?.Authorization || options.headers?.authorization || null;
  if (auth) authSeen = auth;
  if (u.endsWith("/version")) return jsonResponse(200, { version: "v1.19.0" });
  if (u.endsWith("/proxies")) return jsonResponse(200, { proxies: clash });
  const delayMatch = u.match(/\/proxies\/([^/?]+)\/delay/);
  if (delayMatch) {
    const name = decodeURIComponent(delayMatch[1]);
    if (name === "US-01") return jsonResponse(503, { message: "timeout" });
    if (name === "HK-01") return jsonResponse(200, { delay: 180 });
    if (name === "SG-01") return jsonResponse(200, { delay: 60 });
    return jsonResponse(200, { delay: 120 });
  }
  if (u.endsWith("/proxies/PROXY") && options.method === "PUT") {
    const body = JSON.parse(options.body);
    clash.PROXY.now = body.name;
    selectCalls.push(body.name);
    return { ok: true, status: 204, async json() { return {}; }, async text() { return ""; } };
  }
  return jsonResponse(404, { message: "not found " + u });
};

let webRequestListener = null;
let messageListener = null;
let alarmListener = null;
const tabUrls = new Map();

globalThis.chrome = {
  runtime: {
    lastError: null,
    getManifest: () => ({ version: "1.0.0" }),
    sendMessage: (msg) => { runtimeEvents.push(msg); return Promise.resolve(); },
    getPlatformInfo: (cb) => cb && cb({}),
    onMessage: { addListener: (fn) => { messageListener = fn; } },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} }
  },
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return Object.fromEntries([...storageData].map(([k, v]) => [k, clone(v)]));
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (storageData.has(k)) out[k] = clone(storageData.get(k));
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) storageData.set(k, clone(v));
      }
    }
  },
  declarativeNetRequest: {
    getDynamicRules: async () => clone(dnrState.rules),
    updateDynamicRules: async ({ removeRuleIds = [], addRules = [] }) => {
      const removing = new Set(removeRuleIds);
      const remain = dnrState.rules.filter((r) => !removing.has(r.id));
      const all = [...remain, ...addRules];
      assert.equal(new Set(all.map((r) => r.id)).size, all.length, "DNR 规则 id 必须唯一");
      assert.ok(all.length <= 30000, "DNR 规则数量超限");
      for (const r of addRules) {
        assert.ok(Number.isInteger(r.id) && r.id > 0);
        assert.ok(["block", "allow"].includes(r.action.type));
        const domains = r.condition.requestDomains;
        assert.ok(Array.isArray(domains) && domains.length > 0 && domains.length <= 200, "requestDomains 分块异常");
        for (const d of domains) {
          assert.ok(typeof d === "string" && d.includes(".") && !/\s/.test(d) && /^[a-z0-9._-]+$/.test(d), `非法域名 ${d}`);
        }
        assert.ok(r.condition.resourceTypes.includes("main_frame"));
      }
      dnrState.rules = all;
      dnrState.updates++;
      dnrState.maxSeen = Math.max(dnrState.maxSeen, all.length);
    },
    getMatchedRules: null
  },
  webRequest: {
    onBeforeRequest: { addListener: (fn) => { webRequestListener = fn; } }
  },
  proxy: {
    settings: {
      get: (_opts, cb) => cb({ value: clone(proxyValue), levelOfControl: "controlled_by_this_extension" }),
      set: ({ value }, cb) => {
        proxyValue = clone(value);
        proxyCalls.push(clone(value));
        cb();
      }
    }
  },
  alarms: {
    get: (name, cb) => cb(alarms.get(name) || null),
    create: (name, info) => { alarms.set(name, { name, ...info }); },
    clear: (name, cb) => { alarms.delete(name); cb && cb(); },
    onAlarm: { addListener: (fn) => { alarmListener = fn; } }
  },
  tabs: {
    get: async (id) => {
      if (!tabUrls.has(id)) throw new Error("no tab");
      return { id, url: tabUrls.get(id) };
    },
    onRemoved: { addListener: () => {} }
  }
};

await import(pathToFileURL(path.join(ROOT, "background.js")).href);

async function send(msg) {
  return await new Promise((resolve) => {
    const ret = messageListener(msg, {}, resolve);
    assert.equal(ret, true, "消息监听器必须返回 true 以保持异步响应");
  });
}

async function fireRequest(details) {
  webRequestListener({ tabId: 1, type: "script", ...details });
  await sleep(30);
}

await test("后台初始化：加载默认规则并写入 DNR、代理跟随系统", async () => {
  const res = await send({ type: "getState", tabId: 1 });
  assert.equal(res.ok, true, res.error);
  const s = res.state;
  assert.equal(s.settings.enabled, true);
  assert.equal(s.proxyInfo.status.mode, "system");
  assert.ok(s.rulesMeta.effectiveCount > 20, `有效域名过少 ${s.rulesMeta.effectiveCount}`);
  assert.ok(dnrState.rules.some((r) => r.action.type === "block"));
  assert.ok(alarms.has("ng-tick"));
  assert.ok(!alarms.has("ng-bench"), "默认不应启用自动测速");
  const allowPri = dnrState.rules.filter((r) => r.action.type === "allow").map((r) => r.priority);
  const blockPri = dnrState.rules.filter((r) => r.action.type === "block").map((r) => r.priority);
  if (allowPri.length) assert.ok(Math.min(...allowPri) > Math.max(...blockPri));
});

await test("请求观测与隐私獾：三站点访问后自动拦截 tracker.evil.net", async () => {
  const sites = [
    ["news.example.com", 10],
    ["shop.other.org", 11],
    ["blog.third.net", 12]
  ];
  for (const [site, tabId] of sites) {
    tabUrls.set(tabId, `https://${site}/`);
    await fireRequest({ tabId, type: "main_frame", url: `https://${site}/` });
    await fireRequest({ tabId, type: "image", url: "https://tracker.evil.net/pixel.gif", initiator: site });
    await fireRequest({ tabId, type: "script", url: "https://cdn.evil-cdn.net/x.js", initiator: site });
  }
  // 等待防抖编译与写盘
  await sleep(2200);
  let res = await send({ type: "getState", tabId: 10 });
  let s = res.state;
  const evil = s.badger.list.find((x) => x.domain === "evil.net");
  assert.ok(evil, "evil.net 应出现在学习列表");
  assert.equal(evil.status, "block");
  assert.equal(evil.fpCount, 3);
  const cdn = s.badger.list.find((x) => x.domain === "evil-cdn.net");
  assert.equal(cdn.status, "block");

  const blockDoms = new Set(dnrState.rules
    .filter((r) => r.action.type === "block")
    .flatMap((r) => r.condition.requestDomains));
  assert.ok(blockDoms.has("evil.net"));
  assert.ok(blockDoms.has("evil-cdn.net"));

  // 再次发起请求：命中拦截并计数到本页统计
  await fireRequest({ tabId: 10, type: "image", url: "https://tracker.evil.net/pixel2.gif", initiator: "news.example.com" });
  res = await send({ type: "getState", tabId: 10 });
  s = res.state;
  assert.ok(s.stats.tab, "应返回标签页统计");
  assert.equal(s.stats.tab.fp, "example.com");
  assert.ok(s.stats.tab.thirdParty >= 3);
  assert.ok(s.stats.tab.blocked >= 1, `blocked=${s.stats.tab.blocked}`);
  assert.ok(s.stats.tab.hosts.some(([h]) => h === "evil.net"));
  assert.ok(s.stats.totalBlocked >= 1);
});

await test("白名单优先与手动拦截/信任/忽略", async () => {
  let res = await send({ type: "saveRules", rules: { custom: "0.0.0.0 manual.example.com\n||adblock.example.net^\n" } });
  assert.equal(res.ok, true, res.error);
  let blockDoms = new Set(dnrState.rules.filter((r) => r.action.type === "block").flatMap((r) => r.condition.requestDomains));
  assert.ok(blockDoms.has("manual.example.com"));
  assert.ok(blockDoms.has("adblock.example.net"));

  res = await send({ type: "badgerAction", action: "block", domain: "manual-block.example.org" });
  assert.equal(res.ok, true, res.error);
  res = await send({ type: "badgerAction", action: "trust", domain: "trusted.example.org" });
  res = await send({ type: "badgerAction", action: "forget", domain: "evil-cdn.net" });
  res = await send({ type: "badgerAction", action: "allow", domain: "evil.net" });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.state.rules.allow.includes("evil.net"));
  const allowDoms = new Set(dnrState.rules.filter((r) => r.action.type === "allow").flatMap((r) => r.condition.requestDomains));
  blockDoms = new Set(dnrState.rules.filter((r) => r.action.type === "block").flatMap((r) => r.condition.requestDomains));
  assert.ok(allowDoms.has("evil.net"));
  assert.ok(!blockDoms.has("evil.net"));
  assert.ok(!res.state.badger.list.some((x) => x.domain === "evil.net"));
  assert.ok(!res.state.badger.list.some((x) => x.domain === "evil-cdn.net"));
  assert.equal(res.state.badger.list.find((x) => x.domain === "manual-block.example.org").status, "block");
  assert.equal(res.state.badger.list.find((x) => x.domain === "trusted.example.org").status, "site");

  res = await send({ type: "badgerAction", action: "block", domain: "evil.net" });
  assert.ok(res.message.includes("白名单优先"));
  assert.ok(!new Set(dnrState.rules.filter((r) => r.action.type === "block").flatMap((r) => r.condition.requestDomains)).has("evil.net"));

  // 无效域名被拒绝
  res = await send({ type: "badgerAction", action: "block", domain: "not a domain" });
  assert.equal(res.ok, false);
  // 重新编译接口
  res = await send({ type: "recompile" });
  assert.equal(res.ok, true, res.error);
});

await test("Chrome 代理设置与非法值处理", async () => {
  let res = await send({ type: "updateSettings", patch: { proxy: { mode: "fixed", scheme: "socks5", host: "127.0.0.1", port: 7891 } } });
  assert.equal(res.ok, true, res.error);
  const last = proxyCalls[proxyCalls.length - 1];
  assert.equal(last.mode, "fixed_servers");
  assert.deepEqual(last.rules.singleProxy, { scheme: "socks5", host: "127.0.0.1", port: 7891 });
  assert.ok(last.rules.bypassList.includes("127.0.0.1"));
  assert.equal(res.state.proxyInfo.status.mode, "fixed_servers");
  assert.equal(res.state.proxyInfo.status.error, null);

  res = await send({ type: "updateSettings", patch: { proxy: { mode: "pac", pacUrl: "" } } });
  assert.equal(res.ok, true);
  assert.ok(res.state.proxyInfo.status.error.includes("PAC"));
  res = await send({ type: "updateSettings", patch: { proxy: { mode: "direct" } } });
  assert.equal(res.state.proxyInfo.status.error, null);
  assert.equal(proxyCalls[proxyCalls.length - 1].mode, "direct");
  // 恢复 fixed 供后续速度测试判断使用
  await send({ type: "updateSettings", patch: { proxy: { mode: "fixed", scheme: "socks5", host: "127.0.0.1", port: 7891 } } });
});

await test("Clash：连接测试、节点列表、手动切换", async () => {
  let res = await send({ type: "updateSettings", patch: { clash: { api: "127.0.0.1:9090", secret: "s3cret", group: "PROXY" } } });
  assert.equal(res.state.settings.clash.api, "http://127.0.0.1:9090");
  res = await send({ type: "clashTest" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.version, "v1.19.0");
  assert.equal(res.group.now, "HK-01");
  assert.equal(res.group.nodes, 3);
  assert.equal(authSeen, "Bearer s3cret");

  res = await send({ type: "clashNodes" });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.nodes.map((n) => n.name), ["HK-01", "SG-01", "US-01"]);
  assert.equal(res.rawNow, "HK-01");

  res = await send({ type: "selectNode", name: "SG-01" });
  assert.equal(res.ok, true, res.error);
  assert.equal(clash.PROXY.now, "SG-01");
  // 还原以便测速验证自动切换
  res = await send({ type: "selectNode", name: "HK-01" });
  assert.equal(clash.PROXY.now, "HK-01");
});

await test("测速选优：评分排序、自动切换、历史记录、速度测试", async () => {
  let res = await send({
    type: "updateSettings",
    patch: {
      bench: {
        enabled: false,
        autoSwitch: true,
        speed: true,
        rounds: 3,
        concurrency: 2,
        top: 2,
        minScore: 40,
        tolerance: 5,
        speedUrl: "https://speed.test/download"
      }
    }
  });
  assert.equal(res.ok, true, res.error);
  selectCalls.length = 0;
  res = await send({ type: "runBench", trigger: "test" });
  assert.equal(res.ok, true, res.error);
  const run = res.benchRun;
  assert.equal(run.best, "SG-01");
  assert.equal(run.switched, true);
  assert.equal(run.speedSkipped, null);
  assert.equal(clash.PROXY.now, "SG-01");
  // 速度阶段会临时切到 HK/SG 再还原，最后切换 SG，因此包含 select 调用
  assert.ok(selectCalls.includes("SG-01"));
  const bench = res.state.bench;
  assert.equal(bench.results[0].name, "SG-01");
  assert.equal(bench.results[1].name, "HK-01");
  assert.equal(bench.results[2].name, "US-01");
  assert.equal(bench.results[2].loss, 1);
  assert.ok(bench.results[0].kbps > 1000, `速度测试应记录下载速率 KB/s，实际 ${bench.results[0].kbps}`);
  assert.ok(bench.results[0].score > bench.results[1].score);
  assert.equal(bench.history.at(-1).switched, true);
  assert.equal(bench.history.at(-1).trigger, "test");
  assert.ok(storageData.get("bench")?.results?.length === 3, "测速结果应落盘");

  // 再次测速（关闭速度测试）：已是最优，不应重复切换
  await send({ type: "updateSettings", patch: { bench: { speed: false } } });
  selectCalls.length = 0;
  res = await send({ type: "runBench", trigger: "test" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.benchRun.switched, false);
  assert.ok(res.benchRun.reason.includes("已是最优"));
  assert.equal(selectCalls.length, 0);

  // 开启速度测试但代理非 fixed：跳过并记录原因
  await send({ type: "updateSettings", patch: { proxy: { mode: "system" }, bench: { speed: true } } });
  res = await send({ type: "runBench", trigger: "test" });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.benchRun.speedSkipped && res.benchRun.speedSkipped.includes("跳过"));
});

await test("总开关与自动测速计划任务", async () => {
  let res = await send({ type: "updateSettings", patch: { enabled: false } });
  assert.equal(res.ok, true, res.error);
  assert.equal(dnrState.rules.length, 0, "暂停后应清空 DNR 规则");
  res = await send({ type: "getState" });
  assert.equal(res.state.settings.enabled, false);

  res = await send({ type: "updateSettings", patch: { enabled: true } });
  assert.ok(dnrState.rules.length > 0, "恢复后应重新写入规则");

  res = await send({
    type: "updateSettings",
    patch: { bench: { enabled: true, intervalHours: 2, speed: false } }
  });
  const alarm = alarms.get("ng-bench");
  assert.ok(alarm, "启用自动测速后应创建 alarm");
  assert.equal(alarm.periodInMinutes, 120);
  res = await send({ type: "updateSettings", patch: { bench: { enabled: false } } });
  assert.ok(!alarms.has("ng-bench"));

  // 模拟 tick：待处理的观测应被刷盘
  await sleep(50);
  assert.ok(alarmListener, "应注册 onAlarm");
  alarmListener({ name: "ng-tick" });
  await sleep(100);
  assert.ok(storageData.has("badger"), "badger 状态应持久化");
  assert.ok(storageData.has("settings"), "settings 应持久化");
  assert.ok(storageData.has("rules"), "rules 应持久化");

  // 重置规则
  res = await send({ type: "resetRules" });
  assert.equal(res.ok, true, res.error);
  res = await send({ type: "resetBadger" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state.badger.list.length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
