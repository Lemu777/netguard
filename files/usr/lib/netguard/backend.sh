#!/bin/sh
# SPDX-License-Identifier: MIT
# 代理后端抽象：ssr（ssr-libev）或 clash（mihomo）

ng_backend() {
	local b
	b=$(ng_g backend 'ssr')
	[ "$b" = "clash" ] || b=ssr
	printf '%s' "$b"
}

ng_redir_port() {
	if [ "$(ng_backend)" = "clash" ]; then
		ng_g clash_redir_port 7892
	else
		ng_g redir_port 1234
	fi
}

ng_socks_port() {
	if [ "$(ng_backend)" = "clash" ]; then
		ng_g clash_socks_port 7891
	else
		ng_g socks_port 1080
	fi
}

ng_proxy_start() {
	[ "$(ng_g proxy 1)" = "1" ] || return 0
	if [ "$(ng_backend)" = "clash" ]; then
		ng_clash_start
	else
		ng_ssr_start
	fi
}

ng_proxy_stop() {
	ng_ssr_stop
	ng_clash_stop
}

ng_proxy_status() {
	if [ "$(ng_backend)" = "clash" ]; then
		ng_clash_status
	else
		ng_ssr_status
	fi
}
