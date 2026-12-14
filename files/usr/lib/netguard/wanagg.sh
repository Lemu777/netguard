#!/bin/sh
# SPDX-License-Identifier: MIT
# 双线路接入：有线 WAN + WiFi STA(客户端模式) 负载均衡，单 SSID 对外广播
# 注意：这是「按连接分流」(load balancing)，不是「单连接带宽叠加」

WAN_BAK="${NG_STATE:-/var/lib/netguard}/wanagg"
WAN_DRY="${WAN_DRY:-0}"

wan_uci() {
	if [ "$WAN_DRY" = "1" ]; then
		printf '[dry] uci %s\n' "$*"
		return 0
	fi
	uci "$@"
}

wan_log() { ng_log "wanagg: $*"; }

wan_have_mwan3() { [ -x /etc/init.d/mwan3 ]; }
wan_say() { printf '%s\n' "$*"; }

# ---------------- 探测 ----------------
ng_wan_detect() {
	local lan rad sta dev sig rate gw wip

	lan=$(uci -q get network.lan.ipaddr)
	wan_say "== 现有配置 =="
	wan_say "LAN 网段   : ${lan:-未设置}"
	wan_say "WAN 接口   : $(uci -q get network.wan.device || echo 未设置)"
	wan_say "WAN 协议   : $(uci -q get network.wan.proto || echo 未设置)"

	wan_say ""
	wan_say "== 可用无线射频 =="
	for rad in $(uci -q show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.=]*\)=wifi-device$/\1/p'); do
		dev=$(uci -q get "wireless.$rad.path")
		wan_say "  $rad  band=$(uci -q get "wireless.$rad.band")  channel=$(uci -q get "wireless.$rad.channel")  path=${dev:-?}"
	done

	wan_say ""
	wan_say "== STA 客户端模式占用情况 =="
	for sta in $(uci -q show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.=]*\)=wifi-iface$/\1/p'); do
		[ "$(uci -q get "wireless.$sta.mode")" = "sta" ] && \
			wan_say "  $sta  device=$(uci -q get "wireless.$sta.device")  ssid=$(uci -q get "wireless.$sta.ssid")"
	done

	wan_say ""
	wan_say "== 已获取的上行地址 =="
	for gw in wan wwan; do
		wip=$(ubus call "network.interface.$gw" status 2>/dev/null |
			sed -n 's/.*"address": *"\([0-9.]*\)".*/\1/p' | head -1)
		[ -n "$wip" ] && wan_say "  $gw -> $wip"
	done

	if [ -n "$lan" ] && [ -n "$wip" ]; then
		case "$wip" in
		"${lan%.*}.0/24" | "${lan%.*}."*)
			wan_log "警告：上行地址 $wip 与本机 LAN $lan 可能同网段，会导致路由环/不通"
			;;
		esac
	fi

	wan_say ""
	wan_say "== 判断建议 =="
	wan_say "  · 射频数 >= 2：可用 2.4G 做 STA 连邻居、5G 做 AP 广播（推荐）"
	wan_say "  · 只有 1 个射频：STA 与 AP 抢同一空口，实测吞吐通常掉 50% 以上"
	wan_say "  · 连上后执行: iw dev <sta接口> link   看 signal 与 bitrate"
	wan_say "  · signal 低于 -70dBm 或 bitrate < 100Mbit/s 时，这条腿做聚合收益很小"
}

# ---------------- 备份 / 回滚 ----------------
ng_wan_backup() {
	mkdir -p "$WAN_BAK" 2>/dev/null
	local f
	for f in network firewall wireless mwan3; do
		[ -f "/etc/config/$f" ] && cp "/etc/config/$f" "$WAN_BAK/$f.bak"
	done
	wan_log "已备份 network/firewall/wireless/mwan3 到 $WAN_BAK"
}

ng_wan_rollback() {
	local f n=0
	[ -d "$WAN_BAK" ] || { wan_say "没有可回滚的备份"; return 1; }
	for f in network firewall wireless mwan3; do
		[ -f "$WAN_BAK/$f.bak" ] || continue
		cp "$WAN_BAK/$f.bak" "/etc/config/$f"
		n=$((n + 1))
	done
	[ "$n" -gt 0 ] || { wan_say "备份内容为空"; return 1; }
	/etc/init.d/network reload >/dev/null 2>&1
	/etc/init.d/firewall reload >/dev/null 2>&1
	[ -x /etc/init.d/mwan3 ] && /etc/init.d/mwan3 restart >/dev/null 2>&1
	wan_log "已从备份回滚 $n 个配置文件"
	wan_say "已回滚 $n 个配置文件"
}

# ---------------- 生成配置 ----------------
# ng_wan_setup <邻居SSID> <密码> <STA射频> <STA加密方式>
ng_wan_setup() {
	local ssid="$1" key="$2" radio="$3" enc="${4:-psk2}"
	local lan_idx wan_idx ifname

	wan_have_mwan3 || {
		wan_say "未安装 mwan3：opkg update && opkg install mwan3 luci-app-mwan3"
		return 1
	}
	[ -n "$ssid" ] || {
		wan_say "用法: netguard wan setup <邻居SSID> <密码> <射频,如 radio1> [加密方式]"
		return 1
	}
	[ -n "$radio" ] || radio=radio1

	ng_wan_backup

	# 1) WiFi STA 上行接口
	wan_uci set network.wwan=interface
	wan_uci set network.wwan.proto='dhcp'
	wan_uci set network.wwan.metric='20'

	wan_uci set wireless.sta_uplink=wifi-iface
	wan_uci set wireless.sta_uplink.device="$radio"
	wan_uci set wireless.sta_uplink.mode='sta'
	wan_uci set wireless.sta_uplink.ssid="$ssid"
	wan_uci set wireless.sta_uplink.encryption="$enc"
	wan_uci set wireless.sta_uplink.key="$key"
	wan_uci set wireless.sta_uplink.network='wwan'
	wan_uci set wireless.sta_uplink.disabled='0'

	# 2) 把 wwan 并入 wan 防火墙区域（复用已有 masq / mtu_fix）
	wan_idx=$(uci -q show firewall | sed -n "s/^firewall\.\(@zone\[[0-9]*\]\)\.name='wan'$/\1/p" | head -1)
	if [ -n "$wan_idx" ]; then
		wan_uci add_list "firewall.$wan_idx.network=wwan"
	else
		wan_log "未找到名为 wan 的 zone，跳过（请手动在 LuCI 里把 wwan 加入 wan 区域）"
	fi

	# 3) mwan3：两张网卡、两条 member、三个 policy、两条 rule
	#    权重 3:1 —— 新连接 75% 走有线，WiFi 只做补充
	wan_uci set mwan3.wan=interface
	wan_uci set mwan3.wan.enabled='1'
	wan_uci set mwan3.wan.family='ipv4'
	wan_uci set mwan3.wan.reliability='1'
	wan_uci set mwan3.wan.count='1'
	wan_uci set mwan3.wan.timeout='2'
	wan_uci set mwan3.wan.interval='5'
	wan_uci set mwan3.wan.down='3'
	wan_uci set mwan3.wan.up='3'
	wan_uci add_list mwan3.wan.track_ip='223.5.5.5'
	wan_uci add_list mwan3.wan.track_ip='119.29.29.29'

	wan_uci set mwan3.wwan=interface
	wan_uci set mwan3.wwan.enabled='1'
	wan_uci set mwan3.wwan.family='ipv4'
	wan_uci set mwan3.wwan.reliability='1'
	wan_uci set mwan3.wwan.count='1'
	wan_uci set mwan3.wwan.timeout='3'
	wan_uci set mwan3.wwan.interval='10'
	wan_uci set mwan3.wwan.down='3'
	wan_uci set mwan3.wwan.up='5'
	wan_uci add_list mwan3.wwan.track_ip='223.5.5.5'

	wan_uci set mwan3.wan_m1_w3=member
	wan_uci set mwan3.wan_m1_w3.interface='wan'
	wan_uci set mwan3.wan_m1_w3.metric='1'
	wan_uci set mwan3.wan_m1_w3.weight='3'

	wan_uci set mwan3.wwan_m2_w1=member
	wan_uci set mwan3.wwan_m2_w1.interface='wwan'
	wan_uci set mwan3.wwan_m2_w1.metric='2'
	wan_uci set mwan3.wwan_m2_w1.weight='1'

	wan_uci set mwan3.balanced=policy
	wan_uci add_list mwan3.balanced.use_member='wan_m1_w3'
	wan_uci add_list mwan3.balanced.use_member='wwan_m2_w1'

	wan_uci set mwan3.wan_only=policy
	wan_uci add_list mwan3.wan_only.use_member='wan_m1_w3'

	# 先建低延迟规则，再建默认规则（mwan3 按 uci 顺序匹配）
	wan_uci set mwan3.game_rule=rule
	wan_uci set mwan3.game_rule.proto='udp'
	wan_uci set mwan3.game_rule.dest_port="$(ng_g game_ports '3074 3478-3480')"
	wan_uci set mwan3.game_rule.use_policy='wan_only'

	wan_uci set mwan3.default_rule=rule
	wan_uci set mwan3.default_rule.dest_ip='0.0.0.0/0'
	wan_uci set mwan3.default_rule.use_policy='balanced'

	if [ "$WAN_DRY" = "1" ]; then
		wan_say ""
		wan_say "以上为 dry-run，未写入。去掉 WAN_DRY=1 再执行即生效。"
		return 0
	fi

	uci commit network
	uci commit wireless
	uci commit firewall
	uci commit mwan3

	/etc/init.d/network reload >/dev/null 2>&1
	wifi reload >/dev/null 2>&1 || /etc/init.d/network restart >/dev/null 2>&1
	/etc/init.d/firewall reload >/dev/null 2>&1
	/etc/init.d/mwan3 restart >/dev/null 2>&1
	sleep 5

	wan_say "已配置完成，5 秒后用 netguard wan status 查看各线路状态"
	wan_log "双线路负载均衡已启用（weight 3:1）"
}

ng_wan_status() {
	local n s

	if wan_have_mwan3 && [ "$WAN_DRY" != "1" ]; then
		mwan3 status 2>/dev/null | sed -n '/Interface status/,/^$/p' || true
	fi

	wan_say ""
	wan_say "== 接口地址 =="
	for n in wan wwan; do
		s=$(ubus call "network.interface.$n" status 2>/dev/null |
			sed -n 's/.*"address": *"\([0-9.]*\)".*/\1/p' | head -1)
		printf '  %-6s %s\n' "$n" "${s:-无地址}"
	done

	wan_say ""
	wan_say "== 无线上行信号 =="
	for s in $(iw dev 2>/dev/null | sed -n 's/^[[:space:]]*Interface \([^ ]*\)$/\1/p'); do
		iw dev "$s" link 2>/dev/null | grep -E 'Connected to|signal:|tx bitrate:' | sed "s/^/  [$s] /"
	done
}

ng_wan_off() {
	local idx
	wan_log "关闭双线路：移除 wwan 相关配置"
	wan_uci delete network.wwan 2>/dev/null
	wan_uci delete wireless.sta_uplink 2>/dev/null
	for idx in wan wwan balanced wan_only game_rule default_rule wan_m1_w3 wwan_m2_w1; do
		wan_uci delete "mwan3.$idx" 2>/dev/null
	done
	[ "$WAN_DRY" = "1" ] && { wan_say "[dry] 完成"; return 0; }
	uci commit network; uci commit wireless; uci commit mwan3
	/etc/init.d/network reload >/dev/null 2>&1
	/etc/init.d/mwan3 restart >/dev/null 2>&1
	wan_say "已关闭，请确认是否仍需要 mwan3"
}
