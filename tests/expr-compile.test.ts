import { describe, expect, it } from 'vitest';
import { canonicalExpr, defineDerived, parseExpr, parseFilter, scopeFor, typeEnv, typeOf } from '../src/core/expr';
import { compileQuery, fingerprint } from '../src/core/query';
import type { Column } from '../src/core/types';
import { load } from './helpers';

const cols: Column[] = [
  { id: 'c0', label: 'station', type: 'text', nullable: false },
  { id: 'c1', label: 'ts', type: 'timestamp', nullable: false },
  { id: 'c2', label: 'temperature', type: 'float64', nullable: true },
  { id: 'c3', label: 'humidity', type: 'int64', nullable: true },
  { id: 'c4', label: 'odd name"; DROP TABLE x; --', type: 'int64', nullable: false },
];
const env = typeEnv(cols);
const P = (s: string) => parseExpr(s, scopeFor(cols));

describe('typed expressions', () => {
  it('respects precedence', () => {
    const e = P('humidity + 2 * 3 > 10 AND NOT station == \'x\' OR temperature IS NULL');
    expect(e.k).toBe('bin');
    expect((e as { op: string }).op).toBe('OR');
    expect(typeOf(e, env).type).toBe('boolean');
  });
  it('infers numeric result types', () => {
    expect(typeOf(P('humidity + 1'), env).type).toBe('int64');
    expect(typeOf(P('humidity + 1.5'), env).type).toBe('float64');
    expect(typeOf(P('humidity / 2'), env)).toEqual({ type: 'float64', nullable: true });
    expect(typeOf(P('year(ts)'), env).type).toBe('int64');
    expect(typeOf(P('coalesce(temperature, 0)'), env)).toEqual({ type: 'float64', nullable: false });
  });
  it('rejects type errors with positions', () => {
    expect(() => typeOf(P("station + 1"), env)).toThrow(/needs numbers.*\(at 1-/);
    expect(() => typeOf(P('temperature == NULL'), env)).toThrow(/IS NULL/);
    expect(() => typeOf(P("ts > 5"), env)).toThrow(/Cannot compare/);
    expect(() => P('eval(1)')).toThrow(/Unknown function/);
    expect(() => P('nope > 1')).toThrow(/Unknown column/);
    expect(() => P('(1 + 2')).toThrow(/Expected "\)"/);
  });
  it('enforces size and depth limits', () => {
    expect(() => P('('.repeat(30) + '1' + ')'.repeat(30))).not.toThrow(); // parentheses add no nodes
    expect(() => P(Array.from({ length: 30 }, () => 'abs(').join('') + '1' + ')'.repeat(30))).toThrow(/nested/);
    expect(() => P(Array.from({ length: 300 }, () => '1').join(' + '))).toThrow(/parts|nested/);
  });
  it('coerces text literals next to timestamps and dates', () => {
    const e = parseFilter("ts >= '2026-03-01 06:00'", cols);
    expect(JSON.stringify(canonicalExpr(e))).toContain('"type":"timestamp"');
  });
  it('derived columns get stable ids, type checks and unique names', () => {
    const d0 = defineDerived('temp_f', 'temperature * 1.8 + 32', cols, []);
    const d1 = defineDerived('hot', 'temp_f > 50', cols, [d0]);
    expect([d0.id, d0.type, d1.id, d1.type]).toEqual(['d0', 'float64', 'd1', 'boolean']);
    expect(() => defineDerived('temp_f', '1', cols, [d0])).toThrow(/already used/);
    expect(() => defineDerived('x', 'x + 1', cols, [d0])).toThrow(/Unknown column/); // cannot refer to itself
  });
});

describe('SQL compiler', () => {
  it('never puts user labels or literal values into SQL text', async () => {
    const ds = await load('slice-10.csv');
    const view = { dataset: { ...ds.revision, columns: cols }, derived: [] };
    const f = parseFilter("[odd name\"; DROP TABLE x; --] > 3 AND station == 'o''brien; DROP'", cols);
    const q = compileQuery(view, { kind: 'rows', filter: f, columns: ['c0', 'c4'], limit: 10 });
    expect(q.sql).not.toContain('DROP');
    expect(q.sql).not.toContain('brien');
    expect(q.sql).toContain('"c4"');
    expect(q.params).toEqual(['3', "o'brien; DROP"]);
    expect(new Set(q.sql.match(/\$\d+/g)).size).toBe(q.params.length);
  });
  it('fingerprints meaning, not formatting', async () => {
    const ds = await load('slice-10.csv');
    const view = { dataset: ds.revision, derived: [] };
    const a = parseFilter('temperature > 4', ds.revision.columns);
    const b = parseFilter('  temperature    >    4 ', ds.revision.columns);
    const c = parseFilter('temperature > 5', ds.revision.columns);
    const fa = await fingerprint(view, { kind: 'count', filter: a });
    expect(await fingerprint(view, { kind: 'count', filter: b })).toBe(fa);
    expect(await fingerprint(view, { kind: 'count', filter: c })).not.toBe(fa);
  });
  it('bounds row queries and requires equal-width histogram edges', async () => {
    const ds = await load('slice-10.csv');
    const view = { dataset: ds.revision, derived: [] };
    expect(() => compileQuery(view, { kind: 'rows', filter: null, columns: ['c0'], limit: 1_000_000 })).toThrow(/limit/);
    expect(() => compileQuery(view, { kind: 'histogram', filter: null, field: 'c2', edges: [0, 1, 5] })).toThrow(/equal-width/);
  });
});
