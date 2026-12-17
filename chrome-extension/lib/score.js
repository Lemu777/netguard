// 节点评分：与 netguard 的 score.awk 公式一致
// 输入每项为一次延迟探测（ms），<= 0 视为失败

export function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export function round2(v) {
  return Math.round((Number(v) + Number.EPSILON) * 100) / 100;
}

export function scoreProbes(probes, kbps = 0) {
  const ok = [];
  let fail = 0;
  for (const raw of probes || []) {
    const v = Number(raw) || 0;
    if (v <= 0) fail++;
    else ok.push(v);
  }
  const total = ok.length + fail;
  if (total === 0) {
    return { loss: 1, median: 0, jitter: 0, base: 0, score: 0, kbps: 0 };
  }
  const loss = fail / total;

  // 抖动按成功探测的原始时序计算
  let jitterSum = 0;
  let jitterCount = 0;
  for (let i = 1; i < ok.length; i++) {
    jitterSum += Math.abs(ok[i] - ok[i - 1]);
    jitterCount++;
  }
  const jitter = jitterCount ? jitterSum / jitterCount : 0;

  const sorted = [...ok].sort((a, b) => a - b);
  let median = 0;
  if (sorted.length) {
    const n = sorted.length;
    median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  }

  const lat = clamp(100 - median / 4, 0, 100);
  const jits = clamp(100 - jitter * 2, 0, 100);
  const base = 0.5 * lat + 0.5 * jits;
  return applySpeed({ loss, median, jitter, base, score: round2(base * (1 - loss)) }, kbps);
}

export function applySpeed(result, kbps) {
  const speed = Number(kbps) || 0;
  if (speed <= 0) return { ...result, score: round2(result.base * (1 - result.loss)), kbps: 0 };
  const s = clamp(speed / 100, 0, 100);
  const score = round2((0.8 * result.base + 0.2 * s) * (1 - result.loss));
  return { ...result, score, kbps: speed };
}
