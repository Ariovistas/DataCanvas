/**
 * Plans and runs everything one dashboard frame needs, from one immutable snapshot of the
 * filters (C11). Each panel sees "every filter except its own selection" as its context, so a
 * brushed chart keeps showing what is outside its brush while every other view narrows.
 * The whole frame is committed together under the epoch it was planned from.
 */
import type { Engine } from './engine';
import { predicateFor, type FilterState } from '../core/filters';
import { panelProblem, type FieldInfo, type PanelSpec } from '../core/dashboard';
import { MAX_SERIES, keyType, type AggregateSpec, type QuerySpec, type View } from '../core/query';
import { equalWidthEdges } from '../core/stats';
import type { ColumnType, Value } from '../core/types';

export const MAX_EXACT_MARKS = 20_000;
export const DENSITY_GRID = { nx: 120, ny: 80 };

export interface QueryTrace {
  panel: string;
  kind: string;
  sql: string;
  cached: boolean;
  ms: number;
  rows: number;
  fingerprint: string;
}

export type PanelResult =
  | {
      kind: 'scatter';
      domain: { x: [number, number]; y: [number, number] };
      mode: 'exact' | 'binned';
      points: { id: number; x: number; y: number }[];
      cells: { bx: number; by: number; n: number }[];
      nx: number;
      ny: number;
      contextCount: number;
      corr: { n: number; r: number | null };
    }
  | {
      kind: 'line';
      domain: { x: [number, number]; y: [number, number] };
      edges: [number, number, number];
      series: { key: Value; points: { bin: number; n: number; mean: number; lo: number; hi: number }[] }[];
      omittedSeries: number;
    }
  | { kind: 'bar'; keyType: ColumnType; rows: { key: Value; value: number | null; exact: Value }[]; groups: number }
  | { kind: 'histogram'; edges: number[]; counts: number[]; context: number[]; outOfRange: number; invalid: number }
  | { kind: 'density'; domain: { x: [number, number]; y: [number, number] }; nx: number; ny: number; cells: { bx: number; by: number; n: number }[] }
  | { kind: 'stats'; stats: Record<string, Value> }
  | { kind: 'table' }
  | { kind: 'error'; message: string };

export interface DashboardFrame {
  epoch: number;
  total: number;
  filtered: number;
  results: Record<string, PanelResult>;
  queries: QueryTrace[];
  ms: number;
}

export function pad([lo, hi]: [number, number]): [number, number] {
  if (lo === hi) {
    const d = Math.abs(lo) * 0.05 || 1;
    return [lo - d, hi + d];
  }
  const d = (hi - lo) * 0.03;
  return [lo - d, hi + d];
}

const num = (v: Value) => (v === null ? null : typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : Number(v));

export async function runDashboardFrame(engine: Engine, view: View, filters: FilterState, panels: PanelSpec[], fields: FieldInfo[]): Promise<DashboardFrame> {
  const t0 = performance.now();
  const queries: QueryTrace[] = [];
  const run = async (panel: string, spec: QuerySpec) => {
    const r = await engine.run(view, spec);
    queries.push({ panel, kind: spec.kind, sql: r.sql, cached: r.cached, ms: r.ms, rows: r.rows.length, fingerprint: r.fingerprint });
    return r.rows;
  };
  const all = predicateFor(filters);
  const total = Number((await run('frame', { kind: 'count', filter: null }))[0].n);
  const filtered = Number((await run('frame', { kind: 'count', filter: all }))[0].n);
  const results: Record<string, PanelResult> = {};
  for (const p of panels) {
    const problem = panelProblem(p, fields);
    if (problem) {
      results[p.id] = { kind: 'error', message: problem };
      continue;
    }
    try {
      results[p.id] = await planPanel(p, view, filters, (spec) => run(p.id, spec));
    } catch (e) {
      results[p.id] = { kind: 'error', message: (e as Error).message };
    }
  }
  return { epoch: filters.epoch, total, filtered, results, queries, ms: performance.now() - t0 };
}

async function planPanel(p: PanelSpec, view: View, filters: FilterState, run: (s: QuerySpec) => Promise<Record<string, Value>[]>): Promise<PanelResult> {
  const all = predicateFor(filters);
  const context = predicateFor(filters, p.id);
  switch (p.kind) {
    case 'scatter': {
      const ext = (await run({ kind: 'extent', filter: null, fields: [p.x!, p.y!] }))[0];
      if (ext.lo0 === null || ext.lo1 === null) return { kind: 'error', message: 'No values to plot' };
      const domain = { x: pad([ext.lo0 as number, ext.hi0 as number]), y: pad([ext.lo1 as number, ext.hi1 as number]) };
      const c = (await run({ kind: 'corr', filter: all, x: p.x!, y: p.y! }))[0];
      const corr = { n: Number(c.n), r: c.r as number | null };
      const pts = await run({ kind: 'points', filter: context, x: p.x!, y: p.y!, limit: MAX_EXACT_MARKS + 1 });
      if (pts.length <= MAX_EXACT_MARKS) {
        return { kind: 'scatter', domain, mode: 'exact', points: pts.map((q) => ({ id: Number(q.__row_id), x: q.px as number, y: q.py as number })), cells: [], nx: 0, ny: 0, contextCount: pts.length, corr };
      }
      const cells = (await run({ kind: 'density', filter: context, x: p.x!, y: p.y!, xDomain: domain.x, yDomain: domain.y, ...DENSITY_GRID })).map((q) => ({ bx: Number(q.bx), by: Number(q.by), n: Number(q.n) }));
      return { kind: 'scatter', domain, mode: 'binned', points: [], cells, ...DENSITY_GRID, contextCount: cells.reduce((s, q) => s + q.n, 0), corr };
    }
    case 'density': {
      const ext = (await run({ kind: 'extent', filter: null, fields: [p.x!, p.y!] }))[0];
      if (ext.lo0 === null || ext.lo1 === null) return { kind: 'error', message: 'No values to plot' };
      const domain = { x: pad([ext.lo0 as number, ext.hi0 as number]), y: pad([ext.lo1 as number, ext.hi1 as number]) };
      const nx = 60;
      const ny = 40;
      const cells = (await run({ kind: 'density', filter: all, x: p.x!, y: p.y!, xDomain: domain.x, yDomain: domain.y, nx, ny })).map((q) => ({ bx: Number(q.bx), by: Number(q.by), n: Number(q.n) }));
      return { kind: 'density', domain, nx, ny, cells };
    }
    case 'line': {
      const ext = (await run({ kind: 'extent', filter: null, fields: [p.x!, p.y!] }))[0];
      if (ext.lo0 === null || ext.lo1 === null) return { kind: 'error', message: 'No values to plot' };
      const n = Math.max(2, Math.min(400, p.bins ?? 60));
      const edges: [number, number, number] = [ext.lo0 as number, ext.hi0 as number, n];
      let seriesValues: Value[] | undefined;
      let omitted = 0;
      if (p.series) {
        const top = await run({ kind: 'aggregate', filter: context, by: p.series, measures: [{ op: 'count' }], orderBy: 'm0', desc: true, limit: MAX_SERIES });
        seriesValues = top.map((r) => r.key);
        omitted = top.length ? Number(top[0].groups) - top.length : 0;
        if (!seriesValues.length) return { kind: 'line', domain: { x: pad([edges[0], edges[1]]), y: pad([ext.lo1 as number, ext.hi1 as number]) }, edges, series: [], omittedSeries: 0 };
      }
      const rows = await run({ kind: 'line', filter: context, x: p.x!, y: p.y!, ...(p.series ? { series: p.series, seriesValues } : {}), edges });
      const series = new Map<string, { key: Value; points: { bin: number; n: number; mean: number; lo: number; hi: number }[] }>();
      for (const r of rows) {
        const k = `${typeof r.series}:${String(r.series)}`;
        if (!series.has(k)) series.set(k, { key: r.series, points: [] });
        series.get(k)!.points.push({ bin: Number(r.bin), n: Number(r.n), mean: r.mean as number, lo: r.lo as number, hi: r.hi as number });
      }
      const ordered = seriesValues ? seriesValues.map((v) => series.get(`${typeof v}:${String(v)}`) ?? { key: v, points: [] }) : [...series.values()];
      return { kind: 'line', domain: { x: pad([edges[0], edges[1]]), y: pad([ext.lo1 as number, ext.hi1 as number]) }, edges, series: ordered, omittedSeries: omitted };
    }
    case 'bar': {
      const measure = p.measure ?? { op: 'count' as const };
      const spec: AggregateSpec = { kind: 'aggregate', filter: context, by: p.by!, ...(p.bucket ? { bucket: p.bucket } : {}), measures: [measure], orderBy: p.bucket ? 'key' : 'm0', desc: !p.bucket, limit: p.bucket ? 200 : 24 };
      const rows = await run(spec);
      return {
        kind: 'bar',
        keyType: keyType(view, spec),
        rows: rows.map((r) => ({ key: r.key, value: num(r.m0), exact: r.m0 })),
        groups: rows.length ? Number(rows[0].groups) : 0,
      };
    }
    case 'histogram': {
      const ext = (await run({ kind: 'extent', filter: null, fields: [p.field!] }))[0];
      if (ext.lo0 === null) return { kind: 'error', message: 'No values to plot' };
      const edges = equalWidthEdges(ext.lo0 as number, ext.hi0 as number, p.bins ?? 30);
      const toCounts = (rows: Record<string, Value>[]) => {
        const counts = Array.from({ length: edges.length - 1 }, () => 0);
        let outOfRange = 0;
        let invalid = 0;
        for (const r of rows) {
          const b = Number(r.bin);
          if (b === -1) outOfRange += Number(r.n);
          else if (b === -2) invalid += Number(r.n);
          else counts[b] += Number(r.n);
        }
        return { counts, outOfRange, invalid };
      };
      const sel = toCounts(await run({ kind: 'histogram', filter: all, field: p.field!, edges }));
      const ctx = toCounts(await run({ kind: 'histogram', filter: context, field: p.field!, edges }));
      return { kind: 'histogram', edges, counts: sel.counts, context: ctx.counts, outOfRange: sel.outOfRange, invalid: sel.invalid };
    }
    case 'stats':
      return { kind: 'stats', stats: (await run({ kind: 'stats', filter: all, field: p.field! }))[0] };
    case 'table':
      return { kind: 'table' };
  }
}
