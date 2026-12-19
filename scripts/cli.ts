/**
 * datacanvas CLI: the same engine and recipes as the studio, from a terminal. Local files only.
 *
 *   npm run cli -- profile <file.csv> [--delimiter ;] [--quarantine]
 *   npm run cli -- query <file.csv> --by <column> [--measure mean:<column>] [--where "<formula>"] [--bucket day]
 *   npm run cli -- chart <file.csv> --kind histogram|bar|line|scatter --x <col> [--y <col>] [--by <col>] --out chart.svg
 *   npm run cli -- report <file.csv> [--join lookup.csv] [--where "<formula>"] --out report.html
 *   npm run cli -- pack <file.csv> [--join lookup.csv] --out workspace.datacanvas.zip
 *   npm run cli -- verify <workspace.datacanvas.zip>
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openArchive, packArchive } from '../src/core/archive';
import { rowsMatch } from '../src/core/compare';
import { sniffDelimiter } from '../src/core/csv';
import { defaultDashboard, type FieldInfo, type PanelSpec } from '../src/core/dashboard';
import { importCsv } from '../src/core/dataset';
import { parseFilter } from '../src/core/expr';
import { emptyFilters, predicateFor, reduceFilters, type FilterState } from '../src/core/filters';
import { runOracle } from '../src/core/oracle';
import { profileDataset } from '../src/core/profile';
import { TIME_BUCKETS, type MeasureOp, type QuerySpec, type TimeBucket, type View } from '../src/core/query';
import { rebuildFromSpec } from '../src/core/recipe';
import { lookupJoin, type LookupJoinSpec } from '../src/core/transforms';
import { DEFAULT_IMPORT_OPTIONS, type LoadedDataset } from '../src/core/types';
import { specFrom } from '../src/core/workspace';
import { runDashboardFrame } from '../src/engine/dashboard-frame';
import { createNodeRunner } from '../src/engine/duckdb-node';
import { Engine } from '../src/engine/engine';
import { buildReport } from '../src/viz/report';
import { buildScene, formatValue, LIGHT, panelSceneOptions } from '../src/viz/scene';
import { sceneToSvg } from '../src/viz/svg';

export interface Args {
  cmd: string;
  files: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: string[]): Args {
  const [cmd = 'help', ...rest] = argv;
  const files: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) flags[a.slice(2)] = true;
      else {
        flags[a.slice(2)] = next;
        i++;
      }
    } else files.push(a);
  }
  return { cmd, files, flags };
}

const HELP = `datacanvas <command> [options]

  profile <file.csv>            column types, units, missing values, distinct counts, warnings
  query   <file.csv>            grouped aggregate:  --by <col> [--measure op:<col>] [--bucket day] [--where "..."]
  chart   <file.csv>            one SVG chart:      --kind histogram|bar|line|scatter --x <col> [--y <col>] --out f.svg
  report  <file.csv>            static HTML report  [--join lookup.csv] [--where "..."] --out report.html
  pack    <file.csv>            portable archive    [--join lookup.csv] [--where "..."] --out w.datacanvas.zip
  verify  <archive.zip>         check digests, replay the recipe, compare engine and reference

Common options: --delimiter <char>  --quarantine (set bad rows aside)  --json (machine-readable output)`;

async function load(file: string, flags: Args['flags']): Promise<{ ds: LoadedDataset; bytes: Uint8Array }> {
  const bytes = new Uint8Array(await readFile(file));
  const delimiter = typeof flags.delimiter === 'string' ? flags.delimiter : sniffDelimiter(new TextDecoder().decode(bytes.slice(0, 65536)));
  const ds = await importCsv(bytes, path.basename(file), { ...DEFAULT_IMPORT_OPTIONS, delimiter, badRows: flags.quarantine ? 'quarantine' : 'reject' });
  return { ds, bytes };
}

function col(ds: LoadedDataset, name: string): string {
  const c = ds.revision.columns.find((x) => x.label === name || x.id === name);
  if (!c) throw new Error(`No column named "${name}". Columns: ${ds.revision.columns.map((x) => x.label).join(', ')}`);
  return c.id;
}

/** Loads the base file, applies an optional lookup join (on the first shared column name) and filter. */
async function prepare(a: Args) {
  if (!a.files[0]) throw new Error('Give a CSV file.');
  const { ds: base, bytes } = await load(a.files[0], a.flags);
  let ds = base;
  let join: { lookup: LoadedDataset; bytes: Uint8Array; spec: LookupJoinSpec } | null = null;
  if (typeof a.flags.join === 'string') {
    const l = await load(a.flags.join, {});
    const shared = l.ds.revision.columns.find((c) => base.revision.columns.some((b) => b.label === c.label));
    if (!shared) throw new Error('The lookup file shares no column name with the base file.');
    const spec: LookupJoinSpec = { baseKey: col(base, shared.label), lookupKey: shared.id, columns: l.ds.revision.columns.filter((c) => c.id !== shared.id).map((c) => c.id) };
    ds = (await lookupJoin(base, l.ds, spec)).dataset;
    join = { lookup: l.ds, bytes: l.bytes, spec };
  }
  let filters: FilterState = emptyFilters();
  if (typeof a.flags.where === 'string') filters = reduceFilters(filters, { type: 'setGlobal', expr: parseFilter(a.flags.where, ds.revision.columns), source: a.flags.where });
  const view: View = { dataset: ds.revision, derived: [] };
  const fields: FieldInfo[] = ds.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
  return { base, bytes, ds, join, filters, view, fields };
}

export async function run(argv: string[], log: (s: string) => void = console.log): Promise<number> {
  const a = parseArgs(argv);
  const json = a.flags.json === true;
  if (a.cmd === 'help' || a.flags.help) {
    log(HELP);
    return 0;
  }
  const engine = new Engine(await createNodeRunner());
  try {
    switch (a.cmd) {
      case 'profile': {
        const { ds } = await load(a.files[0], a.flags);
        const prof = profileDataset(ds);
        if (json) log(JSON.stringify({ rows: ds.revision.rowCount, revisionId: ds.revision.revisionId, sha256: ds.revision.sourceSha256, quarantined: ds.revision.quarantine?.rows ?? 0, columns: prof }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
        else {
          log(`${ds.revision.sourceName}: ${ds.revision.rowCount} rows, ${ds.revision.columns.length} columns${ds.revision.quarantine ? `, ${ds.revision.quarantine.rows} rows set aside` : ''}`);
          for (const p of prof) log(`  ${p.label.padEnd(16)} ${p.type.padEnd(9)} missing=${p.nulls} distinct=${p.distinct}${p.min !== null ? ` range=${formatValue(typeof p.min === 'bigint' ? Number(p.min) : p.min, p.type)}..${formatValue(typeof p.max === 'bigint' ? Number(p.max) : p.max, p.type)}` : ''}${p.warnings.length ? ` [${p.warnings.join(', ')}]` : ''}`);
        }
        return 0;
      }
      case 'query': {
        const { ds, filters, view } = await prepare(a);
        await engine.load(ds);
        if (typeof a.flags.by !== 'string') throw new Error('query needs --by <column>');
        const [op, field] = typeof a.flags.measure === 'string' ? a.flags.measure.split(':') : ['count'];
        const bucket = typeof a.flags.bucket === 'string' ? (a.flags.bucket as TimeBucket) : undefined;
        if (bucket && !TIME_BUCKETS.includes(bucket)) throw new Error(`--bucket must be one of ${TIME_BUCKETS.join(', ')}`);
        const spec: QuerySpec = { kind: 'aggregate', filter: predicateFor(filters), by: col(ds, a.flags.by), ...(bucket ? { bucket } : {}), measures: [field ? { op: op as MeasureOp, field: col(ds, field) } : { op: op as MeasureOp }], orderBy: bucket ? 'key' : 'm0', desc: !bucket, limit: 200 };
        const res = await engine.run(view, spec);
        const check = rowsMatch(res.rows, runOracle(view, ds, spec));
        if (json) log(JSON.stringify({ rows: res.rows, referenceMatch: check.ok }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
        else {
          const keyType = ds.revision.columns.find((c) => c.id === spec.by)!.type;
          for (const r of res.rows) log(`  ${formatValue(r.key as never, bucket ? 'timestamp' : keyType).padEnd(24)} ${formatValue(typeof r.m0 === 'bigint' ? Number(r.m0) : (r.m0 as number | null))}`);
          log(`${res.rows.length} groups; matches the reference evaluator: ${check.ok}`);
        }
        return check.ok ? 0 : 2;
      }
      case 'chart': {
        const { ds, filters, view, fields } = await prepare(a);
        await engine.load(ds);
        const kind = (a.flags.kind as PanelSpec['kind']) ?? 'histogram';
        const x = typeof a.flags.x === 'string' ? col(ds, a.flags.x) : undefined;
        const y = typeof a.flags.y === 'string' ? col(ds, a.flags.y) : undefined;
        const by = typeof a.flags.by === 'string' ? col(ds, a.flags.by) : x;
        const panel: PanelSpec = { id: 'p1', kind, title: typeof a.flags.title === 'string' ? a.flags.title : `${kind} of ${a.flags.y ?? a.flags.x}`, layout: { x: 0, y: 0, w: 12, h: 4 }, field: x, x, y, by, bins: 30, ...(kind === 'bar' ? { measure: y ? { op: 'mean' as const, field: y } : { op: 'count' as const } } : {}) };
        const frame = await runDashboardFrame(engine, view, filters, [panel], fields);
        const r = frame.results.p1;
        if (r.kind === 'error') throw new Error(r.message);
        if (r.kind === 'table' || r.kind === 'stats') throw new Error('chart draws histogram, bar, line, scatter or density');
        const svg = sceneToSvg(buildScene(r, panelSceneOptions(panel, fields, { width: 760, height: 360, theme: LIGHT, title: panel.title })));
        const out = typeof a.flags.out === 'string' ? a.flags.out : 'chart.svg';
        await writeFile(out, svg);
        log(`wrote ${out}`);
        return 0;
      }
      case 'report':
      case 'pack': {
        const p = await prepare(a);
        await engine.load(p.ds);
        const dash = defaultDashboard(p.fields);
        const frame = await runDashboardFrame(engine, p.view, p.filters, dash.panels, p.fields);
        const sampleRows = (await engine.run(p.view, { kind: 'rows', filter: predicateFor(p.filters), columns: p.fields.map((f) => f.id), limit: 50 })).rows;
        const title = typeof a.flags.title === 'string' ? a.flags.title : p.base.revision.sourceName.replace(/\.[^.]+$/, '');
        const html = buildReport({ title, dataset: p.ds.revision, derived: [], filterFormula: p.filters.globalSource, selections: [], frame, panels: dash.panels, fields: p.fields, sampleRows });
        if (a.cmd === 'report') {
          const out = typeof a.flags.out === 'string' ? a.flags.out : 'report.html';
          await writeFile(out, html);
          log(`wrote ${out} (${dash.panels.length} panels, ${frame.filtered} of ${frame.total} rows)`);
          return 0;
        }
        const spec = specFrom(p.base.revision, {}, [], p.filters, dash, p.fields.map((f) => f.id), {
          lookups: p.join ? [{ sourceName: p.join.lookup.revision.sourceName, sourceSha256: p.join.lookup.revision.sourceSha256, importOptions: p.join.lookup.revision.importOptions, typeOverrides: {}, join: p.join.spec }] : [],
          resultRevisionId: p.ds.revision.revisionId,
          title,
        });
        const { zip, manifest } = await packArchive({ spec, sources: [p.bytes, ...(p.join ? [p.join.bytes] : [])], reportHtml: html });
        const out = typeof a.flags.out === 'string' ? a.flags.out : 'workspace.datacanvas.zip';
        await writeFile(out, zip);
        log(`wrote ${out} (${manifest.files.length} files, ${zip.byteLength} bytes)`);
        return 0;
      }
      case 'verify': {
        if (!a.files[0]) throw new Error('Give an archive file.');
        const opened = await openArchive(new Uint8Array(await readFile(a.files[0])));
        const rebuilt = await rebuildFromSpec(opened.spec, opened.source, opened.lookupSources);
        await engine.load(rebuilt.dataset);
        const view: View = { dataset: rebuilt.dataset.revision, derived: rebuilt.derived };
        const specs: QuerySpec[] = [
          { kind: 'count', filter: null },
          { kind: 'rows', filter: null, columns: rebuilt.dataset.revision.columns.map((c) => c.id), limit: 1000 },
        ];
        const results = [];
        for (const s of specs) results.push(rowsMatch((await engine.run(view, s)).rows, runOracle(view, rebuilt.dataset, s)).ok);
        const ok = results.every(Boolean);
        log(`${opened.manifest.title}: ${opened.manifest.files.length} files verified; recipe replays to ${rebuilt.dataset.revision.revisionId}; engine matches reference: ${ok}`);
        return ok ? 0 : 2;
      }
      default:
        log(HELP);
        return 1;
    }
  } finally {
    await engine.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`error: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
