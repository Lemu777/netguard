#!/bin/sh
# SPDX-License-Identifier: MIT
# 透明代理：nftables(fw4) 优先，iptables(fw3) 兜底

ng_fw_backend() {
	if [ -d /usr/share/fw4 ] && command -v nft >/dev/null 2>&1; then echo nft; return; fi
	if command -v iptables >/dev/null 2>&1; then echo iptables; return; fi
	if command -v nft >/dev/null 2>&1; then echo nft; return; fi
	echo none
}

ng_fw_bypass_elements() {
	cat <<'EOF'
0.0.0.0/8
10.0.0.0/8
100.64.0.0/10
127.0.0.0/8
169.254.0.0/16
172.16.0.0/12
192.0.0.0/24
192.168.0.0/16
224.0.0.0/4
240.0.0.0/4
255.255.255.255/32
EOF
	local n ip
	n=$(ng_node_active 2>/dev/null)
	if [ -n "$n" ]; then
		ip=$(uci -q get "netguard.$n.server")
		[ -n "$ip" ] && echo "$ip/32"
	fi
	for ip in $(ng_g bypass_cidr '' | tr ',' ' '); do echo "$ip"; done
}

# 游戏端口 -> nft 集合元素（"3074, 3478-3480"）
ng_fw_game_ports() {
	ng_game_ports_all | tr ',' ' ' | awk '{
		for (i = 1; i <= NF; i++) printf "%s%s", (n++ ? ", " : ""), $i
	}'
}

# 生成一个 IPv4 interval 集合
ng_fw_emit_set() {
	awk -v name="$1" '
		NF { e[++n] = $1 }
		END {
			printf "  set %s {\n    type ipv4_addr\n    flags interval\n    auto-merge\n", name
			if (n == 0) { printf "    elements = { }\n  }\n"; exit 0 }
			printf "    elements = {\n"
			for (i = 1; i <= n; i++) printf "      %s%s\n", e[i], (i < n ? "," : "")
			printf "    }\n  }\n"
		}' "$2"
}

ng_fw_apply_nft() {
	local out="$NG_RUN/fw.nft" lan redir directf gports
	lan=$(ng_lan_ifaces)
	redir=$(ng_redir_port)
	gports=$(ng_fw_game_ports)

	ng_fw_bypass_elements | sort -u > "$NG_RUN/bypass.list"
	directf=""
	if [ "$(ng_g route_mode chnroute)" = "chnroute" ] && [ -s "$NG_LISTS/chnroute.list" ]; then
		directf="$NG_LISTS/chnroute.list"
	fi

	{
		printf 'table inet %s\n' "$NG_FW_TABLE"
		printf 'delete table inet %s\n' "$NG_FW_TABLE"
		printf 'table inet %s {\n' "$NG_FW_TABLE"
		printf '  set lanifs {\n    type ifname\n    elements = { %s }\n  }\n' \
			"$(printf '%s' "$lan" | awk '{for (i = 1; i <= NF; i++) printf "%s\"%s\"", (n++ ? ", " : ""), $i}')"
		ng_fw_emit_set bypass4 "$NG_RUN/bypass.list"
		if [ -n "$directf" ]; then
			sort -u "$directf" | awk 'NF && $1 !~ /^#/' > "$NG_RUN/direct.list"
			ng_fw_emit_set direct4 "$NG_RUN/direct.list"
		else
			printf '  set direct4 {\n    type ipv4_addr\n    flags interval\n  }\n'
		fi
		printf '  chain pre {\n'
		printf '    type nat hook prerouting priority -110; policy accept;\n'
		printf '    iifname != @lanifs return\n'
		printf '    fib daddr type local return\n'
		printf '    ip daddr @bypass4 return\n'
		printf '    ip daddr @direct4 return\n'
		if [ -n "$gports" ]; then
			printf '    udp dport { %s } return\n' "$gports"
			printf '    tcp dport { %s } return\n' "$gports"
		fi
		printf '    meta l4proto tcp redirect to :%s\n' "$redir"
		if ng_is udp_relay 0; then
			printf '    meta l4proto udp udp dport != 53 redirect to :%s\n' "$redir"
		fi
		printf '  }\n}\n'
	} > "$out"

	if nft -f "$out" 2>"$NG_RUN/fw.err"; then
		ng_log "nftables 规则已加载 (直连条目 $(wc -l < "$NG_RUN/direct.list" 2>/dev/null || echo 0))"
		return 0
	fi
	ng_err "nftables 加载失败: $(head -3 "$NG_RUN/fw.err" 2>/dev/null | tr '\n' ' ')"
	return 1
}

ng_fw_apply_ipt() {
	local lan redir
	lan=$(ng_lan_ifaces)
	lan=${lan%% *}
	redir=$(ng_redir_port)

	command -v ipset >/dev/null 2>&1 || { ng_err "iptables 模式需要 ipset"; return 1; }

	ipset -q create netguard_bypass hash:net
	ipset -q flush netguard_bypass
	ng_fw_bypass_elements | sort -u | awk 'NF{print "add netguard_bypass "$1}' | ipset -q restore

	ipset -q create netguard_direct hash:net
	ipset -q flush netguard_direct
	if [ -s "$NG_LISTS/chnroute.list" ]; then
		awk 'NF && $1 !~ /^#/ {print "add netguard_direct "$1}' "$NG_LISTS/chnroute.list" | ipset -q restore
	fi

	iptables -t nat -N NETGUARD 2>/dev/null
	iptables -t nat -F NETGUARD
	iptables -t nat -A NETGUARD -m set --match-set netguard_bypass dst -j RETURN
	iptables -t nat -A NETGUARD -m set --match-set netguard_direct dst -j RETURN
	iptables -t nat -A NETGUARD -p tcp -j REDIRECT --to-ports "$redir"
	iptables -t nat -D PREROUTING -i "$lan" -j NETGUARD 2>/dev/null
	iptables -t nat -I PREROUTING -i "$lan" -j NETGUARD
	ng_log "iptables 规则已加载"
	return 0
}

ng_fw_apply() {
	[ "$(ng_g proxy 1)" = "1" ] || { ng_fw_cleanup; return 0; }
	case "$(ng_fw_backend)" in
	nft)      ng_fw_apply_nft ;;
	iptables) ng_fw_apply_ipt ;;
	*)        ng_err "没有可用的 nft/iptables"; return 1 ;;
	esac
}

ng_fw_cleanup() {
	if command -v nft >/dev/null 2>&1; then
		nft delete table inet "$NG_FW_TABLE" 2>/dev/null
	fi
	if command -v iptables >/dev/null 2>&1; then
		iptables -t nat -D PREROUTING -j NETGUARD 2>/dev/null
		iptables -t nat -F NETGUARD 2>/dev/null
		iptables -t nat -X NETGUARD 2>/dev/null
	fi
	if command -v ipset >/dev/null 2>&1; then
		ipset -q destroy netguard_direct 2>/dev/null
		ipset -q destroy netguard_bypass 2>/dev/null
	fi
	rm -f "$NG_RUN/fw.nft"
}

ng_fw_status() {
	local b
	b=$(ng_fw_backend)
	if [ "$b" = "nft" ]; then
		if nft list table inet "$NG_FW_TABLE" >/dev/null 2>&1; then
			printf 'firewall : nft (ruleset 已加载)\n'
		else
			printf 'firewall : nft (未加载)\n'
		fi
	else
		printf 'firewall : %s\n' "$b"
	fi
}
