import { readFileSync } from 'node:fs';
import path from 'node:path';
import { importCsv } from '../src/core/dataset';
import { createNodeRunner } from '../src/engine/duckdb-node';
import { Engine } from '../src/engine/engine';

export const fixture = (name: string) => new Uint8Array(readFileSync(path.resolve(import.meta.dirname, '../fixtures', name)));
export const bytesOf = (s: string) => new TextEncoder().encode(s);
export const load = (name: string) => importCsv(fixture(name), name);

let shared: Promise<Engine> | null = null;
/** One DuckDB-Wasm instance per test file. */
export function engine(): Promise<Engine> {
  shared ??= createNodeRunner().then((r) => new Engine(r));
  return shared;
}
