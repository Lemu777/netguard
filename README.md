# netguard —— 双后端（SSR / Clash）+ 自动选优 + DNS 去广告 + 隐私獾 + 加速层

一个 OpenWrt 插件（后端包 `netguard` + 可选 `luci-app-netguard`），把五件事收进一个 procd 守护进程：

1. **代理接入**：SSR（`ssr-libev`）或 Clash（`mihomo`）双后端，UCI 切换。
2. **透明代理**：nftables（fw4）优先，iptables+ipset（fw3）兜底，chnroute 分流 / 全局。
3. **DNS 去广告**：本地规则归一化 → `address=/x/0.0.0.0`。
4. **隐私獾（DNS 级）**：学习跨站第三方域名，达阈值自动拦截，第一方站点永不误杀。
5. **自动选优 + 加速层**：每 24 小时全节点测速打分、超容差才切换；BBR/TFO/conntrack/DNS/SQM 组合优化。

> **Chrome 扩展版**：`chrome-extension/` 提供浏览器端实现（MV3），包含名单拦截（declarativeNetRequest）、隐私獾学习、Chrome 代理控制与 Clash 测速选优。安装：`chrome://extensions/` → 开启开发者模式 → 「加载已解压的扩展程序」→ 选择 `chrome-extension/`。详细说明与能力边界见 [`chrome-extension/README.md`](chrome-extension/README.md)。

---

## 一、目录结构

```
netguard/
├── Makefile
├── files/
│   ├── etc/config/netguard              # UCI 主配置
│   ├── etc/init.d/netguard              # procd 服务
│   ├── etc/netguard/rules/              # ads / trackers / custom / allow
│   ├── root/etc/uci-defaults/90-netguard
│   └── usr/
│       ├── sbin/netguard                # CLI + 守护进程
│       └── lib/netguard/
│           ├── common.sh                # 公共函数、UCI 读取、节点选择
│           ├── backend.sh               # 后端抽象：ssr / clash 统一入口
│           ├── ssr.sh                   # SSR 配置生成与进程
│           ├── clash.sh                 # mihomo：订阅、config.yaml、REST API
│           ├── fw.sh                    # nft / iptables 透明代理 + 游戏端口直连
│           ├── dns.sh                   # dnsmasq 规则、DNS over socks
│           ├── badger.sh                # 隐私獾学习与聚合
│           ├── bench.sh                 # 测速、评分、自动切换、历史
│           ├── accel.sh                 # BBR/TFO/conntrack/DNS/SQM
│           ├── game.sh                  # 游戏端口规则管理
│           ├── wanagg.sh                # 双线路接入 + mwan3 负载均衡
│           ├── privacy.sh               # 隐私强化（DNS 劫持/DoT/IPv6 旁路/DNSSEC）
│           ├── update.sh                # chnroute / gfwlist / ads 更新
│           ├── learn.awk                # 日志 → (客户端, 第一方, 第三方)
│           ├── compile.awk              # 聚合 → 域名信誉表
│           ├── score.awk                # 延迟/抖动/丢包/速度 → 综合分
│           └── normalize.awk            # 三种规则格式归一化
├── luasrc/                              # LuCI 界面（需 luci-compat）
└── tests/run-tests.sh                   # 离线测试（不需要 OpenWrt）
```

---

## 二、安装

### 方式 A：编译 ipk

```sh
cp -r netguard $SDK/package/netguard
cd $SDK && make menuconfig      # Network → Web Servers/Proxies → netguard
make package/netguard/compile V=s
opkg install bin/packages/*/base/netguard_1.0.0-1_all.ipk
```

依赖（按后端二选一）：

| 后端 | 需要 | 说明 |
|---|---|---|
| SSR | `shadowsocksr-libev` | 提供 `ssr-redir/ssr-local/ssr-tunnel`，官方源没有，需第三方源 |
| Clash | `mihomo` | 也可装 `nikki`，或手动放二进制到 `/usr/bin/mihomo` |

公共依赖：`dnsmasq`、`nftables` 或 `iptables+ipset`、`curl`。加速层可选 `sqm-scripts`。

### 方式 B：覆盖文件（调试）

```sh
scp -r files/* root@192.168.1.1:/
ssh root@192.168.1.1 'chmod +x /etc/init.d/netguard /usr/sbin/netguard /usr/lib/netguard/*.sh;
	/etc/init.d/netguard enable; /etc/init.d/netguard start'
```

---

## 三、切换到 Clash 后端

```sh
uci set netguard.global.backend='clash'
uci set netguard.provider1.enabled='1'
uci set netguard.provider1.url='https://你的机场/api/v1/client/subscribe?token=xxx'
uci commit netguard

netguard clash sub      # 下载订阅 → 生成 config.yaml → 重启 mihomo
netguard clash nodes    # 看节点是否加载成功
netguard status
```

生成的 `config.yaml` 关键结构：

```yaml
mixed-port: 7891          # 本地 socks，供 DNS 隧道与测速使用
redir-port: 7892          # 透明代理入口
external-controller: 127.0.0.1:9090
proxy-providers:
  provider1: {type: file, path: ./sub/provider1.yaml, health-check: {...}}
proxy-groups:
  - {name: PROXY, type: select, use: [provider1, ...]}
  - {name: AUTO,  type: url-test, use: [provider1, ...], interval: 300, tolerance: 50}
rules:
  - GEOIP,CN,DIRECT
  - MATCH,PROXY
```

注意几点：

- 订阅默认落到 `/etc/netguard/clash/sub/*.yaml`，用 `type: file` 加载，所以**离线可用**、可备份、也不会因为订阅站限 UA 而失败（下载时用 `clash.meta` UA）。
- `dns.enable: false`：DNS 统一交给 dnsmasq + 我们的分流逻辑，避免两套 DNS 打架。
- `GEOIP,CN,DIRECT` 依赖 mihomo 自带 GeoIP 库；首次启动会自动下载 `geoip.dat`，离线环境需提前放入 `/etc/netguard/clash/`。
- SSR 节点的 `protocol`/`obfs` 在 Clash 里对应 `plugin`/`plugin-opts`，由订阅方提供，本插件不转换。

---

## 四、每 24 小时自动测速选优

### 流程

```
每 bench_interval 小时（默认 24）
        │
        ├─ 阶段1：全部节点各测 bench_rounds 次（默认 5）
        │         记录 延迟 / 抖动 / 丢包 → 综合分
        │
        ├─ 阶段2：前 bench_top 名（默认 3）再做一次小文件下载测速
        │         速度分并入综合分（clash 用临时切换 selector 实现，测完还原）
        │
        ├─ 选出最高分
        ├─ 分数 < bench_min_score（默认 40）→ 不切
        ├─ 比当前节点高出不够 bench_tolerance（默认 5 分）→ 不切
        └─ 否则切换：clash 走 REST API；ssr 改 active_node 并重启 redir
```

### 评分公式

延迟中位数 `med`、抖动 `jit`（相邻两次探测差的均值，按**时序**计算）、丢包率 `loss`：

```
lat  = clamp(100 - med/4, 0, 100)        # 400ms 归零
jits = clamp(100 - jit*2, 0, 100)
base = 0.5*lat + 0.5*jits

若测了速度（KB/s）：
final = (0.8*base + 0.2*clamp(kbps/100,0,100)) * (1-loss)
否则：
final = base * (1-loss)
```

权重取舍：**延迟与稳定性各占 40%**，速度只占 20%。原因是跨境链路上"能连上、不抖"比"峰值带宽"更决定体感；如果你更看重下载，把 `bench_top` 调大、并自行调整 `score.awk` 里的系数即可。

### 实测能力边界（重要）

- 测的是**从路由器到测试点**的质量，不是你家每台设备到目标的端到端质量。
- `bench_url` 默认 `gstatic.com/generate_204`，国内网络下该地址本身可能要经代理，会低估直连型节点；建议改成你常用的目标站点。
- 测速期间会短暂切换节点（每个候选约 2–15 秒），所以**默认只在低峰跑一次**；不想有感知就 `bench_speed=0`，只测延迟。
- 历史落在 `/var/lib/netguard/bench/history.tsv`，`/var` 是 tmpfs，重启清空（不影响当前选择，因为 clash 的 `store-selected: true` 会记住）。

### 命令

```sh
netguard bench            # 立即跑一轮
netguard bench list       # 本轮排名（节点 / 丢包 / 中位延迟 / 抖动 / 综合分）
netguard bench history 20 # 历史切换记录
```

---

## 五、加速层：哪些真有效，哪些是营销

`netguard accel on` 只做实打实有收益的项。

### 已实现（有效）

| 手段 | 真实收益 | 实现 |
|---|---|---|
| **BBR + fq** | 高延迟/丢包链路上行吞吐提升明显，跨境最受益；前提是链路本身不拥塞 | `net.ipv4.tcp_congestion_control=bbr`、`net.core.default_qdisc=fq` |
| **TCP Fast Open** | 省 1 个 RTT，短连接（首屏、API）有感，长连接无感 | `net.ipv4.tcp_fastopen=3` |
| **conntrack / somaxconn / 端口范围** | 高并发多线程下载不丢连接、不复用失败 | `nf_conntrack_max`、`somaxconn=1024`、`ip_local_port_range` |
| **DNS 缓存扩容 + min-cache-ttl** | 降低解析延迟，页面首开变快；命中率提升后上游查询显著减少 | dnsmasq `cachesize=4000` + `min-cache-ttl=600` |
| **SQM(cake)** | **唯一真正意义上的游戏加速**：把 bufferbloat 压下去，ping 抖动和尖峰明显下降 | `/etc/config/sqm` + `piece_of_cake.qos` |
| **游戏端口直连** | 游戏流量不进代理，避免跨境绕路和抖动 | nft `udp/tcp dport {...} return` |

### 明确不做（做不到或没意义）

| 说法 | 为什么不做 |
|---|---|
| "下载加速""带宽叠加" | 单条宽带物理带宽有上限，任何软件都不能凭空增加。只有**多 WAN（两条以上宽带）+ mwan3 负载均衡**才可能叠加，这是线路条件不是软件魔法 |
| HTTP 透明缓存（Squid 等） | 现代站点几乎全 HTTPS，缓存命中率≈0，只增加 CPU 和故障点 |
| 传输压缩 | 全 HTTPS 已加密，路由器无法压缩；老式压缩代理只会拖慢 |
| "游戏加速器"私有专线 | 需要商业专线资源，路由器插件没有；本插件只能优化本地段 + 选路 + 抗抖动 |

如果你确实有两条宽带，叠加的正确做法是 `mwan3` 策略路由（按连接分流），而不是任何"加速插件"。本插件不做 mwan3 面板，但 `nft` 规则与 `mwan3` 可共存——注意把 mwan3 的 mark 优先级排在 `netguard` 之后。

### 命令

```sh
netguard accel on        # 应用 BBR/TFO/conntrack/DNS（SQM 需单独开）
netguard accel status    # 看当前拥塞控制 / TFO / conntrack / 缓存 / SQM
netguard accel off       # 全部回滚（含 dnsmasq 原值、sqm 原配置）

uci set netguard.global.accel_sqm='1'
uci set netguard.global.accel_sqm_down='100000'   # 你实测的下行 kbit
uci set netguard.global.accel_sqm_up='20000'      # 你实测的上行 kbit
uci commit netguard && netguard accel on
```

SQM 的上下行**必须填你实测的 85% 左右**，填大了等于没开，填小了白丢带宽。

### 游戏

```sh
netguard game list                       # 当前直连端口
netguard game add valorant 7000-8000     # 追加规则
netguard reload
```

默认直连端口：`3074 3478 3479 3480 4379 4380 27015-27030 50000-50100`（Steam/Xbox/PSN/常见联机游戏）。

如果某个游戏服务器在境外、直连反而慢，把它从 `game_ports` 删掉，并设 `game_proxy=1`，这些端口就会走代理（仅 Clash 后端支持按端口分流）。

---

### 极限项（`netguard accel plus on`）

基础项只解决"跑不满"的问题；下面这些解决"跑满了但 CPU/内核先撑不住"的问题。全部默认关闭，`accel plus off` 逐项还原。

| 项 | 做的事 | 什么时候真有用 | 代价 |
|---|---|---|---|
| `accel_rps` | 网卡 RX/TX 队列中断分摊到多核 | 千兆以上、单核软中断打满（`top` 里 `si` 高） | 多核才有意义，单核设备直接跳过 |
| `accel_mtu` | `tcp_mtu_probing=1` | PPPoE/隧道/跨境链路出现"小包通、大包卡死" | 极小，仅在 PMTU 黑洞时降 MTU |
| `accel_backlog` | `netdev_max_backlog` / `netdev_budget` 提到 4096/600 | 突发流量丢包（`/proc/net/softnet_stat` 第二列增长） | 内存占用略增 |
| `accel_rmem` | 收发缓冲上限提到 16MB | 高 BDP 链路，单流吞吐被窗口卡住 | 每个连接潜在内存占用上升 |
| `accel_conntrack_buckets` | 连接表分桶 16384 | 数千并发连接时哈希碰撞导致延迟抖动 | 约 2MB 内存 |

**我故意没做的两项**，说明理由，免得你以为漏了：

- **flow offload / 硬件加速**：它会绕过 nftables 的 nat prerouting，等于让透明代理直接失效。开了网速是快，但所有流量不经过代理和过滤，和 netguard 的存在目的冲突。
- **`tcp_ecn=1`**：对端不支持时会被中间设备丢包，表现为"某些网站特别慢"，排查成本极高，收益不成比例。

## 六、隐私强化（纯增量）

### 先说清楚原来漏在哪

原有的去广告只做 DNS 层过滤，但有三个真实漏洞，光靠"加更多规则"补不上：

1. **客户端可以自己指定外部 DNS。** 手机连上 WiFi 后手动填 `8.8.8.8`，你所有的域名拦截全部失效。这是最常见的绕过方式，很多人以为自己"已经去广告了"，其实一半设备在裸奔。
2. **DoT/DoH 完全不经过你的 dnsmasq。** 安卓默认 DNS、Chrome/Firefox 的加密 DNS、各种 App 内置的 DoH，全都走 853 或 443，你一条规则都拦不到。
3. **IPv6 是透明代理的旁路。** nft 表是 `inet` 但规则只写了 IPv4 匹配；只要运营商下发 IPv6，设备就会用 IPv6 直连，流量完全不过代理，也不过去广告。

### 装了会多出什么

```sh
netguard priv on        # 开（默认五项拦截全开）
netguard priv status    # 看每项当前值
netguard priv audit     # 实测现在还在漏什么
netguard priv off       # 逐项还原到开启前，一个字节都不多留
```

| 项 | 默认 | 作用 | 关了会怎样 |
|---|---|---|---|
| `priv_dns_hijack` | 开 | 所有去往 53/udp、53/tcp 的包强制拽回本机 dnsmasq | 客户端填外部 DNS 可以绕过全部过滤 |
| `priv_dot_block` | 开 | 拦截 lan→wan 的 tcp/853 | 客户端可私自 DoT，规则对它无效 |
| `priv_ipv6_guard` | 开 | 拒绝 lan→wan 的 IPv6 转发 | 有 IPv6 时整条流量绕开代理 |
| `priv_dnssec` | 关 | dnsmasq 做 DNSSEC 验证，拒收伪造应答 | 上游投毒无法识别（部分上游不支持，开了可能解析失败） |
| `priv_ecs_strip` | 关 | 剥离 EDNS Client Subnet，不把内网位置报给权威服务器 | 上游能推断你大致所在区域 |
| `priv_mac_rand` | 关 | 给 STA 上行写随机 MAC | 邻居 AP 能长期追踪这台设备 |

`priv_dnssec` 和 `priv_ecs_strip` 默认关，不是因为不重要，而是它们依赖上游/固件版本：代码里做的是**先 `dnsmasq --test` 探测支持再写**，不支持就跳过并告警，不会让你的 DNS 直接挂掉。确认能用了再手动开。

### 「纯增量」是怎么保证的

这不是口号，是四条硬约束：

1. **拦截规则放在独立表 `table inet netguard_priv` 里**，和 `fw.sh` 的主表 `netguard` 完全隔离。删表即回滚，不需要动主表一行。
2. **动 dnsmasq 前逐项快照**到 `/var/lib/netguard/priv.bak`，原本不存在的项记为"空"。还原时空值走 `uci delete`，不会给你留一堆空 option。
3. **每项一个开关**，任何一项都可以单独关掉，不影响其他项。
4. **不支持就跳过**，不硬写。dnsmasq 版本不够、内核没有对应 sysctl、没有 nft，都只告警不破坏现状。

实测过一条完整往返：写入 → `priv off` → 与原文件 `diff` 结果完全一致。

### 审计在查什么

`priv audit` 不是打印配置，是真的去试：

- 从本机连 `1.1.1.1:853`，能通说明 DoT 没封住；
- 数全局 IPv6 地址，有就告诉你哪条流量在旁路；
- 检查 nft 隐私表是否真的在；
- 检查本机 UDP/53 是否有监听。

最后会给具体建议，比如把 `dns.google`、`cloudflare-dns.com` 加进 block —— DoH 走 443，端口封不住，只能在域名解析这一步把它指到 0.0.0.0。

## 七、配置项（新增部分）

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | ssr | `ssr` / `clash` |
| `clash_redir_port` | 7892 | mihomo 透明代理端口 |
| `clash_socks_port` | 7891 | mixed-port，DNS 隧道与测速用 |
| `clash_api` | 127.0.0.1:9090 | external-controller |
| `clash_secret` | 空 | API 密钥，建议设置 |
| `clash_group` | PROXY | 受控的策略组名 |
| `bench_enable` | 1 | 开自动测速 |
| `bench_interval` | 24 | 小时 |
| `bench_rounds` | 5 | 每节点探测次数 |
| `bench_speed` | 1 | 是否做下载测速 |
| `bench_top` | 3 | 进入速度复测的节点数 |
| `bench_min_score` | 40 | 低于此分不切换 |
| `bench_tolerance` | 5 | 分差小于此值不切换 |
| `accel_enable` | 0 | 加速总开关 |
| `accel_bbr` / `accel_tfo` / `accel_conntrack` / `accel_dns` | 1 | 分项开关 |
| `accel_sqm` | 0 | SQM 开关（需 `sqm-scripts`） |
| `accel_sqm_down/up` | 100000/20000 | 单位 kbit，按实测 85% 填 |
| `game_ports` | 见上 | 直连端口集合 |
| `game_proxy` | 0 | 游戏端口是否改走代理 |

原有项（`route_mode`、`dns_via`、`badger_*`、`adblock` 等）不变，见前一版说明。

---

## 八、命令总表

| 命令 | 作用 |
|---|---|
| `netguard status` | 后端、进程、规则条数、学习统计 |
| `netguard doctor` | 依赖 / dnsmasq / 节点连通性自检 |
| `netguard backend clash\|ssr` | 切换后端 |
| `netguard clash sub\|nodes\|now\|select <名>` | 订阅与节点操作 |
| `netguard bench [list\|history n]` | 测速与历史 |
| `netguard accel on\|off\|status` | 加速层 |
| `netguard game list\|add` | 游戏直连端口 |
| `netguard wan detect\|dry\|setup\|status\|rollback\|off` | 双线路负载均衡 |
| `netguard priv on\|off\|status\|audit\|set` | 隐私强化总控与审计 |
| `netguard priv mac-rotate` | 立即更换 STA 上行 MAC |
| `netguard accel plus on\|off` | 加速极限项 |
| `netguard learn on\|off` | 隐私獾学习开关 |
| `netguard block\|allow <域名>` | 手动拦/放 |
| `netguard update [all\|chnroute\|gfwlist\|ads]` | 规则更新 |
| `netguard reload` | 重建全部规则 |

---

## 九、故障排查（新增）

| 现象 | 排查 |
|---|---|
| `clash: stopped` | `netguard clash sub` 看订阅是否下载成功；`tail /var/run/netguard/clash.log` |
| `clash API: 不可达` | 端口是否被占用；`clash_secret` 是否与 API 请求一致 |
| 节点列表为空 | 订阅格式不是 Clash 格式（SSR/V2Ray 原生订阅需用 subconverter 转换） |
| 测速全部 0 分 | `bench_url` 在你网络下不可达；换成 `https://www.baidu.com` 之类 |
| 测速后网络变差 | 说明被测节点实际更差，调大 `bench_tolerance` 或关 `bench_switch` 只观察 |
| 切节点后短暂断网 | 正常，ssr 后端会重启 redir（约 1–2 秒）；clash 后端无感 |
| SQM 开了没效果 | `accel_sqm_down/up` 填错；按 `speedtest` 实测值 × 0.85 |
| 双线路只有一条在跑 | `mwan3 status` 看 wwan 是否为 online；多半是邻居 WiFi 密码错或信号太弱 |
| 配完上不了网 | 大概率 LAN 与邻居同网段；先 `netguard wan rollback`，再改 LAN 网段重来 |
| WiFi 那条跑满就断流 | 单射频 STA/AP 互抢空口；加一个 USB 无线网卡或换双射频设备 |
| 游戏还是高 ping | 先看 `netguard accel status` 的 SQM 是否生效；再确认端口是否在直连列表 |

---

## 十、双线路：接入 + 负载均衡（**不是**带宽叠加）

### 先把话说清楚

| 你可能期待的 | 实际能做到 |
|---|---|
| 两条线合成一条更粗的管道，单线程下载速度 = A+B | ❌ 做不到。单条 TCP 连接只能走一条线路，速度上限 = max(A, B) |
| 多设备/多线程并发时总带宽变大 | ✅ 能做到，这就是 mwan3 的负载均衡 |
| 把两条线真正"绑"成一条 | ⚠️ 只有 **MPTCP** 能做到，且**服务器端必须支持**；公网服务基本都不支持，实际不可行 |

所以你能得到的效果是：**4 个视频同时播、多个下载任务并行时，总吞吐接近 A+B；但单个大文件下载仍然只跑最快那条线的速度。** 这已经是家用条件下能做到的极限。

### 硬性前提（缺一不可）

1. **你有权使用这两条线路。** 隔壁的 WiFi 需要对方明确同意（分摊费用、亲友共用都可以），未经允许接入他人网络不是技术问题而是法律问题；把聚合后的网络再对外广播，等于把别人的带宽转供出去，风险更大。
2. **设备有 ≥2 个射频**（2.4G + 5G）。用 2.4G 做 STA 连邻居、5G 做 AP 广播，或反过来。单射频设备上 STA 与 AP 抢同一个空口，实测吞吐通常掉 50% 以上，做聚合得不偿失。
3. **LAN 网段不能和邻居冲突。** 邻居大概率也是 `192.168.1.0/24`，你必须先把自己的 LAN 改成 `192.168.88.1/24` 之类，否则路由直接错乱。
4. **接受双 NAT。** 邻居那层还有一次 NAT，P2P、BT、部分游戏的 NAT 类型会变差。所以默认策略把游戏端口**锁死在你自己的有线线路上**。

### 部署

```sh
# 0) 先看设备和线路值不值得做（不会改任何配置）
netguard wan detect

# 1) 确认 LAN 网段与邻居不同，例如改成 192.168.88.1
uci set network.lan.ipaddr='192.168.88.1'; uci commit network

# 2) 干跑，只打印将执行的 uci 命令
netguard wan dry '邻居SSID' '密码' radio1

# 3) 正式写入（会自动备份 4 个配置文件）
netguard wan setup '邻居SSID' '密码' radio1

# 4) 看结果
netguard wan status
```

生成的策略权重是 **有线 : WiFi = 3 : 1**，即新连接 75% 走你的网线，25% 走邻居 WiFi。WiFi 那条的 health-check 间隔更长（10s）、恢复更慢（up 5），避免它一抖动就把连接甩来甩去。

游戏端口（`game_ports`）被单独写成一条 mwan3 规则，强制走 `wan_only` 策略——**游戏永远只走有线**，不会被分配到高抖动的 WiFi 上。

### 回滚

```sh
netguard wan rollback   # 从备份还原 network/firewall/wireless/mwan3
netguard wan off        # 或只摘掉 wwan 与 mwan3 配置
```

### 什么时候该放弃这条路

- `netguard wan detect` 显示只有 1 个射频 → 吞吐腰斩，不如不聚合；
- `iw dev wlanX link` 的 signal 低于 **-70dBm**，或 bitrate < 100Mbit/s → 这条腿贡献太小，还会因抖动拖慢分流决策；
- 邻居网络本身很卡（晚高峰掉到几兆）→ 加权到 1 份仍会拖累 25% 的连接；
- 你主要需求是"单个大文件下得快"→ 该做的是换更快的单线，而不是聚合。

### 关于"再转发一个 WiFi"

AP 广播和 STA 上行可以同时存在（这就是上面 2.4G/5G 分工的意义），但请只给自己的设备用。把聚合后的网络再以公开 SSID 广播给他人，会让"使用他人网络"这件事变成"转售他人网络"，性质和风险都变了。

## 十一、已知限制

- **测速是抽样**：单次 5 个样本，抖动大时排名不稳定；提高 `bench_rounds` 更准但更慢。
- **"当地最好"是路由器视角**：不等于你手机/PC 到目标站点的最优路径。
- **SSR 已过时**：流加密无前向保密、协议特征明显；新部署建议 Clash 后端 + VLESS/Reality/Hysteria2。
- **DNS 级拦截**拦不住 IP 直连与 DoH。
- **隐私獾是启发式**：多标签页会把第三方归到错误的"第一方"，所以第一方永不拦、阈值默认 3。
- **加速层不改物理带宽**：所有"提速"都建立在"原来没跑满"的前提上。
- **双线路是分流不是叠加**：单条 TCP 连接的速度上限永远是较快的单条线路。
- **RPS 在单核设备上无效**：软中断本来就只有一颗核可跑，代码会直接跳过并记日志。
- **隐私层的 IPv6 拦截只管转发**：只挡 lan→wan 的 IPv6，路由器本机自己的 IPv6 出站不受影响。

---

## 十二、自测

```sh
sh tests/run-tests.sh
```

覆盖：跨站追踪识别、阈值升降级、第一方保护、三种规则格式归一化、评分算法（中位数/抖动/丢包/速度并入）、游戏端口集合生成、clash config.yaml 关键段生成。当前：**ALL TESTS PASSED**。

License: MIT