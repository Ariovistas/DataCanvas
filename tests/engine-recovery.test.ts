/** C17/C18: timeouts, restart and reload, query trace and engine statistics. */
import { describe, expect, it } from 'vitest';
import { Engine, QueryTimeoutError, type SqlRunner } from '../src/engine/engine';
import { createNodeRunner } from '../src/engine/duckdb-node';
import type { View } from '../src/core/query';
import { load } from './helpers';

/** Wraps a real runner; `hang` makes the next query never answer, like a stuck worker. */
function flaky(real: SqlRunner) {
  const state = { hang: false, closed: false };
  const runner: SqlRunner = {
    registerText: (n, t) => real.registerText(n, t),
    exec: (s) => real.exec(s),
    query: (s, p) => (state.hang ? new Promise(() => undefined) : real.query(s, p)),
    close: async () => {
      state.closed = true;
    },
  };
  return { runner, state };
}

describe('engine recovery', () => {
  it('stops a stuck query, restarts and reloads data, then answers again', async () => {
    const ds = await load('slice-10.csv');
    const view: View = { dataset: ds.revision, derived: [] };
    const first = flaky(await createNodeRunner());
    let made = 0;
    const eng = new Engine(first.runner, {
      timeoutMs: 150,
      factory: async () => {
        made++;
        return createNodeRunner();
      },
    });
    await eng.load(ds);
    expect(Number((await eng.run(view, { kind: 'count', filter: null })).rows[0].n)).toBe(10);
    first.state.hang = true;
    await expect(eng.run(view, { kind: 'count', filter: { k: 'lit', type: 'boolean', value: true } })).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(first.state.closed).toBe(true);
    expect(made).toBe(1);
    const again = await eng.run(view, { kind: 'stats', filter: null, field: 'c3' });
    expect(again.cached).toBe(false);
    expect(Number(again.rows[0].rows)).toBe(10);
    const st = eng.stats();
    expect(st).toMatchObject({ timeouts: 1, restarts: 1, loadedDatasets: 1 });
    const trace = eng.recentQueries();
    expect(trace[0].outcome).toBe('ok');
    expect(trace.some((t) => t.outcome === 'timeout')).toBe(true);
  });

  it('counts errors and cache hits, and reports percentiles', async () => {
    const ds = await load('slice-10.csv');
    const view: View = { dataset: ds.revision, derived: [] };
    const eng = new Engine(await createNodeRunner(), { traceSize: 3 });
    expect(eng.stats().p50ms).toBeNull();
    await eng.load(ds);
    await eng.run(view, { kind: 'count', filter: null });
    await eng.run(view, { kind: 'count', filter: null });
    expect(eng.stats()).toMatchObject({ queriesRun: 1, cacheHits: 1, cacheEntries: 1 });
    expect(eng.stats().p95ms).toBeGreaterThanOrEqual(0);
    await expect(eng.run({ dataset: { ...ds.revision, revisionId: 'rev_x' }, derived: [] }, { kind: 'count', filter: null })).rejects.toThrow(/not loaded/);
    eng.clearCache();
    expect(eng.stats().cacheEntries).toBe(0);
    for (let i = 0; i < 5; i++) await eng.run(view, { kind: 'stats', filter: null, field: 'c3' });
    expect(eng.recentQueries()).toHaveLength(3);
  });

  it('without a factory a restart is a no-op', async () => {
    const eng = new Engine(await createNodeRunner());
    expect(await eng.restart()).toBe(false);
  });

  it('records runner errors without restarting', async () => {
    const ds = await load('slice-10.csv');
    const real = await createNodeRunner();
    const runner: SqlRunner = { ...real, registerText: real.registerText, exec: real.exec, close: real.close, query: async (s, p) => (s.includes('count(*) AS n FROM') && !s.includes('WHERE') && p.length === 0 ? real.query(s, p) : Promise.reject(new Error('Binder Error: boom'))) };
    const eng = new Engine(runner, { factory: () => createNodeRunner() });
    await eng.load(ds);
    await expect(eng.run({ dataset: ds.revision, derived: [] }, { kind: 'stats', filter: null, field: 'c3' })).rejects.toThrow(/boom/);
    expect(eng.stats()).toMatchObject({ errors: 1, restarts: 0 });
    expect(eng.recentQueries()[0]).toMatchObject({ outcome: 'error', error: 'Binder Error: boom' });
  });
});
