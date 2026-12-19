/** C13: dashboard layout commands, compaction, history and the default layout. */
import { describe, expect, it } from 'vitest';
import {
  DashboardHistory,
  GRID_COLS,
  MAX_PANELS,
  SIZE_LIMITS,
  defaultDashboard,
  panelProblem,
  reduceDashboard,
  settle,
  type DashboardState,
  type FieldInfo,
  type PanelSpec,
} from '../src/core/dashboard';

const fields: FieldInfo[] = [
  { id: 'c0', label: 'ts', type: 'timestamp' },
  { id: 'c1', label: 'station', type: 'text', distinct: 4 },
  { id: 'c2', label: 'temperature', type: 'float64' },
  { id: 'c3', label: 'count', type: 'int64' },
  { id: 'c4', label: 'valid', type: 'boolean' },
  { id: 'c5', label: 'day', type: 'date' },
];

const empty = (): DashboardState => ({ panels: [], nextId: 1 });
const overlaps = (a: PanelSpec, b: PanelSpec) =>
  a.layout.x < b.layout.x + b.layout.w && b.layout.x < a.layout.x + a.layout.w && a.layout.y < b.layout.y + b.layout.h && b.layout.y < a.layout.y + a.layout.h;
function noOverlaps(s: DashboardState) {
  for (const a of s.panels) for (const b of s.panels) if (a !== b) expect(overlaps(a, b), `${a.id} overlaps ${b.id}`).toBe(false);
  for (const p of s.panels) {
    expect(p.layout.x).toBeGreaterThanOrEqual(0);
    expect(p.layout.x + p.layout.w).toBeLessThanOrEqual(GRID_COLS);
  }
}
const add = (s: DashboardState, kind: PanelSpec['kind'], extra: Partial<PanelSpec> = {}) => reduceDashboard(s, { type: 'add', panel: { kind, title: kind, ...extra } });

describe('dashboard layout', () => {
  it('places new panels in the first free spot and gives stable ids', () => {
    let s = add(empty(), 'bar');
    s = add(s, 'histogram');
    s = add(s, 'stats');
    s = add(s, 'table');
    expect(s.panels.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(s.panels.map((p) => [p.layout.x, p.layout.y])).toEqual([
      [0, 0],
      [4, 0],
      [8, 0],
      [0, 4],
    ]);
    noOverlaps(s);
  });

  it('clamps sizes and positions to the grid', () => {
    const s = reduceDashboard(empty(), { type: 'add', panel: { kind: 'bar', title: 'b', layout: { x: 11, y: -3, w: 40, h: 0 } } });
    const l = s.panels[0].layout;
    expect(l.w).toBe(SIZE_LIMITS.maxW);
    expect(l.h).toBe(SIZE_LIMITS.minH);
    expect(l.x).toBe(0);
    expect(l.y).toBe(0);
  });

  it('moves sideways within the grid and never off it', () => {
    let s = add(empty(), 'bar');
    s = reduceDashboard(s, { type: 'move', id: 'p1', dx: 3, dy: 0 });
    expect(s.panels[0].layout.x).toBe(3);
    s = reduceDashboard(s, { type: 'move', id: 'p1', dx: 50, dy: 0 });
    expect(s.panels[0].layout.x).toBe(GRID_COLS - 4);
    s = reduceDashboard(s, { type: 'move', id: 'p1', dx: -50, dy: 0 });
    expect(s.panels[0].layout.x).toBe(0);
  });

  it('moving down pushes the panel below and keeps no gaps', () => {
    let s = add(empty(), 'table'); // full width, y 0
    s = add(s, 'table'); // y 4
    s = reduceDashboard(s, { type: 'move', id: 'p1', dx: 0, dy: 4 });
    noOverlaps(s);
    const top = s.panels.find((p) => p.layout.y === 0)!;
    expect(top.id).toBe('p2');
  });

  it('moving up swaps with the panel above', () => {
    let s = add(empty(), 'table');
    s = add(s, 'table');
    s = reduceDashboard(s, { type: 'move', id: 'p2', dx: 0, dy: -1 });
    noOverlaps(s);
    expect(s.panels.find((p) => p.id === 'p2')!.layout.y).toBe(0);
    expect(s.panels.find((p) => p.id === 'p1')!.layout.y).toBe(4);
  });

  it('resizes with limits and pushes neighbours instead of overlapping', () => {
    let s = add(empty(), 'bar');
    s = add(s, 'bar');
    s = reduceDashboard(s, { type: 'resize', id: 'p1', dw: 4, dh: 0 });
    noOverlaps(s);
    expect(s.panels[0].layout.w).toBe(8);
    s = reduceDashboard(s, { type: 'resize', id: 'p1', dw: -100, dh: 100 });
    expect(s.panels[0].layout.w).toBe(SIZE_LIMITS.minW);
    expect(s.panels[0].layout.h).toBe(SIZE_LIMITS.maxH);
    noOverlaps(s);
  });

  it('removing a panel lets the rest float up', () => {
    let s = add(empty(), 'table');
    s = add(s, 'table');
    s = reduceDashboard(s, { type: 'remove', id: 'p1' });
    expect(s.panels).toHaveLength(1);
    expect(s.panels[0].layout.y).toBe(0);
  });

  it('updates fields without moving the panel', () => {
    let s = add(empty(), 'histogram', { field: 'c2' });
    const before = s.panels[0].layout;
    s = reduceDashboard(s, { type: 'update', id: 'p1', patch: { field: 'c3', title: 'Counts' } });
    expect(s.panels[0]).toMatchObject({ field: 'c3', title: 'Counts', layout: before });
  });

  it('refuses unknown panels and more than the panel limit', () => {
    expect(() => reduceDashboard(empty(), { type: 'remove', id: 'nope' })).toThrow(/No panel/);
    let s = empty();
    for (let i = 0; i < MAX_PANELS; i++) s = add(s, 'stats');
    noOverlaps(s);
    expect(() => add(s, 'stats')).toThrow(/at most/);
  });

  it('settle is deterministic and idempotent', () => {
    let s = empty();
    for (const k of ['scatter', 'bar', 'histogram', 'stats', 'line', 'table'] as const) s = add(s, k);
    const once = settle(s.panels);
    expect(settle(once)).toEqual(once);
    expect(settle(s.panels)).toEqual(once);
  });

  it('a random walk of edits never produces overlaps', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let s = empty();
    const kinds = ['scatter', 'line', 'bar', 'histogram', 'density', 'stats', 'table'] as const;
    for (let i = 0; i < 300; i++) {
      const r = rnd();
      const ids = s.panels.map((p) => p.id);
      const pick = ids[Math.floor(rnd() * ids.length)];
      if (r < 0.3 && s.panels.length < MAX_PANELS) s = add(s, kinds[Math.floor(rnd() * kinds.length)]);
      else if (!pick) continue;
      else if (r < 0.55) s = reduceDashboard(s, { type: 'move', id: pick, dx: Math.round(rnd() * 6 - 3), dy: Math.round(rnd() * 4 - 2) });
      else if (r < 0.8) s = reduceDashboard(s, { type: 'resize', id: pick, dw: Math.round(rnd() * 6 - 3), dh: Math.round(rnd() * 4 - 2) });
      else if (r < 0.9) s = reduceDashboard(s, { type: 'remove', id: pick });
      noOverlaps(s);
    }
  });
});

describe('dashboard history', () => {
  it('undoes and redoes edits, and a new edit clears redo', () => {
    const h = new DashboardHistory();
    expect(h.canUndo).toBe(false);
    h.apply({ type: 'add', panel: { kind: 'bar', title: 'a' } });
    h.apply({ type: 'add', panel: { kind: 'bar', title: 'b' } });
    expect(h.current.panels).toHaveLength(2);
    h.undo();
    expect(h.current.panels).toHaveLength(1);
    expect(h.canRedo).toBe(true);
    h.redo();
    expect(h.current.panels).toHaveLength(2);
    h.undo();
    h.apply({ type: 'add', panel: { kind: 'table', title: 't' } });
    expect(h.canRedo).toBe(false);
    expect(h.current.panels.map((p) => p.kind)).toEqual(['bar', 'table']);
  });

  it('undo on an empty history is a no-op', () => {
    const h = new DashboardHistory();
    expect(h.undo()).toEqual(h.current);
    expect(h.redo()).toEqual(h.current);
  });
});

describe('panel checks', () => {
  const p = (x: Partial<PanelSpec>): PanelSpec => ({ id: 'p1', kind: 'bar', title: '', layout: { x: 0, y: 0, w: 4, h: 3 }, ...x });
  it('accepts well-formed panels', () => {
    expect(panelProblem(p({ kind: 'scatter', x: 'c0', y: 'c2' }), fields)).toBeNull();
    expect(panelProblem(p({ kind: 'line', x: 'c0', y: 'c2', series: 'c1' }), fields)).toBeNull();
    expect(panelProblem(p({ kind: 'bar', by: 'c1', measure: { op: 'mean', field: 'c2' } }), fields)).toBeNull();
    expect(panelProblem(p({ kind: 'bar', by: 'c5', bucket: 'month' }), fields)).toBeNull();
    expect(panelProblem(p({ kind: 'bar', by: 'c0', measure: { op: 'max', field: 'c0' } }), fields)).toBeNull();
    expect(panelProblem(p({ kind: 'histogram', field: 'c3' }), fields)).toBeNull();
    expect(panelProblem(p({ kind: 'table' }), fields)).toBeNull();
  });
  it('explains what is wrong', () => {
    expect(panelProblem(p({ kind: 'scatter', x: 'c1', y: 'c2' }), fields)).toMatch(/station cannot be used as an x field/);
    expect(panelProblem(p({ kind: 'scatter', x: 'c0' }), fields)).toBe('Pick a y field');
    expect(panelProblem(p({ kind: 'line', x: 'c0', y: 'c2', series: 'c2' }), fields)).toMatch(/series/);
    expect(panelProblem(p({ kind: 'bar', by: 'c2' }), fields)).toMatch(/category/);
    expect(panelProblem(p({ kind: 'bar', by: 'c1', bucket: 'day' }), fields)).toMatch(/Time buckets/);
    expect(panelProblem(p({ kind: 'bar', by: 'c1', measure: { op: 'sum', field: 'c1' } }), fields)).toMatch(/sum/);
    expect(panelProblem(p({ kind: 'stats', field: 'c0' }), fields)).toMatch(/numeric/);
    expect(panelProblem(p({ kind: 'histogram', field: 'gone' }), fields)).toBe('Pick a field');
  });
});

describe('default dashboard', () => {
  it('builds a time-series dashboard when there is a time and a number', () => {
    const s = defaultDashboard(fields);
    expect(s.panels.map((p) => p.kind)).toEqual(['line', 'bar', 'scatter', 'histogram', 'stats', 'table']);
    for (const panel of s.panels) expect(panelProblem(panel, fields)).toBeNull();
    noOverlaps(s);
  });
  it('falls back to a scatter and count bars without time', () => {
    const s = defaultDashboard([
      { id: 'a', label: 'a', type: 'float64' },
      { id: 'b', label: 'b', type: 'float64' },
      { id: 'k', label: 'k', type: 'text', distinct: 3 },
    ]);
    expect(s.panels[0]).toMatchObject({ kind: 'scatter', x: 'a', y: 'b' });
    expect(s.panels[1]).toMatchObject({ kind: 'bar', measure: { op: 'mean', field: 'a' } });
  });
  it('still gives a table for a text-only schema', () => {
    const s = defaultDashboard([{ id: 'a', label: 'name', type: 'text', distinct: 500 }]);
    expect(s.panels.map((p) => p.kind)).toEqual(['table']);
  });
});
