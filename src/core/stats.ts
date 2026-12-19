/** Reference statistics. Independent of the engine; used by the oracle and for display helpers. */

/** Two-pass compensated mean and sample variance (denominator n-1; undefined for n<2). */
export function sampleVariance(xs: number[]): { mean: number; variance: number | null } {
  const n = xs.length;
  let sum = 0;
  let c = 0;
  for (const x of xs) {
    const y = x - c;
    const t = sum + y;
    c = t - sum - y;
    sum = t;
  }
  const mean = sum / n;
  if (n < 2) return { mean, variance: null };
  let ss = 0;
  let comp = 0;
  for (const x of xs) {
    const d = x - mean;
    ss += d * d;
    comp += d;
  }
  return { mean, variance: (ss - (comp * comp) / n) / (n - 1) };
}

/** Continuous quantile: position p*(n-1) over sorted finite values. */
export function quantile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const pos = p * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Pearson r over paired finite values. Null when n<2 or a variance is zero. */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 2) return null;
  const mx = sampleVariance(xs).mean;
  const my = sampleVariance(ys).mean;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

export interface HistogramResult {
  edges: number[];
  counts: number[];
  outOfRange: number;
  invalid: number;
}

/** Explicit edges, half-open bins except the last which includes its upper edge. */
export function histogram(values: (number | null)[], edges: number[]): HistogramResult {
  const nb = edges.length - 1;
  const lo = edges[0];
  const hi = edges[nb];
  const width = nb === 1 && lo === hi ? 1 : (hi - lo) / nb;
  const counts: number[] = Array.from({ length: nb }, () => 0);
  let outOfRange = 0;
  let invalid = 0;
  for (const v of values) {
    if (v === null || !Number.isFinite(v)) invalid++;
    else if (v < lo || v > hi) outOfRange++;
    else counts[Math.min(Math.floor((v - lo) / width), nb - 1)]++;
  }
  return { edges, counts, outOfRange, invalid };
}

/** Equal-width edges over [min, max]. Constant data gets a single bin. */
export function equalWidthEdges(min: number, max: number, bins: number): number[] {
  if (!(Number.isFinite(min) && Number.isFinite(max))) return [0, 1];
  if (min === max) return [min, max];
  const n = Math.max(1, Math.min(256, Math.floor(bins)));
  const w = (max - min) / n;
  return Array.from({ length: n + 1 }, (_, i) => (i === n ? max : min + i * w));
}
