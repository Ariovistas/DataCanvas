/**
 * Linked interaction algebra.
 * A dashboard has one optional global formula and any number of selection sources (brushes or
 * category picks). Sources combine with AND; values inside one category source combine with OR.
 * Every semantic change bumps a monotonic epoch; results tagged with an older epoch are dropped.
 */
import { and, between, lit, type Expr } from './expr';
import type { ColumnType, Value } from './types';

export type Selection =
  | { kind: 'interval'; field: string; type: ColumnType; lo: Value; hi: Value }
  | { kind: 'set'; field: string; type: ColumnType; values: Value[] };

export interface FilterState {
  epoch: number;
  global: Expr | null;
  globalSource: string;
  sources: Record<string, Selection>;
}

export const emptyFilters = (): FilterState => ({ epoch: 0, global: null, globalSource: '', sources: {} });

export function selectionPredicate(s: Selection): Expr {
  if (s.kind === 'interval') return between({ k: 'col', id: s.field }, lit(s.type, s.lo), lit(s.type, s.hi));
  if (s.values.length === 0) return lit('boolean', false); // empty set matches nothing
  return { k: 'in', arg: { k: 'col', id: s.field }, values: s.values.map((v) => lit(s.type, v)) };
}

/**
 * The predicate for a consumer. Pass `exclude` to get a chart's context view
 * (all filters except its own brush), as the plan describes.
 */
export function predicateFor(state: FilterState, exclude?: string): Expr | null {
  const parts: Expr[] = [];
  if (state.global) parts.push(state.global);
  for (const id of Object.keys(state.sources).sort()) {
    if (id !== exclude) parts.push(selectionPredicate(state.sources[id]));
  }
  return parts.length ? and(...parts) : null;
}

export type FilterCommand =
  | { type: 'setGlobal'; expr: Expr | null; source: string }
  | { type: 'select'; sourceId: string; selection: Selection }
  | { type: 'clear'; sourceId: string }
  | { type: 'clearAll' };

/** Pure reducer. Each command yields a new state with epoch + 1. */
export function reduceFilters(state: FilterState, cmd: FilterCommand): FilterState {
  const next: FilterState = { ...state, sources: { ...state.sources }, epoch: state.epoch + 1 };
  switch (cmd.type) {
    case 'setGlobal':
      next.global = cmd.expr;
      next.globalSource = cmd.source;
      break;
    case 'select':
      next.sources[cmd.sourceId] = cmd.selection;
      break;
    case 'clear':
      delete next.sources[cmd.sourceId];
      break;
    case 'clearAll':
      next.global = null;
      next.globalSource = '';
      next.sources = {};
      break;
  }
  return next;
}

/** Undo history for semantic filter edits. Undo restores an old snapshot under a NEW epoch. */
export class FilterHistory {
  private past: FilterState[] = [];
  constructor(public current: FilterState = emptyFilters()) {}
  apply(cmd: FilterCommand): FilterState {
    this.past.push(this.current);
    this.current = reduceFilters(this.current, cmd);
    return this.current;
  }
  undo(): FilterState {
    const prev = this.past.pop();
    if (!prev) return this.current;
    this.current = { ...prev, epoch: this.current.epoch + 1 };
    return this.current;
  }
}

/**
 * Commits a group of results only if they were planned from the current epoch.
 * Stale groups are counted and dropped, never shown as current.
 */
export class EpochGate<T> {
  current = 0;
  committed: { epoch: number; value: T } | null = null;
  staleDropped = 0;
  advance(epoch: number) {
    if (epoch < this.current) throw new Error('Epoch must not go backwards');
    this.current = epoch;
  }
  offer(epoch: number, value: T): boolean {
    if (epoch !== this.current) {
      this.staleDropped++;
      return false;
    }
    this.committed = { epoch, value };
    return true;
  }
}
