#!/bin/sh
# SPDX-License-Identifier: MIT
# netguard - 公共函数

NG_RUN=/var/run/netguard
NG_STATE=/var/lib/netguard
NG_ETC=/etc/netguard
NG_RULES="$NG_ETC/rules"
NG_LISTS="$NG_STATE/lists"
NG_BADGER="$NG_STATE/badger"
NG_LIB=/usr/lib/netguard
NG_TMP=/tmp/netguard
NG_DNS_LOG=$NG_TMP/dns.log
NG_DNS_CONF=/tmp/dnsmasq.d/netguard.conf
NG_FW_TABLE=netguard

ng_log()  { logger -t netguard "$*" 2>/dev/null; }
ng_warn() { logger -t netguard -p user.warn "$*" 2>/dev/null; }
ng_err()  { logger -t netguard -p user.err "$*" 2>/dev/null; }
ng_say()  { printf '%s\n' "$*"; }

# 读取 netguard.global.<key>，为空时返回默认值
ng_g() {
	local v
	v=$(uci -q get "netguard.global.$1")
	[ -n "$v" ] || v="$2"
	printf '%s' "$v"
}

ng_is() { [ "$(ng_g "$1" "$2")" = "1" ]; }

ng_nodes() {
	uci -q show netguard 2>/dev/null | sed -n 's/^netguard\.\([^.=]*\)=node$/\1/p'
}

# 返回第一个启用的节点名
ng_node_active() {
	local n a
	a=$(uci -q get netguard.global.active_node)
	if [ -n "$a" ]; then
		[ -n "$(uci -q get "netguard.$a.server")" ] && { printf '%s' "$a"; return 0; }
	fi
	for n in $(ng_nodes); do
		[ "$(uci -q get "netguard.$n.enabled")" = "0" ] && continue
		[ -n "$(uci -q get "netguard.$n.server")" ] && { printf '%s' "$n"; return 0; }
	done
	return 1
}

ng_init_dirs() {
	mkdir -p "$NG_RUN" "$NG_STATE" "$NG_LISTS" "$NG_BADGER" "$NG_STATE/bench" "$NG_TMP" /tmp/dnsmasq.d
	[ -f "$NG_DNS_LOG" ] || : > "$NG_DNS_LOG"
	chmod 644 "$NG_DNS_LOG" 2>/dev/null
	[ -f "$NG_BADGER/observe.tsv" ] || : > "$NG_BADGER/observe.tsv"
	[ -f "$NG_BADGER/nav.tsv" ] || : > "$NG_BADGER/nav.tsv"
}

ng_lan_ifaces() {
	local cfg d
	cfg=$(ng_g lan_ifaces '')
	if [ -n "$cfg" ]; then printf '%s' "$(printf '%s' "$cfg" | tr ',' ' ')"; return; fi
	d=$(uci -q get network.lan.device)
	[ -n "$d" ] || d=$(uci -q get network.lan.ifname)
	[ -n "$d" ] || d=br-lan
	printf '%s' "$(printf '%s' "$d" | tr ',' ' ')"
}

ng_wan_iface() {
	local d
	d=$(uci -q get network.wan.device)
	[ -n "$d" ] || d=$(uci -q get network.wan.ifname)
	[ -n "$d" ] || d=eth1
	printf '%s' "$d"
}

ng_pid_alive() {
	local pid
	[ -f "$1" ] || return 1
	pid=$(cat "$1" 2>/dev/null)
	[ -n "$pid" ] || return 1
	kill -0 "$pid" 2>/dev/null
}

ng_kill_pidfile() {
	local pid
	[ -f "$1" ] || return 0
	pid=$(cat "$1" 2>/dev/null)
	[ -n "$pid" ] && kill "$pid" 2>/dev/null
	rm -f "$1"
}

ng_json_esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

ng_md5() {
	if command -v md5sum >/dev/null 2>&1; then md5sum | awk '{print $1}';
	else cksum | awk '{print $1"-"$2}'; fi
}