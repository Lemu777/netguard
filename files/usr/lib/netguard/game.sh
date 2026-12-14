#!/bin/sh
# SPDX-License-Identifier: MIT
# 游戏加速：把游戏端口从代理里摘出来走直连（避免跨境抖动），配合 SQM 抗 bufferbloat

ng_game_list() {
	local cfg n
	cfg=$(ng_g game_ports '')
	ng_say "game_ports: ${cfg:-未设置}"
	for n in $(uci -q show netguard 2>/dev/null | sed -n 's/^netguard\.\([^.=]*\)=game$/\1/p'); do
		[ "$(uci -q get "netguard.$n.enabled")" = "0" ] && continue
		printf '  %-16s %-10s %s\n' "$(uci -q get "netguard.$n.name")" \
			"$(uci -q get "netguard.$n.proto")" "$(uci -q get "netguard.$n.ports")"
	done
}

ng_game_add() { # name ports [proto]
	local name="$1" ports="$2" proto="${3:-tcp+udp}"
	[ -n "$name" ] && [ -n "$ports" ] || { ng_err "用法: netguard game add <名字> <端口,如 3074-3080>"; return 1; }
	uci set "netguard.$name=game"
	uci set "netguard.$name.name=$name"
	uci set "netguard.$name.ports=$ports"
	uci set "netguard.$name.proto=$proto"
	uci set "netguard.$name.enabled=1"
	uci commit netguard
	ng_say "已添加游戏规则 $name ($proto $ports)，执行 netguard reload 生效"
}

ng_game_ports_all() {
	local p out=""
	out="$(ng_g game_ports '')"
	for p in $(uci -q show netguard 2>/dev/null | sed -n 's/^netguard\.\([^.=]*\)=game$/\1/p'); do
		[ "$(uci -q get "netguard.$p.enabled")" = "0" ] && continue
		out="$out $(uci -q get "netguard.$p.ports" | tr ',' ' ')"
	done
	printf '%s' "$out"
}
