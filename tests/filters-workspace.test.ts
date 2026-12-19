import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/core/hash';
import { EpochGate, FilterHistory, emptyFilters, predicateFor, reduceFilters } from '../src/core/filters';
import { ConflictError, MemoryStore, commitRevision, openWorkspace, specFrom } from '../src/core/workspace';
import { histogram, pearson, quantile, sampleVariance, equalWidthEdges } from '../src/core/stats';
import { toCsv } from '../src/core/export';
import { FileStore } from '../src/engine/file-store';
import { fixture, load } from './helpers';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('linked filter algebra', () => {
  it('combines sources with AND, sets with OR; empty set matches nothing', () => {
    let s = reduceFilters(emptyFilters(), { type: 'select', sourceId: 'a', selection: { kind: 'interval', field: 'c1', type: 'float64', lo: 1, hi: 2 } });
    s = reduceFilters(s, { type: 'select', sourceId: 'b', selection: { kind: 'set', field: 'c0', type: 'text', values: ['x', 'y'] } });
    const p = predicateFor(s)!;
    expect(p.k).toBe('bin');
    expect(canonicalJson(p)).toContain('"between"');
    expect(canonicalJson(p)).toContain('"in"');
    const none = reduceFilters(s, { type: 'select', sourceId: 'b', selection: { kind: 'set', field: 'c0', type: 'text', values: [] } });
    expect(canonicalJson(predicateFor(none))).toContain('"value":false');
  });
  it('a chart can exclude its own brush for context', () => {
    const s = reduceFilters(emptyFilters(), { type: 'select', sourceId: 'scatter', selection: { kind: 'interval', field: 'c1', type: 'float64', lo: 1, hi: 2 } });
    expect(predicateFor(s, 'scatter')).toBe(null);
    expect(predicateFor(s)).not.toBe(null);
  });
  it('every command bumps the epoch, and undo gets a NEW epoch', () => {
    const h = new FilterHistory();
    h.apply({ type: 'select', sourceId: 'a', selection: { kind: 'interval', field: 'c1', type: 'float64', lo: 1, hi: 2 } });
    h.apply({ type: 'clear', sourceId: 'a' });
    expect(h.current.epoch).toBe(2);
    const u = h.undo();
    expect(u.epoch).toBe(3);
    expect(Object.keys(u.sources)).toEqual(['a']);
  });
  it('the epoch gate drops stale results', () => {
    const g = new EpochGate<string>();
    g.advance(1);
    g.advance(2);
    expect(g.offer(1, 'old')).toBe(false);
    expect(g.offer(2, 'new')).toBe(true);
    expect(g.committed).toEqual({ epoch: 2, value: 'new' });
    expect(g.staleDropped).toBe(1);
  });
});

describe('reference statistics', () => {
  it('mean, sample variance, quantiles, Pearson and histogram edges', () => {
    expect(sampleVariance([2, 4, 4, 4, 5, 5, 7, 9])).toEqual({ mean: 5, variance: 32 / 7 });
    expect(sampleVariance([3]).variance).toBe(null);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([], 0.5)).toBe(null);
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 12);
    expect(pearson([1, 1, 1], [2, 4, 6])).toBe(null);
    expect(equalWidthEdges(5, 5, 10)).toEqual([5, 5]);
    const h = histogram([0, 1, 2, 10, null, -1, 11], [0, 5, 10]);
    expect(h).toEqual({ edges: [0, 5, 10], counts: [3, 1], outOfRange: 2, invalid: 1 });
  });
});

describe('workspace revisions', () => {
  async function setup() {
    const ds = await load('slice-10.csv');
    const spec = specFrom(ds.revision, {}, [], emptyFilters(), [], ['c0']);
    return { ds, spec, source: fixture('slice-10.csv') };
  }
  it('saves and reopens with an identical source digest', async () => {
    const { spec, source } = await setup();
    const store = new MemoryStore();
    const m = await commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: null, spec, source });
    const o = await openWorkspace(store, 'w');
    expect(o.manifest.revId).toBe(m.revId);
    expect(o.source).toEqual(source);
  });
  it('refuses a second writer with a stale parent (no last-write-wins)', async () => {
    const { spec, source } = await setup();
    const store = new MemoryStore();
    const m1 = await commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: null, spec, source });
    await commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: m1.revId, spec: { ...spec, tableColumns: ['c1'] }, source });
    await expect(commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: m1.revId, spec: { ...spec, tableColumns: ['c2'] }, source })).rejects.toBeInstanceOf(ConflictError);
  });
  it('detects a tampered manifest and damaged source data', async () => {
    const { spec, source } = await setup();
    const store = new MemoryStore();
    const m = await commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: null, spec, source });
    const bad = await store.getRevision('w', m.revId);
    bad!.spec.tableColumns = ['c3'];
    await store.putRevision(bad!);
    await expect(openWorkspace(store, 'w')).rejects.toThrow(/digest/);
    await store.putRevision(m);
    store.chunks.set(spec.dataset.sourceSha256, new Uint8Array([1, 2, 3]));
    await expect(openWorkspace(store, 'w')).rejects.toThrow(/damaged/);
  });
  it('refuses to save when the bytes do not match the dataset', async () => {
    const { spec } = await setup();
    await expect(commitRevision(new MemoryStore(), { workspaceId: 'w', name: 'W', expectedParent: null, spec, source: new Uint8Array([1]) })).rejects.toThrow(/do not match/);
  });
  it('the file store round-trips, including int64 brush bounds', async () => {
    const { ds, source } = await setup();
    const f = reduceFilters(emptyFilters(), { type: 'select', sourceId: 's', selection: { kind: 'interval', field: 'c3', type: 'int64', lo: 60n, hi: 9007199254740993n } });
    const spec = specFrom(ds.revision, {}, [], f, [], ['c0']);
    const store = new FileStore(await mkdtemp(path.join(os.tmpdir(), 'dc-')));
    await commitRevision(store, { workspaceId: 'w', name: 'W', expectedParent: null, spec, source });
    const o = await openWorkspace(store, 'w');
    expect(o.manifest.spec.filters.sources.s).toMatchObject({ lo: 60n, hi: 9007199254740993n });
  });
});

describe('export', () => {
  it('writes exact values: full int64, round-trip floats, ISO UTC timestamps, quoted text', () => {
    const csv = toCsv(
      [
        { id: 'a', label: 'big', type: 'int64' },
        { id: 'b', label: 'x', type: 'float64' },
        { id: 'c', label: 'when', type: 'timestamp' },
        { id: 'd', label: 'note', type: 'text' },
      ],
      [{ __row_id: 0n, a: 9007199254740993n, b: 0.1 + 0.2, c: Date.UTC(2026, 2, 1, 6), d: 'a, "b"' }],
    );
    expect(csv).toBe('row_id,big,x,when,note\n0,9007199254740993,0.30000000000000004,2026-03-01T06:00:00.000Z,"a, ""b"""\n');
  });
});
