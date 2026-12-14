# SPDX-License-Identifier: MIT
# 节点评分：输入每行一个延迟(ms)，<=0 或空视为失败
# 用法: awk -v kbps=0 -f score.awk probes.txt
# 输出: loss \t median \t jitter \t final
BEGIN { n = 0; fail = 0 }
{
	v = $1 + 0
	if (v <= 0) { fail++; next }
	a[++n] = v
}
END {
	total = n + fail
	if (total == 0) { printf "1.0000\t0\t0\t0.00\n"; exit }

	loss = fail / total

	# 抖动按原始探测顺序（时序）计算
	js = 0; jc = 0
	for (i = 2; i <= n; i++) { d = a[i] - a[i - 1]; if (d < 0) d = -d; js += d; jc++ }
	jit = jc ? js / jc : 0

	for (i = 2; i <= n; i++) {
		key = a[i]; j = i - 1
		while (j > 0 && a[j] > key) { a[j + 1] = a[j]; j-- }
		a[j + 1] = key
	}
	if (n > 0) med = (n % 2) ? a[(n + 1) / 2] : (a[n / 2] + a[n / 2 + 1]) / 2
	else med = 0

	lat = 100 - med / 4
	if (lat < 0) lat = 0
	if (lat > 100) lat = 100
	jits = 100 - jit * 2
	if (jits < 0) jits = 0
	if (jits > 100) jits = 100
	base = 0.5 * lat + 0.5 * jits

	if (kbps + 0 > 0) {
		spd = (kbps + 0) / 100
		if (spd > 100) spd = 100
		final = 0.8 * base + 0.2 * spd
	} else {
		final = base
	}
	final = final * (1 - loss)

	printf "%.4f\t%d\t%d\t%.2f\n", loss, med, jit, final
}
