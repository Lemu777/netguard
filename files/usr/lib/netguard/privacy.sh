#!/bin/sh
# SPDX-License-Identifier: MIT
# 隐私强化层（纯增量）
#
# 设计原则：
#  1) 不修改、不删除任何既有功能；只新增规则、新增 uci 项。
#  2) 网络拦截全部放在独立 nft 表 netguard_priv 里，与 fw.sh 的主表互不影响，
#     `nft delete table inet netguard_priv` 就是完整回滚。
#  3) 每项一个开关，默认值见 files/etc/config/netguard；关掉即恢复原状。
#  4) dnsmasq 选项不靠猜：先 `dnsmasq --test` 探测支持再写，不支持就跳过并告警。
#  5) 动手前对每个将被改写的 uci 项做快照，`netguard priv off` 逐项还原
#     （原本不存在的项会被 delete，不会留空 option）。

NG_PRIV_TABLE=netguard_priv
NG_PRIV_BAK="${NG_STATE:-/var/lib/netguard}/priv.bak"
NG_PRIV_RPS_BAK="${NG_STATE:-/var/lib/netguard}/priv.rps.bak"

ng_priv_log() { ng_log "priv: $*"; }

# ---------- uci 快照 / 写入 ----------

ng_priv_snap() { # key
	local f="$NG_PRIV_BAK" v
	mkdir -p "$(dirname "$f")" 2>/dev/null
	grep -q "^$1=" "$f" 2>/dev/null && return 0
	v=$(uci -q get "dhcp.@dnsmasq[0].$1" 2>/dev/null)
	printf '%s=%s\n' "$1" "$v" >> "$f"
}

ng_priv_uci() { # key value
	ng_priv_snap "$1"
	uci set "dhcp.@dnsmasq[0].$1=$2"
}

# dnsmasq 是否认识某个选项（不认识返回 1）
ng_priv_dnsmasq_supports() { # option-line
	local t r
	t=$(mktemp 2>/dev/null) || return 1
	printf '%s\n' "$1" > "$t"
	dnsmasq --test --conf-file="$t" 2>&1 | grep -qiE 'unknown option|bad option|invalid option' && r=1 || r=0
	rm -f "$t"
	return $r
}

ng_priv_dnsmasq_has_dnssec() {
	dnsmasq --version 2>/dev/null | grep -qi 'DNSSEC'
}

# ---------- nft 拦截表 ----------

ng_priv_nft_gen() { # -> stdout
	local lanifs hijack dot v6
	lanifs=$(ng_lan_ifaces)
	hijack=$(ng_g priv_dns_hijack 1)
	dot=$(ng_g priv_dot_block 1)
	v6=$(ng_g priv_ipv6_guard 1)

	printf 'table inet %s\n' "$NG_PRIV_TABLE"
	printf 'delete table inet %s\n' "$NG_PRIV_TABLE"
	printf 'table inet %s {\n' "$NG_PRIV_TABLE"
	printf '  set lanifs {\n    type ifname\n    elements = { %s }\n  }\n' \
		"$(printf '%s' "$lanifs" | awk '{for (i = 1; i <= NF; i++) printf "%s\"%s\"", (n++ ? ", " : ""), $i}')"

	if [ "$hijack" = "1" ]; then
		# 优先级 -111 早于 fw.sh 的 -110，保证客户端指定的外部 DNS 也被拽回本机
		printf '  chain hijack {\n'
		printf '    type nat hook prerouting priority -111; policy accept;\n'
		printf '    iifname != @lanifs return\n'
		printf '    meta nfproto ipv4 udp dport 53 redirect to :53\n'
		printf '    meta nfproto ipv4 tcp dport 53 redirect to :53\n'
		printf '  }\n'
	fi

	printf '  chain guard {\n'
	printf '    type filter hook forward priority -10; policy accept;\n'
	printf '    iifname != @lanifs return\n'
	if [ "$dot" = "1" ]; then
		# 封掉客户端私自 DoT，否则它绕过 dnsmasq 的全部过滤
		printf '    meta l4proto tcp tcp dport 853 counter reject\n'
	fi
	if [ "$v6" = "1" ]; then
		# 透明代理只管 IPv4；放行 IPv6 转发等于留一条完全不过滤的旁路
		printf '    meta nfproto ipv6 counter reject\n'
	fi
	printf '  }\n'
	printf '}\n'
}

ng_priv_nft_apply() {
	local out="$NG_RUN/priv.nft" err="$NG_RUN/priv.err"
	command -v nft >/dev/null 2>&1 || { ng_warn "无 nft，跳过网络层隐私规则"; return 1; }
	ng_priv_nft_gen > "$out" || return 1
	if nft -f "$out" 2>"$err"; then
		ng_priv_log "nft 隐私表已加载"
		return 0
	fi
	ng_warn "nft 隐私表加载失败: $(head -2 "$err" 2>/dev/null | tr '\n' ' ')"
	return 1
}

ng_priv_nft_off() {
	command -v nft >/dev/null 2>&1 || return 0
	nft delete table inet "$NG_PRIV_TABLE" 2>/dev/null
	rm -f "$NG_RUN/priv.nft"
}

ng_priv_nft_on() {
	command -v nft >/dev/null 2>&1 || return 1
	nft list table inet "$NG_PRIV_TABLE" >/dev/null 2>&1
}

# ---------- STA 随机 MAC ----------

ng_priv_mac_apply() {
	local ifc mac
	[ "$(ng_g priv_mac_rand 0)" = "1" ] || return 0
	ifc=sta_uplink
	[ -n "$(uci -q get "wireless.$ifc")" ] || { ng_priv_log "无 $ifc，跳过 MAC 随机化"; return 0; }
	mac=$(ng_priv_mac_gen)
	[ -n "$mac" ] || return 1
	uci set "wireless.$ifc.macaddr=$mac"
	uci commit wireless
	ng_priv_log "STA 上行 MAC 已设为随机值 $mac（重连后生效）"
}

# 本地管理位 + 单播位：第二字节取 2/6/a/e
ng_priv_mac_gen() {
	awk 'BEGIN{
		srand(); 
		printf "02:%02x:%02x:%02x:%02x:%02x\n",
			int(rand()*256), int(rand()*256), int(rand()*256), int(rand()*256), int(rand()*256)
	}'
}

# ---------- 总应用 ----------

ng_priv_apply() {
	local dnssec ecs applied

	[ "$(ng_g priv_enable 0)" = "1" ] || { ng_priv_log "未启用"; return 0; }

	applied=""

	# --- dnsmasq：DNSSEC 验证（防上游投毒/伪造应答）---
	dnssec=$(ng_g priv_dnssec 0)
	if [ "$dnssec" = "1" ]; then
		if ng_priv_dnsmasq_has_dnssec; then
			ng_priv_uci dnssec 1
			applied="$applied dnssec"
		else
			ng_warn "dnsmasq 未编译 DNSSEC，跳过"
		fi
	fi

	# --- dnsmasq：剥离 EDNS Client Subnet（不把内网位置告诉上游）---
	ecs=$(ng_g priv_ecs_strip 0)
	if [ "$ecs" = "1" ]; then
		if ng_priv_dnsmasq_supports 'strip-ecs'; then
			ng_priv_uci strip_ecs 1
			applied="$applied ecs"
		else
			ng_warn "dnsmasq 版本不支持 strip-ecs（需 2.90+），跳过"
		fi
	fi

	[ -n "$applied" ] && { uci commit dhcp; /etc/init.d/dnsmasq reload >/dev/null 2>&1; }

	ng_priv_nft_apply
	ng_priv_mac_apply

	ng_priv_log "已应用（dnsmasq:$applied）"
	return 0
}

ng_priv_off() {
	local k v
	ng_priv_nft_off

	if [ -f "$NG_PRIV_BAK" ]; then
		while IFS='=' read -r k v; do
			[ -n "$k" ] || continue
			if [ -z "$v" ]; then
				uci -q delete "dhcp.@dnsmasq[0].$k" 2>/dev/null
			else
				uci set "dhcp.@dnsmasq[0].$k=$v"
			fi
		done < "$NG_PRIV_BAK"
		uci commit dhcp 2>/dev/null
		rm -f "$NG_PRIV_BAK"
		/etc/init.d/dnsmasq reload >/dev/null 2>&1
	fi

	if [ "$(ng_g priv_mac_rand 0)" = "1" ]; then
		uci -q delete wireless.sta_uplink.macaddr 2>/dev/null
		uci commit wireless 2>/dev/null
	fi
	ng_priv_log "已关闭并还原"
}

# ---------- 状态 ----------

ng_priv_status() {
	printf '隐私总开关 : %s\n' "$(ng_g priv_enable 0)"
	printf 'DNS 劫持   : %s (所有 53/udp,tcp 强制回本机 dnsmasq)\n' "$(ng_g priv_dns_hijack 1)"
	printf 'DoT 封堵   : %s (lan -> wan tcp/853 reject)\n' "$(ng_g priv_dot_block 1)"
	printf 'IPv6 出站  : %s (1=拒绝 lan->wan 的 IPv6 转发)\n' "$(ng_g priv_ipv6_guard 1)"
	printf 'DNSSEC     : %s\n' "$(ng_g priv_dnssec 0)"
	printf 'ECS 剥离   : %s\n' "$(ng_g priv_ecs_strip 0)"
	printf 'STA 随机MAC: %s\n' "$(ng_g priv_mac_rand 0)"
	if ng_priv_nft_on; then
		printf 'nft 表     : 已加载 (%s)\n' "$NG_PRIV_TABLE"
	else
		printf 'nft 表     : 未加载\n'
	fi
	if [ -f "$NG_PRIV_BAK" ]; then
		printf '快照项     : %s 个（priv off 将逐项还原）\n' "$(wc -l < "$NG_PRIV_BAK")"
	fi
}

# ---------- 审计：找出实际在漏的地方 ----------

ng_priv_audit() {
	local ipv6 dotok leak

	printf '== 隐私审计 ==\n'

	if ng_priv_nft_on; then
		printf ' [ok]   nft 隐私表已加载\n'
	else
		printf ' [!!]   nft 隐私表未加载 —— 客户端可自行指定外部 DNS\n'
	fi

	# 客户端能否直连 DoT
	if command -v nc >/dev/null 2>&1; then
		if nc -z -w 2 1.1.1.1 853 2>/dev/null; then
			printf ' [!!]   本机能连 1.1.1.1:853 —— DoT 未封或已放行\n'
		else
			printf ' [ok]   DoT 出站不可达\n'
		fi
	else
		printf ' [--]   无 nc，跳过 DoT 探测\n'
	fi

	# IPv6 旁路
	ipv6=$(ip -6 addr show scope global 2>/dev/null | grep -c 'inet6')
	if [ "${ipv6:-0}" -gt 0 ]; then
		printf ' [!!]   存在 %s 个全局 IPv6 地址；透明代理只覆盖 IPv4，IPv6 属旁路\n' "$ipv6"
		[ "$(ng_g priv_ipv6_guard 1)" = "1" ] && printf '        （已由 guard 链 reject 转发，但本机流量不受限）\n'
	else
		printf ' [ok]   无全局 IPv6 地址\n'
	fi

	# DNS 日志是否落盘明文
	if [ -f "$NG_DNS_LOG" ]; then
		printf ' [--]   DNS 日志 %s（位于 tmpfs，重启即清空，%s 字节）\n' \
			"$NG_DNS_LOG" "$(wc -c < "$NG_DNS_LOG" 2>/dev/null || echo 0)"
	fi

	# DNS 是否被旁路：检查本机 53 监听
	if command -v ss >/dev/null 2>&1 || command -v netstat >/dev/null 2>&1; then
		leak=$( (ss -lnu 2>/dev/null || netstat -lnu 2>/dev/null) | grep -c ':53 ')
		if [ "${leak:-0}" -gt 0 ]; then
			printf ' [ok]   本机 UDP/53 有监听\n'
		else
			printf ' [!!]   本机未监听 UDP/53\n'
		fi
	fi

	# MAC 随机化
	if [ -n "$(uci -q get wireless.sta_uplink.macaddr)" ]; then
		printf ' [ok]   STA 上行 MAC=%s\n' "$(uci -q get wireless.sta_uplink.macaddr)"
	else
		printf ' [--]   STA 上行未启用随机 MAC\n'
	fi

	printf '== 建议 ==\n'
	printf ' 阻断 DoH：把 dns.google / cloudflare-dns.com / dns.quad9.net 加入 block\n'
	printf '            netguard block dns.google && netguard block cloudflare-dns.com\n'
	printf ' 上游可信：proxy_dns 建议指向你自己的节点，而不是本地 ISP DNS\n'
}