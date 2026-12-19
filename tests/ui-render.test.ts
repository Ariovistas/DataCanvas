/** The studio's React components render from a real dashboard frame without a browser. */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultDashboard, type FieldInfo } from '../src/core/dashboard';
import { proposeImport } from '../src/core/dataset';
import { emptyFilters, predicateFor } from '../src/core/filters';
import type { LoadedDataset } from '../src/core/types';
import { runDashboardFrame, type DashboardFrame } from '../src/engine/dashboard-frame';
import type { Engine } from '../src/engine/engine';
import { Dashboard } from '../src/ui/Dashboard';
import { ImportPanel } from '../src/ui/ImportPanel';
import { SceneView } from '../src/ui/SceneView';
import { DataTab, DiagnosticsTab, FormulasTab, WorkspaceTab } from '../src/ui/Sidebar';
import { buildScene, LIGHT } from '../src/viz/scene';
import { engine, fixture, load } from './helpers';

const text = (x: string) => x.replace(/<!-- -->/g, '');
let eng: Engine;
let ds: LoadedDataset;
let fields: FieldInfo[];
let frame: DashboardFrame;

beforeAll(async () => {
  eng = await engine();
  ds = await load('sensors.csv');
  await eng.load(ds);
  fields = ds.revision.columns.map((c) => ({ id: c.id, label: c.label, type: c.type }));
  frame = await runDashboardFrame(eng, { dataset: ds.revision, derived: [] }, emptyFilters(), defaultDashboard(fields).panels, fields);
});

describe('studio components', () => {
  it('renders the whole default dashboard with accessible summaries', () => {
    const panels = defaultDashboard(fields).panels;
    const html = text(
      renderToString(
        createElement(Dashboard, { panels, frame, fields, filters: emptyFilters(), theme: LIGHT, engine: eng, view: { dataset: ds.revision, derived: [] }, filter: predicateFor(emptyFilters()), dispatch: () => {}, select: () => {}, onRow: () => {} }),
      ),
    );
    for (const p of panels) expect(html).toContain(p.title);
    expect(html).toContain('+ Add panel');
    expect(html).toMatch(/Histogram of temperature: 1928 values/);
    expect(html).toContain('role="img"');
  });

  it('renders the import review with delimiter and bad-row options', async () => {
    const proposal = await proposeImport(fixture('slice-10.csv'), 'slice-10.csv');
    const html = text(renderToString(createElement(ImportPanel, { proposal, onAccept: () => {}, onCancel: () => {}, onOptions: () => {} })));
    expect(html).toContain('Check the schema for slice-10.csv');
    expect(html).toContain('°C');
    expect(html).toContain('Delimiter');
  });

  it('renders a scene as SVG with title and description', () => {
    const r = frame.results[defaultDashboard(fields).panels.find((p) => p.kind === 'histogram')!.id];
    const html = renderToString(createElement(SceneView, { scene: buildScene(r, { title: 'Temps', theme: LIGHT }) }));
    expect(html).toContain('<svg');
    expect(html).toContain('<title');
  });

  it('renders the sidebar tabs', () => {
    expect(text(renderToString(createElement(DataTab, { ds, base: ds })))).toContain('temperature');
    const f = text(renderToString(createElement(FormulasTab, { derived: [], filterText: '', setFilterText: () => {}, applyFilter: () => {}, addDerived: () => true, removeDerived: () => {} })));
    expect(f.toLowerCase()).toContain('filter');
    const w = text(renderToString(createElement(WorkspaceTab, { title: 'T', setTitle: () => {}, ws: null, saved: [], save: () => {}, open: () => {}, openArchive: () => {}, exportCsv: () => {}, exportReport: () => {}, exportArchive: () => {}, verify: () => {}, verifyText: null })));
    expect(w).toContain('Archive (.zip)');
    expect(text(renderToString(createElement(DiagnosticsTab, { engine: eng, frame, onRestart: () => {} })))).toMatch(/quer/i);
  });
});

describe('demo scripts', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const run = (script: string) => execFileSync(process.execPath, ['--import', 'tsx', script], { cwd: root, encoding: 'utf8' });

  it('runs the ten-stage demo end to end', () => {
    const out = run('scripts/demo.ts');
    expect(out).toContain('[10/10]');
    expect(out).toContain('engine and reference agree on 3 groups: true');
    expect(out).toContain('dropped as stale');
    expect(out).toContain('rebuilt revision matches=true');
    expect(out).toContain('a tampered copy was refused');
    expect(out).toContain('count before=768 after restart=768');
    expect(out).toContain('Demo complete.');
  }, 180_000);

  it('runs the original first-slice walk-through', () => {
    const out = run('scripts/first-slice.ts');
    expect(out).toContain('match=true');
    expect(out).toContain('reopened digest matches=true');
    expect(out).toContain('First slice complete.');
  }, 120_000);
});
