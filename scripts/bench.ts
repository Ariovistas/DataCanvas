/**
 * Local benchmark: synthetic sensor data at several sizes, timed through the real engine.
 * Run: npm run bench [-- --sizes 10000,100000,500000]   Prints a Markdown table.
 * Numbers depend on the machine; docs/benchmarks.md records one run with its hardware.
 */
import os from 'node:os';
import { defaultDashboard, type FieldInfo } from '../src/core/dashboard';
import { importCsv } from '../src/core/dataset';
import { emptyFilters, reduceFilters } from '../src/core/filters';
import { profileDataset } from '../src/core/profile';
import type { View } from '../src/core/query';
import { runDashboardFrame } from '../src/engine/dashboard-frame';
import { createNodeRunner } from '../src/engine/duckdb-node';
import { Engine } from '../src/engine/engine';

/** Deterministic synthetic CSV (no randomness from the OS, so every run sees the same bytes). */
export function syntheticCsv(rows: number): string {
  const stations = ['north', 'south', 'east', 'west', 'ridge', 'harbor', 'mesa', 'delta'];
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out = ['ts,station,temperature [°C],pressure [hPa],valid'];
  const t0 = Date.UTC(2026, 0, 1);
  for (let i = 0; i < rows; i++) {
    const t = new Date(t0 + Math.floor(i / stations.length) * 60_000).toISOString().slice(0, 16).replace('T', ' ');
    const s = stations[i % stations.length];
    const temp = (10 + 8 * Math.sin(i / 500) + (i % stations.length) - 3 + rnd() * 2).toFixed(2);
    out.push(`${t},${s},${rnd() < 0.01 ? '' : temp},${(1000 + rnd() * 25).toFixed(1)},${rnd() < 0.97}`);
  }
  return out.join('\n') + '\n';
}

const time = async <T>(f: () => Promise<T> | T): Promise<[T, number]> => {
  const t = performance.now();
  const r = await f();
  return [r, performance.now() - t];
};

async function main() {
  const arg = process.argv.indexOf('--sizes');
  const sizes = arg > 0 ? process.argv[arg + 1].split(',').map(Number) : [10_000, 100_000, 500_000];
  const engine = new Engine(await createNodeRunner());
  console.log(`Node ${process.version}, ${os.cpus()[0]?.model ?? 'cpu'} x${os.cpus().length}, ${os.platform()} ${os.arch()}\n`);
  console.log('| rows | CSV size | import + types | profile | load into DuckDB | first frame (6 panels) | same frame again (cache) | after a selection |');
  console.log('|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const n of sizes) {
    const csv = new TextEncoder().encode(syntheticCsv(n));
    const [ds, tImport] = await time(() => importCsv(csv, `synthetic-${n}.csv`));
    const [, tProfile] = await time(() => profileDataset(ds));
    const [, tLoad] = await time(() => engine.load(ds));
    const view: View = { dataset: ds.revision, derived: [] };
    const fields: FieldInfo[] = ds.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
    const dash = defaultDashboard(fields);
    const f0 = emptyFilters();
    const [, tFrame] = await time(() => runDashboardFrame(engine, view, f0, dash.panels, fields));
    const [, tCached] = await time(() => runDashboardFrame(engine, view, { ...f0, epoch: 1 }, dash.panels, fields));
    const bar = dash.panels.find((p) => p.kind === 'bar')!;
    const f1 = reduceFilters(f0, { type: 'select', sourceId: bar.id, selection: { kind: 'set', field: bar.by!, type: 'text', values: ['north', 'east'] } });
    const [, tSel] = await time(() => runDashboardFrame(engine, view, f1, dash.panels, fields));
    const ms = (x: number) => `${x.toFixed(0)} ms`;
    console.log(`| ${n.toLocaleString('en-US')} | ${(csv.byteLength / 1048576).toFixed(1)} MiB | ${ms(tImport)} | ${ms(tProfile)} | ${ms(tLoad)} | ${ms(tFrame)} | ${ms(tCached)} | ${ms(tSel)} |`);
  }
  await engine.close();
}

if (process.argv[1]?.endsWith('bench.ts')) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
