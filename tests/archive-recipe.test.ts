/** C14/C15: workspace v2 recipes, replay from bytes, v1 migration and portable archives. */
import { strToU8, unzipSync, zipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { ARCHIVE_LIMITS, isSafeEntryName, openArchive, packArchive } from '../src/core/archive';
import { defaultDashboard } from '../src/core/dashboard';
import { defineDerived, type DerivedColumn } from '../src/core/expr';
import { emptyFilters, reduceFilters } from '../src/core/filters';
import { sha256Hex } from '../src/core/hash';
import { rebuildFromSpec } from '../src/core/recipe';
import { lookupJoin } from '../src/core/transforms';
import type { LoadedDataset } from '../src/core/types';
import { MemoryStore, commitRevision, migrateSpec, openWorkspace, specFrom, type WorkspaceSpec } from '../src/core/workspace';
import { fixture, load } from './helpers';

let sensors: LoadedDataset;
let stations: LoadedDataset;
let joined: LoadedDataset;
let derived: DerivedColumn[];
let spec: WorkspaceSpec;
const col = (ds: LoadedDataset, label: string) => ds.revision.columns.find((c) => c.label === label)!.id;

beforeAll(async () => {
  sensors = await load('sensors.csv');
  stations = await load('stations.csv');
  const join = { baseKey: col(sensors, 'station'), lookupKey: col(stations, 'station'), columns: [col(stations, 'region'), col(stations, 'elevation')] };
  joined = (await lookupJoin(sensors, stations, join)).dataset;
  derived = [defineDerived('temp_f', 'temperature * 9 / 5 + 32', joined.revision.columns, [])];
  const fields = [...joined.revision.columns, ...derived.map((d) => ({ id: d.id, label: d.name, type: d.type }))];
  const filters = reduceFilters(emptyFilters(), { type: 'select', sourceId: 'p2', selection: { kind: 'set', field: col(sensors, 'station'), type: 'text', values: ['north'] } });
  spec = specFrom(sensors.revision, {}, derived, filters, defaultDashboard(fields), ['c0', 'c1'], {
    lookups: [{ sourceName: 'stations.csv', sourceSha256: stations.revision.sourceSha256, importOptions: stations.revision.importOptions, typeOverrides: {}, join }],
    resultRevisionId: joined.revision.revisionId,
    title: 'Sensor week',
  });
});

describe('recipe replay', () => {
  it('rebuilds the joined dataset and formulas from the raw bytes', async () => {
    const r = await rebuildFromSpec(spec, fixture('sensors.csv'), [fixture('stations.csv')]);
    expect(r.dataset.revision.revisionId).toBe(joined.revision.revisionId);
    expect(r.dataset.rows).toEqual(joined.rows);
    expect(r.derived.map((d) => d.id)).toEqual(['d0']);
    expect(r.joins[0].matchedRows).toBe(2000);
  });
  it('refuses a lookup file that changed', async () => {
    const changed = new TextEncoder().encode(new TextDecoder().decode(fixture('stations.csv')).replace('Highlands', 'Lowlands'));
    await expect(rebuildFromSpec(spec, fixture('sensors.csv'), [changed])).rejects.toThrow(/digest/);
  });
  it('refuses when the replay does not reproduce the recorded revision', async () => {
    await expect(rebuildFromSpec({ ...spec, resultRevisionId: 'rev_000000000000' }, fixture('sensors.csv'), [fixture('stations.csv')])).rejects.toThrow(/expected rev_000000000000/);
    await expect(rebuildFromSpec(spec, fixture('sensors.csv'), [])).rejects.toThrow(/lookup file/);
  });
});

describe('workspace v2', () => {
  it('stores every source and reopens with the dashboard', async () => {
    const store = new MemoryStore();
    const m = await commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: null, spec, source: fixture('sensors.csv'), lookupSources: [fixture('stations.csv')] });
    expect(m.dataRefs).toHaveLength(2);
    const o = await openWorkspace(store, 'w');
    expect(o.spec.dashboard!.panels.length).toBe(spec.dashboard!.panels.length);
    expect(o.lookupSources[0]).toEqual(fixture('stations.csv'));
    store.chunks.set(stations.revision.sourceSha256, new Uint8Array([1]));
    await expect(openWorkspace(store, 'w')).rejects.toThrow(/damaged/);
  });
  it('refuses a commit with missing lookup bytes', async () => {
    await expect(commitRevision(new MemoryStore(), { workspaceId: 'w', name: 'W', expectedParent: null, spec, source: fixture('sensors.csv') })).rejects.toThrow(/lookup source/);
  });
  it('migrates a v1 spec: charts become panels and selections follow them', () => {
    const f = reduceFilters(emptyFilters(), { type: 'select', sourceId: 'scatter', selection: { kind: 'interval', field: 'c2', type: 'float64', lo: 0, hi: 1 } });
    const v1 = specFrom(sensors.revision, {}, [], f, [{ id: 'scatter', kind: 'scatter', x: 'c0', y: 'c2', title: 'Temp', filterGroup: 'main' }], ['c0']);
    expect(v1.schemaVersion).toBe(1);
    const v2 = migrateSpec(v1);
    expect(v2.schemaVersion).toBe(2);
    expect(v2.dashboard!.panels.map((p) => p.kind)).toEqual(['scatter', 'table']);
    expect(Object.keys(v2.filters.sources)).toEqual(['p1']);
    expect(v2.resultRevisionId).toBe(sensors.revision.revisionId);
    expect(migrateSpec(v2)).toBe(v2);
    expect(() => migrateSpec({ ...v1, schemaVersion: 9 as 1 })).toThrow(/Unsupported/);
  });
});

describe('archives', () => {
  const pack = () => packArchive({ spec, sources: [fixture('sensors.csv'), fixture('stations.csv')], reportHtml: '<!doctype html><title>r</title>', createdAt: '2026-01-01T00:00:00Z' });
  it('round-trips and replays to the same dataset', async () => {
    const { zip, manifest } = await pack();
    expect(manifest.files.map((f) => f.path)).toEqual(['README.txt', `data/${sensors.revision.sourceSha256}.csv`, `data/${stations.revision.sourceSha256}.csv`, 'report.html', 'workspace.json'].sort());
    const o = await openArchive(zip);
    expect(o.spec).toEqual(spec);
    expect(o.reportHtml).toContain('<title>r</title>');
    const r = await rebuildFromSpec(o.spec, o.source, o.lookupSources);
    expect(r.dataset.revision.revisionId).toBe(joined.revision.revisionId);
  });
  it('is byte-stable for the same content', async () => {
    const a = await pack();
    const b = await pack();
    expect(await sha256Hex(a.zip)).toBe(await sha256Hex(b.zip));
  });
  it('accepts only known entry names', () => {
    expect(isSafeEntryName('workspace.json')).toBe(true);
    expect(isSafeEntryName(`data/${'a'.repeat(64)}.csv`)).toBe(true);
    for (const bad of ['../evil.sh', '/etc/passwd', 'data/../../x.csv', 'data\\x.csv', 'data/abc.csv', 'notes.txt', 'workspace.json/']) expect(isSafeEntryName(bad), bad).toBe(false);
  });
  it('refuses path traversal and unexpected files', async () => {
    const { zip } = await pack();
    const files = unzipSync(zip);
    await expect(openArchive(zipSync({ ...files, '../evil.sh': strToU8('rm -rf /') }))).rejects.toMatchObject({ details: [expect.stringContaining('unexpected entry')] });
  });
  it('detects a changed file, a changed recipe and a missing file', async () => {
    const { zip } = await pack();
    const files = unzipSync(zip);
    const dataKey = `data/${stations.revision.sourceSha256}.csv`;
    await expect(openArchive(zipSync({ ...files, [dataKey]: strToU8('station\nx\n') }))).rejects.toThrow(/does not match the manifest/);
    const ws = JSON.parse(new TextDecoder().decode(files['workspace.json']));
    ws.title = 'edited';
    await expect(openArchive(zipSync({ ...files, 'workspace.json': strToU8(JSON.stringify(ws)) }))).rejects.toThrow(/does not match/);
    const { [dataKey]: _gone, ...rest } = files;
    await expect(openArchive(zipSync(rest))).rejects.toThrow(/no data\//);
  });
  it('refuses a zip bomb before inflating it', async () => {
    const { zip } = await pack();
    const files = unzipSync(zip);
    const bomb = new Uint8Array(ARCHIVE_LIMITS.maxRatio * 1024 * 64); // highly compressible zeros
    await expect(openArchive(zipSync({ ...files, 'report.html': bomb }))).rejects.toMatchObject({ details: [expect.stringMatching(/compression ratio/)] });
  });
  it('refuses things that are not archives', async () => {
    await expect(openArchive(strToU8('hello'))).rejects.toThrow(/readable zip/);
    await expect(openArchive(zipSync({ 'manifest.json': strToU8('{"format":"other"}'), 'workspace.json': strToU8('{}') }))).rejects.toThrow(/Not a DataCanvas archive/);
    await expect(openArchive(zipSync({ 'manifest.json': strToU8('not json'), 'workspace.json': strToU8('{}') }))).rejects.toThrow(/valid JSON/);
  });
  it('refuses a source that does not match the spec when packing', async () => {
    await expect(packArchive({ spec, sources: [fixture('sensors.csv'), fixture('regions.csv')] })).rejects.toThrow(/digest/);
  });
});
