/**
 * The core check from the plan: compiled SQL on DuckDB-Wasm must agree with an independent
 * reference evaluator (exact for integers/text, plan tolerance for floats).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { defineDerived, parseFilter, type DerivedColumn } from '../src/core/expr';
import { runOracle } from '../src/core/oracle';
import { rowsMatch } from '../src/core/compare';
import { equalWidthEdges } from '../src/core/stats';
import type { QuerySpec, View } from '../src/core/query';
import type { LoadedDataset } from '../src/core/types';
import type { Engine } from '../src/engine/engine';
import { bytesOf, engine, load } from './helpers';
import { importCsv } from '../src/core/dataset';

let eng: Engine;
let sensors: LoadedDataset;
let sales: LoadedDataset;
let sensorsView: View;
let salesView: View;

beforeAll(async () => {
  eng = await engine();
  sensors = await load('sensors.csv');
  sales = await load('sales.csv');
  await eng.load(sensors);
  await eng.load(sales);
  const sd: DerivedColumn[] = [];
  sd.push(defineDerived('temp_f', 'temperature * 1.8 + 32', sensors.revision.columns, sd));
  sd.push(defineDerived('hour_band', 'round(temperature / uncertainty, 1)', sensors.revision.columns, sd));
  sensorsView = { dataset: sensors.revision, derived: sd };
  const xd: DerivedColumn[] = [];
  xd.push(defineDerived('revenue_minor', 'quantity * unit_price_minor - discount_minor', sales.revision.columns, xd));
  xd.push(defineDerived('month_no', 'month(order_date)', sales.revision.columns, xd));
  xd.push(defineDerived('per_unit', 'discount_minor / quantity', sales.revision.columns, xd));
  salesView = { dataset: sales.revision, derived: xd };
});

async function same(view: View, ds: LoadedDataset, spec: QuerySpec) {
  const got = (await eng.run(view, spec)).rows;
  const want = runOracle(view, ds, spec);
  const r = rowsMatch(got, want);
  expect(r.problem ?? 'ok').toBe('ok');
  return got;
}

const F = (view: View, src: string) => parseFilter(src, view.dataset.columns, view.derived);

describe('engine agrees with the reference evaluator', () => {
  it('loads every row with its stable id', async () => {
    const got = await same(sensorsView, sensors, { kind: 'count', filter: null });
    expect(got[0].n).toBe(2000n);
  });

  const sensorFilters = [
    'valid',
    "station IN ('north', 'ridge') AND temperature > 5",
    'temperature IS NULL',
    'NOT valid OR temp_f >= 50',
    "ts BETWEEN '2026-01-05 00:00' AND '2026-01-09 12:00'",
    'abs(temperature - 7) <= 2.5 AND [uncertainty] < 0.3',
    "upper(station) == 'EAST' AND month(ts) == 1",
    'coalesce(temperature, -100) < -99',
  ];
  for (const src of sensorFilters) {
    it(`rows + count: ${src}`, async () => {
      const f = F(sensorsView, src);
      await same(sensorsView, sensors, { kind: 'count', filter: f });
      await same(sensorsView, sensors, { kind: 'rows', filter: f, columns: ['c0', 'c1', 'c2', 'c5', 'd0', 'd1'], limit: 300 });
    });
  }

  it('sorts with NULLS LAST and stable row-id tie-breaks, then pages', async () => {
    for (const desc of [false, true]) {
      for (const offset of [0, 150, 1950]) {
        await same(sensorsView, sensors, { kind: 'rows', filter: null, columns: ['c1', 'c2'], orderBy: [{ id: 'c2', desc }], limit: 100, offset });
      }
    }
    await same(salesView, sales, { kind: 'rows', filter: null, columns: ['c1', 'c2', 'd0'], orderBy: [{ id: 'c1' }, { id: 'd0', desc: true }], limit: 600 });
  });

  it('integer arithmetic stays exact (int64)', async () => {
    const got = await same(salesView, sales, { kind: 'rows', filter: F(salesView, 'revenue_minor > 1000000'), columns: ['d0'], limit: 600 });
    expect(typeof got[0].d0).toBe('bigint');
  });

  it('division by zero gives NULL, not an error or infinity', async () => {
    const ds = await importCsv(bytesOf('a,b\n1,0\n4,2\n,3\n'), 'div.csv');
    await eng.load(ds);
    const d = [defineDerived('q', 'a / b', ds.revision.columns, [])];
    const got = await same({ dataset: ds.revision, derived: d }, ds, { kind: 'rows', filter: null, columns: ['d0'], limit: 10 });
    expect(got.map((r) => r.d0)).toEqual([null, 2, null]);
  });

  it('statistics: count, valid n, mean, sample variance, quantiles, min, max', async () => {
    for (const [view, ds, field, src] of [
      [sensorsView, sensors, 'c2', ''],
      [sensorsView, sensors, 'c2', "station == 'south'"],
      [salesView, sales, 'd0', "region == 'Pune'"],
      [salesView, sales, 'c3', ''],
      [salesView, sales, 'd2', 'discount_minor > 0'],
    ] as const) {
      const got = await same(view, ds, { kind: 'stats', filter: src ? F(view, src) : null, field });
      expect(Number(got[0].valid)).toBeGreaterThan(0);
    }
  });

  it('statistics on one row: variance is undefined, not zero', async () => {
    const got = await same(sensorsView, sensors, { kind: 'stats', filter: F(sensorsView, "ts == '2026-01-01 00:00' AND station == 'north'"), field: 'c2' });
    expect(got[0].valid).toBe(1n);
    expect(got[0].variance).toBe(null);
  });

  it('histograms conserve counts: bins + out of range + missing = rows', async () => {
    const edges = equalWidthEdges(-10, 25, 35);
    const f = F(sensorsView, "station != 'west'");
    const got = await same(sensorsView, sensors, { kind: 'histogram', filter: f, field: 'c2', edges });
    const count = (await eng.run(sensorsView, { kind: 'count', filter: f })).rows[0].n as bigint;
    expect(got.reduce((s, r) => s + (r.n as bigint), 0n)).toBe(count);
    // narrow edges force out-of-range values
    await same(sensorsView, sensors, { kind: 'histogram', filter: null, field: 'c2', edges: equalWidthEdges(0, 10, 10) });
    // timestamps and constant data (single bin)
    await same(sensorsView, sensors, { kind: 'histogram', filter: null, field: 'c0', edges: equalWidthEdges(Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 17), 16) });
    await same(salesView, sales, { kind: 'histogram', filter: F(salesView, "category == 'Pens'"), field: 'c4', edges: [1200, 1200] });
  });

  it('scatter extent, exact points, density grid and Pearson r', async () => {
    const f = F(sensorsView, 'valid');
    const ext = await same(sensorsView, sensors, { kind: 'extent', filter: null, fields: ['c0', 'c2'] });
    await same(sensorsView, sensors, { kind: 'points', filter: f, x: 'c0', y: 'c2', limit: 5000 });
    await same(sensorsView, sensors, {
      kind: 'density',
      filter: f,
      x: 'c0',
      y: 'c2',
      xDomain: [ext[0].lo0 as number, ext[0].hi0 as number],
      yDomain: [ext[0].lo1 as number, ext[0].hi1 as number],
      nx: 40,
      ny: 30,
    });
    await same(sensorsView, sensors, { kind: 'corr', filter: f, x: 'c2', y: 'd0' });
    const r = await same(sensorsView, sensors, { kind: 'corr', filter: null, x: 'c2', y: 'c4' });
    expect(Math.abs(r[0].r as number)).toBeLessThan(1);
  });

  it('Pearson r is undefined for zero variance', async () => {
    const r = await same(salesView, sales, { kind: 'corr', filter: F(salesView, "category == 'Pens'"), x: 'c3', y: 'c4' });
    expect(r[0].r).toBe(null);
  });

  it('caches by fingerprint and returns identical rows', async () => {
    const spec: QuerySpec = { kind: 'count', filter: F(sensorsView, 'temperature > 12.5') };
    const a = await eng.run(sensorsView, spec);
    const b = await eng.run(sensorsView, spec);
    expect(b.cached).toBe(true);
    expect(b.rows).toEqual(a.rows);
    expect(b.fingerprint).toBe(a.fingerprint);
  });

  it('overflow in int64 arithmetic is an explicit error in both evaluators', async () => {
    const ds = await importCsv(bytesOf('a\n9223372036854775807\n'), 'max.csv');
    await eng.load(ds);
    const d = [defineDerived('b', 'a + 1', ds.revision.columns, [])];
    const view = { dataset: ds.revision, derived: d };
    const spec: QuerySpec = { kind: 'rows', filter: null, columns: ['d0'], limit: 1 };
    await expect(eng.run(view, spec)).rejects.toThrow(/[Oo]verflow|[Oo]ut of [Rr]ange/);
    expect(() => runOracle(view, ds, spec)).toThrow(/overflow/);
  });
});
