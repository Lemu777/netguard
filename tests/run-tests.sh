#!/bin/sh
# 离线单元测试：不依赖 OpenWrt 环境，验证 learn/compile/normalize 三个 awk 逻辑
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LIB="$HERE/../files/usr/lib/netguard"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAIL=0

# 三个批次模拟三个不同站点访问，evil.net / adsite.net 每次都出现
cat > "$TMP/b1.log" <<'EOF'
Dec 13 10:00:00 dnsmasq[100]: query[A] news.example.com from 192.168.1.10
Dec 13 10:00:01 dnsmasq[100]: query[A] tracker.evil.net from 192.168.1.10
Dec 13 10:00:02 dnsmasq[100]: query[A] img.adsite.net from 192.168.1.10
Dec 13 10:00:03 dnsmasq[100]: query[A] once.rarely.net from 192.168.1.10
Dec 13 10:00:04 dnsmasq[100]: query[AAAA] tracker.evil.net from 192.168.1.10
EOF

cat > "$TMP/b2.log" <<'EOF'
Dec 13 10:05:00 dnsmasq[100]: query[A] shop.other.org from 192.168.1.10
Dec 13 10:05:01 dnsmasq[100]: query[A] tracker.evil.net from 192.168.1.10
Dec 13 10:05:02 dnsmasq[100]: query[A] img.adsite.net from 192.168.1.10
EOF

cat > "$TMP/b3.log" <<'EOF'
Dec 13 10:10:00 dnsmasq[100]: query[A] blog.third.net from 192.168.1.10
Dec 13 10:10:01 dnsmasq[100]: query[A] tracker.evil.net from 192.168.1.10
Dec 13 10:10:02 dnsmasq[100]: query[A] img.adsite.net from 192.168.1.10
EOF

: > "$TMP/known.txt"; : > "$TMP/nav.tsv"; : > "$TMP/obs.tsv"; : > "$TMP/nav.tmp"

i=0
for f in b1 b2 b3; do
	i=$((i + 1))
	awk -v ts=$((1000 + i * 300)) -v known="$TMP/known.txt" -v navout="$TMP/nav.tmp" \
		-f "$LIB/learn.awk" "$TMP/$f.log" >> "$TMP/obs.tsv"
	cat "$TMP/nav.tmp" >> "$TMP/nav.tsv" 2>/dev/null
	: > "$TMP/nav.tmp"
done
sort -u "$TMP/nav.tsv" -o "$TMP/nav.tsv"

echo "--- observe.tsv (ts client firstparty thirdparty) ---"; cat "$TMP/obs.tsv"
echo "--- nav.tsv ---"; cat "$TMP/nav.tsv"

awk -v obsf="$TMP/obs.tsv" -v now=1900 -v thr=3 -v days=30 -v win=7 \
	-f "$LIB/compile.awk" "$TMP/obs.tsv" "$TMP/nav.tsv" > "$TMP/state.tsv"
echo "--- state.tsv (domain fp_count hits last status) ---"; cat "$TMP/state.tsv"

chk() {
	if awk -F'\t' -v d="$1" -v n="$2" -v s="$3" \
		'$1 == d && $2 == n && $5 == s { f = 1 } END { exit(f ? 0 : 1) }' "$TMP/state.tsv"; then
		echo "PASS: $1 -> fp=$2 status=$3"
	else
		echo "FAIL: $1 -> 期望 fp=$2 status=$3"; FAIL=1
	fi
}
# 说明：内部统一按 eTLD+1 归并，故 tracker.evil.net -> evil.net
chk evil.net 3 block
chk adsite.net 3 block
chk rarely.net 1 obs

# 被直接访问过的第一方域名不允许进入拦截列表
if awk -F'\t' '$1 == "example.com" && $5 == "block" { f = 1 } END { exit(f ? 0 : 1) }' "$TMP/state.tsv"; then
	echo "FAIL: 第一方域名被误拦截"; FAIL=1
else
	echo "PASS: 第一方域名未被拦截"
fi

# 白名单/去重排序测试
cat > "$TMP/rules.txt" <<'EOF'
0.0.0.0 a.example.com
||b.example.com^
# comment
*.c.example.com
plain.example.org
! adblock comment
127.0.0.1 d.example.com ## extra
EOF
awk -f "$LIB/normalize.awk" "$TMP/rules.txt" > "$TMP/norm.txt"
echo "--- normalized ---"; cat "$TMP/norm.txt"
for d in a.example.com b.example.com c.example.com plain.example.org d.example.com; do
	if grep -qx "$d" "$TMP/norm.txt"; then echo "PASS: normalize $d"; else echo "FAIL: normalize $d"; FAIL=1; fi
done

# 阈值 2 时应变为 track 而不是 block
awk -v obsf="$TMP/obs.tsv" -v now=1900 -v thr=4 -v days=30 -v win=7 \
	-f "$LIB/compile.awk" "$TMP/obs.tsv" "$TMP/nav.tsv" > "$TMP/state4.tsv"
if awk -F'\t' '$1 == "evil.net" && $5 == "track" { f = 1 } END { exit(f ? 0 : 1) }' "$TMP/state4.tsv"; then
	echo "PASS: 阈值提高到 4 时降级为 track"
else
	echo "FAIL: 阈值调整未生效"; FAIL=1
fi


# ---------- 评分算法 score.awk ----------
printf '50\n55\n48\n60\n-1\n' > "$TMP/p1"
set -- $(awk -v kbps=0 -f "$LIB/score.awk" "$TMP/p1")
loss=$1; med=$2; jit=$3; fin=$4
if [ "$loss" = "0.2000" ] && [ "$med" = "52" ] && [ "$jit" = "8" ]; then
	echo "PASS: 评分 loss=$loss med=$med jit=$jit final=$fin"
else
	echo "FAIL: 评分 loss=$loss med=$med jit=$jit"; FAIL=1
fi

k=$(awk -v kbps=1000 -f "$LIB/score.awk" "$TMP/p1" | cut -f4)
if awk -v a="$k" -v b="$fin" 'BEGIN { exit (a + 0 < b + 0 ? 0 : 1) }'; then
	echo "PASS: 加入速度分后综合分变化 ($fin -> $k)"
else
	echo "FAIL: 速度分未生效 ($fin -> $k)"; FAIL=1
fi

printf '%s\n' -1 -1 > "$TMP/p2"
set -- $(awk -v kbps=0 -f "$LIB/score.awk" "$TMP/p2")
if [ "$1" = "1.0000" ] && [ "$4" = "0.00" ]; then
	echo "PASS: 全失败节点得分为 0"
else
	echo "FAIL: 全失败节点得分异常 ($1 / $4)"; FAIL=1
fi

# ---------- 游戏端口 -> nft 集合元素 ----------
gp=$(
	. "$LIB/fw.sh"
	ng_game_ports_all() { echo "3074 3478-3480"; }
	ng_fw_game_ports
)
if [ "$gp" = "3074, 3478-3480" ]; then
	echo "PASS: 游戏端口元素生成 -> $gp"
else
	echo "FAIL: 游戏端口元素生成 -> [$gp]"; FAIL=1
fi

# ---------- clash 配置生成 ----------
(
	ng_g() {
		case "$1" in
		clash_group) echo PROXY ;;
		clash_redir_port) echo 7892 ;;
		clash_socks_port) echo 7891 ;;
		clash_api) echo 127.0.0.1:9090 ;;
		clash_secret) echo s3cr3t ;;
		clash_loglevel) echo warning ;;
		bench_url) echo http://www.gstatic.com/generate_204 ;;
		*) echo "$2" ;;
		esac
	}
	ng_is() { return 1; }
	ng_log() { :; }
	ng_err() { printf '%s\n' "$*" >&2; }
	ng_providers() { echo provider1; }
	uci() {
		case "$*" in
		*show*) echo "netguard.provider1=provider" ;;
		*provider1.enabled*) echo 1 ;;
		esac
	}
	. "$LIB/clash.sh"
	NG_CLASH_DIR="$TMP/clash"
	ng_clash_gen
) >/dev/null 2>&1

for pat in "redir-port: 7892" "mixed-port: 7891" "external-controller: 127.0.0.1:9090" "type: select" "type: url-test" "GEOIP,CN,DIRECT"; do
	if grep -q "$pat" "$TMP/clash/config.yaml" 2>/dev/null; then
		echo "PASS: clash 配置含 [$pat]"
	else
		echo "FAIL: clash 配置缺少 [$pat]"; FAIL=1
	fi
done

# ---------- 隐私 nft 表生成 ----------
(
	ng_log() { :; }
	ng_warn() { :; }
	ng_lan_ifaces() { echo "br-lan br-guest"; }
	ng_g() {
		case "$1" in
		priv_dns_hijack) echo 1 ;;
		priv_dot_block) echo 1 ;;
		priv_ipv6_guard) echo 1 ;;
		*) echo "$2" ;;
		esac
	}
	. "$LIB/privacy.sh"
	NG_PRIV_TABLE=netguard_priv
	ng_priv_nft_gen > "$TMP/priv.nft"
	ng_g() {
		case "$1" in
		priv_dns_hijack) echo 1 ;;
		priv_dot_block) echo 0 ;;
		priv_ipv6_guard) echo 0 ;;
		*) echo "$2" ;;
		esac
	}
	ng_priv_nft_gen > "$TMP/priv_off.nft"
) 2>/dev/null

for pat in "priority -111" "udp dport 53 redirect to :53" "tcp dport 853 counter reject" "meta nfproto ipv6 counter reject"; do
	if grep -q "$pat" "$TMP/priv.nft" 2>/dev/null; then
		echo "PASS: 隐私表含 [$pat]"
	else
		echo "FAIL: 隐私表缺少 [$pat]"; FAIL=1
	fi
done
if grep -q "tcp dport 853" "$TMP/priv_off.nft" 2>/dev/null || grep -q "nfproto ipv6" "$TMP/priv_off.nft" 2>/dev/null; then
	echo "FAIL: 关闭开关后仍生成 DoT/IPv6 规则"; FAIL=1
else
	echo "PASS: 关闭开关后对应规则不再生成"
fi

# ---------- 加速极限项 sysctl ----------
(
	ng_log() { :; }
	ng_warn() { :; }
	ng_is() { [ "$(ng_g "$1" "$2")" = 1 ]; }
	ng_g() {
		case "$1" in
		accel_plus|accel_bbr|accel_tfo|accel_conntrack|accel_mtu|accel_backlog|accel_rmem) echo 1 ;;
		accel_conntrack_buckets) echo 16384 ;;
		accel_dns|accel_sqm) echo 0 ;;
		*) echo "$2" ;;
		esac
	}
	sysctl() { :; }
	. "$LIB/accel.sh"
	NG_SYSCTL="$TMP/sysctl.conf"
	ng_accel_sysctl
) 2>/dev/null

for pat in "tcp_mtu_probing=1" "nf_conntrack_buckets=16384" "netdev_max_backlog=4096" "tcp_rmem=4096 87380 16777216"; do
	if grep -q "$pat" "$TMP/sysctl.conf" 2>/dev/null; then
		echo "PASS: sysctl 含 [$pat]"
	else
		echo "FAIL: sysctl 缺少 [$pat]"; FAIL=1
	fi
done

[ "$FAIL" = "0" ] && echo "ALL TESTS PASSED" || echo "SOME TESTS FAILED"
exit "$FAIL"
