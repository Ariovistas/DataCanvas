import type { Value } from './types';

/** Plan tolerance for floats: 1e-9 + 1e-7*|expected|. Integers, text, booleans compare exactly. */
export function valuesMatch(actual: Value, expected: Value): boolean {
  if (actual === null || expected === null) return actual === expected;
  if (typeof actual === 'number' && typeof expected === 'number') {
    return Math.abs(actual - expected) <= 1e-9 + 1e-7 * Math.abs(expected);
  }
  return typeof actual === typeof expected && actual === expected;
}

export function rowsMatch(actual: Record<string, Value>[], expected: Record<string, Value>[]): { ok: boolean; problem?: string } {
  if (actual.length !== expected.length) return { ok: false, problem: `row count ${actual.length} vs ${expected.length}` };
  for (let i = 0; i < actual.length; i++) {
    const keys = new Set([...Object.keys(actual[i]), ...Object.keys(expected[i])]);
    for (const k of keys) {
      if (!valuesMatch(actual[i][k] ?? null, expected[i][k] ?? null)) {
        return { ok: false, problem: `row ${i}, ${k}: ${String(actual[i][k])} vs ${String(expected[i][k])}` };
      }
    }
  }
  return { ok: true };
}
