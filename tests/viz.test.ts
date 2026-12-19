/** C08/C10/C16: scenes, SVG output, summaries and the static report. */
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultDashboard, type FieldInfo, type PanelSpec } from '../src/core/dashboard';
import { emptyFilters } from '../src/core/filters';
import type { View } from '../src/core/query';
import type { LoadedDataset } from '../src/core/types';
import { runDashboardFrame, type DashboardFrame, type PanelResult } from '../src/engine/dashboard-frame';
import type { Engine } from '../src/engine/engine';
import { buildReport } from '../src/viz/report';
import { DARK, LIGHT, barScene, buildScene, corrText, formatNumber, formatValue, histogramScene, invertX, lineScene } from '../src/viz/scene';
import { escapeXml, sceneToSvg } from '../src/viz/svg';
import { panelSummary } from '../src/viz/summary';
import { engine, load } from './helpers';

let eng: Engine;
let ds: LoadedDataset;
let view: View;
let fields: FieldInfo[];
let panels: PanelSpec[];
let frame: DashboardFrame;

beforeAll(async () => {
  eng = await engine();
  ds = await load('sensors.csv');
  await eng.load(ds);
  view = { dataset: ds.revision, derived: [] };
  fields = ds.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
  panels = defaultDashboard(fields).panels;
  frame = await runDashboardFrame(eng, view, emptyFilters(), panels, fields);
});

const hist: Extract<PanelResult, { kind: 'histogram' }> = { kind: 'histogram', edges: [0, 1, 2, 3], counts: [1, 5, 2], context: [2, 6, 2], outOfRange: 1, invalid: 3 };

describe('formatting', () => {
  it('formats numbers compactly and values by type', () => {
    expect(formatNumber(1234.5678)).toBe('1,235');
    expect(formatNumber(1.23456)).toBe('1.235');
    expect(formatNumber(0.00001)).toBe('1.00e-5');
    expect(formatNumber(12_345_678)).toBe('1.23e+7');
    expect(formatValue(null)).toBe('(missing)');
    expect(formatValue(Date.UTC(2026, 0, 2, 3, 4), 'timestamp')).toBe('2026-01-02 03:04');
    expect(formatValue(Date.UTC(2026, 0, 2), 'date')).toBe('2026-01-02');
    expect(formatValue(5n)).toBe('5');
  });
  it('describes correlation in words', () => {
    expect(corrText({ n: 10, r: 0.85 })).toMatch(/strong positive/);
    expect(corrText({ n: 10, r: -0.5 })).toMatch(/moderate negative/);
    expect(corrText({ n: 10, r: 0.05 })).toMatch(/no clear linear/);
    expect(corrText({ n: 1, r: null })).toMatch(/undefined/);
  });
});

describe('scenes', () => {
  it('draws one context and one selection bar per histogram bin', () => {
    const s = histogramScene(hist, { xLabel: 'v' });
    const rects = s.items.filter((i) => i.t === 'rect');
    expect(rects).toHaveLength(6);
    expect(s.description).toContain('8 values in 3 bins');
    expect(s.description).toContain('3 missing, 1 out of range');
  });
  it('maps pointer positions back to data for brushing', () => {
    const s = histogramScene(hist);
    expect(invertX(s, s.plot.x0)).toBe(0);
    expect(invertX(s, s.plot.x1)).toBe(3);
    expect(invertX(s, -100)).toBe(0);
    expect(invertX(s, (s.plot.x0 + s.plot.x1) / 2)).toBeCloseTo(1.5);
  });
  it('dims unselected bars and handles negative values', () => {
    const s = barScene({ kind: 'bar', keyType: 'text', groups: 3, rows: [{ key: 'a', value: 5, exact: 5 }, { key: 'b', value: -2, exact: -2 }, { key: null, value: null, exact: null }] }, { selectedKeys: ['a'] });
    const bars = s.items.filter((i) => i.t === 'rect' && i.key !== undefined) as Extract<(typeof s.items)[number], { t: 'rect' }>[];
    expect(bars.map((b) => b.fill)).toEqual([LIGHT.accent, LIGHT.context, LIGHT.context]);
    expect(bars[1].label).toBe('b: -2');
    expect(bars[2].label).toBe('(missing): no value');
  });
  it('breaks lines at empty buckets and draws an envelope per series', () => {
    const s = lineScene({
      kind: 'line',
      domain: { x: [0, 10], y: [0, 5] },
      edges: [0, 10, 5],
      omittedSeries: 2,
      series: [
        { key: 'a', points: [{ bin: 0, n: 1, mean: 1, lo: 0, hi: 2 }, { bin: 1, n: 1, mean: 2, lo: 1, hi: 3 }, { bin: 3, n: 1, mean: 3, lo: 3, hi: 3 }] },
        { key: 'b', points: [{ bin: 2, n: 2, mean: 4, lo: 3, hi: 5 }] },
      ],
    });
    const paths = s.items.filter((i) => i.t === 'path') as Extract<(typeof s.items)[number], { t: 'path' }>[];
    expect(paths).toHaveLength(4);
    expect(paths[1].d.match(/M/g)).toHaveLength(2); // gap between bin 1 and bin 3
    expect(s.description).toContain('2 smaller series not shown');
  });
  it('uses the dark theme colours when asked', () => {
    const s = histogramScene(hist, { theme: DARK });
    expect(s.background).toBe(DARK.bg);
  });
  it('builds a scene for every default panel of a real frame', () => {
    for (const p of panels) {
      const s = buildScene(frame.results[p.id], { title: p.title });
      expect(s.items.length, p.kind).toBeGreaterThan(0);
      expect(s.description.length).toBeGreaterThan(5);
    }
  });
});

describe('svg', () => {
  it('escapes every text and label', () => {
    expect(escapeXml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    const s = barScene({ kind: 'bar', keyType: 'text', groups: 1, rows: [{ key: '<script>alert(1)</script>', value: 1, exact: 1 }] }, { title: '"><img src=x onerror=alert(1)>' });
    const svg = sceneToSvg(s);
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('<img');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toMatch(/^<svg xmlns/);
    expect(svg).toContain('role="img"');
    expect(svg).toContain('<desc id=');
  });
  it('drops colours that are not plain hex values', () => {
    const svg = sceneToSvg({ width: 10, height: 10, title: 't', description: 'd', background: 'url(javascript:x)', items: [{ t: 'rect', x: 0, y: 0, w: 1, h: 1, fill: 'red;stroke:url(x)' }], plot: { x0: 0, x1: 1, y0: 1, y1: 0, xDomain: [0, 1], yDomain: [0, 1] } });
    expect(svg).not.toContain('javascript');
    expect(svg).not.toContain('url(');
  });
  it('refuses path data that is not path data', () => {
    expect(() => sceneToSvg({ width: 1, height: 1, title: '', description: '', background: '#fff', items: [{ t: 'path', d: 'M0 0" onload="x' }], plot: { x0: 0, x1: 1, y0: 1, y1: 0, xDomain: [0, 1], yDomain: [0, 1] } })).toThrow(/unsafe/);
  });
  it('is deterministic', () => {
    expect(sceneToSvg(histogramScene(hist))).toBe(sceneToSvg(histogramScene(hist)));
  });
});

describe('summaries and report', () => {
  it('writes a sentence for every panel', () => {
    for (const p of panels) {
      const s = panelSummary(p, frame.results[p.id], fields);
      expect(s, p.kind).toMatch(/\.$/);
    }
    const stats = panels.find((p) => p.kind === 'stats')!;
    expect(panelSummary(stats, frame.results[stats.id], fields)).toMatch(/^temperature: \d+ values, mean/);
  });
  it('builds a self-contained, script-free report', () => {
    const html = buildReport({
      title: 'Sensors <week 1>',
      dataset: ds.revision,
      derived: [],
      filterFormula: 'temperature > 0',
      selections: ['station is north'],
      frame,
      panels,
      fields,
      sampleRows: ds.rows.slice(0, 5),
      generatedAt: '2026-01-01T00:00:00Z',
    });
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    expect(html).toContain('Sensors &lt;week 1&gt;');
    expect((html.match(/<svg /g) ?? []).length).toBe(panels.filter((p) => !['table', 'stats'].includes(p.kind)).length);
    expect(html).toContain(ds.revision.sourceSha256);
  });
});
