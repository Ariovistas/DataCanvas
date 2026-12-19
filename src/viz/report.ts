/**
 * Self-contained HTML report (C15): a static snapshot of a dashboard frame. No scripts, no
 * external requests (the CSP forbids both), every string escaped. Opens offline in any browser.
 */
import type { PanelSpec, FieldInfo } from '../core/dashboard';
import type { DerivedColumn } from '../core/expr';
import { APP_VERSION, ENGINE_LOCK, SEMANTIC_VERSION, type DatasetRevision, type Value } from '../core/types';
import type { DashboardFrame } from '../engine/dashboard-frame';
import { buildScene, formatNumber, formatValue, LIGHT, panelSceneOptions } from './scene';
import { escapeXml, sceneToSvg } from './svg';
import { panelSummary } from './summary';

export interface ReportInput {
  title: string;
  notes?: string;
  dataset: DatasetRevision;
  derived: DerivedColumn[];
  filterFormula: string;
  selections: string[];
  frame: DashboardFrame;
  panels: PanelSpec[];
  fields: FieldInfo[];
  sampleRows: Record<string, Value>[];
  generatedAt?: string;
}

const esc = escapeXml;

export function buildReport(r: ReportInput): string {
  const panels = r.panels
    .filter((p) => p.kind !== 'table')
    .map((p) => {
      const res = r.frame.results[p.id];
      if (!res) return '';
      const summary = panelSummary(p, res, r.fields);
      if (res.kind === 'stats') {
        const rows = Object.entries(res.stats)
          .map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(typeof v === 'number' ? formatNumber(v) : formatValue(v))}</td></tr>`)
          .join('');
        return `<section class="card"><h2>${esc(p.title)}</h2><table class="kv">${rows}</table><p class="sum">${esc(summary)}</p></section>`;
      }
      const scene = buildScene(res, panelSceneOptions(p, r.fields, { width: 640, height: 320, theme: LIGHT, title: p.title }));
      return `<section class="card"><h2>${esc(p.title)}</h2>${sceneToSvg(scene)}<p class="sum">${esc(summary)}</p></section>`;
    })
    .join('\n');
  const cols = r.dataset.columns.slice(0, 12);
  const extra = r.derived.slice(0, 4);
  const head = ['#', ...cols.map((c) => c.label + (c.unit ? ` [${c.unit}]` : '')), ...extra.map((d) => d.name)].map((h) => `<th scope="col">${esc(h)}</th>`).join('');
  const body = r.sampleRows
    .map((row) => `<tr><td>${esc(String(row.__row_id))}</td>${cols.map((c) => `<td>${esc(formatValue(row[c.id] ?? null, c.type))}</td>`).join('')}${extra.map((d) => `<td>${esc(formatValue(row[d.id] ?? null, d.type))}</td>`).join('')}</tr>`)
    .join('');
  const formulas = r.derived.length ? `<ul>${r.derived.map((d) => `<li><code>${esc(d.name)} = ${esc(d.source)}</code> <span class="muted">(${esc(d.type)})</span></li>`).join('')}</ul>` : '<p class="muted">None.</p>';
  const filters = [r.filterFormula ? `Formula filter: <code>${esc(r.filterFormula)}</code>` : '', ...r.selections.map((s) => `Selection: ${esc(s)}`)].filter(Boolean);
  const generated = r.generatedAt ?? new Date().toISOString();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(r.title)} · DataCanvas report</title>
<style>
:root { color-scheme: light; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #1d2433; background: #f6f7fb; }
body { max-width: 1360px; margin: 0 auto; padding: 28px 20px 60px; }
header { display: flex; justify-content: space-between; gap: 20px; flex-wrap: wrap; align-items: end; }
h1 { margin: 0; font-size: 24px; }
h2 { font-size: 14px; margin: 0 0 8px; }
.muted { color: #6b7487; }
.kpis { display: flex; gap: 12px; flex-wrap: wrap; margin: 18px 0; }
.kpi { background: #fff; border: 1px solid #e3e6ee; border-radius: 12px; padding: 10px 16px; min-width: 120px; }
.kpi b { display: block; font-size: 20px; font-variant-numeric: tabular-nums; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(560px, 1fr)); gap: 16px; }
.card { background: #fff; border: 1px solid #e3e6ee; border-radius: 12px; padding: 14px; overflow: hidden; }
.card svg { width: 100%; height: auto; }
.sum { font-size: 13px; color: #47506a; margin: 8px 0 0; }
table { border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
td, th { border-bottom: 1px solid #e3e6ee; padding: 4px 8px; text-align: left; }
table.kv th { color: #6b7487; font-weight: 500; }
.scroll { overflow-x: auto; }
code { background: #eef1f7; padding: 1px 4px; border-radius: 4px; }
footer { margin-top: 28px; font-size: 12px; color: #6b7487; }
</style>
</head>
<body>
<header>
  <div><p class="muted">DataCanvas report</p><h1>${esc(r.title)}</h1>${r.notes ? `<p>${esc(r.notes)}</p>` : ''}</div>
  <p class="muted">${esc(r.dataset.sourceName)} · generated ${esc(generated)}</p>
</header>
<div class="kpis">
  <div class="kpi"><span class="muted">Rows in view</span><b>${r.frame.filtered.toLocaleString('en-US')}</b></div>
  <div class="kpi"><span class="muted">Rows in dataset</span><b>${r.frame.total.toLocaleString('en-US')}</b></div>
  <div class="kpi"><span class="muted">Columns</span><b>${r.dataset.columns.length + r.derived.length}</b></div>
  <div class="kpi"><span class="muted">Panels</span><b>${r.panels.length}</b></div>
</div>
<section class="card" style="margin-bottom:16px"><h2>Filters</h2>${filters.length ? `<ul>${filters.map((f) => `<li>${f}</li>`).join('')}</ul>` : '<p class="muted">No filters: every row is included.</p>'}<h2>Formula columns</h2>${formulas}</section>
<div class="grid">
${panels}
</div>
<section class="card" style="margin-top:16px"><h2>First ${r.sampleRows.length} rows in view</h2><div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></section>
<footer>
  Source SHA-256 <code>${esc(r.dataset.sourceSha256)}</code> · revision <code>${esc(r.dataset.revisionId)}</code> · epoch ${r.frame.epoch} ·
  DataCanvas ${esc(APP_VERSION)} · ${esc(SEMANTIC_VERSION)} · ${esc(ENGINE_LOCK)}.
  Every chart in this file is static SVG; the numbers were computed by the query engine and checked against nothing else at render time.
</footer>
</body>
</html>
`;
}
