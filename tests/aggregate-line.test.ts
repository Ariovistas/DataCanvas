/** C05/C10: group-by aggregates and line envelopes agree with the reference evaluator. */
import { beforeAll, describe, expect, it } from 'vitest';
import { defineDerived, parseFilter, type DerivedColumn } from '../src/core/expr';
import { bucketStart, runOracle } from '../src/core/oracle';
import { rowsMatch } from '../src/core/compare';
import { compileQuery, type AggregateSpec, type QuerySpec, type View } from '../src/core/query';
import type { LoadedDataset } from '../src/core/types';
import type { Engine } from '../src/engine/engine';
import { bytesOf, engine, load } from './helpers';
import { importCsv } from '../src/core/dataset';

let eng: Engine;
let sensors: LoadedDataset;
let sales: LoadedDataset;
let sv: View;
let xv: View;
const id = (ds: LoadedDataset, label: string) => ds.revision.columns.find((c) => c.label === label)!.id;

beforeAll(async () => {
  eng = await engine();
  sensors = await load('sensors.csv');
  sales = await load('sales.csv');
  await eng.load(sensors);
  await eng.load(sales);
  sv = { dataset: sensors.revision, derived: [] };
  const xd: DerivedColumn[] = [];
  xd.push(defineDerived('revenue_minor', 'quantity * unit_price_minor - discount_minor', sales.revision.columns, xd));
  xv = { dataset: sales.revision, derived: xd };
});

async function same(view: View, ds: LoadedDataset, spec: QuerySpec) {
  const got = (await eng.run(view, spec)).rows;
  const want = runOracle(view, ds, spec);
  expect(rowsMatch(got, want).problem ?? 'ok').toBe('ok');
  return got;
}

describe('aggregate', () => {
  it('counts and averages by category', async () => {
    const rows = await same(sv, sensors, {
      kind: 'aggregate', filter: null, by: id(sensors, 'station'),
      measures: [{ op: 'count' }, { op: 'mean', field: id(sensors, 'temperature') }, { op: 'count', field: id(sensors, 'temperature') }],
      orderBy: 'key', limit: 50,
    });
    expect(rows.map((r) => r.key)).toEqual(['east', 'north', 'ridge', 'south', 'west']);
    expect(rows.every((r) => r.m0 === 400n)).toBe(true);
    expect(rows[0].groups).toBe(5n);
  });

  it('sums int64 money exactly and sorts by a measure', async () => {
    const rows = await same(xv, sales, {
      kind: 'aggregate', filter: null, by: id(sales, 'category'),
      measures: [{ op: 'sum', field: 'd0' }, { op: 'max', field: id(sales, 'quantity') }],
      orderBy: 'm0', desc: true, limit: 10,
    });
    expect(typeof rows[0].m0).toBe('bigint');
    expect((rows[0].m0 as bigint) >= (rows[1].m0 as bigint)).toBe(true);
  });

  it('buckets dates by month and week (weeks start Monday)', async () => {
    for (const bucket of ['month', 'week', 'year', 'day'] as const) {
      const rows = await same(xv, sales, {
        kind: 'aggregate', filter: null, by: id(sales, 'order_date'), bucket,
        measures: [{ op: 'count' }, { op: 'sum', field: 'd0' }], orderBy: 'key', limit: 200,
      });
      expect(rows.length).toBeGreaterThan(0);
    }
    expect(new Date(bucketStart(Date.UTC(2026, 0, 1), 'week')).toISOString().slice(0, 10)).toBe('2025-12-29');
  });

  it('buckets timestamps by hour and day', async () => {
    for (const bucket of ['hour', 'day', 'week', 'month'] as const) {
      await same(sv, sensors, {
        kind: 'aggregate', filter: null, by: id(sensors, 'ts'), bucket,
        measures: [{ op: 'min', field: id(sensors, 'temperature') }, { op: 'max', field: id(sensors, 'temperature') }],
        orderBy: 'key', limit: 200,
      });
    }
  });

  it('applies filters, limits groups and reports the total group count', async () => {
    const f = parseFilter("region != 'Pune'", sales.revision.columns);
    const rows = await same(xv, sales, {
      kind: 'aggregate', filter: f, by: id(sales, 'order_date'), bucket: 'day',
      measures: [{ op: 'count' }], orderBy: 'm0', desc: true, limit: 5,
    });
    expect(rows).toHaveLength(5);
    expect(Number(rows[0].groups)).toBeGreaterThan(5);
  });

  it('keeps a NULL group, sorted last', async () => {
    const ds = await importCsv(bytesOf('k,v\na,1\n,2\nb,3\n,4\n'), 'nulls.csv');
    await eng.load(ds);
    const v = { dataset: ds.revision, derived: [] };
    const rows = await same(v, ds, { kind: 'aggregate', filter: null, by: 'c0', measures: [{ op: 'sum', field: 'c1' }], orderBy: 'key', limit: 10 });
    expect(rows.map((r) => r.key)).toEqual(['a', 'b', null]);
    expect(rows[2].m0).toBe(6n);
  });

  it('refuses unsafe or unbounded group specs', () => {
    const base: AggregateSpec = { kind: 'aggregate', filter: null, by: id(sensors, 'station'), measures: [{ op: 'count' }], orderBy: 'key', limit: 10 };
    expect(() => compileQuery(sv, { ...base, by: id(sensors, 'temperature') })).toThrow(/histogram/);
    expect(() => compileQuery(sv, { ...base, limit: 5000 })).toThrow(/groups/);
    expect(() => compileQuery(sv, { ...base, bucket: 'day' })).toThrow(/date or timestamp/);
    expect(() => compileQuery(sv, { ...base, measures: [{ op: 'sum', field: id(sensors, 'station') }] })).toThrow(/numeric/);
    expect(() => compileQuery(sv, { ...base, measures: [] })).toThrow(/1 to 4/);
    expect(() => compileQuery(sv, { ...base, orderBy: 'm7' })).toThrow(/Sort/);
  });

  it('compiles to parameterized SQL with no user text', () => {
    const f = parseFilter("station == 'x''); DROP TABLE t; --'", sensors.revision.columns);
    const q = compileQuery(sv, { kind: 'aggregate', filter: f, by: id(sensors, 'station'), measures: [{ op: 'count' }], orderBy: 'key', limit: 10 });
    expect(q.sql).not.toContain('DROP');
    expect(q.params).toContain("x'); DROP TABLE t; --");
  });
});

describe('line envelope', () => {
  const lo = Date.UTC(2026, 0, 1);
  const hi = lo + 399 * 3_600_000;
  it('matches the oracle without series', async () => {
    const rows = await same(sv, sensors, { kind: 'line', filter: null, x: id(sensors, 'ts'), y: id(sensors, 'temperature'), edges: [lo, hi, 50] });
    expect(rows.length).toBe(50);
    for (const r of rows) expect((r.lo as number) <= (r.mean as number) && (r.mean as number) <= (r.hi as number)).toBe(true);
  });
  it('splits series and keeps only chosen series', async () => {
    const rows = await same(sv, sensors, {
      kind: 'line', filter: null, x: id(sensors, 'ts'), y: id(sensors, 'temperature'),
      series: id(sensors, 'station'), seriesValues: ['north', 'ridge'], edges: [lo, hi, 40],
    });
    expect(new Set(rows.map((r) => r.series))).toEqual(new Set(['north', 'ridge']));
  });
  it('preserves extremes: envelope min/max equal the raw min/max', async () => {
    const rows = await same(sv, sensors, { kind: 'line', filter: null, x: id(sensors, 'ts'), y: id(sensors, 'temperature'), edges: [lo, hi, 7] });
    const mins = Math.min(...rows.map((r) => r.lo as number));
    const maxs = Math.max(...rows.map((r) => r.hi as number));
    const temps = sensors.rows.map((r) => r[id(sensors, 'temperature')] as number | null).filter((v): v is number => v !== null);
    expect(mins).toBe(Math.min(...temps));
    expect(maxs).toBe(Math.max(...temps));
  });
  it('works with a filter, date x and derived y', async () => {
    const f = parseFilter("category IN ('Pens','Bags')", sales.revision.columns, xv.derived);
    const d0 = Date.UTC(2026, 0, 1);
    await same(xv, sales, { kind: 'line', filter: f, x: id(sales, 'order_date'), y: 'd0', series: id(sales, 'category'), edges: [d0, d0 + 334 * 86_400_000, 30] });
  });
  it('validates ranges, bucket counts and field types', () => {
    const b = { kind: 'line' as const, filter: null, x: id(sensors, 'ts'), y: id(sensors, 'temperature') };
    expect(() => compileQuery(sv, { ...b, edges: [lo, hi, 0] })).toThrow(/buckets/);
    expect(() => compileQuery(sv, { ...b, edges: [hi, lo, 10] })).toThrow(/increasing/);
    expect(() => compileQuery(sv, { ...b, y: id(sensors, 'station'), edges: [lo, hi, 10] })).toThrow(/numeric/);
    expect(() => compileQuery(sv, { ...b, series: id(sensors, 'station'), seriesValues: Array(9).fill('x'), edges: [lo, hi, 10] })).toThrow(/series/);
  });
});
