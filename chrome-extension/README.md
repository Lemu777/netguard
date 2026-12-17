# netguard · Chrome 扩展版

基于 [Lemu777/netguard](https://github.com/Lemu777/netguard) 的浏览器端实现（Manifest V3）。把原版的路由器能力映射到 Chrome 可用的边界内，不依赖外部构建工具。

## 安装（加载未打包扩展）

1. 打开 `chrome://extensions/`
2. 右上角开启「开发者模式」
3. 点击「加载已解压的扩展程序」，选择本目录（`netguard-chrome/`）
4. 工具栏出现 netguard 盾牌图标；点击图标打开弹窗，点击右上角齿轮进入控制台

> 要求 Chrome 120+。首次使用默认不接管代理、仅启用名单拦截与隐私獾学习。

## 功能与实现

| 模块 | 实现 |
|---|---|
| 名单拦截 | 广告 / 第三方追踪 / 自定义 / 白名单四类列表，按 `normalize.awk` 同口径归一化（裸域名、hosts、`\|\|domain^`），按 200 个域名分块写入 `declarativeNetRequest` 动态规则；白名单（priority 20）始终高于拦截（priority 10） |
| 隐私獾 | 通过 `webRequest` 观测第三方请求，按「不同第一方站点数」计数（同一 `(第一方, 第三方)` 组合在窗口内只算 1 次）；达阈值（默认 3）自动加入拦截；直接访问过的站点与手动「信任」永不自动拦截；支持手动拦截 / 信任 / 允许 / 忽略 |
| Chrome 代理 | 通过 `chrome.proxy` 切换 跟随系统 / 直连 / 本地代理（HTTP、HTTPS、SOCKS4、SOCKS5）/ PAC；展示 `levelOfControl`，被其它扩展或策略接管时给出提示 |
| Clash 测速选优 | 连接本地 mihomo/Clash API（默认 `http://127.0.0.1:9090`，支持 secret 与自定义策略组）；延迟探测多轮，评分公式移植自 `score.awk`（丢包、中位数延迟、时序抖动、可选下载速度）；按最低分、容差自动切换节点并记录历史；支持定时测速 |
| 控制台 | 概览、规则管理、隐私獾、代理与选优、边界说明五个页面；弹窗提供总开关、规则统计、本页拦截统计、代理摘要与一键测速 |

## 与原版 OpenWrt 版的边界

**能等价或近似实现：** 广告/追踪域名拦截（浏览器内）、隐私獾学习、规则归一化、节点评分与自动选优、代理切换（仅 Chrome 自身流量）。

**无法在浏览器扩展内实现：** 路由器级 DNS 拦截（所有设备/应用生效）、透明代理与 TPROXY、nftables/iptables 与 DNS 劫持、DoT/DoH 识别、IPv6 双栈、SQM/BBR/TCP 调优、双 WAN 与游戏端口规则、mihomo/SSR 内核本身（扩展只调用已运行的本地 Clash API，不代替代理内核）。

**速度测试前提：** 仅当 Chrome 代理模式为「本地代理」并指向 Clash 的 mixed-port 时才执行下载测速，否则自动跳过并在界面提示。

**隐私：** 所有配置、学习记录、测速历史仅保存在 `chrome.storage.local`；只有测速/切换节点时会访问你配置的 Clash API 与测速地址。

## 配合本地 Clash / mihomo

1. 启动 mihomo（Clash Meta），示例关键配置：

```yaml
mixed-port: 7891
allow-lan: false
bind-address: 127.0.0.1
external-controller: 127.0.0.1:9090
secret: ""
```

2. 控制台 →「代理与选优」：
   - Chrome 代理：点击「填入 Clash 默认值」→「应用代理」（`socks5://127.0.0.1:7891`）
   - Clash API：填写地址与策略组名（默认 `PROXY`）→「测试连接」→「读取节点」
   - 测速选优：点击「立即测速」；需要自动切换时打开「自动切换」并保存

> Chrome 扩展无法直接跑代理内核。若使用 SSR，可把本地 SSR 的 SOCKS/HTTP 端口填入「本地代理」，但节点测速选优仅支持 Clash API。

## 权限说明

- `declarativeNetRequest` / `declarativeNetRequestFeedback`：写入拦截/放行规则，统计命中
- `webRequest` + `<all_urls>`：观测第三方请求用于隐私獾学习与页面统计（不读取请求体，不修改请求）
- `proxy`：应用 Chrome 代理设置
- `storage`：本地保存配置、规则、学习与测速数据
- `alarms`：定时编译学习状态、定时测速

## 测试

```bash
node tests/run.mjs
```

测试内容：

1. `normalize` 与 `normalize.awk` 对拍（含原仓库真实规则文件与边界语料）
2. `score` 与 `score.awk` 对拍（随机探测序列 × 不同 kbps）
3. eTLD+1、DNR 分块与优先级、隐私獾状态机
4. 页面脚本引用的 DOM id / 脚本 / 图标 / manifest 一致性
5. 模拟 Chrome API 跑完整后台流程：初始化写规则、三站点学习后自动拦截、白名单优先、手动操作、代理切换与非法值、Clash 连接/节点/切换、测速排序与自动切换、速度测试、总开关、alarm 与持久化

## 许可

与原项目一致，MIT。算法与规则数据来自 Lemu777/netguard。
