import { normalizeList } from "./lib/normalize.js";
import { DEFAULT_RULES } from "./lib/defaults.js";

const $ = (id) => document.getElementById(id);

const VIEW_META = {
  overview: ["概览", "浏览器内的网络防护控制台"],
  rules: ["规则管理", "归一化、合并并写入 declarativeNetRequest"],
  badger: ["隐私獾", "学习第三方域名，达阈值自动拦截"],
  proxy: ["代理与选优", "Chrome 代理、Clash API 与节点评分"],
  about: ["边界与说明", "从 OpenWrt 到浏览器的能力映射"]
};

const RULE_META = {
  ads: { title: "广告域名", desc: "静态广告拦截列表，支持裸域名 / hosts / ||domain^" },
  trackers: { title: "第三方追踪", desc: "隐私獾的初始已知追踪域名列表" },
  custom: { title: "自定义拦截", desc: "本地维护的自定义域名，与静态列表同等优先级" },
  allow: { title: "白名单", desc: "这里的域名永不被拦截，优先级高于所有黑名单与自动学习结果" }
};

const RULE_KEYS = ["ads", "trackers", "custom", "allow"];
const PROXY_LABELS = { system: "跟随系统", direct: "直连", fixed: "本地代理", pac: "PAC" };

let state = null;
let draftsInitialized = false;
let activeRule = "ads";
let drafts = { ads: "", trackers: "", custom: "", allow: "" };
let ruleDirty = false;
let ruleSaving = false;

let proxyDraft = null;
let proxyModeDraft = null;
let clashDraft = null;
let clashNodesData = null;
let clashTestState = null;

let benchRunning = false;
let benchProgress = null;
let refreshTimer = null;
let toastTimer = null;

function send(message) {
  return chrome.runtime.sendMessage(message).then((res) => {
    if (!res) throw new Error("后台无响应");
    if (res.ok === false) throw new Error(res.error || "操作失败");
    return res;
  });
}

function toast(text, isError = false) {
  const el = $("toast");
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function numOr(value, fallback) {
  if (String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function truncate(text, max) {
  const s = String(text);
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function formatDate(ms, withTime = true) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${date} ${p(d.getHours())}:${p(d.getMinutes())}` : date;
}

function formatRelative(sec) {
  if (!sec) return "—";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - sec);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return formatDate(sec * 1000, false);
}

function setValue(el, value, force) {
  if (!el) return;
  if (!force && document.activeElement === el) return;
  el.value = value ?? "";
}

function setChecked(el, checked, force) {
  if (!el) return;
  if (!force && document.activeElement === el) return;
  el.checked = !!checked;
}

function proxySummary(proxy) {
  if (!proxy) return "—";
  if (proxy.mode === "fixed") return `本地代理 · ${proxy.scheme}://${proxy.host}:${proxy.port}`;
  if (proxy.mode === "pac") return `PAC · ${proxy.pacUrl || "未填写"}`;
  return PROXY_LABELS[proxy.mode] || proxy.mode;
}

function clashStatusSummary() {
  if (clashNodesData) {
    return `已连接 · ${clashNodesData.group} · 当前 ${clashNodesData.now || "未选择"}`;
  }
  if (clashTestState?.ok) {
    return `已连接 · v${clashTestState.version} · ${clashTestState.group.now || "—"}`;
  }
  if (clashTestState && clashTestState.ok === false) return "连接失败";
  return "未测试";
}

// ---------- 状态应用 ----------

function applyState(next, force = false) {
  const prevRules = state?.rules;
  state = next;

  if (force || !proxyDraft) {
    proxyDraft = { ...state.settings.proxy };
    proxyModeDraft = state.settings.proxy.mode;
  }
  if (force || !clashDraft) {
    clashDraft = { ...state.settings.clash };
  }

  if (force || !draftsInitialized) {
    const nextDrafts = { ...state.rules };
    if (draftsInitialized && prevRules) {
      for (const key of RULE_KEYS) {
        if ((drafts[key] ?? "") !== (prevRules[key] ?? "")) nextDrafts[key] = drafts[key];
      }
    }
    drafts = nextDrafts;
    draftsInitialized = true;
    ruleDirty = RULE_KEYS.some((k) => (drafts[k] ?? "") !== (state.rules[k] ?? ""));
    syncEditorFromDrafts();
    activeRule = activeRule || "ads";
  } else if (!ruleDirty) {
    drafts = { ...state.rules };
    if (document.activeElement !== $("ruleEditor")) syncEditorFromDrafts();
  }

  renderAll({ force });
}

async function refresh({ force = false, silent = false, notify = false } = {}) {
  try {
    const res = await send({ type: "getState" });
    applyState(res.state, force);
    if (notify) toast("状态已刷新");
  } catch (err) {
    if (!silent) toast(err.message || String(err), true);
  }
}

function scheduleRefresh(delay = 1000) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refresh({ force: false, silent: true });
  }, delay);
}

// ---------- 渲染 ----------

function renderAll({ force = false } = {}) {
  if (!state) return;
  renderOverview();
  renderRules(force);
  renderBadgerSettings(force);
  renderBadgerTable();
  renderProxyPanel(force);
  renderProxyStatus();
  renderClashPanel(force);
  renderBenchSettings(force);
  renderBenchPanel();
  renderSidebar();
}

function renderSidebar() {
  const enabled = !!state.settings.enabled;
  $("sideDot").classList.toggle("off", !enabled);
  $("sideStatusText").textContent = enabled ? "防护中" : "防护已暂停";
  $("versionPill").textContent = "v" + state.version;
}

function renderOverview() {
  const s = state;
  const enabled = !!s.settings.enabled;
  $("ovToggle").checked = enabled;
  $("ovStatusText").textContent = enabled ? "防护中" : "已暂停";
  const pill = $("ovStatusPill");
  pill.textContent = enabled ? "ON" : "OFF";
  pill.classList.toggle("off", !enabled);

  $("ovRules").textContent = s.rulesMeta.effectiveCount ?? 0;
  $("ovRuleBadge").textContent = `${s.rulesMeta.ruleCount ?? 0} 条 DNR`;
  $("ovRulesFoot").textContent = `静态 ${s.rulesMeta.staticCount ?? 0} · 自动 ${s.rulesMeta.autoBlockCount ?? 0} · 白名单 ${s.rulesMeta.allowCount ?? 0}`;

  const sum = s.badger.summary;
  $("ovBadgerBlocked").textContent = sum.block || 0;
  $("ovBadgerBadge").textContent = s.settings.badgerEnabled
    ? (s.settings.badgerAutoblock ? "自动拦截" : "仅学习")
    : "未启用";
  $("ovBadgerFoot").textContent = `疑似追踪 ${sum.track || 0} · 观测 ${sum.obs || 0} · 第一方 ${sum.site || 0}`;

  $("ovToday").textContent = s.stats.blockedToday ?? 0;
  $("ovTodayBadge").textContent = enabled ? "实时" : "已暂停";
  $("ovTodayFoot").textContent = `累计记录 ${s.stats.totalBlocked ?? 0} 次`;

  $("ovProxy").textContent = proxySummary(s.proxyInfo?.config);
  $("ovClash").textContent = clashStatusSummary();
  $("ovBench").textContent = s.bench.running
    ? (s.bench.progress?.message || "测速中…")
    : (s.bench.lastRun
      ? `${formatDate(s.bench.lastRun)} · ${s.bench.results?.[0]?.name || "—"}`
      : "未运行");

  const notices = [];
  if (s.rulesMeta.error) notices.push({ text: "规则应用失败：" + s.rulesMeta.error, danger: true });
  if (s.rulesMeta.truncated) notices.push({ text: "域名数量超过 DNR 分块上限，超出部分已被截断。", danger: true });
  if (s.proxyInfo?.status?.error) notices.push({ text: "代理设置失败：" + s.proxyInfo.status.error, danger: true });
  if (s.proxyInfo?.status?.levelOfControl === "controlled_by_other_extensions") {
    notices.push({ text: "Chrome 代理正被其它扩展控制，本扩展的代理设置可能未生效。" });
  }
  if (s.proxyInfo?.status?.levelOfControl === "not_controllable") {
    notices.push({ text: "当前 Chrome 代理策略不可被扩展控制（可能由系统策略强制指定）。", danger: true });
  }
  if (s.bench.lastError) notices.push({ text: "上次测速：" + s.bench.lastError, danger: true });
  $("ovNotices").innerHTML = notices
    .map((n) => `<div class="notice ${n.danger ? "danger" : ""}">${escapeHtml(n.text)}</div>`)
    .join("");

  const ovBenchBtn = $("ovBenchBtn");
  ovBenchBtn.disabled = !!s.bench.running;
  ovBenchBtn.textContent = s.bench.running ? "测速中…" : "立即测速选优";
}

function updateRuleTabs() {
  for (const key of RULE_KEYS) {
    const count = normalizeList(drafts[key] ?? "").length;
    const badge = $("cnt-" + key);
    if (badge) badge.textContent = count;
    const tab = document.querySelector(`#ruleTabs button[data-rule="${key}"]`);
    if (tab) tab.classList.toggle("active", key === activeRule);
  }
}

function updateRuleEditorMeta() {
  const editor = $("ruleEditor");
  const count = normalizeList(editor.value).length;
  $("ruleEditorCount").textContent = `${count} 条有效`;
  $("cnt-" + activeRule).textContent = count;

  ruleDirty = RULE_KEYS.some((k) => (drafts[k] ?? "") !== (state?.rules?.[k] ?? ""));
  const status = $("ruleStatus");
  if (ruleDirty) {
    status.textContent = "有未保存的修改";
    status.classList.add("dirty");
  } else {
    status.textContent = "未修改";
    status.classList.remove("dirty");
  }
  $("ruleSaveBtn").disabled = !ruleDirty || ruleSaving;
  $("ruleDiscardBtn").disabled = !ruleDirty || ruleSaving;
}

function syncEditorFromDrafts() {
  const meta = RULE_META[activeRule];
  $("ruleEditorTitle").textContent = meta.title;
  $("ruleEditorDesc").textContent = meta.desc;
  $("ruleEditor").value = drafts[activeRule] ?? "";
  updateRuleTabs();
  updateRuleEditorMeta();
}

function renderRules(force = false) {
  const meta = state.rulesMeta || {};
  $("rulesStatic").textContent = meta.staticCount ?? 0;
  $("rulesAuto").textContent = meta.autoBlockCount ?? 0;
  $("rulesAllow").textContent = meta.allowCount ?? 0;
  $("rulesEffective").textContent = meta.effectiveCount ?? 0;
  $("rulesDnr").textContent = meta.ruleCount ?? 0;
  $("rulesUpdated").textContent = meta.updatedAt ? formatDate(meta.updatedAt) : "—";

  if (force) syncEditorFromDrafts();
  else {
    if (!ruleDirty && document.activeElement !== $("ruleEditor")) {
      syncEditorFromDrafts();
    } else {
      updateRuleTabs();
      updateRuleEditorMeta();
    }
  }
}

function renderBadgerSettings(force = false) {
  const s = state.settings;
  setChecked($("bEnabled"), s.badgerEnabled, force);
  setChecked($("bLearn"), s.badgerLearn, force);
  setChecked($("bAutoblock"), s.badgerAutoblock, force);
  setValue($("bThreshold"), s.badgerThreshold, force);
  setValue($("bWindow"), s.badgerWindowDays, force);
  setValue($("bExpire"), s.badgerExpireDays, force);
}

function renderBadgerTable() {
  const list = state.badger.list || [];
  const sum = state.badger.summary || {};
  $("badgerSummaryLine").textContent =
    `共 ${sum.total || 0} 个观测域名 · 已拦截 ${sum.block || 0} · 疑似追踪 ${sum.track || 0} · 观测中 ${sum.obs || 0} · 第一方站点 ${sum.site || 0} · 累计直接访问 ${state.badger.navCount || 0} 个域名`;

  const query = $("badgerSearch").value.trim().toLowerCase();
  const filter = $("badgerFilter").value;
  const order = { block: 0, track: 1, obs: 2, site: 3 };
  const rows = list
    .filter((item) => (filter === "all" || item.status === filter) && (!query || item.domain.includes(query)))
    .sort((a, b) =>
      (order[a.status] ?? 9) - (order[b.status] ?? 9) ||
      b.fpCount - a.fpCount ||
      b.lastSeen - a.lastSeen ||
      a.domain.localeCompare(b.domain)
    );

  const tbody = $("badgerRows");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${list.length ? "没有匹配的域名" : "暂无学习记录，正常浏览网页后会自动观测第三方域名"}</td></tr>`;
    return;
  }

  const badgeMap = {
    block: ["danger", "已拦截"],
    track: ["amber", "疑似追踪"],
    obs: ["muted", "观测中"],
    site: ["mint", "第一方站点"]
  };
  const limited = rows.slice(0, 300);
  const html = limited.map((item) => {
    const [cls, label] = badgeMap[item.status] || ["muted", item.status];
    const actions = [];
    if (item.status !== "block") {
      actions.push(`<button class="mini-btn danger" data-act="block" data-domain="${escapeHtml(item.domain)}">拦截</button>`);
    }
    if (item.status !== "site") {
      actions.push(`<button class="mini-btn good" data-act="trust" data-domain="${escapeHtml(item.domain)}">信任</button>`);
    }
    actions.push(`<button class="mini-btn" data-act="allow" data-domain="${escapeHtml(item.domain)}">允许</button>`);
    actions.push(`<button class="mini-btn" data-act="forget" data-domain="${escapeHtml(item.domain)}">忽略</button>`);
    return `<tr>
      <td class="domain">${escapeHtml(item.domain)}</td>
      <td><span class="badge ${cls}">${label}</span></td>
      <td class="num">${item.fpCount >= 99 ? "手动" : item.fpCount}</td>
      <td class="num">${item.hits || 0}</td>
      <td title="${escapeHtml(formatDate((item.lastSeen || 0) * 1000))}">${escapeHtml(formatRelative(item.lastSeen))}</td>
      <td class="right"><div class="row-actions">${actions.join("")}</div></td>
    </tr>`;
  }).join("");

  tbody.innerHTML = html + (rows.length > limited.length
    ? `<tr><td colspan="6" class="truncated-cell">仅显示前 300 条（共 ${rows.length} 条匹配）</td></tr>`
    : "");
}

function renderProxyPanel(force = false) {
  if (!proxyDraft) proxyDraft = { ...state.settings.proxy };
  const mode = proxyModeDraft || state.settings.proxy.mode;
  document.querySelectorAll("#proxyModeSeg button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });
  $("proxyFixedFields").style.display = mode === "fixed" ? "" : "none";
  $("proxyPacFields").style.display = mode === "pac" ? "" : "none";
  setValue($("proxyScheme"), proxyDraft.scheme, force);
  setValue($("proxyHost"), proxyDraft.host, force);
  setValue($("proxyPort"), proxyDraft.port, force);
  setValue($("proxyBypass"), proxyDraft.bypass, force);
  setValue($("proxyPacUrl"), proxyDraft.pacUrl, force);
}

function renderProxyStatus() {
  const st = state.proxyInfo?.status || {};
  const ctrl = st.levelOfControl || "—";
  const badge = $("proxyControlBadge");
  const controlLabels = {
    controlled_by_this_extension: "已应用",
    controlled_by_other_extensions: "被其他扩展覆盖",
    not_controllable: "不可控制"
  };
  badge.textContent = controlLabels[ctrl] || ctrl;
  badge.className = "badge " + (ctrl === "controlled_by_this_extension"
    ? "mint"
    : (st.error || ctrl === "controlled_by_other_extensions" || ctrl === "not_controllable" ? "danger" : ""));

  const line = $("proxyApplied");
  if (st.error) {
    line.textContent = "应用失败：" + st.error;
    line.className = "applied-line error";
  } else {
    line.textContent = `${st.mode ? "当前模式：" + st.mode : "尚未应用"}${st.appliedAt ? " · " + formatDate(st.appliedAt) : ""} · 控制权：${ctrl}`;
    line.className = "applied-line " + (ctrl === "controlled_by_this_extension" ? "ok" : "");
  }
}

function renderClashPanel(force = false) {
  if (!clashDraft) clashDraft = { ...state.settings.clash };
  setValue($("clashApi"), clashDraft.api, force);
  setValue($("clashSecret"), clashDraft.secret, force);
  setValue($("clashGroup"), clashDraft.group, force);
  renderClashStatus();
}

function renderClashStatus() {
  const badge = $("clashConnBadge");
  const box = $("clashCurrentBox");

  if (clashNodesData) {
    badge.textContent = "已连接";
    badge.className = "badge mint";
    const api = clashNodesData.api || state.settings.clash.api;
    box.innerHTML = `API <strong>${escapeHtml(api)}</strong> · 策略组 <strong>${escapeHtml(clashNodesData.group)}</strong> · 当前 <strong>${escapeHtml(clashNodesData.now || "未选择")}</strong> · ${clashNodesData.nodes.length} 个节点`;
    return;
  }

  if (clashTestState?.ok) {
    badge.textContent = "已连接";
    badge.className = "badge mint";
    const g = clashTestState.group;
    box.innerHTML = `API <strong>${escapeHtml(clashTestState.api)}</strong> · v${escapeHtml(clashTestState.version)} · 策略组 <strong>${escapeHtml(g.name)}</strong> · 当前 <strong>${escapeHtml(g.now || "—")}</strong> · ${g.nodes} 个节点`;
    return;
  }

  if (clashTestState && clashTestState.ok === false) {
    badge.textContent = "连接失败";
    badge.className = "badge danger";
    box.textContent = clashTestState.error || "连接失败";
    return;
  }

  badge.textContent = "未测试";
  badge.className = "badge";
  const api = clashDraft?.api || state.settings.clash.api;
  const group = clashDraft?.group || state.settings.clash.group;
  box.textContent = `尚未读取节点 · 将连接 ${api} 的策略组「${group}」`;
}

function renderNodeList() {
  const listEl = $("clashNodeList");
  if (!clashNodesData) {
    listEl.innerHTML = "";
    return;
  }
  if (!clashNodesData.nodes.length) {
    listEl.innerHTML = '<div class="clash-current">策略组内没有可选节点</div>';
    return;
  }
  listEl.innerHTML = clashNodesData.nodes.map((node) => `
    <button class="node-chip ${node.name === clashNodesData.now ? "active" : ""}" data-node="${escapeHtml(node.name)}" title="${escapeHtml(node.name)}">
      ${escapeHtml(truncate(node.name, 28))}<span>${escapeHtml(node.type || "")}</span>
    </button>
  `).join("");
}

function renderBenchSettings(force = false) {
  const b = state.settings.bench;
  setChecked($("bnEnabled"), b.enabled, force);
  setChecked($("bnAutoSwitch"), b.autoSwitch, force);
  setChecked($("bnSpeed"), b.speed, force);
  setValue($("bnInterval"), b.intervalHours, force);
  setValue($("bnRounds"), b.rounds, force);
  setValue($("bnConcurrency"), b.concurrency, force);
  setValue($("bnMinScore"), b.minScore, force);
  setValue($("bnTolerance"), b.tolerance, force);
  setValue($("bnTop"), b.top, force);
  setValue($("bnUrl"), b.url, force);
  setValue($("bnSpeedUrl"), b.speedUrl, force);
}

function renderBenchPanel() {
  updateBenchProgressUI();

  const results = state.bench.results || [];
  const rowsEl = $("benchRows");
  if (!results.length) {
    rowsEl.innerHTML = '<tr><td colspan="7" class="empty-cell">暂无测速结果</td></tr>';
  } else {
    rowsEl.innerHTML = results.map((item, index) => `
      <tr class="${index === 0 ? "best-row" : ""}">
        <td class="num">${index + 1}</td>
        <td title="${escapeHtml(item.name)}">${escapeHtml(truncate(item.name, 28))}</td>
        <td class="num">${(Number(item.loss) * 100).toFixed(1)}%</td>
        <td class="num">${Math.round(Number(item.median) || 0)} ms</td>
        <td class="num">${Math.round(Number(item.jitter) || 0)} ms</td>
        <td class="num">${item.kbps ? Math.round(item.kbps) + " KB/s" : "—"}</td>
        <td class="num">${Number(item.score).toFixed(2)}</td>
      </tr>
    `).join("");
  }

  const history = (state.bench.history || []).slice().reverse().slice(0, 20);
  const historyEl = $("benchHistory");
  if (!history.length) {
    historyEl.innerHTML = '<tr><td colspan="4" class="empty-cell">暂无历史</td></tr>';
  } else {
    historyEl.innerHTML = history.map((item) => `
      <tr>
        <td class="num">${escapeHtml(formatDate(item.ts))}</td>
        <td title="${escapeHtml(item.best)}">${escapeHtml(truncate(item.best, 22))}</td>
        <td title="${escapeHtml(item.cur)}">${escapeHtml(truncate(item.cur, 22))}</td>
        <td>${item.switched ? "✓ " : ""}${escapeHtml(item.reason || "")}</td>
      </tr>
    `).join("");
  }
}

function updateBenchProgressUI() {
  const running = benchRunning || !!state?.bench?.running;
  const progress = benchProgress || state?.bench?.progress;
  const bar = $("benchProgressBar");
  const text = $("benchProgressText");
  const btn = $("benchRunBtn");
  btn.disabled = running;
  btn.textContent = running ? "测速中…" : "立即测速";

  if (running && progress) {
    let pct = 0;
    if (progress.total > 0) {
      pct = progress.phase === "speed"
        ? Math.round((progress.done / progress.total) * 100)
        : Math.round((progress.done / progress.total) * 70);
    }
    bar.style.width = Math.max(4, Math.min(100, pct)) + "%";
    text.textContent = progress.message || "测速中…";
  } else if (state?.bench?.lastRun) {
    bar.style.width = "100%";
    text.textContent = `上次测速 ${formatDate(state.bench.lastRun)}`;
  } else {
    bar.style.width = "0%";
    text.textContent = "设置修改后会自动保存";
  }

  const badge = $("benchLastBadge");
  if (running) {
    badge.textContent = "运行中";
    badge.className = "badge cyan";
  } else if (state?.bench?.lastRun) {
    badge.textContent = formatRelative(Math.floor(state.bench.lastRun / 1000));
    badge.className = "badge mint";
  } else {
    badge.textContent = "未运行";
    badge.className = "badge";
  }

  const note = $("benchNote");
  if (state?.bench?.lastError) {
    note.textContent = "上次错误：" + state.bench.lastError;
    note.className = "bench-note error";
  } else if (state?.bench?.speedSkipped) {
    note.textContent = state.bench.speedSkipped;
    note.className = "bench-note warn";
  } else {
    note.textContent = "";
    note.className = "bench-note";
  }
}

// ---------- 视图切换 ----------

function switchView(name, updateHash = true) {
  if (!VIEW_META[name]) name = "overview";
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === name);
  });
  document.querySelectorAll(".view").forEach((view) => {
    view.classList.toggle("active", view.id === "view-" + name);
  });
  const [title, sub] = VIEW_META[name];
  $("viewTitle").textContent = title;
  $("viewSub").textContent = sub;
  if (updateHash) history.replaceState(null, "", "#" + name);
}

// ---------- 规则操作 ----------

function collectRuleEditorIntoDraft() {
  drafts[activeRule] = $("ruleEditor").value;
}

async function saveRules() {
  collectRuleEditorIntoDraft();
  ruleSaving = true;
  updateRuleEditorMeta();
  try {
    const res = await send({ type: "saveRules", rules: { ...drafts } });
    ruleSaving = false;
    ruleDirty = false;
    applyState(res.state, true);
    toast("规则已保存并应用");
  } catch (err) {
    ruleSaving = false;
    updateRuleEditorMeta();
    toast(err.message || String(err), true);
  }
}

// ---------- 隐私獾操作 ----------

async function saveBadgerSettings() {
  if (!state) return;
  const patch = {
    badgerEnabled: $("bEnabled").checked,
    badgerLearn: $("bLearn").checked,
    badgerAutoblock: $("bAutoblock").checked,
    badgerThreshold: numOr($("bThreshold").value, state.settings.badgerThreshold),
    badgerWindowDays: numOr($("bWindow").value, state.settings.badgerWindowDays),
    badgerExpireDays: numOr($("bExpire").value, state.settings.badgerExpireDays)
  };
  try {
    const res = await send({ type: "updateSettings", patch });
    applyState(res.state, true);
    toast("隐私獾设置已保存");
  } catch (err) {
    toast(err.message || String(err), true);
    renderBadgerSettings(true);
  }
}

async function runBadgerAction(action, domain) {
  try {
    const res = await send({ type: "badgerAction", action, domain });
    applyState(res.state, true);
    toast(res.message || "已更新");
  } catch (err) {
    toast(err.message || String(err), true);
  }
}

// ---------- 代理 / Clash 操作 ----------

function collectProxy() {
  return {
    mode: proxyModeDraft || "system",
    scheme: $("proxyScheme").value,
    host: $("proxyHost").value.trim(),
    port: numOr($("proxyPort").value, 7891),
    bypass: $("proxyBypass").value,
    pacUrl: $("proxyPacUrl").value.trim()
  };
}

function syncProxyDraftFromForm() {
  proxyDraft = collectProxy();
}

function collectClash() {
  return {
    api: $("clashApi").value.trim(),
    secret: $("clashSecret").value,
    group: $("clashGroup").value.trim()
  };
}

function syncClashDraftFromForm() {
  clashDraft = collectClash();
  renderClashStatus();
}

async function applyProxy() {
  try {
    const res = await send({ type: "updateSettings", patch: { proxy: collectProxy() } });
    applyState(res.state, true);
    const st = res.state.proxyInfo?.status;
    if (st?.error) {
      toast("代理应用失败：" + st.error, true);
    } else if (st?.levelOfControl === "controlled_by_other_extensions") {
      toast("已写入，但 Chrome 代理正被其它扩展控制", true);
    } else if (st?.levelOfControl === "not_controllable") {
      toast("当前 Chrome 代理策略不可控制", true);
    } else {
      toast("Chrome 代理已更新");
    }
  } catch (err) {
    toast(err.message || String(err), true);
  }
}

async function testClash() {
  try {
    const res = await send({ type: "updateSettings", patch: { clash: collectClash() } });
    applyState(res.state, true);
    const result = await send({ type: "clashTest" });
    clashTestState = result;
    if (!result.ok) clashNodesData = null;
    renderClashStatus();
    renderNodeList();
    renderOverview();
    if (result.ok) {
      toast(`Clash 已连接（v${result.version}）`);
      await loadNodes({ silent: true });
    } else {
      toast(result.error || "连接失败", true);
    }
  } catch (err) {
    clashTestState = { ok: false, error: err.message || String(err) };
    clashNodesData = null;
    renderClashStatus();
    renderNodeList();
    renderOverview();
    toast(err.message || String(err), true);
  }
}

async function loadNodes({ silent = false } = {}) {
  try {
    const res = await send({ type: "clashNodes" });
    clashNodesData = res;
    clashTestState = { ok: true, api: res.api, version: clashTestState?.version || "" };
    renderClashStatus();
    renderNodeList();
    renderOverview();
    if (!silent) toast(`已读取 ${res.nodes.length} 个节点`);
  } catch (err) {
    clashNodesData = null;
    renderClashStatus();
    renderNodeList();
    if (!silent) toast(err.message || String(err), true);
  }
}

async function selectNode(name) {
  try {
    const res = await send({ type: "selectNode", name });
    if (clashNodesData) clashNodesData.now = res.now;
    renderClashStatus();
    renderNodeList();
    renderOverview();
    toast(`已切换到 ${res.now}`);
  } catch (err) {
    toast(err.message || String(err), true);
  }
}

// ---------- 测速操作 ----------

function collectBench() {
  const cur = state.settings.bench;
  return {
    enabled: $("bnEnabled").checked,
    autoSwitch: $("bnAutoSwitch").checked,
    speed: $("bnSpeed").checked,
    intervalHours: numOr($("bnInterval").value, cur.intervalHours),
    rounds: numOr($("bnRounds").value, cur.rounds),
    concurrency: numOr($("bnConcurrency").value, cur.concurrency),
    minScore: numOr($("bnMinScore").value, cur.minScore),
    tolerance: numOr($("bnTolerance").value, cur.tolerance),
    top: numOr($("bnTop").value, cur.top),
    url: $("bnUrl").value.trim(),
    speedUrl: $("bnSpeedUrl").value.trim()
  };
}

async function saveBenchSettings({ silent = false } = {}) {
  if (!state) return;
  try {
    const res = await send({ type: "updateSettings", patch: { bench: collectBench() } });
    applyState(res.state, false);
    if (!silent) toast("测速设置已保存");
  } catch (err) {
    toast(err.message || String(err), true);
  }
}

async function runBenchNow() {
  if (benchRunning || state?.bench?.running) {
    toast("测速正在进行中");
    return;
  }
  benchRunning = true;
  benchProgress = { done: 0, total: 0, phase: "starting", message: "正在保存配置并连接 Clash API…" };
  updateBenchProgressUI();
  try {
    const saveRes = await send({ type: "updateSettings", patch: { bench: collectBench() } });
    state = saveRes.state;
    const res = await send({ type: "runBench", trigger: "manual" });
    if (res.state) applyState(res.state, true);
    toast(res.benchRun?.reason || "测速完成");
  } catch (err) {
    toast(err.message || String(err), true);
    await refresh({ force: true, silent: true });
  } finally {
    benchRunning = false;
    benchProgress = null;
    if (state) renderBenchPanel();
    renderOverview();
  }
}

// ---------- 事件绑定 ----------

function bindEvents() {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
  document.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.goto));
  });
  window.addEventListener("hashchange", () => {
    const name = location.hash.replace(/^#/, "");
    switchView(VIEW_META[name] ? name : "overview", false);
  });

  $("refreshBtn").addEventListener("click", () => refresh({ force: false, notify: true }));

  // 概览
  $("ovToggle").addEventListener("change", async (event) => {
    const checked = event.target.checked;
    try {
      const res = await send({ type: "updateSettings", patch: { enabled: checked } });
      applyState(res.state, true);
      toast(checked ? "防护已开启" : "防护已暂停");
    } catch (err) {
      event.target.checked = !checked;
      toast(err.message || String(err), true);
    }
  });
  $("ovBenchBtn").addEventListener("click", runBenchNow);

  // 规则
  $("ruleTabs").addEventListener("click", (event) => {
    const tab = event.target.closest("button[data-rule]");
    if (!tab) return;
    collectRuleEditorIntoDraft();
    activeRule = tab.dataset.rule;
    syncEditorFromDrafts();
    updateRuleTabs();
  });
  $("ruleEditor").addEventListener("input", () => {
    drafts[activeRule] = $("ruleEditor").value;
    updateRuleTabs();
    updateRuleEditorMeta();
  });
  $("ruleSaveBtn").addEventListener("click", saveRules);
  $("ruleDiscardBtn").addEventListener("click", () => {
    drafts = { ...state.rules };
    ruleDirty = false;
    syncEditorFromDrafts();
    renderRules(true);
    toast("已放弃修改");
  });
  $("ruleRestoreBtn").addEventListener("click", () => {
    const defaultValue = DEFAULT_RULES[activeRule] ?? "";
    drafts[activeRule] = defaultValue;
    $("ruleEditor").value = defaultValue;
    updateRuleTabs();
    updateRuleEditorMeta();
    toast("已还原此项默认内容，点击「保存并应用」生效");
  });

  // 隐私獾
  for (const id of ["bEnabled", "bLearn", "bAutoblock", "bThreshold", "bWindow", "bExpire"]) {
    $(id).addEventListener("change", saveBadgerSettings);
  }
  $("badgerSearch").addEventListener("input", renderBadgerTable);
  $("badgerFilter").addEventListener("change", renderBadgerTable);
  $("badgerRows").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-act]");
    if (!btn) return;
    btn.disabled = true;
    runBadgerAction(btn.dataset.act, btn.dataset.domain).finally(() => {
      btn.disabled = false;
    });
  });
  $("badgerCompileBtn").addEventListener("click", async () => {
    try {
      const res = await send({ type: "recompile" });
      applyState(res.state, true);
      toast("已重新编译学习状态");
    } catch (err) {
      toast(err.message || String(err), true);
    }
  });
  $("badgerResetBtn").addEventListener("click", async () => {
    if (!confirm("确定清空全部隐私獾学习数据？此操作不可恢复。")) return;
    try {
      const res = await send({ type: "resetBadger" });
      applyState(res.state, true);
      toast(res.message || "已清空");
    } catch (err) {
      toast(err.message || String(err), true);
    }
  });

  // 代理
  $("proxyModeSeg").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-mode]");
    if (!btn) return;
    syncProxyDraftFromForm();
    proxyModeDraft = btn.dataset.mode;
    renderProxyPanel(true);
  });
  for (const id of ["proxyScheme", "proxyHost", "proxyPort", "proxyBypass", "proxyPacUrl"]) {
    $(id).addEventListener("input", syncProxyDraftFromForm);
    $(id).addEventListener("change", syncProxyDraftFromForm);
  }
  $("proxyPresetBtn").addEventListener("click", () => {
    proxyModeDraft = "fixed";
    proxyDraft = {
      mode: "fixed",
      scheme: "socks5",
      host: "127.0.0.1",
      port: 7891,
      bypass: "localhost;127.0.0.1;<local>",
      pacUrl: proxyDraft?.pacUrl || ""
    };
    renderProxyPanel(true);
    toast("已填入 Clash 默认值，点击「应用代理」生效");
  });
  $("proxyApplyBtn").addEventListener("click", applyProxy);

  // Clash
  for (const id of ["clashApi", "clashSecret", "clashGroup"]) {
    $(id).addEventListener("input", syncClashDraftFromForm);
    $(id).addEventListener("change", syncClashDraftFromForm);
  }
  $("clashTestBtn").addEventListener("click", testClash);
  $("clashNodesBtn").addEventListener("click", () => loadNodes());
  $("clashNodeList").addEventListener("click", (event) => {
    const chip = event.target.closest("button[data-node]");
    if (!chip) return;
    selectNode(chip.dataset.node);
  });

  // 测速
  document.querySelector(".bench-settings").addEventListener("change", () => {
    saveBenchSettings();
  });
  $("benchRunBtn").addEventListener("click", runBenchNow);

  // 后台事件
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== "ng:event") return;
    if (msg.event === "bench") {
      if (msg.progress) {
        benchRunning = true;
        benchProgress = msg.progress;
        if (state) state.bench.running = true;
        updateBenchProgressUI();
        renderOverview();
      } else {
        benchRunning = false;
        benchProgress = null;
        if (state) state.bench.running = false;
        scheduleRefresh(350);
      }
      return;
    }
    if (msg.event === "state") {
      scheduleRefresh(1400);
    }
  });
}

async function init() {
  bindEvents();
  const hash = location.hash.replace(/^#/, "");
  switchView(VIEW_META[hash] ? hash : "overview", false);
  await refresh({ force: true });
}

init();
