#!/bin/sh
# SPDX-License-Identifier: MIT
# 规则更新：chnroute / gfwlist / 广告规则，支持本地文件与远程 URL

ng_fetch() {
	local url="$1" out="$2" tmp="$2.tmp"

	rm -f "$tmp"
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --max-time 90 "$url" -o "$tmp" 2>/dev/null
	elif command -v uclient-fetch >/dev/null 2>&1; then
		uclient-fetch -q -T 90 -O "$tmp" "$url" 2>/dev/null
	elif command -v wget >/dev/null 2>&1; then
		wget -q -T 90 -O "$tmp" "$url" 2>/dev/null
	else
		ng_err "缺少 curl/uclient-fetch/wget"
		return 1
	fi

	[ -s "$tmp" ] || { rm -f "$tmp"; ng_err "下载失败: $url"; return 1; }

	# gzip 内容自动解压
	if [ "$(head -c 2 "$tmp" | od -An -tx1 | tr -d ' \n')" = "1f8b" ]; then
		gzip -dc "$tmp" > "$tmp.dec" 2>/dev/null && mv "$tmp.dec" "$tmp"
	fi

	mv "$tmp" "$out"
}

ng_update_chnroute() {
	local url out
	url=$(ng_g chnroute_url 'https://raw.githubusercontent.com/misakaio/chnroutes2/master/chnroutes.txt')
	out="$NG_LISTS/chnroute.list"
	ng_fetch "$url" "$out" || return 1
	awk 'NF && $1 !~ /^#/ && $1 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\/[0-9]+$/' "$out" > "$out.tmp"
	mv "$out.tmp" "$out"
	if [ "$(wc -l < "$out")" -lt 100 ]; then
		ng_err "chnroute 条目过少，已忽略"
		return 1
	fi
	ng_log "chnroute 已更新 ($(wc -l < "$out") 条)"
}

ng_update_gfwlist() {
	local url raw out
	url=$(ng_g gfwlist_url 'https://raw.githubusercontent.com/gfwlist/gfwlist/master/gfwlist.txt')
	raw="$NG_LISTS/gfw.raw"
	out="$NG_LISTS/gfw.list"
	ng_fetch "$url" "$raw" || return 1

	# gfwlist 为 base64 的 AdBlock 列表
	base64 -d "$raw" 2>/dev/null | awk -f "$NG_LIB/normalize.awk" | sort -u > "$out.tmp"
	mv "$out.tmp" "$out"
	if [ "$(wc -l < "$out")" -lt 50 ]; then
		ng_err "gfwlist 解析结果过少，已忽略"
		return 1
	fi
	ng_log "gfwlist 已更新 ($(wc -l < "$out") 条)"
}

ng_update_ads() {
	local url out
	url=$(ng_g ads_url 'https://anti-ad.net/domains.txt')
	out="$NG_RULES/ads.txt"
	ng_fetch "$url" "$out.new" || return 1
	awk -f "$NG_LIB/normalize.awk" "$out.new" | sort -u > "$out" 2>/dev/null &&
		rm -f "$out.new"
	if [ "$(wc -l < "$out")" -lt 100 ]; then
		ng_err "广告规则条目过少，已忽略"
		return 1
	fi
	ng_log "广告规则已更新 ($(wc -l < "$out") 条)"
}

ng_update_all() {
	ng_update_chnroute
	ng_update_gfwlist
	ng_update_ads
	ng_rules_build
}
