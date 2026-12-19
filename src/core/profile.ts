/**
 * Schema profiling (C03): per-column summaries and data-quality warnings, computed from every
 * imported row (no sampling). Used by the Data tab, the CLI and the HTML report.
 */
import { sampleVariance, equalWidthEdges, histogram } from './stats';
import type { Column, ColumnType, LoadedDataset, Value } from './types';
import { compareValues, isNumericType, isQuantitative, toPlotNumber } from './values';

export type ProfileWarning = 'all-null' | 'constant' | 'high-null' | 'unique-id' | 'whitespace' | 'case-variants' | 'negative-values';

export interface RichProfile {
  columnId: string;
  label: string;
  type: ColumnType;
  unit?: string;
  count: number;
  nulls: number;
  nullPct: number;
  distinct: number;
  distinctCapped: boolean;
  min: Value;
  max: Value;
  mean: number | null;
  std: number | null;
  top: { value: Value; n: number }[];
  /** 12-bin equal-width histogram over the plot positions of quantitative columns. */
  spark: number[] | null;
  textLength: { min: number; max: number } | null;
  warnings: ProfileWarning[];
}

const DISTINCT_CAP = 100_000;

export function profileColumn(ds: LoadedDataset, c: Column): RichProfile {
  let nulls = 0;
  let min: Value = null;
  let max: Value = null;
  const freq = new Map<string, { value: Value; n: number }>();
  let capped = false;
  const nums: number[] = [];
  let tmin = Infinity;
  let tmax = -Infinity;
  let ws = 0;
  let neg = 0;
  for (const r of ds.rows) {
    const v = r[c.id];
    if (v === null) {
      nulls++;
      continue;
    }
    const k = String(v);
    const f = freq.get(k);
    if (f) f.n++;
    else if (freq.size < DISTINCT_CAP) freq.set(k, { value: v, n: 1 });
    else capped = true;
    if (c.type !== 'boolean') {
      if (min === null || compareValues(v, min) < 0) min = v;
      if (max === null || compareValues(v, max) > 0) max = v;
    }
    if (isNumericType(c.type)) {
      const n = toPlotNumber(v, c.type)!;
      if (Number.isFinite(n)) nums.push(n);
      if (n < 0) neg++;
    }
    if (c.type === 'text') {
      const s = v as string;
      tmin = Math.min(tmin, s.length);
      tmax = Math.max(tmax, s.length);
      if (s !== s.trim()) ws++;
    }
  }
  const count = ds.rows.length;
  const nonNull = count - nulls;
  const distinct = freq.size;
  const top = [...freq.values()].sort((a, b) => b.n - a.n || compareValues(a.value, b.value)).slice(0, 5);
  let mean: number | null = null;
  let std: number | null = null;
  if (nums.length) {
    const sv = sampleVariance(nums);
    mean = sv.mean;
    std = sv.variance === null ? null : Math.sqrt(sv.variance);
  }
  let spark: number[] | null = null;
  if (isQuantitative(c.type) && nonNull) {
    const pos = ds.rows.map((r) => toPlotNumber(r[c.id], c.type));
    const finite = pos.filter((p): p is number => p !== null && Number.isFinite(p));
    if (finite.length) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const p of finite) {
        lo = Math.min(lo, p);
        hi = Math.max(hi, p);
      }
      spark = histogram(finite, lo === hi ? [lo, hi] : equalWidthEdges(lo, hi, 12)).counts;
    }
  }
  const warnings: ProfileWarning[] = [];
  if (nonNull === 0) warnings.push('all-null');
  else if (distinct === 1 && !capped) warnings.push('constant');
  if (count && nulls / count > 0.2 && nonNull) warnings.push('high-null');
  if (nonNull > 20 && distinct === nonNull && !capped && (c.type === 'text' || c.type === 'int64')) warnings.push('unique-id');
  if (ws) warnings.push('whitespace');
  if (c.type === 'text') {
    const lowered = new Set([...freq.keys()].map((k) => k.trim().toLowerCase()));
    if (lowered.size < distinct) warnings.push('case-variants');
  }
  if (neg && c.unit && /^(%|count|pcs|items)$/i.test(c.unit)) warnings.push('negative-values');
  return {
    columnId: c.id,
    label: c.label,
    type: c.type,
    ...(c.unit ? { unit: c.unit } : {}),
    count,
    nulls,
    nullPct: count ? (100 * nulls) / count : 0,
    distinct,
    distinctCapped: capped,
    min,
    max,
    mean,
    std,
    top,
    spark,
    textLength: c.type === 'text' && nonNull ? { min: tmin, max: tmax } : null,
    warnings,
  };
}

export function profileDataset(ds: LoadedDataset): RichProfile[] {
  return ds.revision.columns.map((c) => profileColumn(ds, c));
}

export const WARNING_TEXT: Record<ProfileWarning, string> = {
  'all-null': 'Every value is missing',
  constant: 'Only one distinct value',
  'high-null': 'More than 20% missing',
  'unique-id': 'Every value is different (looks like an id)',
  whitespace: 'Some values have leading or trailing spaces',
  'case-variants': 'Some values differ only by letter case or spaces',
  'negative-values': 'Negative values in a count or percentage',
};
