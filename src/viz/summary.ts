/** Plain-language summaries of panel results (C16): screen readers, reports and the CLI all use these. */
import type { FieldInfo, PanelSpec } from '../core/dashboard';
import type { PanelResult } from '../engine/dashboard-frame';
import { buildScene, formatNumber, formatValue } from './scene';

export function panelSummary(p: PanelSpec, r: PanelResult, fields: FieldInfo[]): string {
  const label = (id?: string) => fields.find((f) => f.id === id)?.label ?? id ?? '';
  const type = (id?: string) => fields.find((f) => f.id === id)?.type;
  switch (r.kind) {
    case 'error':
      return `${p.title}: ${r.message}.`;
    case 'table':
      return `${p.title}: a scrollable table of the rows in view.`;
    case 'stats': {
      const s = r.stats;
      const n = Number(s.valid ?? 0);
      if (!n) return `${label(p.field)}: no values in view.`;
      const num = (v: unknown) => (typeof v === 'number' ? formatNumber(v) : typeof v === 'bigint' ? v.toString() : String(v));
      const missing = Number(s.rows ?? 0) - Number(s.nonnull ?? 0);
      const sd = typeof s.variance === 'number' ? `, standard deviation ${formatNumber(Math.sqrt(s.variance))}` : '';
      return `${label(p.field)}: ${n} values, mean ${num(s.mean)}, median ${num(s.q50)}${sd}, range ${num(s.min)} to ${num(s.max)}${missing ? `, ${missing} missing` : ''}.`;
    }
    case 'bar': {
      if (!r.rows.length) return `${p.title}: no groups in view.`;
      const top = r.rows[0];
      const what = p.measure && p.measure.op !== 'count' ? `${p.measure.op} of ${label(p.measure.field)}` : 'rows';
      if (p.bucket) return `${p.title}: ${r.rows.length} ${p.bucket} buckets of ${label(p.by)}, ${what} from ${formatValue(r.rows[0].key, r.keyType)} to ${formatValue(r.rows[r.rows.length - 1].key, r.keyType)}.`;
      return `${p.title}: ${r.groups} groups by ${label(p.by)}; highest ${what} is ${formatValue(top.key, r.keyType)} at ${top.value === null ? 'no value' : formatNumber(top.value)}.`;
    }
    default: {
      const xField = r.kind === 'histogram' ? p.field : p.x;
      return buildScene(r, { xLabel: label(xField), xType: type(xField), yLabel: label(p.y) }).description;
    }
  }
}
