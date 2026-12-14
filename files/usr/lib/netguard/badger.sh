#!/bin/sh
# SPDX-License-Identifier: MIT
# 隐私獾（DNS 级）：从 dnsmasq 日志学习第三方追踪域名并按阈值拦截

ng_badger_learn_batch() {
	local log="$NG_DNS_LOG" off="$NG_RUN/dns.offset" now size last take

	[ -f "$log" ] || return 0
	now=$(date +%s)
	size=$(wc -c < "$log" 2>/dev/null) || return 0
	[ -n "$size" ] || return 0

	last=0
	[ -f "$off" ] && last=$(cat "$off" 2>/dev/null)
	case "$last" in '' | *[!0-9]*) last=0 ;; esac
	[ "$size" -lt "$last" ] && last=0
	[ "$size" -eq "$last" ] && return 0

	take=$((size - last))
	[ "$take" -gt 1048576 ] && take=1048576

	tail -c "+$((size - take + 1))" "$log" 2>/dev/null |
		awk -v ts="$now" -v known="$NG_BADGER/known.txt" -v navout="$NG_BADGER/nav.tmp" \
			-f "$NG_LIB/learn.awk" >> "$NG_BADGER/observe.tsv"

	echo $((last + take)) > "$off"

	if [ -s "$NG_BADGER/nav.tmp" ]; then
		sort -u "$NG_BADGER/nav.tmp" "$NG_BADGER/nav.tsv" > "$NG_BADGER/nav.new" 2>/dev/null
		mv "$NG_BADGER/nav.new" "$NG_BADGER/nav.tsv"
		: > "$NG_BADGER/nav.tmp"
	fi
}

ng_badger_prune() {
	local cut win
	win=$(ng_g badger_window 7)
	cut=$(( $(date +%s) - win * 86400 ))
	[ -f "$NG_BADGER/observe.tsv" ] || return 0
	awk -F'\t' -v cut="$cut" '$1 + 0 >= cut' "$NG_BADGER/observe.tsv" > "$NG_BADGER/observe.new" 2>/dev/null &&
		mv "$NG_BADGER/observe.new" "$NG_BADGER/observe.tsv"
}

ng_badger_compile() {
	local thr days win
	thr=$(ng_g badger_threshold 3)
	days=$(ng_g badger_expire 30)
	win=$(ng_g badger_window 7)

	awk -v obsf="$NG_BADGER/observe.tsv" -v now="$(date +%s)" \
		-v thr="$thr" -v days="$days" -v win="$win" \
		-f "$NG_LIB/compile.awk" "$NG_BADGER/observe.tsv" "$NG_BADGER/nav.tsv" \
		> "$NG_BADGER/state.tsv.tmp" 2>/dev/null

	[ -s "$NG_BADGER/state.tsv.tmp" ] || : > "$NG_BADGER/state.tsv.tmp"
	mv "$NG_BADGER/state.tsv.tmp" "$NG_BADGER/state.tsv"
	return 0
}

# 归一化本地规则 -> static/allow/block 列表
ng_rules_build() {
	local allow="$NG_RULES/allow.txt"

	[ -f "$NG_LISTS/allow.list" ] || : > "$NG_LISTS/allow.list"
	if [ -f "$allow" ]; then
		awk -f "$NG_LIB/normalize.awk" "$allow" | sort -u > "$NG_LISTS/allow.list"
	fi

	set -- "$NG_RULES"/ads.txt "$NG_RULES"/trackers.txt "$NG_RULES"/custom.txt
	awk -f "$NG_LIB/normalize.awk" "$@" 2>/dev/null | sort -u > "$NG_LISTS/static.list"

	# 自动学习结果
	if ng_is badger 1 && ng_is badger_autoblock 1 && [ -s "$NG_BADGER/state.tsv" ]; then
		awk -F'\t' '$5 == "block" { print $1 }' "$NG_BADGER/state.tsv" | sort -u > "$NG_BADGER/block.raw"
		awk 'NR == FNR { a[$1] = 1; next } !($1 in a)' "$NG_LISTS/allow.list" "$NG_BADGER/block.raw" \
			> "$NG_BADGER/autoblock.list"
	else
		: > "$NG_BADGER/autoblock.list"
	fi

	cat "$NG_LISTS/static.list" "$NG_BADGER/autoblock.list" 2>/dev/null | sort -u > "$NG_LISTS/merged.list"
	awk 'NR == FNR { a[$1] = 1; next } !($1 in a)' "$NG_LISTS/allow.list" "$NG_LISTS/merged.list" \
		> "$NG_LISTS/block.list"

	# 已拦截域名不应作为页面第一方
	cp "$NG_LISTS/block.list" "$NG_BADGER/known.txt"
	return 0
}

ng_badger_block() {
	local d
	d=$(printf '%s' "$1" | awk -f "$NG_LIB/normalize.awk")
	[ -n "$d" ] || { ng_err "域名无效: $1"; return 1; }
	printf '%s\t%d\t%d\t%d\t%s\n' "$d" 99 0 "$(date +%s)" block >> "$NG_BADGER/state.tsv"
	sort -u "$NG_BADGER/state.tsv" -o "$NG_BADGER/state.tsv"
	ng_log "手动拦截 $d"
}

ng_badger_allow() {
	local d
	d=$(printf '%s' "$1" | awk -f "$NG_LIB/normalize.awk")
	[ -n "$d" ] || { ng_err "域名无效: $1"; return 1; }
	printf '%s\n' "$d" >> "$NG_RULES/allow.txt"
	sort -u "$NG_RULES/allow.txt" -o "$NG_RULES/allow.txt"
	grep -v "^$d	" "$NG_BADGER/state.tsv" > "$NG_BADGER/state.new" 2>/dev/null
	[ -s "$NG_BADGER/state.new" ] && mv "$NG_BADGER/state.new" "$NG_BADGER/state.tsv"
	ng_log "已加入白名单 $d"
}

ng_badger_stats() {
	local s b t
	s=$(wc -l < "$NG_BADGER/state.tsv" 2>/dev/null || echo 0)
	b=$(awk -F'\t' '$5 == "block"' "$NG_BADGER/state.tsv" 2>/dev/null | wc -l)
	t=$(awk -F'\t' '$5 == "track"' "$NG_BADGER/state.tsv" 2>/dev/null | wc -l)
	printf 'badger   : 观测域名 %s / 疑似追踪 %s / 已拦截 %s\n' "$s" "$t" "$b"
}

# ---- 学习结果持久化（/var 是 tmpfs，重启会丢） ----
NG_PERSIST=/etc/netguard/state

ng_badger_load() {
	[ "$(ng_g badger_persist 1)" = "1" ] || return 0
	[ -d "$NG_PERSIST" ] || return 0
	[ -f "$NG_PERSIST/state.tsv" ] && cp "$NG_PERSIST/state.tsv" "$NG_BADGER/state.tsv"
	[ -f "$NG_PERSIST/nav.tsv" ] && cp "$NG_PERSIST/nav.tsv" "$NG_BADGER/nav.tsv"
}

ng_badger_save() {
	[ "$(ng_g badger_persist 1)" = "1" ] || return 0
	mkdir -p "$NG_PERSIST" 2>/dev/null
	[ -f "$NG_BADGER/state.tsv" ] && cp "$NG_BADGER/state.tsv" "$NG_PERSIST/state.tsv" 2>/dev/null
	[ -f "$NG_BADGER/nav.tsv" ] && cp "$NG_BADGER/nav.tsv" "$NG_PERSIST/nav.tsv" 2>/dev/null
	return 0
}
