/**
 * Dashboard layout and editing (C13). A dashboard is an ordered list of panels on a 12-column
 * grid. Every edit is a pure command; history keeps undo/redo. Layout changes never run queries
 * (they are not part of any query fingerprint); field changes do.
 */
import { DataCanvasError, type ColumnType } from './types';
import type { Measure, TimeBucket } from './query';
import { isNumericType, isQuantitative } from './values';

export type PanelKind = 'scatter' | 'line' | 'bar' | 'histogram' | 'density' | 'stats' | 'table';
export const PANEL_KINDS: PanelKind[] = ['scatter', 'line', 'bar', 'histogram', 'density', 'stats', 'table'];

export const GRID_COLS = 12;
export const MAX_PANELS = 12;
export const SIZE_LIMITS = { minW: 3, maxW: 12, minH: 2, maxH: 8 };

export interface GridRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PanelSpec {
  id: string;
  kind: PanelKind;
  title: string;
  /** scatter/line/density: x; histogram/stats: field; bar: by */
  x?: string;
  y?: string;
  field?: string;
  bins?: number;
  by?: string;
  bucket?: TimeBucket;
  measure?: Measure;
  series?: string;
  layout: GridRect;
}

export interface DashboardState {
  panels: PanelSpec[];
  nextId: number;
}

export type DashboardCommand =
  | { type: 'add'; panel: Omit<PanelSpec, 'id' | 'layout'> & { layout?: Partial<GridRect> } }
  | { type: 'remove'; id: string }
  | { type: 'move'; id: string; dx: number; dy: number }
  | { type: 'resize'; id: string; dw: number; dh: number }
  | { type: 'update'; id: string; patch: Partial<Omit<PanelSpec, 'id' | 'layout'>> }
  | { type: 'replace'; state: DashboardState };

export const DEFAULT_SIZE: Record<PanelKind, { w: number; h: number }> = {
  scatter: { w: 8, h: 4 },
  line: { w: 8, h: 4 },
  bar: { w: 4, h: 4 },
  histogram: { w: 4, h: 3 },
  density: { w: 6, h: 4 },
  stats: { w: 4, h: 3 },
  table: { w: 12, h: 4 },
};

const overlaps = (a: GridRect, b: GridRect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function clampRect(r: GridRect): GridRect {
  const w = clamp(Math.round(r.w), SIZE_LIMITS.minW, SIZE_LIMITS.maxW);
  const h = clamp(Math.round(r.h), SIZE_LIMITS.minH, SIZE_LIMITS.maxH);
  return { w, h, x: clamp(Math.round(r.x), 0, GRID_COLS - w), y: Math.max(0, Math.round(r.y)) };
}

/**
 * Resolve overlaps: the moved panel keeps its place; others are pushed down, then everything
 * floats up as far as it can (vertical compaction). Deterministic: ties go by list order.
 */
export function settle(panels: PanelSpec[], pinned?: string): PanelSpec[] {
  const out = panels.map((p) => ({ ...p, layout: clampRect(p.layout) }));
  const order = [...out].sort((a, b) => (a.id === pinned ? -1 : b.id === pinned ? 1 : a.layout.y - b.layout.y || a.layout.x - b.layout.x));
  const placed: PanelSpec[] = [];
  for (const p of order) {
    while (placed.some((q) => overlaps(q.layout, p.layout))) p.layout = { ...p.layout, y: p.layout.y + 1 };
    placed.push(p);
  }
  // Compact upward, top-most first.
  const byY = [...placed].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
  const done: PanelSpec[] = [];
  for (const p of byY) {
    while (p.layout.y > 0 && !done.some((q) => overlaps(q.layout, { ...p.layout, y: p.layout.y - 1 }))) p.layout = { ...p.layout, y: p.layout.y - 1 };
    done.push(p);
  }
  const map = new Map(done.map((p) => [p.id, p]));
  return out.map((p) => map.get(p.id)!);
}

function firstFreeSpot(panels: PanelSpec[], w: number, h: number): GridRect {
  for (let y = 0; ; y++) {
    for (let x = 0; x + w <= GRID_COLS; x++) {
      const r = { x, y, w, h };
      if (!panels.some((p) => overlaps(p.layout, r))) return r;
    }
  }
}

export function reduceDashboard(state: DashboardState, cmd: DashboardCommand): DashboardState {
  const find = (id: string) => {
    const p = state.panels.find((x) => x.id === id);
    if (!p) throw new DataCanvasError('dashboard.panel', `No panel ${id}`);
    return p;
  };
  switch (cmd.type) {
    case 'add': {
      if (state.panels.length >= MAX_PANELS) throw new DataCanvasError('dashboard.limit', `A dashboard holds at most ${MAX_PANELS} panels`);
      const size = DEFAULT_SIZE[cmd.panel.kind];
      const w = clamp(cmd.panel.layout?.w ?? size.w, SIZE_LIMITS.minW, SIZE_LIMITS.maxW);
      const h = clamp(cmd.panel.layout?.h ?? size.h, SIZE_LIMITS.minH, SIZE_LIMITS.maxH);
      const layout = cmd.panel.layout?.x !== undefined && cmd.panel.layout?.y !== undefined ? clampRect({ x: cmd.panel.layout.x, y: cmd.panel.layout.y, w, h }) : firstFreeSpot(state.panels, w, h);
      const id = `p${state.nextId}`;
      const panel: PanelSpec = { ...cmd.panel, id, layout } as PanelSpec;
      return { panels: settle([...state.panels, panel], id), nextId: state.nextId + 1 };
    }
    case 'remove':
      find(cmd.id);
      return { ...state, panels: settle(state.panels.filter((p) => p.id !== cmd.id)) };
    case 'move': {
      const p = find(cmd.id);
      const moved = { ...p, layout: clampRect({ ...p.layout, x: p.layout.x + cmd.dx, y: Math.max(0, p.layout.y + cmd.dy) }) };
      // Moving up past a neighbour swaps places with it instead of being blocked by compaction.
      if (cmd.dy < 0) {
        const above = state.panels
          .filter((q) => q.id !== p.id && q.layout.y < p.layout.y && q.layout.x < p.layout.x + p.layout.w && p.layout.x < q.layout.x + q.layout.w)
          .sort((a, b) => b.layout.y - a.layout.y)[0];
        if (above) moved.layout = { ...moved.layout, y: above.layout.y };
      }
      // Moving down past a neighbour lands below it (compaction would otherwise float it back).
      if (cmd.dy > 0) {
        const below = state.panels
          .filter((q) => q.id !== p.id && q.layout.y >= p.layout.y + p.layout.h && q.layout.x < p.layout.x + p.layout.w && p.layout.x < q.layout.x + q.layout.w)
          .sort((a, b) => a.layout.y - b.layout.y)[0];
        if (below) moved.layout = { ...moved.layout, y: Math.max(moved.layout.y, below.layout.y + below.layout.h) };
      }
      return { ...state, panels: settle(state.panels.map((q) => (q.id === p.id ? moved : q)), p.id) };
    }
    case 'resize': {
      const p = find(cmd.id);
      const r = clampRect({ ...p.layout, w: p.layout.w + cmd.dw, h: p.layout.h + cmd.dh });
      return { ...state, panels: settle(state.panels.map((q) => (q.id === p.id ? { ...q, layout: r } : q)), p.id) };
    }
    case 'update': {
      find(cmd.id);
      return { ...state, panels: state.panels.map((q) => (q.id === cmd.id ? { ...q, ...cmd.patch } : q)) };
    }
    case 'replace':
      return { panels: settle(cmd.state.panels), nextId: cmd.state.nextId };
  }
}

/** Undo/redo for dashboard edits. */
export class DashboardHistory {
  private past: DashboardState[] = [];
  private future: DashboardState[] = [];
  constructor(public current: DashboardState = { panels: [], nextId: 1 }) {}
  apply(cmd: DashboardCommand): DashboardState {
    const next = reduceDashboard(this.current, cmd);
    this.past.push(this.current);
    if (this.past.length > 100) this.past.shift();
    this.future = [];
    this.current = next;
    return next;
  }
  undo(): DashboardState {
    const prev = this.past.pop();
    if (!prev) return this.current;
    this.future.push(this.current);
    this.current = prev;
    return prev;
  }
  redo(): DashboardState {
    const next = this.future.pop();
    if (!next) return this.current;
    this.past.push(this.current);
    this.current = next;
    return next;
  }
  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }
}

export interface FieldInfo {
  id: string;
  label: string;
  type: ColumnType;
  distinct?: number;
}

/** Check a panel's fields against the current schema. Returns a reason, or null if it can render. */
export function panelProblem(p: PanelSpec, fields: FieldInfo[]): string | null {
  const f = (id?: string) => (id ? fields.find((x) => x.id === id) : undefined);
  const need = (id: string | undefined, ok: (t: ColumnType) => boolean, what: string) => {
    const x = f(id);
    if (!x) return `Pick ${what}`;
    return ok(x.type) ? null : `${x.label} cannot be used as ${what}`;
  };
  switch (p.kind) {
    case 'scatter':
    case 'density':
      return need(p.x, isQuantitative, 'an x field') ?? need(p.y, isQuantitative, 'a y field');
    case 'line':
      return need(p.x, isQuantitative, 'an x field') ?? need(p.y, isNumericType, 'a numeric y field') ?? (p.series ? need(p.series, (t) => t !== 'float64', 'a series field') : null);
    case 'histogram':
      return need(p.field, isQuantitative, 'a field');
    case 'stats':
      return need(p.field, isNumericType, 'a numeric field');
    case 'bar': {
      const by = need(p.by, (t) => t !== 'float64', 'a category');
      if (by) return by;
      if (p.bucket && !['date', 'timestamp'].includes(f(p.by)!.type)) return 'Time buckets need a date or time category';
      if (p.measure && p.measure.op !== 'count') return need(p.measure.field, p.measure.op === 'min' || p.measure.op === 'max' ? isQuantitative : isNumericType, `a field to ${p.measure.op}`);
      return null;
    }
    case 'table':
      return null;
  }
}

/** A sensible starting dashboard for any schema. */
export function defaultDashboard(fields: FieldInfo[]): DashboardState {
  let state: DashboardState = { panels: [], nextId: 1 };
  const time = fields.find((c) => c.type === 'timestamp') ?? fields.find((c) => c.type === 'date');
  const nums = fields.filter((c) => isNumericType(c.type));
  const cats = fields.filter((c) => (c.type === 'text' || c.type === 'boolean') && (c.distinct === undefined || c.distinct <= 50));
  const add = (panel: Omit<PanelSpec, 'id' | 'layout'>) => {
    state = reduceDashboard(state, { type: 'add', panel });
  };
  const label = (id?: string) => fields.find((c) => c.id === id)?.label ?? '';
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const y = nums[0];
  if (time && y) add({ kind: 'line', title: `${cap(label(y.id))} over ${label(time.id)}`, x: time.id, y: y.id, series: cats[0]?.id, bins: 60 });
  else if (nums.length >= 2) add({ kind: 'scatter', title: `${cap(label(nums[1].id))} vs ${label(nums[0].id)}`, x: nums[0].id, y: nums[1].id });
  if (cats[0]) add({ kind: 'bar', title: y ? `Mean ${label(y.id)} by ${label(cats[0].id)}` : `Rows by ${label(cats[0].id)}`, by: cats[0].id, measure: y ? { op: 'mean', field: y.id } : { op: 'count' } });
  if (time && y) add({ kind: 'scatter', title: `${cap(label(y.id))} readings`, x: time.id, y: y.id });
  if (y) add({ kind: 'histogram', title: `Distribution of ${label(y.id)}`, field: y.id, bins: 30 });
  if (y) add({ kind: 'stats', title: `${cap(label(y.id))} statistics`, field: y.id });
  add({ kind: 'table', title: 'Rows' });
  return state;
}
