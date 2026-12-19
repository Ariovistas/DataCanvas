/** C05: the bounded many-to-one lookup join, checked against DuckDB's own LEFT JOIN. */
import { beforeAll, describe, expect, it } from 'vitest';
import { lookupJoin } from '../src/core/transforms';
import { importCsv } from '../src/core/dataset';
import { loadStatements } from '../src/engine/engine';
import { createNodeRunner } from '../src/engine/duckdb-node';
import { runOracle } from '../src/core/oracle';
import { rowsMatch } from '../src/core/compare';
import { parseFilter } from '../src/core/expr';
import type { LoadedDataset } from '../src/core/types';
import { bytesOf, engine, load } from './helpers';

let sensors: LoadedDataset;
let stations: LoadedDataset;
const col = (ds: LoadedDataset, label: string) => ds.revision.columns.find((c) => c.label === label)!.id;

beforeAll(async () => {
  sensors = await load('sensors.csv');
  stations = await load('stations.csv');
});

describe('lookup join', () => {
  it('adds lookup columns, keeps every base row and its id', async () => {
    const { dataset, report } = await lookupJoin(sensors, stations, {
      baseKey: col(sensors, 'station'),
      lookupKey: col(stations, 'station'),
      columns: [col(stations, 'region'), col(stations, 'elevation')],
    });
    expect(dataset.rows).toHaveLength(2000);
    expect(dataset.rows.map((r) => r.__row_id)).toEqual(sensors.rows.map((r) => r.__row_id));
    expect(report.matchedRows).toBe(2000);
    expect(report.unusedLookupRows).toBe(1); // "summit" has no readings
    const region = dataset.revision.columns.find((c) => c.label === 'region')!;
    const elev = dataset.revision.columns.find((c) => c.label === 'elevation')!;
    expect(elev.unit).toBe('m');
    expect(dataset.rows[4][region.id]).toBe('Highlands'); // ridge
    expect(dataset.revision.lineage!.kind).toBe('lookup-join');
    expect(dataset.revision.revisionId).not.toBe(sensors.revision.revisionId);
  });

  it('agrees with a DuckDB LEFT JOIN on the same tables', async () => {
    const { dataset } = await lookupJoin(sensors, stations, {
      baseKey: col(sensors, 'station'),
      lookupKey: col(stations, 'station'),
      columns: [col(stations, 'region'), col(stations, 'latitude'), col(stations, 'commissioned')],
    });
    const runner = await createNodeRunner();
    for (const ds of [sensors, stations]) {
      const st = loadStatements(ds);
      await runner.registerText(st.fileName, st.csv);
      await runner.exec(st.sql);
    }
    const tb = `t_${sensors.revision.revisionId}`;
    const tl = `t_${stations.revision.revisionId}`;
    const sql = `SELECT b."__row_id" AS id, l."c2" AS region, l."c4" AS lat, CAST(l."c6" AS VARCHAR) AS comm FROM ${tb} b LEFT JOIN ${tl} l ON b."c1" = l."c0" ORDER BY b."__row_id"`;
    const got = await runner.query(sql, []);
    const ids = dataset.revision.columns.slice(-3).map((c) => c.id);
    expect(got).toHaveLength(2000);
    got.forEach((g, i) => {
      const r = dataset.rows[i];
      expect(Number(g.id)).toBe(r.__row_id);
      expect(g.region).toBe(r[ids[0]]);
      expect(g.lat).toBe(r[ids[1]]);
      expect(g.comm).toBe(r[ids[2]]);
    });
    await runner.close();
  });

  it('refuses a lookup with duplicate keys (cardinality guard)', async () => {
    const dup = await importCsv(bytesOf('station,region\nnorth,A\nnorth,B\nsouth,C\n'), 'dup.csv');
    await expect(lookupJoin(sensors, dup, { baseKey: col(sensors, 'station'), lookupKey: 'c0', columns: ['c1'] })).rejects.toMatchObject({
      code: 'join.cardinality',
      details: ['duplicate key: north'],
    });
  });

  it('refuses empty lookup keys, mismatched key types and the key as a column', async () => {
    const nul = await importCsv(bytesOf('station,region\n,A\nsouth,C\n'), 'nul.csv');
    await expect(lookupJoin(sensors, nul, { baseKey: col(sensors, 'station'), lookupKey: 'c0', columns: ['c1'] })).rejects.toMatchObject({ code: 'join.cardinality' });
    const ints = await importCsv(bytesOf('station,region\n1,A\n'), 'ints.csv');
    await expect(lookupJoin(sensors, ints, { baseKey: col(sensors, 'station'), lookupKey: 'c0', columns: ['c1'] })).rejects.toMatchObject({ code: 'join.type' });
    await expect(lookupJoin(sensors, stations, { baseKey: col(sensors, 'station'), lookupKey: 'c0', columns: ['c0'] })).rejects.toMatchObject({ code: 'join.columns' });
    await expect(lookupJoin(sensors, stations, { baseKey: col(sensors, 'temperature'), lookupKey: 'c0', columns: ['c1'] })).rejects.toMatchObject({ code: 'join.key' });
  });

  it('reports unmatched keys and fills NULLs', async () => {
    const part = await importCsv(bytesOf('station,zone\nnorth,1\nsouth,2\n'), 'part.csv');
    const { dataset, report } = await lookupJoin(sensors, part, { baseKey: col(sensors, 'station'), lookupKey: 'c0', columns: ['c1'] });
    expect(report.matchedRows).toBe(800);
    expect(report.unmatchedKeys.sort()).toEqual(['east', 'ridge', 'west']);
    const z = dataset.revision.columns.at(-1)!;
    expect(z.nullable).toBe(true);
    expect(dataset.rows.filter((r) => r[z.id] === null)).toHaveLength(1200);
  });

  it('renames clashing labels and is queryable on the engine (vs oracle)', async () => {
    const clash = await importCsv(bytesOf('station,temperature\nnorth,x\nsouth,y\neast,z\nwest,w\nridge,v\n'), 'clash.csv');
    const { dataset } = await lookupJoin(sensors, clash, { baseKey: col(sensors, 'station'), lookupKey: 'c0', columns: ['c1'] });
    expect(dataset.revision.columns.at(-1)!.label).toBe('temperature (clash)');
    const eng = await engine();
    await eng.load(dataset);
    const view = { dataset: dataset.revision, derived: [] };
    const f = parseFilter("[temperature (clash)] IN ('x','v')", dataset.revision.columns);
    const spec = { kind: 'aggregate' as const, filter: f, by: col(sensors, 'station'), measures: [{ op: 'count' as const }], orderBy: 'key' as const, limit: 10 };
    const r = rowsMatch((await eng.run(view, spec)).rows, runOracle(view, dataset, spec));
    expect(r.problem ?? 'ok').toBe('ok');
  });

  it('is deterministic: the same join gives the same revision id', async () => {
    const spec = { baseKey: col(sensors, 'station'), lookupKey: col(stations, 'station'), columns: [col(stations, 'region')] };
    const a = await lookupJoin(sensors, stations, spec);
    const b = await lookupJoin(sensors, stations, spec);
    expect(a.dataset.revision.revisionId).toBe(b.dataset.revision.revisionId);
    expect(a.dataset.revision.lineage!.lineageHash).toBe(b.dataset.revision.lineage!.lineageHash);
  });
});
