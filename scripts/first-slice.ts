/**
 * Headless walk-through of the plan's first vertical slice, using the real engine (DuckDB-Wasm in Node).
 * Run: npm run demo:slice     (writes into ./demo-output/first-slice, contacts no network hosts)
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { proposeImport, commitImport } from '../src/core/dataset';
import { parseFilter, defineDerived, type DerivedColumn } from '../src/core/expr';
import { emptyFilters, predicateFor, reduceFilters, EpochGate } from '../src/core/filters';
import { runOracle } from '../src/core/oracle';
import { fingerprint, type QuerySpec, type View } from '../src/core/query';
import { buildExport } from '../src/core/export';
import { commitRevision, openWorkspace, specFrom, type ChartSpec } from '../src/core/workspace';
import { createNodeRunner } from '../src/engine/duckdb-node';
import { Engine } from '../src/engine/engine';
import { FileStore } from '../src/engine/file-store';
import { toPlotNumber } from '../src/core/values';
import { canonicalJson } from '../src/core/hash';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'demo-output', 'first-slice');
const step = (n: number, s: string) => console.log(`\n[${n}/7] ${s}`);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

async function main() {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const engine = new Engine(await createNodeRunner());

  step(1, 'Register the 10-row CSV fixture with a deterministic schema and stable row ids');
  const bytes = new Uint8Array(await readFile(path.join(root, 'fixtures/slice-10.csv')));
  const proposal = await proposeImport(bytes, 'slice-10.csv');
  for (const c of proposal.columns) console.log(`  ${c.id}  ${c.label.padEnd(12)} ${c.proposedType.padEnd(10)} nulls=${c.nullCount}${c.unit ? `  unit=${c.unit}` : ''}`);
  const ds = await commitImport(bytes, proposal); // the user accepted the proposal
  console.log(`  sha256 ${ds.revision.sourceSha256}`);
  console.log(`  ${ds.revision.rowCount} rows, row ids ${ds.rows[0].__row_id}..${ds.rows.at(-1)!.__row_id}`);
  await engine.load(ds);

  step(2, 'Typed formulas compiled to parameterized SQL');
  const derived: DerivedColumn[] = [defineDerived('temp_f', '[temperature] * 1.8 + 32', ds.revision.columns, [])];
  const view: View = { dataset: ds.revision, derived };
  const globalSource = "station != 'east'";
  let filters = reduceFilters(emptyFilters(), { type: 'setGlobal', expr: parseFilter(globalSource, ds.revision.columns, derived), source: globalSource });
  const rowsSpec = (f: typeof filters): QuerySpec => ({ kind: 'rows', filter: predicateFor(f), columns: ['c0', 'c1', 'c2', 'd0'], limit: 100 });
  const compiled = engine.compile(view, rowsSpec(filters));
  console.log(`  derived: temp_f = [temperature] * 1.8 + 32  -> ${derived[0].type}`);
  console.log(`  filter : ${globalSource}`);
  console.log(`  SQL    : ${compiled.sql}`);
  console.log(`  params : ${JSON.stringify(compiled.params)}`);

  step(3, 'Bounded result from the engine, checked against the independent oracle');
  let res = await engine.run(view, rowsSpec(filters));
  const oracle = runOracle(view, ds, rowsSpec(filters));
  console.log(`  engine rows=${res.rows.length}  oracle rows=${oracle.length}  match=${same(res.rows, oracle)}`);
  if (!same(res.rows, oracle)) throw new Error('Engine and oracle disagree');

  step(4, 'Scatter (ts vs temperature) and exact table on one shared domain');
  const extent = (await engine.run(view, { kind: 'extent', filter: null, fields: ['c1', 'c2'] })).rows[0];
  const pts = (await engine.run(view, { kind: 'points', filter: predicateFor(filters), x: 'c1', y: 'c2', limit: 50_000 })).rows;
  console.log(`  domain x=[${new Date(extent.lo0 as number).toISOString()} .. ${new Date(extent.hi0 as number).toISOString()}]  y=[${extent.lo1} .. ${extent.hi1}]`);
  console.log(`  scatter marks=${pts.length} (exact, no sampling); table rows=${res.rows.length}`);
  await writeFile(path.join(out, 'scatter.svg'), scatterSvg(pts, extent));
  console.log('  wrote demo-output/first-slice/scatter.svg');

  step(5, 'Brush an x interval; count and table update from the same epoch');
  const gate = new EpochGate<{ count: number; rows: number }>();
  const stalePlannedAt = filters.epoch;
  const lo = Date.parse('2026-03-01T00:00:00Z');
  const hi = Date.parse('2026-03-01T06:00:00Z');
  filters = reduceFilters(filters, { type: 'select', sourceId: 'scatter-1', selection: { kind: 'interval', field: 'c1', type: 'timestamp', lo, hi } });
  gate.advance(filters.epoch);
  const [count, rows] = await Promise.all([
    engine.run(view, { kind: 'count', filter: predicateFor(filters) }),
    engine.run(view, rowsSpec(filters)),
  ]);
  const accepted = gate.offer(filters.epoch, { count: Number(count.rows[0].n), rows: rows.rows.length });
  const staleAccepted = gate.offer(stalePlannedAt, { count: 999, rows: 999 });
  console.log(`  brush ts in [00:00, 06:00] -> epoch ${filters.epoch}: count=${count.rows[0].n}, table rows=${rows.rows.length}, committed=${accepted}`);
  console.log(`  a late result from epoch ${stalePlannedAt} was ${staleAccepted ? 'ACCEPTED (bug)' : 'dropped as stale'}`);
  res = rows;

  step(6, 'Save the workspace, reopen it, and check the source digest');
  const store = new FileStore(path.join(out, 'store'));
  const charts: ChartSpec[] = [{ id: 'scatter-1', kind: 'scatter', x: 'c1', y: 'c2', title: 'Temperature over time', filterGroup: 'main' }];
  const spec = specFrom(ds.revision, {}, derived, filters, charts, ['c0', 'c1', 'c2', 'd0']);
  const rev = await commitRevision(store, { workspaceId: 'demo', name: 'First slice', expectedParent: null, spec, source: bytes });
  const reopened = await openWorkspace(store, 'demo');
  const ds2 = await commitImport(reopened.source, await proposeImport(reopened.source, reopened.manifest.spec.dataset.sourceName, reopened.manifest.spec.dataset.importOptions));
  console.log(`  saved revision ${rev.revId}; reopened digest matches=${ds2.revision.sourceSha256 === ds.revision.sourceSha256}, schema matches=${ds2.revision.schemaHash === ds.revision.schemaHash}`);
  try {
    await commitRevision(store, { workspaceId: 'demo', name: 'First slice', expectedParent: null, spec, source: bytes });
  } catch (e) {
    console.log(`  second writer with a stale parent was refused: ${(e as Error).message}`);
  }

  step(7, 'Export the exact CSV plus a manifest');
  const cols = [...ds.revision.columns.filter((c) => ['c0', 'c1', 'c2'].includes(c.id)), { id: 'd0', label: 'temp_f', type: derived[0].type }];
  const exp = await buildExport({
    columns: cols.map((c) => ({ id: c.id, label: c.label, type: c.type })),
    rows: res.rows,
    dataset: { sourceName: ds.revision.sourceName, sourceSha256: ds.revision.sourceSha256, revisionId: ds.revision.revisionId },
    workspaceRevision: rev.revId,
    epoch: filters.epoch,
    filterFormula: `${globalSource} AND ts BETWEEN 2026-03-01T00:00Z AND 2026-03-01T06:00Z`,
    filter: predicateFor(filters),
    queryFingerprint: await fingerprint(view, rowsSpec(filters)),
  });
  await writeFile(path.join(out, 'export.csv'), exp.csv);
  await writeFile(path.join(out, 'export.manifest.json'), exp.manifestJson);
  console.log('  wrote demo-output/first-slice/export.csv and export.manifest.json');
  console.log(exp.csv.trimEnd().split('\n').map((l) => '    ' + l).join('\n'));
  console.log(`  queries run by the engine: ${engine.queriesRun}`);
  await engine.close();
  console.log('\nFirst slice complete.');
}

function scatterSvg(pts: Record<string, unknown>[], ext: Record<string, unknown>): string {
  const W = 480, H = 300, P = 40;
  const [x0, x1, y0, y1] = [ext.lo0, ext.hi0, ext.lo1, ext.hi1].map(Number);
  const sx = (v: number) => P + ((v - x0) / (x1 - x0 || 1)) * (W - 2 * P);
  const sy = (v: number) => H - P - ((v - y0) / (y1 - y0 || 1)) * (H - 2 * P);
  const dots = pts.map((p) => `<circle cx="${sx(p.px as number).toFixed(1)}" cy="${sy(p.py as number).toFixed(1)}" r="4" fill="#3b6fd4"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="sans-serif" font-size="11"><rect width="100%" height="100%" fill="#fff"/><line x1="${P}" y1="${H - P}" x2="${W - P}" y2="${H - P}" stroke="#888"/><line x1="${P}" y1="${P}" x2="${P}" y2="${H - P}" stroke="#888"/><text x="${W / 2}" y="${H - 10}" text-anchor="middle">ts (UTC)</text><text x="12" y="${H / 2}" transform="rotate(-90 12 ${H / 2})" text-anchor="middle">temperature [°C]</text>${dots}</svg>\n`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
void toPlotNumber;
