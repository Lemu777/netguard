import { domainFromUrl } from "./lib/domains.js";

const $ = (id) => document.getElementById(id);
let currentState = null;
let activeTab = null;
let toastTimer = null;

const PROXY_LABELS = {
  system: "跟随系统",
  direct: "直连",
  fixed: "本地代理",
  pac: "PAC 自动配置"
};

function send(message) {
  return chrome.runtime.sendMessage(message).then((res) => {
    if (!res) throw new Error("后台无响应");
    if (res.ok === false) throw new Error(res.error || "操作失败");
    return res;
  });
}

function showToast(text, isError = false) {
  const el = $("toast");
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

function proxyLabel(proxy) {
  if (!proxy) return "—";
  if (proxy.mode === "fixed") {
    return `${proxy.scheme}://${proxy.host}:${proxy.port}`;
  }
  if (proxy.mode === "pac") return proxy.pacUrl || "PAC 未填写";
  return PROXY_LABELS[proxy.mode] || proxy.mode;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function render(state) {
  currentState = state;
  const { settings, rulesMeta, badger, stats, bench, proxyInfo } = state;
  const enabled = !!settings.enabled;

  $("masterToggle").checked = enabled;
  $("heroCard").classList.toggle("off", !enabled);
  $("statusTitle").textContent = enabled ? "防护已开启" : "防护已暂停";
  $("statusDesc").textContent = enabled
    ? `DNR 拦截 ${rulesMeta.effectiveCount || 0} 个域名 · 隐私獾${settings.badgerEnabled ? (settings.badgerLearn ? "学习中" : "仅拦截") : "未启用"}`
    : "名单拦截与隐私獾学习均已暂停";

  $("statRules").textContent = rulesMeta.effectiveCount ?? 0;
  $("statToday").textContent = stats.blockedToday ?? 0;
  $("statLearned").textContent = (badger.summary.block || 0) + (badger.summary.track || 0);

  const tab = stats.tab;
  const derivedDomain = tab?.fp || (activeTab?.url ? domainFromUrl(activeTab.url) : null);
  const pageSupported = activeTab?.url && /^https?:/i.test(activeTab.url);

  $("siteChip").textContent = pageSupported ? "HTTP(S)" : "非网页";
  const siteDomainEl = $("siteDomain");
  if (derivedDomain) {
    siteDomainEl.textContent = derivedDomain;
    siteDomainEl.classList.remove("empty");
  } else {
    siteDomainEl.textContent = pageSupported ? "访问网页后开始统计" : "当前页不支持统计";
    siteDomainEl.classList.add("empty");
  }

  $("tabBlocked").textContent = tab?.blocked ?? 0;
  $("tabThirdParty").textContent = tab?.thirdParty ?? 0;

  const hostList = $("hostList");
  if (tab?.hosts?.length) {
    hostList.innerHTML = tab.hosts
      .slice(0, 4)
      .map(([host, count]) => `<span class="host-chip">${escapeHtml(host)} <b>×${count}</b></span>`)
      .join("");
  } else if (enabled && pageSupported) {
    hostList.innerHTML = '<div class="host-empty">本页暂未命中拦截规则</div>';
  } else {
    hostList.innerHTML = "";
  }

  $("proxyMode").textContent = proxyLabel(proxyInfo?.config);
  if (proxyInfo?.status?.error) {
    $("proxyMode").textContent += " · 应用失败";
  }

  const benchBtn = $("btnBench");
  if (bench?.running) {
    benchBtn.disabled = true;
    benchBtn.textContent = bench.progress?.message || "测速中…";
  } else {
    benchBtn.disabled = false;
    benchBtn.textContent = "立即测速选优";
  }
}

async function refresh() {
  try {
    const message = { type: "getState" };
    if (activeTab?.id != null) message.tabId = activeTab.id;
    const res = await send(message);
    render(res.state);
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function openOptions(hash = "") {
  if (hash) {
    await chrome.tabs.create({ url: chrome.runtime.getURL("options.html" + hash) });
    window.close();
  } else {
    chrome.runtime.openOptionsPage();
  }
}

async function init() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs[0] || null;
  await refresh();

  $("masterToggle").addEventListener("change", async (event) => {
    const checked = event.target.checked;
    event.target.disabled = true;
    try {
      const res = await send({ type: "updateSettings", patch: { enabled: checked } });
      render(res.state);
      showToast(checked ? "防护已开启" : "防护已暂停");
    } catch (err) {
      showToast(err.message || String(err), true);
      event.target.checked = !checked;
    } finally {
      event.target.disabled = false;
    }
  });

  $("btnBench").addEventListener("click", async () => {
    const btn = $("btnBench");
    btn.disabled = true;
    btn.textContent = "测速中…";
    try {
      const res = await send({ type: "runBench", trigger: "manual" });
      if (res.state) render(res.state);
      showToast(res.benchRun?.reason || "测速完成");
    } catch (err) {
      showToast(err.message || String(err), true);
      await refresh();
    }
  });

  $("btnOptions").addEventListener("click", () => openOptions());
  $("btnDashboard").addEventListener("click", () => openOptions());
  $("btnProxy").addEventListener("click", () => openOptions("#proxy"));

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "ng:event") {
      if (msg.event === "bench" && currentState && msg.progress !== undefined) {
        currentState.bench.running = !!msg.progress;
        currentState.bench.progress = msg.progress;
        render(currentState);
      } else {
        refresh();
      }
    }
  });
}

init();
