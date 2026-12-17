// 规则归一化：裸域名 / hosts / AdBlock(||domain^) 统一成裸域名
// 与 netguard 的 normalize.awk 保持一致

export function normalizeLine(raw) {
  let line = String(raw ?? "").replace(/\r$/, "").replace(/[ \t]+$/, "");
  if (line === "") return null;
  if (/^[#!;]/.test(line)) return null;
  if (/^\[/.test(line)) return null;

  let d;
  if (/^[0-9a-fA-F:.]+[ \t]/.test(line)) {
    d = line.trim().split(/[ \t]+/)[1] || "";
  } else if (line.startsWith("||")) {
    d = line;
  } else if (/[ \t]/.test(line)) {
    d = line.trim().split(/[ \t]+/)[0];
  } else {
    d = line;
  }

  d = d
    .replace(/^\|\|/, "")
    .replace(/\^.*$/, "")
    .replace(/[?#].*$/, "")
    .replace(/^\*\./, "")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .toLowerCase();

  if (d === "") return null;
  if (!d.includes(".")) return null;
  if (d.startsWith(".")) return null;
  if (/[^a-z0-9._-]/.test(d)) return null;
  return d;
}

export function normalizeList(text) {
  const out = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const d = normalizeLine(line);
    if (d) out.add(d);
  }
  return [...out].sort();
}

export function normalizeDomainInput(input) {
  let value = String(input ?? "").trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  }
  return normalizeLine(value);
}
