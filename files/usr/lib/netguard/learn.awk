# SPDX-License-Identifier: MIT
# 输入: dnsmasq 日志行（log-queries 或 log-queries=extra 均可）
# 输出: ts \t client \t firstparty \t thirdparty
# 思路: 每个「批次」（默认 10s）内，第一个非已知追踪域名的查询视为该批次的
#       第一方页面域；随后出现的其它域按第三方记一次观测。
# 用法: awk -v ts=<unix> -v known=<文件> -v navout=<文件> -f learn.awk < log

BEGIN {
	FS = " "
	# 常见二级后缀，eTLD+1 近似
	TWOLVL["com.cn"] = 1; TWOLVL["net.cn"] = 1; TWOLVL["org.cn"] = 1
	TWOLVL["gov.cn"] = 1; TWOLVL["edu.cn"] = 1; TWOLVL["ac.cn"] = 1
	TWOLVL["co.uk"] = 1; TWOLVL["org.uk"] = 1; TWOLVL["ac.uk"] = 1
	TWOLVL["com.hk"] = 1; TWOLVL["com.tw"] = 1; TWOLVL["co.jp"] = 1
	TWOLVL["com.au"] = 1; TWOLVL["co.kr"] = 1; TWOLVL["com.sg"] = 1
	TWOLVL["github.io"] = 1; TWOLVL["vercel.app"] = 1; TWOLVL["pages.dev"] = 1
	TWOLVL["netlify.app"] = 1; TWOLVL["workers.dev"] = 1; TWOLVL["cloudfront.net"] = 1

	if (known != "") {
		while ((getline l < known) > 0) {
			sub(/[[:space:]].*$/, "", l)
			if (l != "") KNOWN[l] = 1
		}
		close(known)
	}
}

function etld(d,   n, a, suf) {
	sub(/\.$/, "", d)
	if (d !~ /\./) return ""
	n = split(d, a, ".")
	if (n < 2) return ""
	suf = a[n-1] "." a[n]
	if (suf in TWOLVL) {
		if (n >= 3) return a[n-2] "." a[n-1] "." a[n]
		return ""
	}
	return suf
}

{
	qi = 0
	for (i = 1; i <= NF; i++) if ($i ~ /^query\[/) { qi = i; break }
	if (!qi) next
	if ($qi != "query[A]" && $qi != "query[AAAA]") next

	name = $(qi + 1)
	client = $NF
	if (name == "" || client == "") next

	e = etld(name)
	if (e == "") next

	if (!(client in fp)) {
		# 已知追踪域名不作为页面第一方候选
		if (e in KNOWN) next
		fp[client] = e
		if (navout != "") print e >> navout
		next
	}

	if (e == fp[client]) next

	k = client SUBSEP fp[client] SUBSEP e
	if (k in seen) next
	seen[k] = 1

	printf "%s\t%s\t%s\t%s\n", ts, client, fp[client], e
}
