/**
 * Semantic visualization (C08/C10): turns a panel result into a scene of plain primitives.
 * The same scene feeds the React UI, the self-contained HTML report, the CLI's SVG output and
 * the README charts, so every surface draws exactly the same marks. Nothing here touches the DOM.
 */
import { scaleLinear, scaleUtc } from 'd3-scale';
import type { PanelResult } from '../engine/dashboard-frame';
import type { ColumnType, Value } from '../core/types';

export interface Theme {
  bg: string;
  ink: string;
  muted: string;
  grid: string;
  accent: string;
  context: string;
  palette: string[];
  ramp: [string, string];
}

/** Okabe-Ito based categorical palette: distinguishable with common colour-vision deficiencies. */
export const LIGHT: Theme = {
  bg: '#ffffff',
  ink: '#1d2433',
  muted: '#6b7487',
  grid: '#e3e6ee',
  accent: '#2f6fdf',
  context: '#cfd5e2',
  palette: ['#2f6fdf', '#e69f00', '#009e73', '#cc79a7', '#56b4e9', '#d55e00', '#7a6fd0', '#8c8c3a'],
  ramp: ['#e8f0fd', '#123f8f'],
};
export const DARK: Theme = {
  bg: '#1b2029',
  ink: '#e6e9f0',
  muted: '#9aa3b5',
  grid: '#2b3240',
  accent: '#6aa0ff',
  context: '#3a4352',
  palette: ['#6aa0ff', '#f0b43c', '#3cc79a', '#e08bbb', '#7cc8f0', '#f07a3c', '#a99cf5', '#c2c26a'],
  ramp: ['#1f2c44', '#9cc2ff'],
};

export type Item =
  | { t: 'rect'; x: number; y: number; w: number; h: number; fill: string; opacity?: number; label?: string; key?: string }
  | { t: 'line'; x1: number; y1: number; x2: number; y2: number; stroke: string; width?: number; dash?: string }
  | { t: 'path'; d: string; stroke?: string; fill?: string; width?: number; opacity?: number }
  | { t: 'circle'; cx: number; cy: number; r: number; fill: string; opacity?: number }
  | { t: 'text'; x: number; y: number; text: string; fill: string; size?: number; anchor?: 'start' | 'middle' | 'end'; weight?: number };

export interface Scene {
  width: number;
  height: number;
  title: string;
  description: string;
  background: string;
  items: Item[];
  /** Plot area, for mapping pointer positions back to data (brushing). */
  plot: { x0: number; x1: number; y0: number; y1: number; xDomain: [number, number]; yDomain: [number, number] };
}

export interface SceneOptions {
  width?: number;
  height?: number;
  theme?: Theme;
  title?: string;
  xLabel?: string;
  yLabel?: string;
  xType?: ColumnType;
  yType?: ColumnType;
  /** bar keys currently selected (drawn in the accent colour, others dimmed) */
  selectedKeys?: Value[];
  seriesLabel?: (v: Value) => string;
}

const M = { l: 54, r: 14, t: 30, b: 40 };

export function formatNumber(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(2);
  return Number(v.toPrecision(4)).toLocaleString('en-US', { maximumFractionDigits: 4 });
}

export function formatValue(v: Value, type?: ColumnType): string {
  if (v === null) return '(missing)';
  if (type === 'timestamp' && typeof v === 'number') return new Date(v).toISOString().slice(0, 16).replace('T', ' ');
  if (type === 'date' && typeof v === 'number') return new Date(v).toISOString().slice(0, 10);
  if (typeof v === 'number') return formatNumber(v);
  return String(v);
}

function frame(o: SceneOptions, title: string) {
  const width = o.width ?? 560;
  const height = o.height ?? 300;
  const theme = o.theme ?? LIGHT;
  // an empty title means the host draws its own heading (dashboard cards): reclaim the space
  const titled = o.title !== '';
  const items: Item[] = titled ? [{ t: 'text', x: M.l, y: 18, text: o.title ?? title, fill: theme.ink, size: 13, weight: 600 }] : [];
  return { width, height, theme, items, x0: M.l, x1: width - M.r, y0: height - M.b, y1: titled ? M.t : 18 };
}

function xAxis(items: Item[], theme: Theme, scale: (v: number) => number, ticks: number[], fmt: (v: number) => string, y: number, label?: string, mid?: number) {
  items.push({ t: 'line', x1: scale(ticks[0] ?? 0), x2: scale(ticks[ticks.length - 1] ?? 0), y1: y, y2: y, stroke: theme.muted });
  for (const v of ticks) {
    items.push({ t: 'line', x1: scale(v), x2: scale(v), y1: y, y2: y + 4, stroke: theme.muted });
    items.push({ t: 'text', x: scale(v), y: y + 16, text: fmt(v), fill: theme.muted, size: 10, anchor: 'middle' });
  }
  if (label) items.push({ t: 'text', x: mid ?? scale(ticks[0] ?? 0), y: y + 32, text: label, fill: theme.ink, size: 11, anchor: 'middle' });
}

function yAxis(items: Item[], theme: Theme, scale: (v: number) => number, ticks: number[], x0: number, x1: number, label?: string, top = M.t) {
  for (const v of ticks) {
    items.push({ t: 'line', x1: x0, x2: x1, y1: scale(v), y2: scale(v), stroke: theme.grid });
    items.push({ t: 'text', x: x0 - 6, y: scale(v) + 3, text: formatNumber(v), fill: theme.muted, size: 10, anchor: 'end' });
  }
  if (label) items.push({ t: 'text', x: x0 + 2, y: top - 6, text: label, fill: theme.muted, size: 10, anchor: 'start' });
  void x1;
}

const isTime = (t?: ColumnType) => t === 'date' || t === 'timestamp';
function xScale(domain: [number, number], range: [number, number], type?: ColumnType) {
  if (isTime(type)) {
    const s = scaleUtc().domain(domain.map((d) => new Date(d))).range(range);
    const fmt = s.tickFormat(5);
    return { map: (v: number) => s(new Date(v)), ticks: s.ticks(5).map((d) => d.getTime()), fmt: (v: number) => fmt(new Date(v)) };
  }
  const s = scaleLinear().domain(domain).range(range);
  return { map: (v: number) => s(v), ticks: s.ticks(6), fmt: formatNumber };
}

export function buildScene(result: PanelResult, o: SceneOptions = {}): Scene {
  switch (result.kind) {
    case 'histogram':
      return histogramScene(result, o);
    case 'bar':
      return barScene(result, o);
    case 'line':
      return lineScene(result, o);
    case 'scatter':
      return scatterScene(result, o);
    case 'density':
      return densityScene(result, o);
    default: {
      const f = frame(o, o.title ?? '');
      const text = result.kind === 'error' ? result.message : 'Shown as a table';
      f.items.push({ t: 'text', x: f.width / 2, y: f.height / 2, text, fill: f.theme.muted, size: 12, anchor: 'middle' });
      return { width: f.width, height: f.height, title: o.title ?? '', description: text, background: f.theme.bg, items: f.items, plot: { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, xDomain: [0, 1], yDomain: [0, 1] } };
    }
  }
}

export function histogramScene(h: Extract<PanelResult, { kind: 'histogram' }>, o: SceneOptions = {}): Scene {
  const f = frame(o, 'Histogram');
  const n = h.counts.length;
  const lo = h.edges[0];
  const hi = h.edges[n];
  const max = Math.max(1, ...h.context, ...h.counts);
  const x = xScale([lo, hi === lo ? lo + 1 : hi], [f.x0, f.x1], o.xType);
  const y = scaleLinear().domain([0, max]).nice().range([f.y0, f.y1]);
  yAxis(f.items, f.theme, (v) => y(v), y.ticks(4), f.x0, f.x1, 'count', f.y1);
  const bw = (f.x1 - f.x0) / n;
  for (let i = 0; i < n; i++) {
    const range = `${formatValue(h.edges[i], o.xType)} to ${formatValue(h.edges[i + 1], o.xType)}`;
    f.items.push({ t: 'rect', x: f.x0 + i * bw + 0.5, y: y(h.context[i]), w: Math.max(0.5, bw - 1), h: f.y0 - y(h.context[i]), fill: f.theme.context, label: `${range}: ${h.context[i]} before brushing` });
    f.items.push({ t: 'rect', x: f.x0 + i * bw + 0.5, y: y(h.counts[i]), w: Math.max(0.5, bw - 1), h: f.y0 - y(h.counts[i]), fill: f.theme.accent, label: `${range}: ${h.counts[i]}`, key: String(i) });
  }
  xAxis(f.items, f.theme, x.map, x.ticks, x.fmt, f.y0, o.xLabel, (f.x0 + f.x1) / 2);
  const total = h.counts.reduce((a, b) => a + b, 0);
  const description = `Histogram of ${o.xLabel ?? 'values'}: ${total} values in ${n} bins from ${formatValue(lo, o.xType)} to ${formatValue(hi, o.xType)}; ${h.invalid} missing, ${h.outOfRange} out of range.`;
  return { width: f.width, height: f.height, title: o.title ?? 'Histogram', description, background: f.theme.bg, items: f.items, plot: { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, xDomain: [lo, hi], yDomain: [0, max] } };
}

export function barScene(b: Extract<PanelResult, { kind: 'bar' }>, o: SceneOptions = {}): Scene {
  const f = frame(o, 'Bars');
  const rows = b.rows;
  const values = rows.map((r) => r.value ?? 0);
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values, lo === 0 ? 1 : 0);
  // horizontal bars read best for category labels
  const labelW = Math.min(150, Math.max(40, ...rows.map((r) => formatValue(r.key, b.keyType).length * 6.2)));
  const x0 = M.l - 54 + labelW + 8;
  const x = scaleLinear().domain([lo, hi]).nice().range([x0, f.x1 - 34]);
  const band = rows.length ? (f.y0 - f.y1) / rows.length : 0;
  const sel = o.selectedKeys ?? [];
  const isSel = (k: Value) => sel.some((s) => s === k);
  for (const t of x.ticks(5)) {
    f.items.push({ t: 'line', x1: x(t), x2: x(t), y1: f.y1, y2: f.y0, stroke: f.theme.grid });
    f.items.push({ t: 'text', x: x(t), y: f.y0 + 14, text: formatNumber(t), fill: f.theme.muted, size: 10, anchor: 'middle' });
  }
  rows.forEach((r, i) => {
    const yTop = f.y1 + i * band + band * 0.12;
    const v = r.value ?? 0;
    const fill = sel.length === 0 || isSel(r.key) ? f.theme.accent : f.theme.context;
    const label = formatValue(r.key, b.keyType);
    f.items.push({ t: 'text', x: x0 - 6, y: yTop + band * 0.38 + 4, text: label.length > 24 ? `${label.slice(0, 23)}…` : label, fill: f.theme.ink, size: 11, anchor: 'end' });
    f.items.push({ t: 'rect', x: Math.min(x(0), x(v)), y: yTop, w: Math.abs(x(v) - x(0)), h: band * 0.76, fill, label: `${label}: ${r.value === null ? 'no value' : formatNumber(r.value)}`, key: String(i) });
    if (band >= 14) f.items.push({ t: 'text', x: Math.max(x(v), x(0)) + 4, y: yTop + band * 0.38 + 4, text: r.value === null ? '–' : formatNumber(r.value), fill: f.theme.muted, size: 10, anchor: 'start' });
  });
  f.items.push({ t: 'line', x1: x(0), x2: x(0), y1: f.y1, y2: f.y0, stroke: f.theme.muted });
  if (o.yLabel) f.items.push({ t: 'text', x: (x0 + f.x1) / 2, y: f.y0 + 30, text: o.yLabel, fill: f.theme.ink, size: 11, anchor: 'middle' });
  const top = rows[0];
  const description = `${rows.length} of ${b.groups} groups${top ? `; largest shown is ${formatValue(top.key, b.keyType)} at ${top.value === null ? 'no value' : formatNumber(top.value)}` : ''}.`;
  return { width: f.width, height: f.height, title: o.title ?? 'Bars', description, background: f.theme.bg, items: f.items, plot: { x0, x1: f.x1, y0: f.y0, y1: f.y1, xDomain: [lo, hi], yDomain: [0, rows.length] } };
}

export function lineScene(l: Extract<PanelResult, { kind: 'line' }>, o: SceneOptions = {}): Scene {
  const f = frame(o, 'Line');
  const [lo, hi, n] = l.edges;
  const x = xScale(l.domain.x, [f.x0, f.x1], o.xType);
  const y = scaleLinear().domain(l.domain.y).nice().range([f.y0, f.y1]);
  yAxis(f.items, f.theme, (v) => y(v), y.ticks(5), f.x0, f.x1, o.yLabel, f.y1);
  const width = (hi - lo) / n;
  const mid = (bin: number) => lo + (bin + 0.5) * width;
  const legend: Item[] = [];
  l.series.forEach((s, i) => {
    const color = f.theme.palette[i % f.theme.palette.length];
    const pts = s.points.filter((p) => p.n > 0);
    if (!pts.length) return;
    // min-max envelope keeps outliers visible after bucketing
    const upper = pts.map((p) => `${x.map(mid(p.bin)).toFixed(1)},${y(p.hi).toFixed(1)}`);
    const lower = pts.map((p) => `${x.map(mid(p.bin)).toFixed(1)},${y(p.lo).toFixed(1)}`).reverse();
    f.items.push({ t: 'path', d: `M${upper.join('L')}L${lower.join('L')}Z`, fill: color, opacity: 0.13 });
    // break the line where buckets are empty instead of drawing across gaps
    let d = '';
    let prev = -2;
    for (const p of pts) {
      d += `${p.bin === prev + 1 ? 'L' : 'M'}${x.map(mid(p.bin)).toFixed(1)},${y(p.mean).toFixed(1)}`;
      prev = p.bin;
    }
    f.items.push({ t: 'path', d, stroke: color, width: 1.8 });
    if (l.series.length > 1) {
      const lx = f.x0 + 8 + (i % 4) * 110;
      const ly = f.y1 + 4 + Math.floor(i / 4) * 14;
      const name = o.seriesLabel ? o.seriesLabel(s.key) : formatValue(s.key);
      legend.push({ t: 'rect', x: lx, y: ly, w: 10, h: 10, fill: color }, { t: 'text', x: lx + 14, y: ly + 9, text: name.length > 14 ? `${name.slice(0, 13)}…` : name, fill: f.theme.ink, size: 10 });
    }
  });
  xAxis(f.items, f.theme, x.map, x.ticks, x.fmt, f.y0, o.xLabel, (f.x0 + f.x1) / 2);
  f.items.push(...legend);
  const means = l.series.flatMap((s) => s.points.map((p) => p.mean));
  const description = `Line of ${o.yLabel ?? 'values'} over ${o.xLabel ?? 'x'} in ${n} buckets, ${l.series.length} series${l.omittedSeries ? ` (${l.omittedSeries} smaller series not shown)` : ''}; bucket means range from ${means.length ? formatNumber(Math.min(...means)) : '–'} to ${means.length ? formatNumber(Math.max(...means)) : '–'}.`;
  return { width: f.width, height: f.height, title: o.title ?? 'Line', description, background: f.theme.bg, items: f.items, plot: { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, xDomain: l.domain.x, yDomain: l.domain.y } };
}

export function densityScene(d: { domain: { x: [number, number]; y: [number, number] }; nx: number; ny: number; cells: { bx: number; by: number; n: number }[] }, o: SceneOptions = {}, title = 'Density'): Scene {
  const f = frame(o, title);
  const x = xScale(d.domain.x, [f.x0, f.x1], o.xType);
  const y = scaleLinear().domain(d.domain.y).range([f.y0, f.y1]);
  yAxis(f.items, f.theme, (v) => y(v), y.ticks(5), f.x0, f.x1, o.yLabel, f.y1);
  const max = Math.max(1, ...d.cells.map((c) => c.n));
  const cw = (f.x1 - f.x0) / d.nx;
  const ch = (f.y0 - f.y1) / d.ny;
  for (const c of d.cells) {
    // log scale so sparse cells stay visible next to dense ones
    const t = Math.log1p(c.n) / Math.log1p(max);
    f.items.push({ t: 'rect', x: f.x0 + c.bx * cw, y: f.y0 - (c.by + 1) * ch, w: cw + 0.3, h: ch + 0.3, fill: mix(f.theme.ramp[0], f.theme.ramp[1], 0.15 + 0.85 * t) });
  }
  xAxis(f.items, f.theme, x.map, x.ticks, x.fmt, f.y0, o.xLabel, (f.x0 + f.x1) / 2);
  const total = d.cells.reduce((s, c) => s + c.n, 0);
  return { width: f.width, height: f.height, title: o.title ?? title, description: `${title} of ${o.yLabel ?? 'y'} against ${o.xLabel ?? 'x'}: ${total} points in ${d.cells.length} occupied cells of a ${d.nx} by ${d.ny} grid; the busiest cell holds ${max}.`, background: f.theme.bg, items: f.items, plot: { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, xDomain: d.domain.x, yDomain: d.domain.y } };
}

export function scatterScene(s: Extract<PanelResult, { kind: 'scatter' }>, o: SceneOptions = {}): Scene {
  if (s.mode === 'binned') {
    const sc = densityScene(s, o, 'Scatter (binned)');
    sc.description = `Scatter of ${s.contextCount} points shown as a ${s.nx} by ${s.ny} density grid because there are more than the exact-mark budget. ${corrText(s.corr)}`;
    return sc;
  }
  const f = frame(o, 'Scatter');
  const x = xScale(s.domain.x, [f.x0, f.x1], o.xType);
  const y = scaleLinear().domain(s.domain.y).range([f.y0, f.y1]);
  yAxis(f.items, f.theme, (v) => y(v), y.ticks(5), f.x0, f.x1, o.yLabel, f.y1);
  const r = s.points.length > 5000 ? 1.2 : s.points.length > 1000 ? 1.8 : 2.6;
  for (const p of s.points) f.items.push({ t: 'circle', cx: x.map(p.x), cy: y(p.y), r, fill: f.theme.accent, opacity: 0.55 });
  xAxis(f.items, f.theme, x.map, x.ticks, x.fmt, f.y0, o.xLabel, (f.x0 + f.x1) / 2);
  return { width: f.width, height: f.height, title: o.title ?? 'Scatter', description: `Scatter of ${s.points.length} points, ${o.yLabel ?? 'y'} against ${o.xLabel ?? 'x'}. ${corrText(s.corr)}`, background: f.theme.bg, items: f.items, plot: { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, xDomain: s.domain.x, yDomain: s.domain.y } };
}

export function corrText(c: { n: number; r: number | null }): string {
  if (c.r === null) return `Correlation is undefined for these ${c.n} rows.`;
  const a = Math.abs(c.r);
  const word = a >= 0.7 ? 'strong' : a >= 0.4 ? 'moderate' : a >= 0.2 ? 'weak' : 'no clear';
  return `Pearson r = ${c.r.toFixed(3)} over ${c.n} rows (${word}${a >= 0.2 ? (c.r > 0 ? ' positive' : ' negative') : ''} linear relationship).`;
}

function mix(a: string, b: string, t: number): string {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return `#${pa.map((v, i) => Math.round(v + (pb[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
}

/** Map a pointer x position in a scene back to a data value (for brushing). */
export function invertX(scene: Scene, px: number): number {
  const { x0, x1, xDomain } = scene.plot;
  const t = Math.max(0, Math.min(1, (px - x0) / (x1 - x0)));
  return xDomain[0] + t * (xDomain[1] - xDomain[0]);
}

/** Axis labels and value formatting for one dashboard panel (shared by the studio, report, CLI and demo). */
export function panelSceneOptions(
  p: { kind: string; field?: string; x?: string; y?: string; series?: string; measure?: { op: string; field?: string } },
  fields: { id: string; label: string; type: ColumnType }[],
  extra: SceneOptions = {},
): SceneOptions {
  const f = (id?: string) => fields.find((x) => x.id === id);
  const xField = f(p.kind === 'histogram' ? p.field : p.kind === 'bar' ? undefined : p.x);
  return {
    xLabel: xField?.label,
    xType: xField?.type,
    yLabel: p.kind === 'bar' ? (p.measure && p.measure.op !== 'count' ? `${p.measure.op} of ${f(p.measure.field)?.label}` : 'rows') : f(p.y)?.label,
    seriesLabel: (v: Value) => formatValue(v, f(p.series)?.type),
    ...extra,
  };
}
