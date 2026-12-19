import { useMemo, useState } from 'react';
import type { DerivedColumn } from '../core/expr';
import { FUNCTIONS } from '../core/expr';
import { profileDataset, WARNING_TEXT, type RichProfile } from '../core/profile';
import type { JoinReport, LookupJoinSpec } from '../core/transforms';
import type { LoadedDataset } from '../core/types';
import { APP_VERSION, ENGINE_LOCK, SEMANTIC_VERSION } from '../core/types';
import type { WorkspacePointer } from '../core/workspace';
import type { DashboardFrame } from '../engine/dashboard-frame';
import type { Engine } from '../engine/engine';
import { formatNumber, formatValue } from '../viz/scene';

export type Tab = 'data' | 'formulas' | 'join' | 'workspace' | 'diagnostics';
export const TABS: [Tab, string][] = [
  ['data', 'Data'],
  ['formulas', 'Formulas'],
  ['join', 'Join'],
  ['workspace', 'Workspace'],
  ['diagnostics', 'Diagnostics'],
];

function Spark({ bins }: { bins: number[] }) {
  const max = Math.max(1, ...bins);
  return (
    <svg className="spark" viewBox={`0 0 ${bins.length * 5} 20`} aria-hidden="true">
      {bins.map((b, i) => (
        <rect key={i} x={i * 5} width={4} y={20 - (b / max) * 20} height={(b / max) * 20} />
      ))}
    </svg>
  );
}

export function DataTab({ ds, base }: { ds: LoadedDataset; base: LoadedDataset }) {
  const profiles = useMemo(() => profileDataset(ds), [ds]);
  const r = ds.revision;
  const q = base.revision.quarantine;
  return (
    <div>
      <p className="small">
        <strong>{r.rowCount.toLocaleString('en-US')}</strong> rows · {r.columns.length} columns · {(base.revision.sourceBytes / 1024).toFixed(1)} KiB
        <br />
        <span className="muted mono" title={base.revision.sourceSha256}>sha256 {base.revision.sourceSha256.slice(0, 16)}…</span>
        <br />
        <span className="muted mono">{r.revisionId}</span>
      </p>
      {q && q.rows > 0 && (
        <p className="note small">
          {q.rows} bad row{q.rows === 1 ? ' was' : 's were'} set aside during import and are not in any result.
          {base.quarantined && (
            <details>
              <summary>Show them</summary>
              <ul>
                {base.quarantined.slice(0, 20).map((b) => (
                  <li key={b.row}>
                    Row {b.row}: {b.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </p>
      )}
      <ul className="profiles">
        {profiles.map((p) => (
          <ProfileRow key={p.columnId} p={p} />
        ))}
      </ul>
    </div>
  );
}

function ProfileRow({ p }: { p: RichProfile }) {
  return (
    <li>
      <div className="row between">
        <strong>
          {p.label}
          {p.unit && <span className="muted"> [{p.unit}]</span>}
        </strong>
        <span className="type">{p.type}</span>
      </div>
      <div className="row between small muted">
        <span>
          {p.distinct.toLocaleString('en-US')}
          {p.distinctCapped ? '+' : ''} distinct · {p.nulls ? `${p.nullPct.toFixed(1)}% missing` : 'no missing'}
        </span>
        {p.spark && <Spark bins={p.spark} />}
      </div>
      {p.min !== null && p.type !== 'text' && p.type !== 'boolean' && (
        <div className="small muted">
          {formatValue(typeof p.min === 'bigint' ? Number(p.min) : p.min, p.type === 'timestamp' ? 'timestamp' : undefined)} to{' '}
          {formatValue(typeof p.max === 'bigint' ? Number(p.max) : p.max, p.type === 'timestamp' ? 'timestamp' : undefined)}
          {p.mean !== null && <> · mean {formatNumber(p.mean)}</>}
        </div>
      )}
      {(p.type === 'text' || p.type === 'boolean') && p.top.length > 0 && (
        <div className="small muted">
          {p.top
            .slice(0, 3)
            .map((t) => `${formatValue(t.value)} (${t.n})`)
            .join(', ')}
        </div>
      )}
      {p.warnings.map((w) => (
        <div key={w} className="warn small">
          ⚠ {WARNING_TEXT[w]}
        </div>
      ))}
    </li>
  );
}

export function FormulasTab(props: {
  derived: DerivedColumn[];
  filterText: string;
  setFilterText: (s: string) => void;
  applyFilter: () => void;
  addDerived: (text: string) => boolean;
  removeDerived: (id: string) => void;
}) {
  const [text, setText] = useState('');
  return (
    <div>
      <h4>Filter every panel</h4>
      <div className="row">
        <input aria-label="Filter formula" placeholder="station IN ('north', 'south') AND valid" value={props.filterText} onChange={(e) => props.setFilterText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && props.applyFilter()} />
        <button onClick={props.applyFilter}>Apply</button>
      </div>
      <h4>Formula columns</h4>
      <ul className="derived">
        {props.derived.map((d) => (
          <li key={d.id}>
            <code>{d.name}</code> = <code>{d.source}</code> <span className="type">{d.type}</span>
            <button className="link" aria-label={`Remove ${d.name}`} onClick={() => props.removeDerived(d.id)}>
              remove
            </button>
          </li>
        ))}
        {!props.derived.length && <li className="muted small">None yet.</li>}
      </ul>
      <div className="row">
        <input aria-label="New formula column" placeholder="temp_f = temperature * 9 / 5 + 32" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && props.addDerived(text) && setText('')} />
        <button onClick={() => props.addDerived(text) && setText('')}>Add</button>
      </div>
      <details className="small">
        <summary>Formula reference</summary>
        <p>
          Operators: <code>+ - * /</code>, <code>== != &lt; &lt;= &gt; &gt;=</code>, <code>AND OR NOT</code>, <code>IS NULL</code>, <code>IN (…)</code>, <code>BETWEEN … AND …</code>. Functions: {FUNCTIONS.map((f) => <code key={f}>{f}</code>).reduce<React.ReactNode[]>((a, c) => (a.length ? [...a, ', ', c] : [c]), [])}. Put names with spaces in [brackets].
        </p>
        <p>Formulas are type-checked, then compiled to parameterized SQL. Division by zero gives a missing value, never infinity.</p>
      </details>
    </div>
  );
}

export interface LookupState {
  ds: LoadedDataset;
  bytes: Uint8Array;
  join: LookupJoinSpec;
  report: JoinReport;
}

export function JoinTab(props: {
  dataset: LoadedDataset;
  lookups: LookupState[];
  samples: string[];
  loadLookup: (name: string, file?: File) => Promise<LoadedDataset | null>;
  apply: (lookup: LoadedDataset, spec: LookupJoinSpec) => void;
  remove: (index: number) => void;
}) {
  const [lookup, setLookup] = useState<LoadedDataset | null>(null);
  const [baseKey, setBaseKey] = useState('');
  const [lookupKey, setLookupKey] = useState('');
  const [cols, setCols] = useState<string[]>([]);
  const choose = (ds: LoadedDataset | null) => {
    setLookup(ds);
    if (!ds) return;
    // Suggest keys with the same label on both sides.
    const shared = ds.revision.columns.find((c) => props.dataset.revision.columns.some((b) => b.label === c.label && b.type === c.type));
    setLookupKey(shared?.id ?? '');
    setBaseKey(shared ? props.dataset.revision.columns.find((b) => b.label === shared.label)!.id : '');
    setCols(ds.revision.columns.filter((c) => c.id !== shared?.id).slice(0, 3).map((c) => c.id));
  };
  return (
    <div>
      <p className="small muted">Add columns from a second CSV by matching a key, like a spreadsheet lookup. Each base row keeps its identity; a lookup with duplicate keys is refused so rows can never multiply.</p>
      {props.lookups.map((l, i) => (
        <div key={i} className="note small">
          <strong>{l.ds.revision.sourceName}</strong>: {l.report.matchedRows.toLocaleString('en-US')} of {l.report.baseRows.toLocaleString('en-US')} rows matched
          {l.report.unmatchedRows > 0 && <> · {l.report.unmatchedRows} unmatched ({l.report.unmatchedKeys.slice(0, 3).join(', ')})</>}
          {l.report.unusedLookupRows > 0 && <> · {l.report.unusedLookupRows} lookup rows unused</>}{' '}
          <button className="link" onClick={() => props.remove(i)}>
            remove
          </button>
        </div>
      ))}
      <div className="row wrap">
        {props.samples.map((s) => (
          <button key={s} onClick={async () => choose(await props.loadLookup(s))}>
            {s}
          </button>
        ))}
        <label className="file">
          Lookup CSV…
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) choose(await props.loadLookup(f.name, f));
              e.target.value = '';
            }}
          />
        </label>
      </div>
      {lookup && (
        <form
          className="editor"
          onSubmit={(e) => {
            e.preventDefault();
            props.apply(lookup, { baseKey, lookupKey, columns: cols });
            setLookup(null);
          }}
        >
          <label>
            Key in {props.dataset.revision.sourceName}
            <select value={baseKey} onChange={(e) => setBaseKey(e.target.value)}>
              <option value="">—</option>
              {props.dataset.revision.columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label} ({c.type})
                </option>
              ))}
            </select>
          </label>
          <label>
            Key in {lookup.revision.sourceName}
            <select value={lookupKey} onChange={(e) => setLookupKey(e.target.value)}>
              <option value="">—</option>
              {lookup.revision.columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label} ({c.type})
                </option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend>Columns to bring across</legend>
            {lookup.revision.columns
              .filter((c) => c.id !== lookupKey)
              .map((c) => (
                <label key={c.id} className="check">
                  <input type="checkbox" checked={cols.includes(c.id)} onChange={(e) => setCols(e.target.checked ? [...cols, c.id] : cols.filter((x) => x !== c.id))} /> {c.label}
                </label>
              ))}
          </fieldset>
          <div className="row">
            <button className="primary" type="submit" disabled={!baseKey || !lookupKey || !cols.length}>
              Join
            </button>
            <button type="button" onClick={() => setLookup(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

export function WorkspaceTab(props: {
  title: string;
  setTitle: (s: string) => void;
  ws: { id: string; name: string; rev: string } | null;
  saved: WorkspacePointer[];
  save: (fork: boolean) => void;
  open: (id: string) => void;
  openArchive: (f: File) => void;
  exportCsv: () => void;
  exportReport: () => void;
  exportArchive: () => void;
  verify: () => void;
  verifyText: string | null;
}) {
  return (
    <div>
      <label className="stack">
        Title
        <input value={props.title} onChange={(e) => props.setTitle(e.target.value)} />
      </label>
      <h4>Save in this browser</h4>
      <div className="row wrap">
        <button className="primary" onClick={() => props.save(false)}>
          {props.ws ? 'Save revision' : 'Save'}
        </button>
        {props.ws && <button onClick={() => props.save(true)}>Save as copy</button>}
      </div>
      {props.ws && <p className="muted small mono">{props.ws.rev}</p>}
      {props.saved.length > 0 && (
        <ul className="saved small">
          {props.saved.map((p) => (
            <li key={p.id}>
              <button className="link" onClick={() => props.open(p.id)}>
                {p.name}
              </button>{' '}
              <span className="muted">{new Date(p.modifiedAt).toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
      <h4>Share and export</h4>
      <div className="row wrap">
        <button onClick={props.exportArchive}>Archive (.zip)</button>
        <button onClick={props.exportReport}>Report (.html)</button>
        <button onClick={props.exportCsv}>Rows (.csv + manifest)</button>
        <label className="file">
          Open archive…
          <input
            type="file"
            accept=".zip,application/zip"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) props.openArchive(f);
              e.target.value = '';
            }}
          />
        </label>
      </div>
      <p className="small muted">An archive holds the recipe and the original files, so anyone with DataCanvas can reopen exactly this view. The report is a static page that opens offline.</p>
      <h4>Check the numbers</h4>
      <button onClick={props.verify}>Check against reference</button>
      {props.verifyText && <p className="small">{props.verifyText}</p>}
    </div>
  );
}

export function DiagnosticsTab({ engine, frame, onRestart }: { engine: Engine; frame: DashboardFrame | null; onRestart: () => void }) {
  const s = engine.stats();
  const recent = engine.recentQueries(25);
  return (
    <div>
      <dl className="stats compact">
        <div><dt>queries run</dt><dd>{s.queriesRun}</dd></div>
        <div><dt>cache hits</dt><dd>{s.cacheHits}</dd></div>
        <div><dt>cache entries</dt><dd>{s.cacheEntries}</dd></div>
        <div><dt>median query</dt><dd>{s.p50ms === null ? '—' : `${s.p50ms.toFixed(1)} ms`}</dd></div>
        <div><dt>95th percentile</dt><dd>{s.p95ms === null ? '—' : `${s.p95ms.toFixed(1)} ms`}</dd></div>
        <div><dt>last frame</dt><dd>{frame ? `${frame.ms.toFixed(0)} ms, ${frame.queries.length} queries` : '—'}</dd></div>
        <div><dt>errors / timeouts</dt><dd>{s.errors} / {s.timeouts}</dd></div>
        <div><dt>restarts</dt><dd>{s.restarts}</dd></div>
      </dl>
      <div className="row wrap">
        <button onClick={() => { engine.clearCache(); onRestart(); }}>Clear cache</button>
        <button onClick={async () => { await engine.restart(); onRestart(); }}>Restart engine</button>
      </div>
      <p className="small muted">
        DataCanvas {APP_VERSION} · {SEMANTIC_VERSION} · {ENGINE_LOCK}. Everything runs in this tab: no uploads, no analytics, no network requests after the page loads (the built page carries a content security policy that blocks them).
      </p>
      <h4>Recent queries</h4>
      <ol className="trace small">
        {recent.map((q, i) => (
          <li key={i} className={q.outcome}>
            <span className="muted">{q.cached ? 'cache' : `${q.ms.toFixed(1)} ms`} · {q.rows} rows{q.outcome !== 'ok' ? ` · ${q.outcome}` : ''}</span>
            <code>{q.sql}</code>
          </li>
        ))}
      </ol>
    </div>
  );
}
