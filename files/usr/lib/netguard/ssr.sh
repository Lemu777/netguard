#!/bin/sh
# SPDX-License-Identifier: MIT
# SSR 节点：配置生成、进程管理、健康检查

ng_ssr_bin_ok() {
	command -v ssr-redir >/dev/null 2>&1 && command -v ssr-local >/dev/null 2>&1
}

ng_node_bool() {
	[ "$(uci -q get "netguard.$1.$2")" = "1" ] && echo true || echo false
}

# ng_ssr_json <输出文件> <节点名> <本地端口> <本地地址>
ng_ssr_json() {
	local out="$1" n="$2" lp="$3" la="$4" tmo
	tmo=$(uci -q get "netguard.$n.timeout")
	[ -n "$tmo" ] || tmo=300
	cat > "$out" <<EOF
{
    "server": "$(ng_json_esc "$(uci -q get "netguard.$n.server")")",
    "server_port": $(uci -q get "netguard.$n.server_port" || echo 0),
    "local_address": "$la",
    "local_port": $lp,
    "password": "$(ng_json_esc "$(uci -q get "netguard.$n.password")")",
    "timeout": $tmo,
    "method": "$(uci -q get "netguard.$n.method")",
    "protocol": "$(uci -q get "netguard.$n.protocol")",
    "protocol_param": "$(ng_json_esc "$(uci -q get "netguard.$n.protocol_param")")",
    "obfs": "$(uci -q get "netguard.$n.obfs")",
    "obfs_param": "$(ng_json_esc "$(uci -q get "netguard.$n.obfs_param")")",
    "fast_open": $(ng_node_bool "$n" fast_open)
}
EOF
}

ng_ssr_start() {
	local n redir socks uflag=""

	[ "$(ng_g proxy 1)" = "1" ] || return 0
	n=$(ng_node_active) || { ng_warn "未配置可用的 SSR 节点，跳过代理启动"; return 1; }
	ng_ssr_bin_ok || { ng_err "缺少 ssr-redir/ssr-local，请安装 shadowsocksr-libev"; return 1; }

	redir=$(ng_g redir_port 1234)
	socks=$(ng_g socks_port 1080)
	ng_is udp_relay 0 && uflag="-u"

	ng_ssr_json "$NG_RUN/redir.json" "$n" "$redir" 0.0.0.0
	ng_ssr_json "$NG_RUN/local.json" "$n" "$socks" 127.0.0.1
	ng_ssr_json "$NG_RUN/tunnel.json" "$n" 0 127.0.0.1

	ng_pid_alive "$NG_RUN/redir.pid" || \
		ssr-redir -c "$NG_RUN/redir.json" -f "$NG_RUN/redir.pid" -b 0.0.0.0 $uflag 2>/dev/null
	ng_pid_alive "$NG_RUN/local.pid" || \
		ssr-local -c "$NG_RUN/local.json" -f "$NG_RUN/local.pid" -b 127.0.0.1 -u 2>/dev/null

	sleep 1
	if ng_pid_alive "$NG_RUN/redir.pid"; then
		ng_log "ssr-redir 已启动 (端口 $redir)"
	else
		ng_err "ssr-redir 启动失败，检查节点参数"
		return 1
	fi
	return 0
}

ng_ssr_stop() {
	ng_kill_pidfile "$NG_RUN/redir.pid"
	ng_kill_pidfile "$NG_RUN/local.pid"
	ng_kill_pidfile "$NG_RUN/tunnel.pid"
}

# 通过 socks 端口做一次连通性探测
ng_ssr_check() {
	local socks out
	socks=$(ng_g socks_port 1080)
	command -v curl >/dev/null 2>&1 || return 0
	out=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
		--socks5-hostname "127.0.0.1:$socks" http://www.gstatic.com/generate_204 2>/dev/null)
	[ "$out" = "204" ] && return 0
	return 1
}

ng_ssr_status() {
	local n
	n=$(ng_node_active 2>/dev/null) || n="-"
	if ng_pid_alive "$NG_RUN/redir.pid"; then
		printf 'redir    : running (pid %s)\n' "$(cat "$NG_RUN/redir.pid")"
	else
		printf 'redir    : stopped\n'
	fi
	if ng_pid_alive "$NG_RUN/local.pid"; then
		printf 'socks    : running (pid %s)\n' "$(cat "$NG_RUN/local.pid")"
	else
		printf 'socks    : stopped\n'
	fi
	printf 'node     : %s %s:%s %s/%s/%s\n' "$n" \
		"$(uci -q get "netguard.$n.server")" "$(uci -q get "netguard.$n.server_port")" \
		"$(uci -q get "netguard.$n.method")" "$(uci -q get "netguard.$n.protocol")" \
		"$(uci -q get "netguard.$n.obfs")"
}
