/**
 * Independent reference evaluator. It runs the same QuerySpec directly over typed rows in
 * plain TypeScript (no SQL), so tests can check the compiler + engine against it.
 * Small data only.
 */
import { DataCanvasError, type ColumnType, type LoadedDataset, type Row, type Value } from './types';
import { typeEnv, typeOf, type DerivedColumn, type Expr, type TypeEnv } from './expr';
import { keyType, type AggregateSpec, type LineSpec, type QuerySpec, type TimeBucket, type View } from './query';
import { compareValues, toPlotNumber } from './values';
import { histogram, quantile, sampleVariance, pearson } from './stats';

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function checked(v: bigint): bigint {
  if (v < INT64_MIN || v > INT64_MAX) throw new DataCanvasError('eval.overflow', 'Integer overflow');
  return v;
}

function asNum(v: Value): number {
  return typeof v === 'bigint' ? Number(v) : (v as number);
}

/** Make a row evaluator that also computes derived columns on demand. */
export function evaluator(env: TypeEnv, derived: DerivedColumn[]) {
  const dmap = new Map(derived.map((d) => [d.id, d]));
  const evalExpr = (e: Expr, row: Row): Value => {
    switch (e.k) {
      case 'lit':
        return e.value;
      case 'col': {
        const d = dmap.get(e.id);
        return d ? evalExpr(d.expr, row) : (row[e.id] ?? null);
      }
      case 'unary': {
        const a = evalExpr(e.arg, row);
        if (a === null) return null;
        if (e.op === 'NOT') return !a;
        return typeof a === 'bigint' ? checked(-a) : -(a as number);
      }
      case 'bin': {
        if (e.op === 'AND' || e.op === 'OR') {
          const l = evalExpr(e.left, row) as boolean | null;
          const r = evalExpr(e.right, row) as boolean | null;
          if (e.op === 'AND') {
            if (l === false || r === false) return false;
            return l === null || r === null ? null : true;
          }
          if (l === true || r === true) return true;
          return l === null || r === null ? null : false;
        }
        const l = evalExpr(e.left, row);
        const r = evalExpr(e.right, row);
        if (l === null || r === null) return null;
        if (e.op === '/') {
          const d = asNum(r);
          return d === 0 ? null : asNum(l) / d;
        }
        if (e.op === '+' || e.op === '-' || e.op === '*') {
          if (typeof l === 'bigint' && typeof r === 'bigint') {
            return checked(e.op === '+' ? l + r : e.op === '-' ? l - r : l * r);
          }
          const a = asNum(l);
          const b = asNum(r);
          return e.op === '+' ? a + b : e.op === '-' ? a - b : a * b;
        }
        const c = typeof l !== typeof r ? Math.sign(asNum(l) - asNum(r)) : compareValues(l, r);
        switch (e.op) {
          case '==':
            return c === 0;
          case '!=':
            return c !== 0;
          case '<':
            return c < 0;
          case '<=':
            return c <= 0;
          case '>':
            return c > 0;
          case '>=':
            return c >= 0;
        }
        return null;
      }
      case 'call': {
        const args = e.args.map((a) => evalExpr(a, row));
        switch (e.fn) {
          case 'abs':
            if (args[0] === null) return null;
            return typeof args[0] === 'bigint' ? checked(args[0] < 0n ? -args[0] : args[0]) : Math.abs(args[0] as number);
          case 'round': {
            if (args[0] === null) return null;
            const p = 10 ** Number(args[1] ?? 0n);
            const x = asNum(args[0]);
            return (Math.sign(x) * Math.round(Math.abs(x) * p)) / p;
          }
          case 'coalesce': {
            const unified = typeOf(e, env).type;
            const v = args.find((a) => a !== null) ?? null;
            return v !== null && unified === 'float64' ? asNum(v) : v;
          }
          case 'lower':
            return args[0] === null ? null : (args[0] as string).toLowerCase();
          case 'upper':
            return args[0] === null ? null : (args[0] as string).toUpperCase();
          case 'year':
          case 'month': {
            const a = args[0];
            if (a === null) return null;
            const t = typeOf(e.args[0], env).type;
            const d = new Date(t === 'date' ? Date.parse(`${a}T00:00:00Z`) : (a as number));
            return BigInt(e.fn === 'year' ? d.getUTCFullYear() : d.getUTCMonth() + 1);
          }
        }
        return null;
      }
      case 'isnull': {
        const isNull = evalExpr(e.arg, row) === null;
        return e.negate ? !isNull : isNull;
      }
      case 'in': {
        const a = evalExpr(e.arg, row);
        if (a === null) return null;
        return e.values.some((v) => {
          const b = evalExpr(v, row);
          return typeof a !== typeof b ? asNum(a) === asNum(b) : compareValues(a, b!) === 0;
        });
      }
      case 'between': {
        const a = evalExpr(e.arg, row);
        const lo = evalExpr(e.lo, row);
        const hi = evalExpr(e.hi, row);
        const cmp = (x: Value, y: Value) => (typeof x !== typeof y ? Math.sign(asNum(x) - asNum(y)) : compareValues(x, y));
        const geLo = a === null || lo === null ? null : cmp(a, lo) >= 0;
        const leHi = a === null || hi === null ? null : cmp(a, hi) <= 0;
        if (geLo === false || leHi === false) return false;
        return geLo === null || leHi === null ? null : true;
      }
    }
  };
  return evalExpr;
}

/** Run a QuerySpec over the in-memory rows. Output shape matches the engine's normalized rows. */
export function runOracle(view: View, ds: LoadedDataset, spec: QuerySpec): Record<string, Value>[] {
  const env = typeEnv(view.dataset.columns, view.derived);
  const ev = evaluator(env, view.derived);
  const field = (id: string, r: Row) => ev({ k: 'col', id }, r);
  const ftype = (id: string): ColumnType => typeOf({ k: 'col', id }, env).type;
  const rows = spec.filter ? ds.rows.filter((r) => ev(spec.filter!, r) === true) : ds.rows.slice();
  const plot = (id: string, r: Row) => toPlotNumber(field(id, r), ftype(id));
  switch (spec.kind) {
    case 'count':
      return [{ n: BigInt(rows.length) }];
    case 'rows': {
      const keys = spec.orderBy ?? [];
      const sorted = rows.slice().sort((a, b) => {
        for (const k of keys) {
          const va = field(k.id, a);
          const vb = field(k.id, b);
          if (va === null || vb === null) {
            if (va === vb) continue;
            return va === null ? 1 : -1; // NULLS LAST both directions
          }
          const c = compareValues(va, vb);
          if (c) return k.desc ? -c : c;
        }
        return a.__row_id - b.__row_id;
      });
      const off = spec.offset ?? 0;
      return sorted.slice(off, off + spec.limit).map((r) => {
        const out: Record<string, Value> = { __row_id: BigInt(r.__row_id) };
        for (const id of spec.columns) out[id] = field(id, r);
        return out;
      });
    }
    case 'stats': {
      const xs = rows.map((r) => field(spec.field, r));
      const nonnull = xs.filter((v) => v !== null);
      const finite = nonnull.filter((v) => Number.isFinite(asNum(v)));
      const nums = finite.map(asNum);
      let min: Value = null;
      let max: Value = null;
      for (const v of finite) {
        if (min === null || compareValues(v, min) < 0) min = v;
        if (max === null || compareValues(v, max) > 0) max = v;
      }
      const sorted = nums.slice().sort((a, b) => a - b);
      return [
        {
          rows: BigInt(rows.length),
          nonnull: BigInt(nonnull.length),
          valid: BigInt(finite.length),
          mean: nums.length ? sampleVariance(nums).mean : null,
          variance: nums.length >= 2 ? sampleVariance(nums).variance : null,
          min,
          max,
          q25: quantile(sorted, 0.25),
          q50: quantile(sorted, 0.5),
          q75: quantile(sorted, 0.75),
        },
      ];
    }
    case 'histogram': {
      const h = histogram(rows.map((r) => plot(spec.field, r)), spec.edges);
      const out: Record<string, Value>[] = [];
      if (h.invalid) out.push({ bin: -2n, n: BigInt(h.invalid) });
      if (h.outOfRange) out.push({ bin: -1n, n: BigInt(h.outOfRange) });
      h.counts.forEach((n, i) => n && out.push({ bin: BigInt(i), n: BigInt(n) }));
      return out;
    }
    case 'extent': {
      const out: Record<string, Value> = { n: BigInt(rows.length) };
      spec.fields.forEach((id, i) => {
        const vals = rows.map((r) => plot(id, r)).filter((v): v is number => v !== null);
        out[`lo${i}`] = vals.length ? Math.min(...vals) : null;
        out[`hi${i}`] = vals.length ? Math.max(...vals) : null;
      });
      return [out];
    }
    case 'points':
      return rows
        .filter((r) => field(spec.x, r) !== null && field(spec.y, r) !== null)
        .slice(0, spec.limit)
        .map((r) => ({ __row_id: BigInt(r.__row_id), px: plot(spec.x, r), py: plot(spec.y, r) }));
    case 'density': {
      const cells = new Map<string, number>();
      const idx = (v: number, d: [number, number], n: number) => {
        const w = d[1] > d[0] ? (d[1] - d[0]) / n : 1;
        return Math.min(Math.max(Math.floor((v - d[0]) / w), 0), n - 1);
      };
      for (const r of rows) {
        const x = plot(spec.x, r);
        const y = plot(spec.y, r);
        if (x === null || y === null) continue;
        const key = `${idx(x, spec.xDomain, spec.nx)},${idx(y, spec.yDomain, spec.ny)}`;
        cells.set(key, (cells.get(key) ?? 0) + 1);
      }
      return [...cells.entries()]
        .map(([k, n]) => {
          const [bx, by] = k.split(',').map((s) => BigInt(s));
          return { bx, by, n: BigInt(n) };
        })
        .sort((a, b) => (a.bx === b.bx ? Number(a.by - b.by) : Number(a.bx - b.bx)));
    }
    case 'corr': {
      const pairs = rows
        .map((r) => [plot(spec.x, r), plot(spec.y, r)] as const)
        .filter((p): p is readonly [number, number] => p[0] !== null && p[1] !== null && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      return [{ n: BigInt(pairs.length), r: pearson(pairs.map((p) => p[0]), pairs.map((p) => p[1])) }];
    }
    case 'aggregate':
      return oracleAggregate(view, spec, rows, field, ftype);
    case 'line':
      return oracleLine(spec, rows, field, plot);
  }
}

const DAY = 86_400_000;

/** Start of the UTC bucket containing ms. Weeks start on Monday (ISO), like DuckDB's date_trunc. */
export function bucketStart(ms: number, b: TimeBucket): number {
  const d = new Date(ms);
  switch (b) {
    case 'hour':
      return Math.floor(ms / 3_600_000) * 3_600_000;
    case 'day':
      return Math.floor(ms / DAY) * DAY;
    case 'week': {
      const day = Math.floor(ms / DAY) * DAY;
      const dow = (new Date(day).getUTCDay() + 6) % 7; // Monday = 0
      return day - dow * DAY;
    }
    case 'month':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    case 'year':
      return Date.UTC(d.getUTCFullYear(), 0, 1);
  }
}

function keyOf(v: Value): string {
  return v === null ? '\u0000null' : `${typeof v}:${String(v)}`;
}

function oracleAggregate(
  view: View,
  spec: AggregateSpec,
  rows: Row[],
  field: (id: string, r: Row) => Value,
  ftype: (id: string) => ColumnType,
): Record<string, Value>[] {
  const kt = keyType(view, spec);
  const groups = new Map<string, { key: Value; rows: Row[] }>();
  for (const r of rows) {
    let k = field(spec.by, r);
    if (k !== null && spec.bucket) {
      k = kt === 'date' ? formatDateMs(bucketStart(Date.parse(`${k}T00:00:00Z`), spec.bucket)) : bucketStart(k as number, spec.bucket);
    }
    const id = keyOf(k);
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { key: k, rows: [] }));
    g.rows.push(r);
  }
  const out = [...groups.values()].map((g) => {
    const o: Record<string, Value> = { key: g.key };
    spec.measures.forEach((m, i) => {
      if (m.op === 'count') {
        o[`m${i}`] = BigInt(m.field ? g.rows.filter((r) => field(m.field!, r) !== null).length : g.rows.length);
        return;
      }
      const t = ftype(m.field!);
      let vals = g.rows.map((r) => field(m.field!, r)).filter((v) => v !== null);
      if (t === 'float64') vals = vals.filter((v) => Number.isFinite(v as number));
      if (!vals.length) {
        o[`m${i}`] = null;
        return;
      }
      if (m.op === 'sum') o[`m${i}`] = t === 'int64' ? checked((vals as bigint[]).reduce((a, b) => a + b, 0n)) : vals.reduce((a, b) => (a as number) + (b as number), 0);
      else if (m.op === 'mean') o[`m${i}`] = sampleVariance(vals.map(asNum)).mean;
      else {
        let best = vals[0];
        for (const v of vals) if (m.op === 'min' ? compareValues(v, best) < 0 : compareValues(v, best) > 0) best = v;
        o[`m${i}`] = best;
      }
    });
    return o;
  });
  const dir = spec.desc ? -1 : 1;
  const cmpNullLast = (a: Value, b: Value, d: number) => {
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return d * compareValues(a, b);
  };
  out.sort((a, b) => {
    if (spec.orderBy === 'key') return cmpNullLast(a.key, b.key, dir);
    return cmpNullLast(a[spec.orderBy], b[spec.orderBy], dir) || cmpNullLast(a.key, b.key, 1);
  });
  const total = BigInt(out.length);
  return out.slice(0, spec.limit).map((o) => ({ ...o, groups: total }));
}

function formatDateMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function oracleLine(spec: LineSpec, rows: Row[], field: (id: string, r: Row) => Value, plot: (id: string, r: Row) => number | null): Record<string, Value>[] {
  const [lo, hi, n] = spec.edges;
  const width = hi > lo ? (hi - lo) / n : 1;
  const keep = spec.series && spec.seriesValues ? new Set(spec.seriesValues.map(keyOf)) : null;
  const cells = new Map<string, { series: Value; bin: number; ys: number[] }>();
  for (const r of rows) {
    const s = spec.series ? field(spec.series, r) : null;
    if (keep && !keep.has(keyOf(s))) continue;
    const x = plot(spec.x, r);
    const y = plot(spec.y, r);
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y) || x < lo || x > hi) continue;
    const b = Math.min(Math.floor((x - lo) / width), n - 1);
    const id = `${keyOf(s)}|${b}`;
    let c = cells.get(id);
    if (!c) cells.set(id, (c = { series: s, bin: b, ys: [] }));
    c.ys.push(y);
  }
  return [...cells.values()]
    .sort((a, b) => {
      if (a.series !== b.series) {
        if (a.series === null) return 1;
        if (b.series === null) return -1;
        const c = compareValues(a.series, b.series);
        if (c) return c;
      }
      return a.bin - b.bin;
    })
    .map((c) => ({
      series: c.series,
      bin: BigInt(c.bin),
      n: BigInt(c.ys.length),
      mean: sampleVariance(c.ys).mean,
      lo: c.ys.reduce((a, b) => Math.min(a, b), Infinity),
      hi: c.ys.reduce((a, b) => Math.max(a, b), -Infinity),
    }));
}
