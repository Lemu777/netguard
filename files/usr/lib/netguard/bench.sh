#!/bin/sh
# SPDX-License-Identifier: MIT
# 节点测速与自动选优：延迟/抖动/丢包/下载速度 -> 综合分 -> 自动切换

NG_BENCH="${NG_STATE:-/var/lib/netguard}/bench"

ng_bench_init() { mkdir -p "$NG_BENCH"; }

ng_bench_score() { awk -v kbps="${2:-0}" -f "$NG_LIB/score.awk" "$1"; }

ng_bench_probe_socks() { # socks_host:port url timeout_s -> ms | -1
	local t
	t=$(curl -s -o /dev/null -w '%{time_total}' --max-time "$3" \
		--socks5-hostname "$1" "$2" 2>/dev/null)
	case "$t" in
	'' | *[!0-9.]*) echo -1 ;;
	*) awk -v s="$t" 'BEGIN { printf "%d", s * 1000 + 0.5 }' ;;
	esac
}

ng_bench_speed_kbps() { # socks_host:port url timeout_s -> KB/s
	local r
	r=$(curl -s -o /dev/null -w '%{time_total} %{size_download}' --max-time "$3" \
		--socks5-hostname "$1" "$2" 2>/dev/null)
	set -- $r
	awk -v sec="${1:-0}" -v bytes="${2:-0}" \
		'BEGIN { if (sec + 0 > 0) printf "%d", (bytes / 1024) / sec; else print 0 }'
}

ng_bench_clash() {
	local rounds url grp nodes n f i d res

	rounds=$(ng_g bench_rounds 5)
	url=$(ng_g bench_url 'http://www.gstatic.com/generate_204')
	grp=$(ng_g clash_group 'PROXY')

	ng_clash_alive || { ng_warn "clash API 不可达，跳过测速"; return 1; }
	nodes=$(ng_clash_nodes)
	[ -n "$nodes" ] || { ng_warn "未获取到节点列表"; return 1; }

	: > "$NG_BENCH/current.tsv"
	f="$NG_BENCH/probe.tmp"
	for n in $nodes; do
		: > "$f"
		i=0
		while [ "$i" -lt "$rounds" ]; do
			d=$(ng_clash_delay "$n" "$url" 5)
			[ -n "$d" ] || d=-1
			printf '%s\n' "$d" >> "$f"
			i=$((i + 1))
		done
		res=$(ng_bench_score "$f" 0)
		printf '%s\t%s\n' "$n" "$res" >> "$NG_BENCH/current.tsv"
	done
	rm -f "$f"

	ng_is bench_speed 1 && ng_bench_clash_speed "$grp"
	return 0
}

ng_bench_clash_speed() {
	local grp="$1" orig top n kbps sp
	top=$(ng_g bench_top 3)
	orig=$(ng_clash_now)
	[ -n "$orig" ] || orig=DIRECT
	sp="$NG_BENCH/speed.tsv"
	: > "$sp"

	for n in $(awk -F'\t' '{ print $5 "\t" $1 }' "$NG_BENCH/current.tsv" |
		sort -rn | head -n "$top" | cut -f2); do
		ng_clash_select "$grp" "$n"
		sleep 2
		kbps=$(ng_bench_speed_kbps "127.0.0.1:$(ng_socks_port)" \
			"$(ng_g bench_speed_url 'https://speed.cloudflare.com/__down?bytes=2000000')" 15)
		printf '%s\t%s\n' "$n" "$kbps" >> "$sp"
		ng_log "速度 $n = ${kbps} KB/s"
	done
	ng_clash_select "$grp" "$orig"

	awk -F'\t' -v sf="$sp" '
		BEGIN { while ((getline l < sf) > 0) { split(l, p, "\t"); spd[p[1]] = p[2] } }
		{
			name = $1; loss = $2 + 0; med = $3; jit = $4; fin = $5 + 0
			if (name in spd) {
				base = (loss < 1) ? fin / (1 - loss) : 0
				s = spd[name] / 100
				if (s > 100) s = 100
				fin = (0.8 * base + 0.2 * s) * (1 - loss)
			}
			printf "%s\t%s\t%s\t%s\t%.2f\n", name, $2, med, jit, fin
		}' "$NG_BENCH/current.tsv" > "$NG_BENCH/current.new"
	mv "$NG_BENCH/current.new" "$NG_BENCH/current.tsv"
}

ng_bench_ssr() {
	local rounds url n port f d i j res
	rounds=$(ng_g bench_rounds 5)
	url=$(ng_g bench_url 'http://www.gstatic.com/generate_204')

	command -v ssr-local >/dev/null 2>&1 || { ng_warn "缺少 ssr-local，无法测速"; return 1; }
	: > "$NG_BENCH/current.tsv"
	f="$NG_BENCH/probe.tmp"
	i=0
	for n in $(ng_nodes); do
		[ "$(uci -q get "netguard.$n.enabled")" = "0" ] && continue
		i=$((i + 1))
		port=$((21000 + i))
		ng_ssr_json "$NG_BENCH/probe.json" "$n" "$port" 127.0.0.1
		ssr-local -c "$NG_BENCH/probe.json" -f "$NG_BENCH/probe.pid" -b 127.0.0.1 2>/dev/null
		sleep 1
		if ! ng_pid_alive "$NG_BENCH/probe.pid"; then
			printf '%s\t1.0000\t0\t0\t0.00\n' "$n" >> "$NG_BENCH/current.tsv"
			continue
		fi
		: > "$f"
		j=0
		while [ "$j" -lt "$rounds" ]; do
			d=$(ng_bench_probe_socks "127.0.0.1:$port" "$url" 6)
			[ -n "$d" ] || d=-1
			printf '%s\n' "$d" >> "$f"
			j=$((j + 1))
		done
		res=$(ng_bench_score "$f" 0)
		printf '%s\t%s\n' "$n" "$res" >> "$NG_BENCH/current.tsv"
		ng_kill_pidfile "$NG_BENCH/probe.pid"
		sleep 1
	done
	rm -f "$f" "$NG_BENCH/probe.json"

	ng_is bench_speed 1 && ng_bench_ssr_speed
	return 0
}

ng_bench_ssr_speed() {
	local top n port kbps sp i
	top=$(ng_g bench_top 3)
	sp="$NG_BENCH/speed.tsv"
	: > "$sp"
	i=0
	for n in $(awk -F'\t' '{ print $5 "\t" $1 }' "$NG_BENCH/current.tsv" |
		sort -rn | head -n "$top" | cut -f2); do
		i=$((i + 1))
		port=$((22000 + i))
		ng_ssr_json "$NG_BENCH/probe.json" "$n" "$port" 127.0.0.1
		ssr-local -c "$NG_BENCH/probe.json" -f "$NG_BENCH/probe.pid" -b 127.0.0.1 2>/dev/null
		sleep 1
		kbps=$(ng_bench_speed_kbps "127.0.0.1:$port" \
			"$(ng_g bench_speed_url 'https://speed.cloudflare.com/__down?bytes=2000000')" 15)
		printf '%s\t%s\n' "$n" "$kbps" >> "$sp"
		ng_log "速度 $n = ${kbps} KB/s"
		ng_kill_pidfile "$NG_BENCH/probe.pid"
	done
	rm -f "$NG_BENCH/probe.json"

	awk -F'\t' -v sf="$sp" '
		BEGIN { while ((getline l < sf) > 0) { split(l, p, "\t"); spd[p[1]] = p[2] } }
		{
			name = $1; loss = $2 + 0; fin = $5 + 0
			if (name in spd) {
				base = (loss < 1) ? fin / (1 - loss) : 0
				s = spd[name] / 100
				if (s > 100) s = 100
				fin = (0.8 * base + 0.2 * s) * (1 - loss)
			}
			printf "%s\t%s\t%s\t%s\t%.2f\n", name, $2, $3, $4, fin
		}' "$NG_BENCH/current.tsv" > "$NG_BENCH/current.new"
	mv "$NG_BENCH/current.new" "$NG_BENCH/current.tsv"
}

ng_bench_current_name() {
	local cur
	if [ "$(ng_backend)" = "clash" ]; then
		cur=$(ng_clash_now)
		if [ "$cur" = "AUTO" ]; then
			cur=$(ng_clash_api GET /proxies/AUTO |
				sed -n 's/.*"now":"\([^"]*\)".*/\1/p')
		fi
	else
		cur=$(ng_node_active)
	fi
	printf '%s' "$cur"
}

ng_bench_switch_to() {
	local name="$1"
	if [ "$(ng_backend)" = "clash" ]; then
		ng_clash_select "$(ng_g clash_group 'PROXY')" "$name"
		ng_log "已切换 clash 节点 -> $name"
	else
		uci set netguard.global.active_node="$name"
		uci commit netguard
		ng_ssr_stop
		ng_ssr_start
		ng_fw_apply
		ng_log "已切换 ssr 节点 -> $name"
	fi
}

ng_bench_run() {
	local ts backend best bscore cur cscore tol min
	ng_bench_init
	ts=$(date +%s)
	backend=$(ng_backend)
	ng_log "开始节点测速（后端 $backend）"

	case "$backend" in
	clash) ng_bench_clash ;;
	*) ng_bench_ssr ;;
	esac

	[ -s "$NG_BENCH/current.tsv" ] || { ng_warn "测速无结果"; return 1; }

	set -- $(ng_bench_decide)
	best="${1:-}"
	bscore="${2:-0}"
	cur="${3:-}"
	cscore="${4:-0}"
	[ -n "$best" ] || { ng_warn "无法选出最优节点"; return 1; }

	printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$ts" "$backend" "$best" "$bscore" "$cur" "$cscore" \
		>> "$NG_BENCH/history.tsv"
	echo "$ts" > "$NG_BENCH/last"
	ng_log "最优节点 $best 得分 $bscore（当前 $cur 得分 $cscore）"

	tol=$(ng_g bench_tolerance 5)
	min=$(ng_g bench_min_score 40)

	ng_is bench_switch 1 || return 0
	[ "$best" = "$cur" ] && return 0

	if awk -v b="$bscore" -v m="$min" 'BEGIN { exit (b + 0 >= m + 0 ? 0 : 1) }' &&
		awk -v b="$bscore" -v c="$cscore" -v t="$tol" 'BEGIN { exit ((b - c) > t ? 0 : 1) }'; then
		ng_bench_switch_to "$best"
	else
		ng_log "最优节点未达切换条件（最低分 $min / 容差 $tol），保持不变"
	fi
	return 0
}

ng_bench_decide() {
	awk -F'\t' -v CUR="$(ng_bench_current_name)" '
		NF >= 5 {
			if ($5 + 0 > mx) { mx = $5 + 0; best = $1 }
			if ($1 == CUR) cs = $5 + 0
		}
		END { if (best != "") printf "%s\t%.2f\t%s\t%.2f\n", best, mx, CUR, cs }
	' "$NG_BENCH/current.tsv"
}

ng_bench_table() {
	[ -s "$NG_BENCH/current.tsv" ] || { ng_say "暂无测速结果，先执行 netguard bench"; return 0; }
	printf '%-28s %-8s %-8s %-8s %s\n' 节点 丢包 中位延迟 抖动 综合分
	sort -t'	' -k5 -nr "$NG_BENCH/current.tsv" |
		awk -F'\t' '{
			printf "%-28s %-8.2f %-8d %-8d %s\n", $1, $2, $3, $4, $5
		}'
}

ng_bench_history() {
	[ -s "$NG_BENCH/history.tsv" ] || { ng_say "暂无历史"; return 0; }
	printf '%-20s %-8s %-24s %s\n' 时间 后端 选中节点 得分
	tail -n "${1:-10}" "$NG_BENCH/history.tsv" |
		awk -F'\t' '{ cmd = "date -d @" $1 " +%Y-%m-%d_%H:%M 2>/dev/null"; cmd | getline t; close(cmd); if (t == "") t = $1; printf "%-20s %-8s %-24s %s\n", t, $2, $3, $4 }'
}
