import { useEffect, useRef, useState } from 'react';
import { PANEL_KINDS, panelProblem, type DashboardCommand, type FieldInfo, type PanelKind, type PanelSpec } from '../core/dashboard';
import type { Expr } from '../core/expr';
import type { FilterState } from '../core/filters';
import type { MeasureOp, TimeBucket, View } from '../core/query';
import { TIME_BUCKETS } from '../core/query';
import type { Value } from '../core/types';
import { fromPlotNumber, isNumericType, isQuantitative, toPlotNumber } from '../core/values';
import type { DashboardFrame } from '../engine/dashboard-frame';
import type { Engine } from '../engine/engine';
import { buildScene, formatNumber, formatValue, type Theme } from '../viz/scene';
import { panelSummary } from '../viz/summary';
import { DataTable } from './DataTable';
import { GlScatter } from './GlScatter';
import { SceneView } from './SceneView';

export const ROW_PX = 74;

const KIND_LABEL: Record<PanelKind, string> = { scatter: 'Scatter', line: 'Line', bar: 'Bars', histogram: 'Histogram', density: 'Density', stats: 'Statistics', table: 'Table' };

interface Props {
  panels: PanelSpec[];
  frame: DashboardFrame | null;
  fields: FieldInfo[];
  filters: FilterState;
  theme: Theme;
  engine: Engine;
  view: View;
  filter: Expr | null;
  dispatch: (cmd: DashboardCommand) => void;
  select: (panel: PanelSpec, sel: { kind: 'interval'; field: string; lo: Value; hi: Value } | { kind: 'set'; field: string; values: Value[] } | null) => void;
  onRow: (row: Record<string, Value>) => void;
}

export function Dashboard(props: Props) {
  const [adding, setAdding] = useState(false);
  const rows = Math.max(1, ...props.panels.map((p) => p.layout.y + p.layout.h));
  return (
    <section aria-label="Dashboard">
      <div className="dash" style={{ gridTemplateRows: `repeat(${rows}, ${ROW_PX}px)` }}>
        {props.panels.map((p) => (
          <PanelCard key={p.id} panel={p} {...props} />
        ))}
      </div>
      <div className="row add-row">
        {adding ? (
          <PanelEditor
            fields={props.fields}
            onCancel={() => setAdding(false)}
            onSave={(panel) => {
              props.dispatch({ type: 'add', panel });
              setAdding(false);
            }}
          />
        ) : (
          <button onClick={() => setAdding(true)} disabled={props.panels.length >= 12}>
            + Add panel
          </button>
        )}
      </div>
    </section>
  );
}

/** Tracks an element's content box so charts are drawn at their real pixel size (crisp text, exact GL overlay). */
function useBoxSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => {
      const w = Math.round(e.contentRect.width);
      const h = Math.round(e.contentRect.height);
      setSize((old) => (old && old.w === w && old.h === h ? old : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

function PanelCard({ panel: p, frame, fields, filters, theme, engine, view, filter, dispatch, select, onRow }: Props & { panel: PanelSpec }) {
  const [editing, setEditing] = useState(false);
  const [bodyRef, box] = useBoxSize<HTMLDivElement>();
  const f = (id?: string) => fields.find((x) => x.id === id);
  const res = frame?.results[p.id];
  const sel = filters.sources[p.id];
  const move = (dx: number, dy: number) => dispatch({ type: 'move', id: p.id, dx, dy });
  const size = (dw: number, dh: number) => dispatch({ type: 'resize', id: p.id, dw, dh });
  const onKey = (e: React.KeyboardEvent) => {
    if (!e.altKey || e.target !== e.currentTarget) return;
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d) return;
    e.preventDefault();
    if (e.shiftKey) size(d[0], d[1]);
    else move(d[0], d[1]);
  };
  const height = p.layout.h * ROW_PX - 52;
  const xField = p.kind === 'histogram' ? f(p.field) : f(p.x);
  const brush: [number, number] | null = sel?.kind === 'interval' && xField ? [toPlotNumber(sel.lo, xField.type)!, toPlotNumber(sel.hi, xField.type)!] : null;
  const brushTo = (range: [number, number] | null) => {
    if (!xField) return;
    if (!range) return select(p, null);
    select(p, { kind: 'interval', field: xField.id, lo: fromPlotNumber(range[0], xField.type, 'lo'), hi: fromPlotNumber(range[1], xField.type, 'hi') });
  };
  const opts = {
    width: Math.max(200, box?.w ?? p.layout.w * 92),
    height: Math.max(120, box?.h ?? height),
    theme,
    title: '',
    xLabel: xField?.label,
    xType: xField?.type,
    yLabel: p.kind === 'bar' ? (p.measure && p.measure.op !== 'count' ? `${p.measure.op} of ${f(p.measure.field)?.label}` : 'rows') : f(p.y)?.label,
    seriesLabel: (v: Value) => formatValue(v, f(p.series)?.type),
    selectedKeys: sel?.kind === 'set' ? sel.values : undefined,
  };
  let body: React.ReactNode = <p className="muted">Loading…</p>;
  if (res) {
    if (res.kind === 'error') body = <p className="note err small">{res.message}</p>;
    else if (res.kind === 'table') body = <DataTable engine={engine} view={view} filter={filter} epoch={frame!.epoch} rowCount={frame!.filtered} columns={fields} height={height - 34} onRowClick={onRow} />;
    else if (res.kind === 'stats') body = <StatsView stats={res.stats} />;
    else if (res.kind === 'scatter') body = <GlScatter result={res} options={opts} brush={brush} onBrush={brushTo} />;
    else if (res.kind === 'bar') {
      body = (
        <SceneView
          scene={buildScene(res, opts)}
          onPick={
            p.bucket
              ? undefined
              : (key, additive) => {
                  const v = res.rows[Number(key)].key;
                  const cur = sel?.kind === 'set' ? sel.values : [];
                  const has = cur.some((x) => x === v);
                  const values = additive ? (has ? cur.filter((x) => x !== v) : [...cur, v]) : has && cur.length === 1 ? [] : [v];
                  select(p, values.length ? { kind: 'set', field: p.by!, values } : null);
                }
          }
        />
      );
    } else body = <SceneView scene={buildScene(res, opts)} brush={brush} onBrush={p.kind === 'density' ? undefined : brushTo} />;
  }
  return (
    <article
      className={`card panel-${p.kind}${sel ? ' has-sel' : ''}`}
      style={{ gridColumn: `${p.layout.x + 1} / span ${p.layout.w}`, gridRow: `${p.layout.y + 1} / span ${p.layout.h}` }}
      tabIndex={0}
      onKeyDown={onKey}
      aria-label={`${p.title}, ${KIND_LABEL[p.kind]} panel. Alt+arrows move it, Alt+Shift+arrows resize it.`}
      data-panel={p.id}
    >
      <header className="card-head">
        <h3 title={p.title}>{p.title}</h3>
        {sel && (
          <button className="chip" onClick={() => select(p, null)} title="Clear this panel's selection">
            selection ✕
          </button>
        )}
        <div className="tools" role="toolbar" aria-label={`${p.title} tools`}>
          <button title="Edit panel" aria-label="Edit panel" onClick={() => setEditing(!editing)}>⚙</button>
          <button title="Move left" aria-label="Move left" onClick={() => move(-1, 0)}>←</button>
          <button title="Move up" aria-label="Move up" onClick={() => move(0, -1)}>↑</button>
          <button title="Move down" aria-label="Move down" onClick={() => move(0, 1)}>↓</button>
          <button title="Move right" aria-label="Move right" onClick={() => move(1, 0)}>→</button>
          <button title="Narrower" aria-label="Narrower" onClick={() => size(-1, 0)}>⇤</button>
          <button title="Wider" aria-label="Wider" onClick={() => size(1, 0)}>⇥</button>
          <button title="Shorter" aria-label="Shorter" onClick={() => size(0, -1)}>⤒</button>
          <button title="Taller" aria-label="Taller" onClick={() => size(0, 1)}>⤓</button>
          <button title="Remove panel" aria-label="Remove panel" onClick={() => dispatch({ type: 'remove', id: p.id })}>✕</button>
        </div>
      </header>
      {editing ? (
        <PanelEditor
          initial={p}
          fields={fields}
          onCancel={() => setEditing(false)}
          onSave={(patch) => {
            dispatch({ type: 'update', id: p.id, patch });
            setEditing(false);
          }}
        />
      ) : (
        <div className="card-body" ref={bodyRef}>
          {body}
        </div>
      )}
      {res && <p className="sr-only">{panelSummary(p, res, fields)}</p>}
    </article>
  );
}

function StatsView({ stats: s }: { stats: Record<string, Value> }) {
  const fmt = (v: Value | undefined) => (v === null || v === undefined ? '—' : typeof v === 'number' ? formatNumber(v) : String(v));
  const items: [string, Value | undefined][] = [
    ['rows', s.rows],
    ['valid n', s.valid],
    ['missing', Number(s.rows) - Number(s.nonnull)],
    ['mean', s.mean],
    ['std dev', s.variance === null || s.variance === undefined ? null : Math.sqrt(s.variance as number)],
    ['min', s.min],
    ['25%', s.q25],
    ['median', s.q50],
    ['75%', s.q75],
    ['max', s.max],
  ];
  return (
    <dl className="stats">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{fmt(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

type Draft = Omit<PanelSpec, 'id' | 'layout'>;

export function PanelEditor({ initial, fields, onSave, onCancel }: { initial?: PanelSpec; fields: FieldInfo[]; onSave: (p: Draft) => void; onCancel: () => void }) {
  const [d, setD] = useState<Draft>(() => {
    if (initial) {
      const { id: _i, layout: _l, ...rest } = initial;
      return rest;
    }
    return { kind: 'histogram', title: '', bins: 30 };
  });
  const quant = fields.filter((x) => isQuantitative(x.type));
  const nums = fields.filter((x) => isNumericType(x.type));
  const cats = fields.filter((x) => x.type !== 'float64');
  const pick = (label: string, value: string | undefined, list: FieldInfo[], set: (v: string | undefined) => void, optional = false) => (
    <label>
      {label}
      <select value={value ?? ''} onChange={(e) => set(e.target.value || undefined)}>
        <option value="">{optional ? '(none)' : '—'}</option>
        {list.map((x) => (
          <option key={x.id} value={x.id}>
            {x.label}
          </option>
        ))}
      </select>
    </label>
  );
  const label = (id?: string) => fields.find((x) => x.id === id)?.label ?? '';
  const autoTitle = () => {
    switch (d.kind) {
      case 'scatter':
      case 'density':
        return `${label(d.y)} vs ${label(d.x)}`;
      case 'line':
        return `${label(d.y)} over ${label(d.x)}`;
      case 'bar':
        return d.measure && d.measure.op !== 'count' ? `${d.measure.op} of ${label(d.measure.field)} by ${label(d.by)}` : `Rows by ${label(d.by)}`;
      case 'histogram':
        return `Distribution of ${label(d.field)}`;
      case 'stats':
        return `${label(d.field)} statistics`;
      case 'table':
        return 'Rows';
    }
  };
  const draft: Draft = { ...d, title: d.title.trim() || autoTitle() };
  const problem = panelProblem({ ...draft, id: 'draft', layout: { x: 0, y: 0, w: 4, h: 3 } }, fields);
  return (
    <form
      className="editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) onSave(draft);
      }}
    >
      <label>
        Kind
        <select value={d.kind} onChange={(e) => setD({ kind: e.target.value as PanelKind, title: d.title, bins: d.bins })}>
          {PANEL_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
      </label>
      {(d.kind === 'scatter' || d.kind === 'density' || d.kind === 'line') && pick('x', d.x, quant, (x) => setD({ ...d, x }))}
      {(d.kind === 'scatter' || d.kind === 'density') && pick('y', d.y, quant, (y) => setD({ ...d, y }))}
      {d.kind === 'line' && pick('y', d.y, nums, (y) => setD({ ...d, y }))}
      {d.kind === 'line' && pick('series', d.series, cats, (series) => setD({ ...d, series }), true)}
      {(d.kind === 'histogram' || d.kind === 'stats') && pick('field', d.field, d.kind === 'stats' ? nums : quant, (field) => setD({ ...d, field }))}
      {d.kind === 'bar' && pick('group by', d.by, cats, (by) => setD({ ...d, by, bucket: undefined }))}
      {d.kind === 'bar' && ['date', 'timestamp'].includes(fields.find((x) => x.id === d.by)?.type ?? '') && (
        <label>
          bucket
          <select value={d.bucket ?? ''} onChange={(e) => setD({ ...d, bucket: (e.target.value || undefined) as TimeBucket | undefined })}>
            <option value="">(exact values)</option>
            {TIME_BUCKETS.map((b) => (
              <option key={b}>{b}</option>
            ))}
          </select>
        </label>
      )}
      {d.kind === 'bar' && (
        <label>
          measure
          <select value={d.measure?.op ?? 'count'} onChange={(e) => setD({ ...d, measure: e.target.value === 'count' ? { op: 'count' } : { op: e.target.value as MeasureOp, field: d.measure?.field } })}>
            {['count', 'sum', 'mean', 'min', 'max'].map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
      )}
      {d.kind === 'bar' && d.measure && d.measure.op !== 'count' && pick('of', d.measure.field, d.measure.op === 'min' || d.measure.op === 'max' ? quant : nums, (field) => setD({ ...d, measure: { op: d.measure!.op, field } }))}
      {(d.kind === 'histogram' || d.kind === 'line') && (
        <label>
          {d.kind === 'line' ? 'buckets' : 'bins'}
          <input type="number" min={2} max={d.kind === 'line' ? 400 : 256} value={d.bins ?? 30} onChange={(e) => setD({ ...d, bins: Math.max(2, Math.min(d.kind === 'line' ? 400 : 256, Number(e.target.value) || 2)) })} />
        </label>
      )}
      <label className="grow">
        Title
        <input value={d.title} placeholder={autoTitle()} onChange={(e) => setD({ ...d, title: e.target.value })} />
      </label>
      <div className="row">
        <button className="primary" type="submit" disabled={!!problem}>
          {initial ? 'Apply' : 'Add'}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        {problem && <span className="muted small">{problem}</span>}
      </div>
    </form>
  );
}
