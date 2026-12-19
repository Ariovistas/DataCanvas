/** C07/C11: a dashboard frame runs every panel from one filter snapshot, with per-panel context. */
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultDashboard, type FieldInfo, type PanelSpec } from '../src/core/dashboard';
import { emptyFilters, predicateFor, reduceFilters, type FilterState } from '../src/core/filters';
import { runOracle } from '../src/core/oracle';
import { rowsMatch } from '../src/core/compare';
import type { View } from '../src/core/query';
import type { LoadedDataset } from '../src/core/types';
import { importCsv } from '../src/core/dataset';
import { MAX_EXACT_MARKS, runDashboardFrame } from '../src/engine/dashboard-frame';
import type { Engine } from '../src/engine/engine';
import { bytesOf, engine, load } from './helpers';

let eng: Engine;
let ds: LoadedDataset;
let view: View;
let fields: FieldInfo[];
let panels: PanelSpec[];
const col = (label: string) => ds.revision.columns.find((c) => c.label === label)!.id;
const byKind = (k: PanelSpec['kind']) => panels.find((p) => p.kind === k)!;

beforeAll(async () => {
  eng = await engine();
  ds = await load('sensors.csv');
  await eng.load(ds);
  view = { dataset: ds.revision, derived: [] };
  fields = ds.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
  panels = defaultDashboard(fields).panels;
});

describe('dashboard frame', () => {
  it('renders every default panel without errors', async () => {
    const f = await runDashboardFrame(eng, view, emptyFilters(), panels, fields);
    expect(f.total).toBe(ds.rows.length);
    expect(f.filtered).toBe(ds.rows.length);
    for (const p of panels) expect(f.results[p.id].kind, p.title).toBe(p.kind);
    const line = f.results[byKind('line').id];
    if (line.kind !== 'line') throw new Error();
    expect(line.series.length).toBeGreaterThan(1);
    const points = line.series.reduce((s, x) => s + x.points.reduce((t, q) => t + q.n, 0), 0);
    expect(points).toBe(ds.rows.filter((r) => r[col('temperature')] !== null).length);
  });

  it('bar results match the reference evaluator', async () => {
    const bar = byKind('bar');
    const f = await runDashboardFrame(eng, view, emptyFilters(), [bar], fields);
    const r = f.results[bar.id];
    if (r.kind !== 'bar') throw new Error(r.kind);
    const want = runOracle(view, ds, { kind: 'aggregate', filter: null, by: bar.by!, measures: [bar.measure!], orderBy: 'm0', desc: true, limit: 24 });
    expect(rowsMatch(r.rows.map((x) => ({ key: x.key, m0: x.exact })), want.map((w) => ({ key: w.key, m0: w.m0 }))).problem ?? 'ok').toBe('ok');
    expect(r.keyType).toBe('text');
  });

  it('a bar selection filters other panels but not itself', async () => {
    const bar = byKind('bar');
    const hist = byKind('histogram');
    const stats = byKind('stats');
    let filters: FilterState = emptyFilters();
    filters = reduceFilters(filters, { type: 'select', sourceId: bar.id, selection: { kind: 'set', field: bar.by!, type: 'text', values: ['north'] } });
    const f = await runDashboardFrame(eng, view, filters, [bar, hist, stats], fields);
    expect(f.epoch).toBe(1);
    expect(f.filtered).toBe(ds.rows.filter((r) => r[bar.by!] === 'north').length);
    const b = f.results[bar.id];
    if (b.kind !== 'bar') throw new Error();
    expect(b.rows.length).toBeGreaterThan(1); // its own selection does not narrow it
    const h = f.results[hist.id];
    if (h.kind !== 'histogram') throw new Error();
    const field = hist.field!;
    const north = ds.rows.filter((r) => r[bar.by!] === 'north');
    expect(h.counts.reduce((a, c) => a + c, 0) + h.outOfRange).toBe(north.filter((r) => typeof r[field] === 'number').length);
    expect(h.invalid).toBe(north.filter((r) => r[field] === null).length);
    // the histogram's context ignores only the histogram's own selection, so here it equals the selection
    expect(h.context).toEqual(h.counts);
    const s = f.results[stats.id];
    if (s.kind !== 'stats') throw new Error();
    const want = runOracle(view, ds, { kind: 'stats', filter: predicateFor(filters), field: stats.field! })[0];
    expect(rowsMatch([s.stats], [want]).problem ?? 'ok').toBe('ok');
  });

  it('a histogram brush keeps the histogram context and narrows the selection', async () => {
    const hist = byKind('histogram');
    const field = hist.field!;
    const filters = reduceFilters(emptyFilters(), { type: 'select', sourceId: hist.id, selection: { kind: 'interval', field, type: 'float64', lo: 0, hi: 5 } });
    const f = await runDashboardFrame(eng, view, filters, [hist], fields);
    const h = f.results[hist.id];
    if (h.kind !== 'histogram') throw new Error();
    const all = ds.rows.filter((r) => typeof r[field] === 'number').length;
    expect(h.context.reduce((a, c) => a + c, 0)).toBe(all);
    expect(h.counts.reduce((a, c) => a + c, 0)).toBe(ds.rows.filter((r) => typeof r[field] === 'number' && (r[field] as number) >= 0 && (r[field] as number) <= 5).length);
  });

  it('reports a panel problem instead of failing the frame', async () => {
    const broken: PanelSpec = { id: 'px', kind: 'scatter', title: 'broken', x: 'nope', y: col('pressure'), layout: { x: 0, y: 0, w: 4, h: 3 } };
    const f = await runDashboardFrame(eng, view, emptyFilters(), [broken, byKind('table')], fields);
    expect(f.results.px).toEqual({ kind: 'error', message: 'Pick an x field' });
    expect(f.results[byKind('table').id].kind).toBe('table');
  });

  it('a second identical frame is served from the cache', async () => {
    await runDashboardFrame(eng, view, emptyFilters(), panels, fields);
    const again = await runDashboardFrame(eng, view, emptyFilters(), panels, fields);
    expect(again.queries.every((q) => q.cached)).toBe(true);
  });

  it('switches the scatter to binned marks above the exact-mark budget', async () => {
    const n = MAX_EXACT_MARKS + 500;
    const lines = ['a,b'];
    for (let i = 0; i < n; i++) lines.push(`${i % 997},${(i * 7) % 1009}`);
    const big = await importCsv(bytesOf(lines.join('\n')), 'big.csv');
    await eng.load(big);
    const v: View = { dataset: big.revision, derived: [] };
    const fs: FieldInfo[] = big.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
    const p: PanelSpec = { id: 'p1', kind: 'scatter', title: 's', x: fs[0].id, y: fs[1].id, layout: { x: 0, y: 0, w: 8, h: 4 } };
    const f = await runDashboardFrame(eng, v, emptyFilters(), [p], fs);
    const r = f.results.p1;
    if (r.kind !== 'scatter') throw new Error(r.kind);
    expect(r.mode).toBe('binned');
    expect(r.contextCount).toBe(n);
    expect(r.corr.n).toBe(n);
  });

  it('limits line series to the most common values and reports the rest', async () => {
    const lines = ['t,v,k'];
    for (let i = 0; i < 300; i++) lines.push(`${i},${i % 13},k${i % 11}`);
    const d = await importCsv(bytesOf(lines.join('\n')), 'many-series.csv');
    await eng.load(d);
    const v: View = { dataset: d.revision, derived: [] };
    const fs: FieldInfo[] = d.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
    const p: PanelSpec = { id: 'p1', kind: 'line', title: 'l', x: fs[0].id, y: fs[1].id, series: fs[2].id, bins: 20, layout: { x: 0, y: 0, w: 8, h: 4 } };
    const r = (await runDashboardFrame(eng, v, emptyFilters(), [p], fs)).results.p1;
    if (r.kind !== 'line') throw new Error(r.kind);
    expect(r.series).toHaveLength(8);
    expect(r.omittedSeries).toBe(3);
  });
});
