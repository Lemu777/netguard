# SPDX-License-Identifier: MIT
# 输入1: observe.tsv (ts client firstparty thirdparty)
# 输入2: nav.tsv     (曾是第一方的域名)
# 输出: domain \t fp_count \t hits \t last_seen \t status
# status: site=被直接访问过(永不拦截) / block=拦截 / track=仅观测 / obs=样本不足
# 用法: awk -v obsf=<observe> -v now=<unix> -v thr=3 -v days=30 -v win=7 -f compile.awk observe nav

BEGIN {
	FS = "\t"
	maxage = win * 86400
	expire = days * 86400
}

FILENAME == obsf {
	ts = $1 + 0
	if (ts <= 0) next
	if (now - ts > maxage) next
	fp = $3
	dom = $4
	if (dom == "" || fp == "") next
	k = dom SUBSEP fp
	if (!(k in pair)) { pair[k] = 1; cnt[dom]++ }
	hit[dom]++
	if (ts > last[dom]) last[dom] = ts
	next
}

{
	if ($1 != "") NAV[$1] = 1
}

END {
	for (d in cnt) {
		if (d in NAV) st = "site"
		else if (cnt[d] >= thr) st = "block"
		else if (cnt[d] >= 2) st = "track"
		else st = "obs"

		if (st != "site" && last[d] > 0 && now - last[d] > expire) continue
		printf "%s\t%d\t%d\t%d\t%s\n", d, cnt[d], hit[d], last[d], st
	}
}
