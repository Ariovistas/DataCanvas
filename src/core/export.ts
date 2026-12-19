import { csvEscape } from './csv';
import { canonicalJson, sha256Hex } from './hash';
import type { Expr } from './expr';
import { describeFilter } from './workspace';
import { ENGINE_LOCK, SEMANTIC_VERSION, type ColumnType, type Value } from './types';
import { valueToText } from './values';

export interface ExportColumn {
  id: string;
  label: string;
  type: ColumnType;
}

/** Exact CSV: int64 as full integers, float64 in shortest round-trip form, timestamps as ISO UTC. */
export function toCsv(columns: ExportColumn[], rows: Record<string, Value>[]): string {
  const lines = [['row_id', ...columns.map((c) => c.label)].map((s) => csvEscape(s)).join(',')];
  for (const r of rows) {
    lines.push([String(r.__row_id), ...columns.map((c) => csvEscape(valueToText(r[c.id] ?? null, c.type)))].join(','));
  }
  return lines.join('\n') + '\n';
}

export interface ExportManifest {
  kind: 'datacanvas-export';
  exportedAt: string;
  engine: string;
  semantics: string;
  dataset: { sourceName: string; sourceSha256: string; revisionId: string };
  workspaceRevision: string | null;
  epoch: number;
  filterFormula: string;
  filter: unknown;
  queryFingerprint: string;
  columns: ExportColumn[];
  rowCount: number;
  csvSha256: string;
}

export async function buildExport(args: {
  columns: ExportColumn[];
  rows: Record<string, Value>[];
  dataset: { sourceName: string; sourceSha256: string; revisionId: string };
  workspaceRevision: string | null;
  epoch: number;
  filterFormula: string;
  filter: Expr | null;
  queryFingerprint: string;
}): Promise<{ csv: string; manifest: ExportManifest; manifestJson: string }> {
  const csv = toCsv(args.columns, args.rows);
  const manifest: ExportManifest = {
    kind: 'datacanvas-export',
    exportedAt: new Date().toISOString(),
    engine: ENGINE_LOCK,
    semantics: SEMANTIC_VERSION,
    dataset: args.dataset,
    workspaceRevision: args.workspaceRevision,
    epoch: args.epoch,
    filterFormula: args.filterFormula,
    filter: JSON.parse(canonicalJson(describeFilter(args.filter))),
    queryFingerprint: args.queryFingerprint,
    columns: args.columns,
    rowCount: args.rows.length,
    csvSha256: await sha256Hex(csv),
  };
  return { csv, manifest, manifestJson: JSON.stringify(manifest, null, 2) + '\n' };
}
