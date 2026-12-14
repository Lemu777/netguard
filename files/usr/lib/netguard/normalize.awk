# SPDX-License-Identifier: MIT
# 把 hosts / AdBlock(||domain^) / 纯域名 列表统一成裸域名
{
	line = $0
	sub(/\r$/, "", line)
	sub(/[[:space:]]+$/, "", line)
	if (line == "") next
	if (line ~ /^[#!;]/) next
	if (line ~ /^\[/) next

	if (line ~ /^[0-9a-fA-F:.]+[[:space:]]/) {
		d = $2
	} else if (line ~ /^\|\|/) {
		d = line
	} else if (line ~ /[[:space:]]/) {
		d = $1
	} else {
		d = line
	}

	sub(/^\|\|/, "", d)
	sub(/\^.*$/, "", d)
	sub(/[?#].*$/, "", d)
	sub(/^\*\./, "", d)
	sub(/^\.+/, "", d)
	sub(/\.+$/, "", d)
	d = tolower(d)

	if (d == "") next
	if (d !~ /\./) next
	if (d ~ /[^a-z0-9._-]/) next
	if (d ~ /^\./) next
	print d
}
