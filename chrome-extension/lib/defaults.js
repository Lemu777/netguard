// 默认配置与内置规则（与 netguard 原仓库的 files/etc/netguard/rules 保持一致）

export const DEFAULT_RULES = {
  ads: `# 广告域名（支持：裸域名 / 0.0.0.0 domain / ||domain^）
doubleclick.net
googlesyndication.com
googleadservices.com
adservice.google.com
pagead2.googlesyndication.com
adnxs.com
rubiconproject.com
pubmatic.com
openx.net
criteo.com
criteo.net
taboola.com
outbrain.com
moatads.com
adform.net
smartadserver.com
casalemedia.com
advertising.com
zedo.com
yieldmo.com
`,
  trackers: `# 第三方追踪域名（隐私獾的初始已知列表）
google-analytics.com
googletagmanager.com
google-analytics.l.google.com
ssl.google-analytics.com
scorecardresearch.com
quantserve.com
hotjar.com
hotjar.io
mixpanel.com
segment.io
segment.com
amplitude.com
fullstory.com
mouseflow.com
crazyegg.com
chartbeat.com
parsely.com
newrelic.com
nr-data.net
bugsnag.com
sentry.io
branch.io
appsflyer.com
adjust.com
kochava.com
onesignal.com
pushwoosh.com
`,
  custom: `# 自定义拦截域名，本地维护
# 例：telemetry.example.com
`,
  allow: `# 白名单：这里的域名永不被拦截（优先级高于所有黑名单与自动学习结果）
# 例：s.youtube.com
`
};

export const DEFAULT_SETTINGS = {
  enabled: true,

  badgerEnabled: true,
  badgerLearn: true,
  badgerAutoblock: true,
  badgerThreshold: 3,
  badgerWindowDays: 7,
  badgerExpireDays: 30,

  proxy: {
    mode: "system", // system | direct | fixed | pac
    scheme: "socks5", // http | https | socks4 | socks5
    host: "127.0.0.1",
    port: 7891,
    bypass: "localhost;127.0.0.1;<local>",
    pacUrl: ""
  },

  clash: {
    api: "http://127.0.0.1:9090",
    secret: "",
    group: "PROXY"
  },

  bench: {
    enabled: false,
    intervalHours: 24,
    rounds: 5,
    concurrency: 4,
    url: "http://www.gstatic.com/generate_204",
    speed: true,
    speedUrl: "https://speed.cloudflare.com/__down?bytes=2000000",
    top: 3,
    minScore: 40,
    tolerance: 5,
    autoSwitch: true
  }
};
