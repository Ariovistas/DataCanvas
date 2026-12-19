/**
 * DataCanvas end-to-end demo, headless, with the real engine (DuckDB-Wasm running in Node).
 * Run: npm run demo      Writes into ./demo-output and contacts no network hosts.
 *
 * Ten stages: import + profile, quarantine, lookup join, formulas -> SQL, dashboard frame,
 * linked selection, charts (SVG), report, portable archive round trip, engine recovery.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { openArchive, packArchive } from '../src/core/archive';
import { rowsMatch } from '../src/core/compare';
import { sniffDelimiter } from '../src/core/csv';
import { defaultDashboard, type FieldInfo } from '../src/core/dashboard';
import { importCsv } from '../src/core/dataset';
import { defineDerived, parseFilter } from '../src/core/expr';
import { EpochGate, emptyFilters, predicateFor, reduceFilters } from '../src/core/filters';
import { runOracle } from '../src/core/oracle';
import { profileDataset } from '../src/core/profile';
import type { QuerySpec, View } from '../src/core/query';
import { rebuildFromSpec } from '../src/core/recipe';
import { lookupJoin } from '../src/core/transforms';
import { DEFAULT_IMPORT_OPTIONS } from '../src/core/types';
import { specFrom } from '../src/core/workspace';
import { runDashboardFrame } from '../src/engine/dashboard-frame';
import { createNodeRunner } from '../src/engine/duckdb-node';
import { Engine } from '../src/engine/engine';
import { buildReport } from '../src/viz/report';
import { buildScene, LIGHT, panelSceneOptions } from '../src/viz/scene';
import { sceneToSvg } from '../src/viz/svg';
import { panelSummary } from '../src/viz/summary';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'demo-output');
const STAGES = 10;
let n = 0;
const stage = (s: string) => console.log(`\n[${++n}/${STAGES}] ${s}`);
const fixture = async (name: string) => new Uint8Array(await readFile(path.join(root, 'fixtures', name)));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const fmt = (x: number) => x.toLocaleString('en-US');

async function main() {
  await rm(out, { recursive: true, force: true });
  await mkdir(path.join(out, 'charts'), { recursive: true });
  const engine = new Engine(await createNodeRunner(), { factory: createNodeRunner, timeoutMs: 30_000 });

  stage('Import sensors.csv: sniff the delimiter, infer types, profile every column');
  const sensorBytes = await fixture('sensors.csv');
  const delimiter = sniffDelimiter(new TextDecoder().decode(sensorBytes));
  const sensors = await importCsv(sensorBytes, 'sensors.csv', { ...DEFAULT_IMPORT_OPTIONS, delimiter });
  console.log(`  delimiter ${JSON.stringify(delimiter)}, ${fmt(sensors.revision.rowCount)} rows, revision ${sensors.revision.revisionId.slice(0, 16)}…`);
  for (const p of profileDataset(sensors)) {
    console.log(`  ${p.label.padEnd(12)} ${p.type.padEnd(9)} ${p.unit ? `[${p.unit}]`.padEnd(7) : ''.padEnd(7)} nulls=${p.nulls} distinct=${p.distinct}${p.warnings.length ? `  warnings: ${p.warnings.join(', ')}` : ''}`);
  }

  stage('Import a messy file with bad rows set aside instead of failing the whole import');
  const dirty = await importCsv(await fixture('sensors-dirty.csv'), 'sensors-dirty.csv', { ...DEFAULT_IMPORT_OPTIONS, badRows: 'quarantine' });
  const q = dirty.revision.quarantine!;
  console.log(`  kept ${fmt(dirty.revision.rowCount)} rows, set aside ${q.rows} (${(dirty.quarantined ?? []).slice(0, 3).map((e) => `row ${e.row}: ${e.reason}`).join("; ")})`);

  stage('Join station details from stations.csv (a lookup join that never adds or drops rows)');
  const stations = await importCsv(await fixture('stations.csv'), 'stations.csv');
  const sCol = (label: string) => sensors.revision.columns.find((c) => c.label === label)!.id;
  const lCol = (label: string) => stations.revision.columns.find((c) => c.label === label)!.id;
  const joinSpec = { baseKey: sCol('station'), lookupKey: lCol('station'), columns: [lCol('site'), lCol('region'), lCol('elevation')] };
  const { dataset: joined, report } = await lookupJoin(sensors, stations, joinSpec);
  console.log(`  matched ${fmt(report.matchedRows)} of ${fmt(report.baseRows)} rows; unmatched keys: ${report.unmatchedKeys.join(', ') || 'none'}; unused lookup rows: ${report.unusedLookupRows}`);
  await engine.load(joined);

  stage('Typed formulas compile to parameterized SQL and agree with the independent reference evaluator');
  const derived = [defineDerived('temp_f', 'temperature * 9 / 5 + 32', joined.revision.columns, [])];
  const view: View = { dataset: joined.revision, derived };
  const filterSource = "region != 'Coast' and valid";
  let filters = reduceFilters(emptyFilters(), { type: 'setGlobal', expr: parseFilter(filterSource, joined.revision.columns, derived), source: filterSource });
  const probe: QuerySpec = { kind: 'aggregate', filter: predicateFor(filters), by: lCol('region') in report.columnMap ? report.columnMap[lCol('region')] : '', measures: [{ op: 'count' }, { op: 'mean', field: derived[0].id }], orderBy: 'key', limit: 50 };
  const compiled = engine.compile(view, probe);
  console.log(`  formula: temp_f = temperature * 9 / 5 + 32   filter: ${filterSource}`);
  console.log(`  SQL    : ${compiled.sql.replace(/\s+/g, ' ').slice(0, 220)}…`);
  console.log(`  params : ${JSON.stringify(compiled.params)}`);
  const agg = await engine.run(view, probe);
  const match = rowsMatch(agg.rows, runOracle(view, joined, probe));
  console.log(`  engine and reference agree on ${agg.rows.length} groups: ${match.ok}`);
  if (!match.ok) throw new Error(`Engine and reference disagree: ${match.problem}`);

  stage('Plan one dashboard frame: every panel from one filter snapshot');
  const fields: FieldInfo[] = [...joined.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type })), { id: derived[0].id, label: 'temp_f', type: derived[0].type }];
  const dash = defaultDashboard(fields);
  const gate = new EpochGate<number>();
  gate.advance(filters.epoch);
  let frame = await runDashboardFrame(engine, view, filters, dash.panels, fields);
  console.log(`  ${dash.panels.length} panels, ${frame.queries.length} queries, ${fmt(frame.filtered)} of ${fmt(frame.total)} rows after the filter, ${frame.ms.toFixed(0)} ms`);
  for (const p of dash.panels) console.log(`  - ${panelSummary(p, frame.results[p.id], fields)}`);

  stage('Linked selection: pick two stations in the bar chart; every other panel follows, the bar keeps its context');
  const bar = dash.panels.find((p) => p.kind === 'bar')!;
  const staleEpoch = filters.epoch;
  filters = reduceFilters(filters, { type: 'select', sourceId: bar.id, selection: { kind: 'set', field: bar.by!, type: 'text', values: ['north', 'south'] } });
  gate.advance(filters.epoch);
  const again = await runDashboardFrame(engine, view, filters, dash.panels, fields);
  const committed = gate.offer(filters.epoch, again.filtered);
  const stale = gate.offer(staleEpoch, frame.filtered);
  const barResult = again.results[bar.id];
  console.log(`  rows now ${fmt(again.filtered)} (was ${fmt(frame.filtered)}); bar still shows ${barResult.kind === 'bar' ? barResult.rows.length : 0} groups as context`);
  console.log(`  cached panel queries reused: ${again.queries.filter((x) => x.cached).length}; committed=${committed}; late frame from epoch ${staleEpoch} ${stale ? 'ACCEPTED (bug)' : 'dropped as stale'}`);
  frame = again;

  stage('Render each chart panel to a self-contained SVG (no scripts, hex colours only)');
  for (const p of dash.panels) {
    const r = frame.results[p.id];
    if (r.kind === 'table' || r.kind === 'stats' || r.kind === 'error') continue;
    const scene = buildScene(r, panelSceneOptions(p, fields, { width: 720, height: 340, theme: LIGHT, title: p.title, selectedKeys: p.id === bar.id ? ['north', 'south'] : undefined }));
    const file = `charts/${slug(p.title)}.svg`;
    await writeFile(path.join(out, file), sceneToSvg(scene));
    console.log(`  wrote demo-output/${file} (${scene.items.length} marks)`);
  }

  stage('Write a static HTML report (strict CSP, no scripts) with charts, summaries and sample rows');
  const sampleRows = (await engine.run(view, { kind: 'rows', filter: predicateFor(filters), columns: fields.map((f) => f.id), limit: 25 })).rows;
  const selections = ['station is north or south (from the bar chart)'];
  const html = buildReport({ title: 'Weather stations demo', dataset: joined.revision, derived, filterFormula: filterSource, selections, frame, panels: dash.panels, fields, sampleRows, generatedAt: '2026-01-01T00:00:00.000Z' });
  await writeFile(path.join(out, 'report.html'), html);
  console.log(`  wrote demo-output/report.html (${(html.length / 1024).toFixed(1)} KiB)`);

  stage('Pack a portable archive, open it as untrusted input, and replay the recipe');
  const spec = specFrom(sensors.revision, {}, derived, filters, dash, fields.map((f) => f.id), {
    lookups: [{ sourceName: 'stations.csv', sourceSha256: stations.revision.sourceSha256, importOptions: stations.revision.importOptions, typeOverrides: {}, join: joinSpec }],
    resultRevisionId: joined.revision.revisionId,
    title: 'Weather stations demo',
  });
  const stationBytes = await fixture('stations.csv');
  const packed = await packArchive({ spec, sources: [sensorBytes, stationBytes], reportHtml: html, createdAt: '2026-01-01T00:00:00.000Z' });
  await writeFile(path.join(out, 'weather.datacanvas.zip'), packed.zip);
  const opened = await openArchive(packed.zip);
  const rebuilt = await rebuildFromSpec(opened.spec, opened.source, opened.lookupSources);
  console.log(`  wrote demo-output/weather.datacanvas.zip (${packed.manifest.files.length} files, ${(packed.zip.byteLength / 1024).toFixed(1)} KiB)`);
  console.log(`  reopened: digests verified, rebuilt revision matches=${rebuilt.dataset.revision.revisionId === joined.revision.revisionId}, panels=${opened.spec.dashboard?.panels.length}`);
  // Edit one temperature inside the archived CSV and zip it up again: the digest check must catch it.
  const entries = unzipSync(packed.zip);
  const csvName = Object.keys(entries).find((k) => k.startsWith('data/'))!;
  entries[csvName] = strToU8(strFromU8(entries[csvName]).replace('-1.16', '-9.99'));
  const tampered = zipSync(entries);
  try {
    await openArchive(tampered);
    console.log('  tampered archive was ACCEPTED (bug)');
  } catch (e) {
    console.log(`  a tampered copy was refused: ${(e as Error).message}`);
  }

  stage('Engine diagnostics and recovery: restart the worker, reload data, same answers');
  const before = await engine.run(view, { kind: 'count', filter: predicateFor(filters) });
  await engine.restart();
  const after = await engine.run(view, { kind: 'count', filter: predicateFor(filters) });
  const s = engine.stats();
  console.log(`  count before=${before.rows[0].n} after restart=${after.rows[0].n}; restarts=${s.restarts}`);
  console.log(`  queries run=${s.queriesRun}, cache hits=${s.cacheHits}, errors=${s.errors}, p50=${s.p50ms?.toFixed(1)} ms, p95=${s.p95ms?.toFixed(1)} ms`);
  await engine.close();
  console.log('\nDemo complete. Open demo-output/report.html in a browser, or run `npm run dev` for the studio.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
