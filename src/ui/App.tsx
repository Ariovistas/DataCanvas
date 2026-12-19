import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import sensorsCsv from '../../fixtures/sensors.csv?raw';
import salesCsv from '../../fixtures/sales.csv?raw';
import dirtyCsv from '../../fixtures/sensors-dirty.csv?raw';
import stationsCsv from '../../fixtures/stations.csv?raw';
import regionsCsv from '../../fixtures/regions.csv?raw';
import { openArchive as readArchive, packArchive } from '../core/archive';
import { sniffDelimiter } from '../core/csv';
import { commitImport, importCsv, proposeImport, type ImportProposal } from '../core/dataset';
import { DashboardHistory, defaultDashboard, type DashboardCommand, type DashboardState, type FieldInfo, type PanelSpec } from '../core/dashboard';
import { defineDerived, parseFilter, type DerivedColumn } from '../core/expr';
import { buildExport } from '../core/export';
import { EpochGate, FilterHistory, predicateFor, type FilterCommand, type FilterState } from '../core/filters';
import { rowsMatch } from '../core/compare';
import { runOracle } from '../core/oracle';
import { fingerprint, type QuerySpec, type View } from '../core/query';
import { rebuildFromSpec } from '../core/recipe';
import { lookupJoin, type LookupJoinSpec } from '../core/transforms';
import { DEFAULT_IMPORT_OPTIONS, type ColumnType, type ImportOptions, type LoadedDataset, type Value } from '../core/types';
import { ConflictError, commitRevision, openWorkspace, specFrom, type WorkspacePointer, type WorkspaceSpec } from '../core/workspace';
import { runDashboardFrame, type DashboardFrame } from '../engine/dashboard-frame';
import { createBrowserRunner } from '../engine/duckdb-browser';
import { Engine } from '../engine/engine';
import { buildReport } from '../viz/report';
import { DARK, LIGHT, formatValue } from '../viz/scene';
import { Dashboard } from './Dashboard';
import { IdbStore } from './idb-store';
import { ImportPanel } from './ImportPanel';
import { DataTab, DiagnosticsTab, FormulasTab, JoinTab, TABS, WorkspaceTab, type LookupState, type Tab } from './Sidebar';

const SAMPLES: Record<string, { csv: string; title: string; blurb: string }> = {
  'sensors.csv': { csv: sensorsCsv, title: 'Weather stations', blurb: '2,000 hourly readings from four stations' },
  'sales.csv': { csv: salesCsv, title: 'Store sales', blurb: 'Orders with exact integer money columns' },
  'sensors-dirty.csv': { csv: dirtyCsv, title: 'Messy readings', blurb: 'Bad rows to set aside on import' },
};
const LOOKUPS: Record<string, string> = { 'stations.csv': stationsCsv, 'regions.csv': regionsCsv };

interface Loaded {
  base: LoadedDataset;
  bytes: Uint8Array;
  overrides: Record<string, ColumnType>;
  lookups: LookupState[];
  dataset: LoadedDataset;
}

type Msg = { kind: 'ok' | 'err'; text: string; details?: string[] } | null;
type Selected = { kind: 'interval'; field: string; lo: Value; hi: Value } | { kind: 'set'; field: string; values: Value[] } | null;

const enc = (s: string) => new TextEncoder().encode(s);
const errMsg = (e: unknown): Msg => {
  const err = e as { message?: string; details?: string[] };
  return { kind: 'err', text: err.message ?? String(e), details: err.details };
};
function download(name: string, data: string | Uint8Array, type: string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function useDark() {
  const q = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const [dark, setDark] = useState(!!q?.matches);
  useEffect(() => {
    if (!q) return;
    const f = () => setDark(q.matches);
    q.addEventListener('change', f);
    return () => q.removeEventListener('change', f);
  }, [q]);
  return dark;
}
const stem = (n: string) => n.replace(/\.[^.]+$/, '');

export function App() {
  const [engine, setEngine] = useState<Engine | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const store = useMemo(() => new IdbStore(), []);
  const [pending, setPending] = useState<{ bytes: Uint8Array; proposal: ImportProposal } | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [derived, setDerived] = useState<DerivedColumn[]>([]);
  const fh = useRef(new FilterHistory());
  const [filters, setFilters] = useState<FilterState>(fh.current.current);
  const dh = useRef(new DashboardHistory());
  const [dash, setDash] = useState<DashboardState>(dh.current.current);
  const [frame, setFrame] = useState<DashboardFrame | null>(null);
  const [busy, setBusy] = useState(false);
  const gate = useRef(new EpochGate<DashboardFrame>());
  const seq = useRef(0);
  const [msg, setMsg] = useState<Msg>(null);
  const [filterText, setFilterText] = useState('');
  const [tab, setTab] = useState<Tab>('data');
  const [title, setTitle] = useState('');
  const [ws, setWs] = useState<{ id: string; name: string; rev: string } | null>(null);
  const [saved, setSaved] = useState<WorkspacePointer[]>([]);
  const [verifyText, setVerifyText] = useState<string | null>(null);
  const [inspect, setInspect] = useState<Record<string, Value> | null>(null);
  const [tick, setTick] = useState(0);
  const lookupBytes = useRef(new Map<string, Uint8Array>());
  const dark = useDark();
  const theme = dark ? DARK : LIGHT;

  useEffect(() => {
    let live = true;
    createBrowserRunner()
      .then((r) => live && setEngine(new Engine(r, { timeoutMs: 30_000, factory: createBrowserRunner })))
      .catch((e) => setEngineError(String(e?.message ?? e)));
    store.listPointers().then(setSaved).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [store]);

  const view: View | null = useMemo(() => (data ? { dataset: data.dataset.revision, derived } : null), [data, derived]);
  const fields: FieldInfo[] = useMemo(() => {
    if (!data) return [];
    return [...data.dataset.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type })), ...derived.map((d) => ({ id: d.id, label: d.name, type: d.type }))];
  }, [data, derived]);

  // One frame per semantic change; only the newest plan may commit (epoch gate).
  useEffect(() => {
    if (!engine || !view) return;
    const epoch = ++seq.current;
    gate.current.advance(epoch);
    setBusy(true);
    runDashboardFrame(engine, view, filters, dash.panels, fields)
      .then((f) => {
        if (gate.current.offer(epoch, f)) {
          setFrame(f);
          setBusy(false);
        }
      })
      .catch((e) => {
        if (gate.current.current === epoch) {
          setMsg(errMsg(e));
          setBusy(false);
        }
      });
  }, [engine, view, filters, dash, fields, tick]);

  const install = useCallback(
    async (next: Loaded, nextDerived: DerivedColumn[], nextFilters: FilterState, nextDash: DashboardState | null) => {
      if (!engine) throw new Error('The analytics engine is still starting. Try again in a moment.');
      await engine.load(next.dataset);
      fh.current = new FilterHistory(nextFilters);
      setFilters(fh.current.current);
      const f = [...next.dataset.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type })), ...nextDerived.map((d) => ({ id: d.id, label: d.name, type: d.type }))];
      dh.current = new DashboardHistory(nextDash ?? defaultDashboard(f));
      setDash(dh.current.current);
      setDerived(nextDerived);
      setData(next);
      setInspect(null);
      setVerifyText(null);
    },
    [engine],
  );

  async function startImport(bytes: Uint8Array, name: string, options?: ImportOptions) {
    setMsg(null);
    try {
      const opts = options ?? { ...DEFAULT_IMPORT_OPTIONS, delimiter: sniffDelimiter(new TextDecoder().decode(bytes.slice(0, 65536))) };
      try {
        setPending({ bytes, proposal: await proposeImport(bytes, name, opts) });
      } catch (e) {
        // Rows with the wrong width: show the review with those rows set aside, so the user can decide.
        if (options || (e as { code?: string }).code !== 'csv.width') throw e;
        setPending({ bytes, proposal: await proposeImport(bytes, name, { ...opts, badRows: 'quarantine' }) });
        setMsg({ kind: 'err', text: `${(e as Error).message}. They are set aside below; switch "Bad rows" to reject to refuse the file instead.` });
      }
    } catch (e) {
      setMsg(errMsg(e));
    }
  }

  async function acceptImport(bytes: Uint8Array, proposal: ImportProposal, overrides: Record<string, ColumnType>) {
    try {
      const base = await commitImport(bytes, proposal, overrides);
      await install({ base, bytes, overrides, lookups: [], dataset: base }, [], { epoch: 0, global: null, globalSource: '', sources: {} }, null);
      setPending(null);
      setWs(null);
      setFilterText('');
      setTitle(SAMPLES[proposal.sourceName]?.title ?? stem(proposal.sourceName));
      const q = base.revision.quarantine?.rows ?? 0;
      setMsg({ kind: 'ok', text: `Imported ${base.revision.rowCount.toLocaleString('en-US')} rows from ${base.revision.sourceName}${q ? `; ${q} bad row(s) set aside (see Data)` : ''}.` });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }

  async function loadSample(name: string, join?: string) {
    if (!engine) return;
    try {
      const bytes = enc(SAMPLES[name].csv);
      const opts = name === 'sensors-dirty.csv' ? { ...DEFAULT_IMPORT_OPTIONS, badRows: 'quarantine' as const } : DEFAULT_IMPORT_OPTIONS;
      const base = await importCsv(bytes, name, opts, name === 'sensors-dirty.csv' ? { c0: 'timestamp' } : undefined);
      let loaded: Loaded = { base, bytes, overrides: name === 'sensors-dirty.csv' ? { c0: 'timestamp' } : {}, lookups: [], dataset: base };
      if (join && LOOKUPS[join]) {
        const lbytes = enc(LOOKUPS[join]);
        const lds = await importCsv(lbytes, join);
        const shared = lds.revision.columns.find((c) => base.revision.columns.some((b) => b.label === c.label))!;
        const spec: LookupJoinSpec = { baseKey: base.revision.columns.find((b) => b.label === shared.label)!.id, lookupKey: shared.id, columns: lds.revision.columns.filter((c) => c.id !== shared.id).slice(0, 3).map((c) => c.id) };
        const r = await lookupJoin(base, lds, spec);
        loaded = { ...loaded, lookups: [{ ds: lds, bytes: lbytes, join: spec, report: r.report }], dataset: r.dataset };
      }
      await install(loaded, [], { epoch: 0, global: null, globalSource: '', sources: {} }, null);
      setPending(null);
      setWs(null);
      setFilterText('');
      setTitle(SAMPLES[name].title);
      setMsg(null);
    } catch (e) {
      setMsg(errMsg(e));
    }
  }

  // #sample=sensors.csv&join=stations.csv opens a sample directly (handy for demos and tests).
  useEffect(() => {
    if (!engine || data) return;
    const h = new URLSearchParams(location.hash.slice(1));
    const s = h.get('sample');
    if (s && SAMPLES[s]) void loadSample(s, h.get('join') ?? undefined);
    const t = h.get('tab') as Tab | null;
    if (t && TABS.some(([k]) => k === t)) setTab(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  function applyFilters(cmd: FilterCommand) {
    setFilters(fh.current.apply(cmd));
  }
  function dispatch(cmd: DashboardCommand) {
    try {
      setDash(dh.current.apply(cmd));
      if (cmd.type === 'remove' && filters.sources[cmd.id]) applyFilters({ type: 'clear', sourceId: cmd.id });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }
  function select(p: PanelSpec, sel: Selected) {
    if (!sel) return applyFilters({ type: 'clear', sourceId: p.id });
    const type = fields.find((f) => f.id === sel.field)!.type;
    applyFilters({ type: 'select', sourceId: p.id, selection: sel.kind === 'set' ? { kind: 'set', field: sel.field, type, values: sel.values } : { kind: 'interval', field: sel.field, type, lo: sel.lo, hi: sel.hi } });
  }

  function addDerived(text: string): boolean {
    if (!data) return false;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(text);
    if (!m) {
      setMsg({ kind: 'err', text: 'Write a formula column as name = formula, for example temp_f = temperature * 9 / 5 + 32' });
      return false;
    }
    try {
      setDerived([...derived, defineDerived(m[1], m[2], data.dataset.revision.columns, derived)]);
      setMsg(null);
      return true;
    } catch (e) {
      setMsg(errMsg(e));
      return false;
    }
  }
  function removeDerived(id: string) {
    const users = derived.filter((d) => d.id !== id && d.source.includes(derived.find((x) => x.id === id)!.name));
    if (users.length) return setMsg({ kind: 'err', text: `Remove ${users.map((u) => u.name).join(', ')} first; it uses this column.` });
    setDerived(derived.filter((d) => d.id !== id));
  }
  function applyFilter() {
    if (!data) return;
    try {
      const expr = filterText.trim() ? parseFilter(filterText, data.dataset.revision.columns, derived) : null;
      applyFilters({ type: 'setGlobal', expr, source: filterText.trim() });
      setMsg(null);
    } catch (e) {
      setMsg(errMsg(e));
    }
  }

  async function loadLookup(name: string, file?: File): Promise<LoadedDataset | null> {
    try {
      const bytes = file ? new Uint8Array(await file.arrayBuffer()) : enc(LOOKUPS[name]);
      lookupBytes.current.set(name, bytes);
      return await importCsv(bytes, name, { ...DEFAULT_IMPORT_OPTIONS, delimiter: sniffDelimiter(new TextDecoder().decode(bytes.slice(0, 65536))) });
    } catch (e) {
      setMsg(errMsg(e));
      return null;
    }
  }
  async function rejoin(lookups: { ds: LoadedDataset; bytes: Uint8Array; join: LookupJoinSpec }[]) {
    if (!data) return;
    try {
      let ds = data.base;
      const done: LookupState[] = [];
      for (const l of lookups) {
        const r = await lookupJoin(ds, l.ds, l.join);
        ds = r.dataset;
        done.push({ ...l, report: r.report });
      }
      const keep: DerivedColumn[] = [];
      for (const d of derived) {
        try {
          keep.push(defineDerived(d.name, d.source, ds.revision.columns, keep));
        } catch {
          /* depends on a removed column */
        }
      }
      await install({ ...data, lookups: done, dataset: ds }, keep, filters, dash);
      const last = done[done.length - 1];
      setMsg(last ? { kind: 'ok', text: `Joined ${last.ds.revision.sourceName}: ${last.report.matchedRows.toLocaleString('en-US')} of ${last.report.baseRows.toLocaleString('en-US')} rows matched.` } : { kind: 'ok', text: 'Join removed.' });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }

  function currentSpec(): WorkspaceSpec {
    return specFrom(data!.base.revision, data!.overrides, derived, filters, dash, fields.map((f) => f.id), {
      lookups: data!.lookups.map((l) => ({ sourceName: l.ds.revision.sourceName, sourceSha256: l.ds.revision.sourceSha256, importOptions: l.ds.revision.importOptions, typeOverrides: {}, join: l.join })),
      resultRevisionId: data!.dataset.revision.revisionId,
      title,
    });
  }

  async function restore(spec: WorkspaceSpec, source: Uint8Array, lookupSources: Uint8Array[]) {
    const r = await rebuildFromSpec(spec, source, lookupSources);
    const lookups: LookupState[] = [];
    for (const [i, l] of (spec.lookups ?? []).entries()) {
      const lds = await importCsv(lookupSources[i], l.sourceName, l.importOptions, l.typeOverrides);
      lookups.push({ ds: lds, bytes: lookupSources[i], join: l.join, report: r.joins[i] });
    }
    const global = spec.filters.globalSource ? parseFilter(spec.filters.globalSource, r.dataset.revision.columns, r.derived) : null;
    await install({ base: r.base, bytes: source, overrides: spec.dataset.typeOverrides, lookups, dataset: r.dataset }, r.derived, { epoch: 0, global, globalSource: spec.filters.globalSource, sources: spec.filters.sources }, spec.dashboard ?? null);
    setFilterText(spec.filters.globalSource);
    setTitle(spec.title ?? stem(spec.dataset.sourceName));
  }

  async function save(asFork: boolean) {
    if (!data) return;
    const id = !ws || asFork ? `ws_${crypto.randomUUID().slice(0, 8)}` : ws.id;
    const name = title || stem(data.base.revision.sourceName);
    try {
      const m = await commitRevision(store, { workspaceId: id, name, expectedParent: asFork || !ws ? null : ws.rev, spec: currentSpec(), source: data.bytes, lookupSources: data.lookups.map((l) => l.bytes) });
      setWs({ id, name, rev: m.revId });
      setSaved(await store.listPointers());
      setMsg({ kind: 'ok', text: `Saved "${name}" in this browser (revision ${m.revId}).` });
    } catch (e) {
      setMsg(e instanceof ConflictError ? { kind: 'err', text: `${e.message} Use "Save as copy" to keep your version.` } : errMsg(e));
    }
  }
  async function open(id: string) {
    try {
      const o = await openWorkspace(store, id);
      await restore(o.spec, o.source, o.lookupSources);
      setWs({ id: o.pointer.id, name: o.pointer.name, rev: o.manifest.revId });
      setMsg({ kind: 'ok', text: `Reopened "${o.pointer.name}". Every source file matched its recorded digest.` });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }
  async function openArchiveFile(f: File) {
    try {
      const a = await readArchive(new Uint8Array(await f.arrayBuffer()));
      await restore(a.spec, a.source, a.lookupSources);
      setWs(null);
      setMsg({ kind: 'ok', text: `Opened archive "${a.manifest.title}": ${a.manifest.files.length} files verified, recipe replayed to the same dataset revision.` });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }

  async function exportRows(limit: number) {
    const filter = predicateFor(filters);
    const rows: Record<string, Value>[] = [];
    const n = Math.min(frame!.filtered, limit);
    for (let off = 0; off < n; off += 10_000) rows.push(...(await engine!.run(view!, { kind: 'rows', filter, columns: fields.map((c) => c.id), limit: Math.min(10_000, n - off), offset: off })).rows);
    return rows;
  }
  function describeSelections(): string[] {
    return dash.panels
      .filter((p) => filters.sources[p.id])
      .map((p) => {
        const s = filters.sources[p.id];
        const f = fields.find((x) => x.id === s.field);
        const fv = (v: Value) => formatValue(typeof v === 'bigint' ? Number(v) : v, f?.type);
        return s.kind === 'set' ? `${f?.label} is ${s.values.map(fv).join(' or ')} (from ${p.title})` : `${f?.label} from ${fv(s.lo)} to ${fv(s.hi)} (from ${p.title})`;
      });
  }
  async function exportCsv() {
    if (!engine || !view || !data || !frame) return;
    try {
      const filter = predicateFor(filters);
      const rows = await exportRows(100_000);
      const exp = await buildExport({
        columns: fields,
        rows,
        dataset: { sourceName: data.dataset.revision.sourceName, sourceSha256: data.base.revision.sourceSha256, revisionId: data.dataset.revision.revisionId },
        workspaceRevision: ws?.rev ?? null,
        epoch: frame.epoch,
        filterFormula: [filters.globalSource, ...describeSelections()].filter(Boolean).join(' AND '),
        filter,
        queryFingerprint: await fingerprint(view, { kind: 'rows', filter, columns: fields.map((c) => c.id), limit: 10_000 }),
      });
      const b = stem(data.base.revision.sourceName);
      download(`${b}-export.csv`, exp.csv, 'text/csv');
      download(`${b}-export.manifest.json`, exp.manifestJson, 'application/json');
      setMsg({ kind: 'ok', text: `Exported ${rows.length.toLocaleString('en-US')} rows${frame.filtered > rows.length ? ' (first 100,000)' : ''} with a manifest.` });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }
  async function reportHtml() {
    return buildReport({ title: title || stem(data!.base.revision.sourceName), dataset: data!.dataset.revision, derived, filterFormula: filters.globalSource, selections: describeSelections(), frame: frame!, panels: dash.panels, fields, sampleRows: await exportRows(50) });
  }
  async function exportReport() {
    if (!frame || !data) return;
    try {
      download(`${stem(data.base.revision.sourceName)}-report.html`, await reportHtml(), 'text/html');
    } catch (e) {
      setMsg(errMsg(e));
    }
  }
  async function exportArchive() {
    if (!frame || !data) return;
    try {
      const { zip, manifest } = await packArchive({ spec: currentSpec(), sources: [data.bytes, ...data.lookups.map((l) => l.bytes)], reportHtml: await reportHtml() });
      download(`${stem(data.base.revision.sourceName)}.datacanvas.zip`, zip, 'application/zip');
      setMsg({ kind: 'ok', text: `Archive ready: ${manifest.files.length} files, ${(zip.byteLength / 1024).toFixed(1)} KiB.` });
    } catch (e) {
      setMsg(errMsg(e));
    }
  }
  async function verify() {
    if (!engine || !view || !data || !frame) return;
    const all = predicateFor(filters);
    const specs: QuerySpec[] = [
      { kind: 'count', filter: all },
      { kind: 'rows', filter: all, columns: fields.map((f) => f.id), limit: 500 },
    ];
    for (const p of dash.panels) {
      const r = frame.results[p.id];
      if (p.kind === 'stats' && p.field) specs.push({ kind: 'stats', filter: all, field: p.field });
      if (p.kind === 'histogram' && r?.kind === 'histogram') specs.push({ kind: 'histogram', filter: all, field: p.field!, edges: r.edges });
      if (p.kind === 'bar' && p.by) specs.push({ kind: 'aggregate', filter: predicateFor(filters, p.id), by: p.by, ...(p.bucket ? { bucket: p.bucket } : {}), measures: [p.measure ?? { op: 'count' }], orderBy: p.bucket ? 'key' : 'm0', desc: !p.bucket, limit: p.bucket ? 200 : 24 });
      if (p.kind === 'scatter' && p.x && p.y) specs.push({ kind: 'corr', filter: all, x: p.x, y: p.y });
    }
    let ok = 0;
    const problems: string[] = [];
    for (const s of specs) {
      try {
        const r = rowsMatch((await engine.run(view, s)).rows, runOracle(view, data.dataset, s));
        if (r.ok) ok++;
        else problems.push(`${s.kind}: ${r.problem}`);
      } catch (e) {
        problems.push(`${s.kind}: ${(e as Error).message}`);
      }
    }
    setVerifyText(`${ok} of ${specs.length} queries match the independent reference evaluator${problems.length ? `: ${problems.join('; ')}` : '.'}`);
  }

  const chips = describeSelections();
  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden="true">◧</span>
          <div>
            <h1>DataCanvas</h1>
            <p className="muted small">Explore. Compute. See clearly. Your data stays in this tab.</p>
          </div>
        </div>
        <div className="row wrap">
          {Object.entries(SAMPLES).map(([n, s]) => (
            <button key={n} disabled={!engine} onClick={() => loadSample(n)} title={s.blurb}>
              {s.title}
            </button>
          ))}
          <button disabled={!engine} onClick={() => loadSample('sensors.csv', 'stations.csv')} title="Sensor readings joined with station details">
            Readings + station details
          </button>
          <label className="file primary">
            Open CSV…
            <input
              type="file"
              accept=".csv,.tsv,text/csv"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) await startImport(new Uint8Array(await f.arrayBuffer()), f.name);
                e.target.value = '';
              }}
            />
          </label>
        </div>
      </header>

      {!engine && !engineError && <p className="note">Starting the local DuckDB-Wasm engine…</p>}
      {engineError && <p className="note err">The analytics engine could not start: {engineError}</p>}
      {msg && (
        <div className={`note ${msg.kind}`} role="status">
          {msg.text}
          {msg.details && (
            <ul>
              {msg.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          <button className="link dismiss" aria-label="Dismiss" onClick={() => setMsg(null)}>
            ✕
          </button>
        </div>
      )}
      {pending && (
        <ImportPanel
          key={pending.proposal.options.delimiter + (pending.proposal.options.badRows ?? '')}
          proposal={pending.proposal}
          onCancel={() => setPending(null)}
          onAccept={(o) => acceptImport(pending.bytes, pending.proposal, o)}
          onOptions={(o) => startImport(pending.bytes, pending.proposal.sourceName, o)}
        />
      )}

      {!data && !pending && (
        <section className="welcome">
          <h2>Start with a sample or your own CSV</h2>
          <div className="samples">
            {Object.entries(SAMPLES).map(([n, s]) => (
              <button key={n} className="sample" disabled={!engine} onClick={() => loadSample(n)}>
                <strong>{s.title}</strong>
                <span className="muted small">{s.blurb}</span>
              </button>
            ))}
          </div>
          <p className="muted">Open any UTF-8 CSV up to 128 MiB. Nothing leaves this computer: the engine is DuckDB compiled to WebAssembly, running in a worker in this tab.</p>
          {saved.length > 0 && (
            <>
              <h3>Saved in this browser</h3>
              <ul className="saved">
                {saved.map((p) => (
                  <li key={p.id}>
                    <button className="link" disabled={!engine} onClick={() => open(p.id)}>
                      {p.name}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {data && view && engine && (
        <main className="layout">
          <aside className="side" aria-label="Workspace tools">
            <h2 className="dsname">{title || data.base.revision.sourceName}</h2>
            <nav className="tabs" role="tablist">
              {TABS.map(([k, label]) => (
                <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
                  {label}
                </button>
              ))}
            </nav>
            <div className="tabbody" role="tabpanel">
              {tab === 'data' && <DataTab ds={data.dataset} base={data.base} />}
              {tab === 'formulas' && <FormulasTab derived={derived} filterText={filterText} setFilterText={setFilterText} applyFilter={applyFilter} addDerived={addDerived} removeDerived={removeDerived} />}
              {tab === 'join' && <JoinTab dataset={data.dataset} lookups={data.lookups} samples={Object.keys(LOOKUPS)} loadLookup={loadLookup} apply={(l, spec) => rejoin([...data.lookups, { ds: l, bytes: lookupBytes.current.get(l.revision.sourceName) ?? enc(LOOKUPS[l.revision.sourceName] ?? ''), join: spec }])} remove={(i) => rejoin(data.lookups.filter((_, j) => j !== i))} />}
              {tab === 'workspace' && <WorkspaceTab title={title} setTitle={setTitle} ws={ws} saved={saved} save={save} open={open} openArchive={openArchiveFile} exportCsv={exportCsv} exportReport={exportReport} exportArchive={exportArchive} verify={verify} verifyText={verifyText} />}
              {tab === 'diagnostics' && <DiagnosticsTab engine={engine} frame={frame} onRestart={() => setTick((t) => t + 1)} />}
            </div>
          </aside>

          <section className="main">
            <div className="filterbar" aria-live="polite">
              <span>
                <strong>{frame ? frame.filtered.toLocaleString('en-US') : '…'}</strong> of {frame?.total.toLocaleString('en-US') ?? '…'} rows
              </span>
              {filters.globalSource && (
                <button className="chip" onClick={() => { setFilterText(''); applyFilters({ type: 'setGlobal', expr: null, source: '' }); }} title="Clear the formula filter">
                  where {filters.globalSource} ✕
                </button>
              )}
              {dash.panels
                .filter((p) => filters.sources[p.id])
                .map((p, i) => (
                  <button key={p.id} className="chip" onClick={() => applyFilters({ type: 'clear', sourceId: p.id })} title="Clear this selection">
                    {chips[i]} ✕
                  </button>
                ))}
              {(filters.globalSource || Object.keys(filters.sources).length > 0) && (
                <button className="link" onClick={() => { setFilterText(''); applyFilters({ type: 'clearAll' }); }}>
                  Clear all
                </button>
              )}
              <span className="spacer" />
              <span className="muted small">{busy ? 'updating…' : `epoch ${frame?.epoch ?? 0}`}</span>
              <button onClick={() => setFilters(fh.current.undo())} title="Undo the last filter or selection change">
                Undo filter
              </button>
              <button onClick={() => setDash(dh.current.undo())} disabled={!dh.current.canUndo} title="Undo the last layout change">
                Undo layout
              </button>
              <button onClick={() => setDash(dh.current.redo())} disabled={!dh.current.canRedo} title="Redo the last layout change">
                Redo
              </button>
            </div>
            <Dashboard panels={dash.panels} frame={frame} fields={fields} filters={filters} theme={theme} engine={engine} view={view} filter={predicateFor(filters)} dispatch={dispatch} select={select} onRow={setInspect} />
            {inspect && (
              <aside className="inspector" aria-label="Row details">
                <div className="row between">
                  <h3>Row {String(inspect.__row_id)}</h3>
                  <button className="link" onClick={() => setInspect(null)} aria-label="Close row details">
                    ✕
                  </button>
                </div>
                <dl>
                  {fields.map((f) => (
                    <div key={f.id}>
                      <dt>{f.label}</dt>
                      <dd>{formatValue(typeof inspect[f.id] === 'bigint' ? (inspect[f.id] as bigint).toString() : (inspect[f.id] ?? null), f.type)}</dd>
                    </div>
                  ))}
                </dl>
              </aside>
            )}
          </section>
        </main>
      )}
      <footer className="muted small">DataCanvas 1.0 · DuckDB-Wasm runs locally in a Web Worker · no uploads, no telemetry · MIT licensed</footer>
    </div>
  );
}
