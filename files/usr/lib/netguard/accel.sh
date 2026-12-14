#!/bin/sh
# SPDX-License-Identifier: MIT
# 加速层：只做「确实有效」的内核/DNS/QoS 优化，不做虚假的带宽叠加
#  - BBR + fq：高延迟/丢包链路上提升实际吞吐
#  - TFO：减少握手 RTT
#  - conntrack/socket 上限：高并发多线程下载不丢连接
#  - DNS 缓存：降低解析延迟（对页面首开生效）
#  - SQM(cake)：抗 bufferbloat，这是唯一真正意义上的「游戏加速」

NG_SYSCTL="${NG_SYSCTL:-/etc/sysctl.d/99-netguard.conf}"
NG_ACCEL_BAK="${NG_STATE:-/var/lib/netguard}/accel.bak"
NG_RPS_BAK="${NG_STATE:-/var/lib/netguard}/accel.rps.bak"

ng_accel_apply() {
	ng_is accel_enable 1 || return 0
	ng_accel_sysctl
	ng_accel_rps
	ng_accel_dns
	ng_accel_sqm
	ng_log "accel 已应用"
}

ng_accel_sysctl() {
	local avail

	ng_is accel_bbr 1 && modprobe tcp_bbr 2>/dev/null
	avail=$(cat /proc/sys/net/ipv4/tcp_allowed_congestion_control 2>/dev/null)
	if ng_is accel_bbr 1; then
		case " $avail " in
		*" bbr "*) : ;;
		*) ng_warn "内核未提供 bbr，仅应用其他优化"; ng_is accel_bbr 0 ;;
		esac
	fi

	mkdir -p /etc/sysctl.d
	{
		echo "# netguard accel - 关闭加速请删除本文件"
		if ng_is accel_bbr 1; then
			echo "net.ipv4.tcp_congestion_control=bbr"
			echo "net.core.default_qdisc=fq"
		fi
		ng_is accel_tfo 1 && echo "net.ipv4.tcp_fastopen=3"
		ng_is accel_conntrack 1 && echo "net.netfilter.nf_conntrack_max=$(ng_g accel_conntrack_max 65536)"
		ng_is accel_conntrack 1 && echo "net.netfilter.nf_conntrack_tcp_timeout_established=7200"
		echo "net.ipv4.tcp_slow_start_after_idle=0"
		echo "net.ipv4.tcp_notsent_lowat=16384"
		echo "net.core.somaxconn=1024"
		echo "net.ipv4.ip_local_port_range=10240 65000"

		# --- 极限项（accel_plus=1 才生效，逐项可关）---
		if ng_is accel_plus 0; then
			# PPPoE/隧道下 PMTU 黑洞会让大包永远重传，探针自动降 MTU
			ng_is accel_mtu 1 && echo "net.ipv4.tcp_mtu_probing=1"
			# 连接表分桶数：默认 16384 在高并发时哈希碰撞严重
			if ng_is accel_conntrack 1; then
				echo "net.netfilter.nf_conntrack_buckets=$(ng_g accel_conntrack_buckets 16384)"
			fi
			# 软中断积压：千兆以上线速时需要更大 backlog 才不丢包
			if ng_is accel_backlog 1; then
				echo "net.core.netdev_max_backlog=4096"
				echo "net.core.netdev_budget=600"
				echo "net.core.rps_sock_flow_entries=8192"
			fi
			# 收发缓冲上限：高 BDP 链路（跨境、卫星）下窗口才能真正放大
			if ng_is accel_rmem 1; then
				echo "net.core.rmem_max=16777216"
				echo "net.core.wmem_max=16777216"
				echo "net.ipv4.tcp_rmem=4096 87380 16777216"
				echo "net.ipv4.tcp_wmem=4096 65536 16777216"
			fi
		fi
	} > "$NG_SYSCTL"

	sysctl -p "$NG_SYSCTL" >/dev/null 2>&1
	ng_log "内核网络参数已优化（bbr=$(ng_g accel_bbr 1) tfo=$(ng_g accel_tfo 1)）"
}

# RPS/XPS：把网卡软中断摊到多核，单核打满时这是唯一能救吞吐的手段
ng_accel_rps() {
	local n mask ifc f orig
	ng_is accel_plus 0 || return 0
	ng_is accel_rps 1 || return 0
	n=$(nproc 2>/dev/null || echo 1)
	case "$n" in '' | *[!0-9]*) n=1 ;; esac
	[ "$n" -gt 8 ] && n=8
	[ "$n" -gt 1 ] || { ng_log "单核设备，跳过 RPS/XPS"; return 0; }
	mask=$(printf '%x' $(( (1 << n) - 1 )))

	# 只在第一次记录原值，避免二次运行把「已改过的值」当原值存下来
	if [ ! -f "$NG_RPS_BAK" ]; then
		: > "$NG_RPS_BAK"
		for ifc in $(ng_lan_ifaces) $(ng_wan_iface); do
			for f in /sys/class/net/"$ifc"/queues/rx-*/rps_cpus \
				/sys/class/net/"$ifc"/queues/tx-*/xps_cpus; do
				[ -f "$f" ] && [ -w "$f" ] || continue
				orig=$(cat "$f" 2>/dev/null)
				printf '%s\t%s\n' "$f" "$orig" >> "$NG_RPS_BAK"
			done
		done
	fi

	awk -F'\t' 'NF { print $1 }' "$NG_RPS_BAK" | while read -r f; do
		[ -w "$f" ] && echo "$mask" > "$f" 2>/dev/null
	done
	ng_log "RPS/XPS 掩码已设为 $mask（$(wc -l < "$NG_RPS_BAK" 2>/dev/null || echo 0) 个队列）"
}

ng_accel_rps_off() {
	[ -f "$NG_RPS_BAK" ] || return 0
	awk -F'\t' 'NF { print $1 " " $2 }' "$NG_RPS_BAK" | while read -r f v; do
		[ -w "$f" ] && echo "$v" > "$f" 2>/dev/null
	done
	rm -f "$NG_RPS_BAK"
	ng_log "RPS/XPS 已还原"
}

ng_accel_dns() {
	local cur
	ng_is accel_dns 1 || return 0
	[ -f "$NG_ACCEL_BAK" ] || {
		cur=$(uci -q get 'dhcp.@dnsmasq[0].cachesize')
		printf 'dnsmasq_cachesize=%s\n' "${cur:-150}" > "$NG_ACCEL_BAK"
	}
	uci set 'dhcp.@dnsmasq[0].cachesize'="$(ng_g accel_dns_cache 4000)"
	uci commit dhcp
	/etc/init.d/dnsmasq reload >/dev/null 2>&1
	ng_log "dnsmasq 缓存提升到 $(ng_g accel_dns_cache 4000)"
}

ng_accel_sqm() {
	local ifc
	ng_is accel_sqm 1 || return 0
	ifc=$(ng_g accel_sqm_iface '')
	[ -n "$ifc" ] || ifc=$(ng_wan_iface)
	[ -f "$NG_ACCEL_BAK.sqm" ] || cp /etc/config/sqm "$NG_ACCEL_BAK.sqm" 2>/dev/null

	uci -q get 'sqm.@queue[0]' >/dev/null 2>&1 || uci set 'sqm.@queue[0]'='queue'
	uci set 'sqm.@queue[0].enabled'='1'
	uci set 'sqm.@queue[0].interface'="$ifc"
	uci set 'sqm.@queue[0].download'="$(ng_g accel_sqm_down 100000)"
	uci set 'sqm.@queue[0].upload'="$(ng_g accel_sqm_up 20000)"
	uci set 'sqm.@queue[0].script'='piece_of_cake.qos'
	uci set 'sqm.@queue[0].qdisc'='cake'
	uci set 'sqm.@queue[0].linklayer'='ethernet'
	uci commit sqm
	/etc/init.d/sqm restart >/dev/null 2>&1
	ng_log "SQM(cake) 已启用：$ifc down=$(ng_g accel_sqm_down 100000)kbit up=$(ng_g accel_sqm_up 20000)kbit"
}

ng_accel_off() {
	rm -f "$NG_SYSCTL"
	ng_accel_rps_off
	sysctl -w net.ipv4.tcp_congestion_control="$(ng_g accel_restore_cc cubic)" >/dev/null 2>&1
	sysctl -w net.ipv4.tcp_fastopen=0 >/dev/null 2>&1
	sysctl -w net.ipv4.tcp_slow_start_after_idle=1 >/dev/null 2>&1

	if [ -f "$NG_ACCEL_BAK" ]; then
		dnsmasq_cachesize=""
		. "$NG_ACCEL_BAK"
		[ -n "$dnsmasq_cachesize" ] && uci set 'dhcp.@dnsmasq[0].cachesize'="$dnsmasq_cachesize"
		uci commit dhcp
		/etc/init.d/dnsmasq reload >/dev/null 2>&1
		rm -f "$NG_ACCEL_BAK"
	fi

	if [ -f "$NG_ACCEL_BAK.sqm" ]; then
		cp "$NG_ACCEL_BAK.sqm" /etc/config/sqm
		rm -f "$NG_ACCEL_BAK.sqm"
		/etc/init.d/sqm restart >/dev/null 2>&1
	fi
	ng_log "accel 已关闭并回滚"
}

ng_accel_status() {
	printf '加速总开关 : %s\n' "$(ng_g accel_enable 0)"
	printf '拥塞控制   : %s (可用: %s)\n' \
		"$(cat /proc/sys/net/ipv4/tcp_congestion_control 2>/dev/null)" \
		"$(cat /proc/sys/net/ipv4/tcp_allowed_congestion_control 2>/dev/null)"
	printf 'TFO        : %s\n' "$(cat /proc/sys/net/ipv4/tcp_fastopen 2>/dev/null)"
	printf 'conntrack  : %s\n' "$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null)"
	printf 'dnsmasq缓存: %s\n' "$(uci -q get 'dhcp.@dnsmasq[0].cachesize')"
	printf 'SQM        : %s\n' "$([ "$(uci -q get 'sqm.@queue[0].enabled')" = "1" ] && echo "enabled $(uci -q get 'sqm.@queue[0].interface')" || echo off)"
	printf '游戏直连端口: %s\n' "$(ng_g game_ports '未设置')"
	printf '极限项     : %s (mtu=%s rps=%s backlog=%s rmem=%s buckets=%s)\n' \
		"$(ng_g accel_plus 0)" "$(ng_g accel_mtu 1)" "$(ng_g accel_rps 1)" \
		"$(ng_g accel_backlog 1)" "$(ng_g accel_rmem 1)" "$(ng_g accel_conntrack_buckets 16384)"
}
