#!/bin/sh
# SPDX-License-Identifier: MIT
# Clash / mihomo 后端：订阅、配置生成、进程与 API

[ -n "${NG_CLASH_DIR:-}" ] || NG_CLASH_DIR=/etc/netguard/clash

ng_clash_bin() {
	local b
	b=$(ng_g clash_bin '')
	if [ -n "$b" ] && [ -x "$b" ]; then printf '%s' "$b"; return 0; fi
	for b in /usr/bin/mihomo /usr/bin/clash /usr/bin/clash-meta /usr/sbin/mihomo; do
		[ -x "$b" ] && { printf '%s' "$b"; return 0; }
	done
	return 1
}

ng_providers() {
	uci -q show netguard 2>/dev/null | sed -n 's/^netguard\.\([^.=]*\)=provider$/\1/p'
}

ng_urlesc() {
	printf '%s' "$1" | sed -e 's/%/%25/g' -e 's/ /%20/g' -e 's/#/%23/g' \
		-e 's/&/%26/g' -e 's/?/%3F/g' -e 's|/|%2F|g' -e 's/+/%2B/g'
}

ng_clash_api() {
	local m="$1" p="$2" d="${3:-}" api secret
	api=$(ng_g clash_api '127.0.0.1:9090')
	secret=$(ng_g clash_secret '')
	if [ -n "$secret" ]; then
		if [ -n "$d" ]; then
			curl -s -m 20 -X "$m" -H "Content-Type: application/json" \
				-H "Authorization: Bearer $secret" "http://$api$p" -d "$d"
		else
			curl -s -m 20 -X "$m" -H "Authorization: Bearer $secret" "http://$api$p"
		fi
	else
		if [ -n "$d" ]; then
			curl -s -m 20 -X "$m" -H "Content-Type: application/json" "http://$api$p" -d "$d"
		else
			curl -s -m 20 -X "$m" "http://$api$p"
		fi
	fi
}

ng_clash_alive() {
	ng_clash_api GET /version 2>/dev/null | grep -q '"version"'
}

# 下载订阅到 /etc/netguard/clash/sub/<name>.yaml
ng_clash_fetch() {
	local n url out ua
	ua=$(ng_g clash_ua 'clash.meta')
	mkdir -p "$NG_CLASH_DIR/sub"
	for n in $(ng_providers); do
		[ "$(uci -q get "netguard.$n.enabled")" = "0" ] && continue
		url=$(uci -q get "netguard.$n.url")
		[ -n "$url" ] || { ng_warn "provider $n 未配置 url"; continue; }
		out="$NG_CLASH_DIR/sub/$n.yaml"
		if curl -fsSL -A "$ua" --max-time 90 "$url" -o "$out.tmp" 2>/dev/null && [ -s "$out.tmp" ]; then
			mv "$out.tmp" "$out"
			ng_log "订阅 $n 已更新 ($(wc -c < "$out") 字节)"
		else
			rm -f "$out.tmp"
			ng_err "订阅 $n 下载失败：$url"
		fi
	done
}

ng_clash_gen() {
	local g port sport api secret hcurl hcint p n
	g=$(ng_g clash_group 'PROXY')
	port=$(ng_g clash_redir_port 7892)
	sport=$(ng_g clash_socks_port 7891)
	api=$(ng_g clash_api '127.0.0.1:9090')
	secret=$(ng_g clash_secret '')
	hcurl=$(ng_g bench_url 'http://www.gstatic.com/generate_204')

	mkdir -p "$NG_CLASH_DIR/sub"
	n=0
	for p in $(ng_providers); do
		[ "$(uci -q get "netguard.$p.enabled")" = "0" ] && continue
		n=$((n + 1))
	done
	[ "$n" -gt 0 ] || { ng_err "未配置可用的 clash 订阅（config provider）"; return 1; }

	{
		printf 'mixed-port: %s\n' "$sport"
		printf 'redir-port: %s\n' "$port"
		printf 'allow-lan: false\n'
		printf 'bind-address: 127.0.0.1\n'
		printf 'mode: rule\n'
		printf 'log-level: %s\n' "$(ng_g clash_loglevel warning)"
		printf 'ipv6: false\n'
		printf 'unified-delay: true\n'
		printf 'tcp-concurrent: true\n'
		printf 'find-process-mode: "off"\n'
		printf 'external-controller: %s\n' "$api"
		printf 'secret: "%s"\n' "$secret"
		printf 'dns:\n  enable: false\n'
		printf 'profile:\n  store-selected: true\n  store-fake-ip: false\n'
		printf 'proxy-providers:\n'
		for p in $(ng_providers); do
			[ "$(uci -q get "netguard.$p.enabled")" = "0" ] && continue
			printf '  %s:\n' "$p"
			printf '    type: file\n'
			printf '    path: ./sub/%s.yaml\n' "$p"
			printf '    health-check:\n      enable: true\n      url: %s\n      interval: 300\n' "$hcurl"
		done
		printf 'proxy-groups:\n'
		printf '  - name: %s\n    type: select\n    use:\n' "$g"
		for p in $(ng_providers); do
			[ "$(uci -q get "netguard.$p.enabled")" = "0" ] && continue
			printf '      - %s\n' "$p"
		done
		printf '  - name: AUTO\n    type: url-test\n    use:\n'
		for p in $(ng_providers); do
			[ "$(uci -q get "netguard.$p.enabled")" = "0" ] && continue
			printf '      - %s\n' "$p"
		done
		printf '    url: %s\n    interval: 300\n    tolerance: 50\n' "$hcurl"
		printf 'rules:\n'
		if ng_is game_proxy 0; then
			printf '  - DST-PORT,%s,%s\n' "$(ng_g game_ports '3074' | tr ' ' ',' )" "$g"
		fi
		printf '  - GEOIP,CN,DIRECT\n'
		printf '  - MATCH,%s\n' "$g"
	} > "$NG_CLASH_DIR/config.yaml"
	ng_log "clash 配置已生成"
}

ng_clash_start() {
	local bin
	[ "$(ng_backend)" = "clash" ] || return 0
	bin=$(ng_clash_bin) || { ng_err "未找到 mihomo/clash 二进制"; return 1; }
	ng_clash_gen || return 1
	ng_pid_alive "$NG_RUN/clash.pid" && return 0
	"$bin" -d "$NG_CLASH_DIR" -f "$NG_CLASH_DIR/config.yaml" \
		>> "$NG_RUN/clash.log" 2>&1 &
	echo $! > "$NG_RUN/clash.pid"
	sleep 2
	ng_pid_alive "$NG_RUN/clash.pid" || {
		ng_err "clash 启动失败，见 $NG_RUN/clash.log"
		return 1
	}
	ng_log "clash 已启动 (redir $(ng_redir_port) / socks $(ng_socks_port))"
	return 0
}

ng_clash_stop() {
	ng_kill_pidfile "$NG_RUN/clash.pid"
}

ng_clash_nodes() {
	ng_clash_api GET "/proxies/$(ng_urlesc "$(ng_g clash_group 'PROXY')")" |
		sed -n 's/.*"all":\[\([^]]*\)\].*/\1/p' |
		tr ',' '\n' | sed -e 's/^"//' -e 's/"$//' -e '/^DIRECT$/d' -e '/^REJECT$/d' -e '/^$/d'
}

ng_clash_now() {
	ng_clash_api GET "/proxies/$(ng_urlesc "$(ng_g clash_group 'PROXY')")" |
		sed -n 's/.*"now":"\([^"]*\)".*/\1/p'
}

ng_clash_delay() { # name url timeout_s -> ms
	ng_clash_api GET "/proxies/$(ng_urlesc "$1")/delay?url=$(ng_urlesc "$2")&timeout=$(( $3 * 1000 ))" |
		sed -n 's/.*"delay"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p'
}

ng_clash_select() { # group name
	ng_clash_api PUT "/proxies/$(ng_urlesc "$1")" "{\"name\":\"$2\"}" >/dev/null
}

ng_clash_status() {
	local now
	if ng_pid_alive "$NG_RUN/clash.pid"; then
		printf 'clash    : running (pid %s)\n' "$(cat "$NG_RUN/clash.pid")"
	else
		printf 'clash    : stopped\n'
		return 0
	fi
	if ng_clash_alive; then
		now=$(ng_clash_now)
		printf 'clash API: ok, 当前节点 %s\n' "${now:--}"
		printf 'clash 节点: %s 个\n' "$(ng_clash_nodes | wc -l)"
	else
		printf 'clash API: 不可达\n'
	fi
}
