import { parseCsv } from './csv';
import { canonicalJson, sha256Hex } from './hash';
import { parseCell, compareValues, isNumericType } from './values';
import {
  DataCanvasError,
  DEFAULT_IMPORT_OPTIONS,
  type Column,
  type ColumnType,
  type DatasetRevision,
  type ImportOptions,
  type LoadedDataset,
  type QuarantinedRow,
  type Row,
  type Value,
} from './types';

export const MAX_INPUT_BYTES = 128 * 1024 * 1024;
export const MAX_ROWS = 2_000_000;
export const MAX_COLUMNS = 512;
const INFERENCE_ORDER: ColumnType[] = ['boolean', 'int64', 'float64', 'date', 'timestamp', 'text'];

export interface ColumnProposal {
  id: string;
  label: string;
  unit?: string;
  proposedType: ColumnType;
  nullCount: number;
  sample: string[];
}

export interface ImportProposal {
  sourceName: string;
  sourceSha256: string;
  sourceBytes: number;
  rowCount: number;
  options: ImportOptions;
  columns: ColumnProposal[];
  /** Rows with the wrong width that would be quarantined (only with badRows: 'quarantine'). */
  widthProblems: number;
}

/** Split "temperature [°C]" into label and unit. */
export function splitUnit(header: string): { label: string; unit?: string } {
  const m = /^(.*?)\s*\[([^\]]+)\]\s*$/.exec(header.trim());
  return m ? { label: m[1], unit: m[2] } : { label: header.trim() };
}

function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new DataCanvasError('csv.encoding', 'The file is not valid UTF-8');
  }
}

function checkHeader(header: string[]) {
  const seen = new Set<string>();
  header.forEach((h, i) => {
    const { label } = splitUnit(h);
    if (!label) throw new DataCanvasError('csv.header', `Column ${i + 1} has an empty name`);
    if (seen.has(label)) throw new DataCanvasError('csv.header', `Duplicate column name "${label}"`);
    seen.add(label);
  });
}

function isNullCell(text: string, quoted: boolean, opts: ImportOptions): boolean {
  return opts.emptyIsNull && text === '' && !quoted;
}

/** Step 1 of import: read the file, hash it and propose a schema. Nothing is published yet. */
export async function proposeImport(
  bytes: Uint8Array,
  sourceName: string,
  options: ImportOptions = DEFAULT_IMPORT_OPTIONS,
): Promise<ImportProposal> {
  if (bytes.byteLength > MAX_INPUT_BYTES) {
    throw new DataCanvasError('import.size', `File is ${bytes.byteLength} bytes; the limit is ${MAX_INPUT_BYTES}`);
  }
  const table = parseCsv(decode(bytes), options.delimiter, { quarantine: options.badRows === 'quarantine' });
  checkHeader(table.header);
  if (table.header.length > MAX_COLUMNS) throw new DataCanvasError('import.columns', `The file has ${table.header.length} columns; the limit is ${MAX_COLUMNS}`);
  if (table.records.length > MAX_ROWS) throw new DataCanvasError('import.rows', `The file has ${table.records.length} rows; the limit is ${MAX_ROWS}`);
  const columns: ColumnProposal[] = table.header.map((h, ci) => {
    const { label, unit } = splitUnit(h);
    let nullCount = 0;
    const candidates = new Set(INFERENCE_ORDER);
    const sample: string[] = [];
    table.records.forEach((rec, ri) => {
      const text = rec[ci];
      if (isNullCell(text, table.quoted[ri][ci], options)) {
        nullCount++;
        return;
      }
      if (sample.length < 5) sample.push(text);
      for (const t of candidates) if (t !== 'text' && parseCell(text, t) === undefined) candidates.delete(t);
    });
    const nonNull = table.records.length - nullCount;
    const proposedType = nonNull === 0 ? 'text' : INFERENCE_ORDER.find((t) => candidates.has(t))!;
    return { id: `c${ci}`, label, unit, proposedType, nullCount, sample };
  });
  return {
    sourceName,
    sourceSha256: await sha256Hex(bytes),
    sourceBytes: bytes.byteLength,
    rowCount: table.records.length,
    options,
    columns,
    widthProblems: table.badRows.length,
  };
}

/**
 * Step 2 of import: the user accepted (and possibly overrode) the types.
 * Every cell must parse under the accepted type or the whole import is rejected (no partial publish).
 */
export async function commitImport(
  bytes: Uint8Array,
  proposal: ImportProposal,
  typeOverrides: Record<string, ColumnType> = {},
): Promise<LoadedDataset> {
  const digest = await sha256Hex(bytes);
  if (digest !== proposal.sourceSha256) {
    throw new DataCanvasError('import.digest', 'The file changed after the schema was proposed');
  }
  const opts = proposal.options;
  const quarantineMode = opts.badRows === 'quarantine';
  const table = parseCsv(decode(bytes), opts.delimiter, { quarantine: quarantineMode });
  const types = proposal.columns.map((c) => typeOverrides[c.id] ?? c.proposedType);
  const problems: string[] = [];
  let badCells = 0;
  const nullable = types.map(() => false);
  const quarantined: QuarantinedRow[] = table.badRows.map((b) => ({ row: b.row, reason: b.reason, cells: b.cells }));
  const rows: Row[] = [];
  table.records.forEach((rec, ri) => {
    const ordinal = table.ordinals[ri];
    const row: Row = { __row_id: ordinal - 1 };
    let reason: string | null = null;
    rec.forEach((text, ci) => {
      const col = proposal.columns[ci];
      let v: Value | undefined;
      if (isNullCell(text, table.quoted[ri][ci], opts)) v = null;
      else if (text === '' && types[ci] !== 'text') v = null;
      else v = parseCell(text, types[ci]);
      if (v === undefined) {
        badCells++;
        const msg = `column "${col.label}": "${text.length > 40 ? text.slice(0, 40) + '…' : text}" is not a valid ${types[ci]}`;
        if (problems.length < 10) problems.push(`Row ${ordinal}, ${msg}`);
        reason ??= msg;
        v = null;
      }
      row[col.id] = v;
    });
    if (reason) {
      if (quarantineMode) quarantined.push({ row: ordinal, reason, cells: rec });
      return;
    }
    rec.forEach((_, ci) => {
      if (row[proposal.columns[ci].id] === null) nullable[ci] = true;
    });
    rows.push(row);
  });
  if (badCells && !quarantineMode) {
    throw new DataCanvasError('import.parse', 'Some cells do not match the accepted types; nothing was imported', problems);
  }
  quarantined.sort((a, b) => a.row - b.row);
  const columns: Column[] = proposal.columns.map((c, ci) => ({
    id: c.id,
    label: c.label,
    type: types[ci],
    nullable: nullable[ci],
    ...(c.unit ? { unit: c.unit } : {}),
  }));
  const schemaHash = await sha256Hex(canonicalJson({ columns, options: opts }));
  const revision: DatasetRevision = {
    datasetId: `ds_${digest.slice(0, 12)}`,
    revisionId: `rev_${(await sha256Hex(digest + schemaHash)).slice(0, 12)}`,
    format: 'csv',
    encoding: 'utf-8',
    sourceName: proposal.sourceName,
    sourceSha256: digest,
    sourceBytes: bytes.byteLength,
    rowCount: rows.length,
    importOptions: opts,
    schemaHash,
    columns,
    ...(quarantineMode ? { quarantine: { rows: quarantined.length, sha256: await sha256Hex(canonicalJson(quarantined)) } } : {}),
  };
  return quarantineMode ? { revision, rows, quarantined } : { revision, rows };
}

/** Convenience: propose and accept the proposed schema in one go (used by the demo and tests). */
export async function importCsv(bytes: Uint8Array, sourceName: string, options?: ImportOptions, overrides?: Record<string, ColumnType>) {
  const proposal = await proposeImport(bytes, sourceName, options);
  return commitImport(bytes, proposal, overrides);
}

export interface ColumnProfile {
  columnId: string;
  count: number;
  nulls: number;
  distinct: number;
  min: Value;
  max: Value;
}

/** Simple per-column profile over the imported rows. */
export function profileColumns(ds: LoadedDataset): ColumnProfile[] {
  return ds.revision.columns.map((c) => {
    let nulls = 0;
    let min: Value = null;
    let max: Value = null;
    const distinct = new Set<string>();
    for (const r of ds.rows) {
      const v = r[c.id];
      if (v === null) {
        nulls++;
        continue;
      }
      if (distinct.size <= 10_000) distinct.add(String(v));
      if (c.type === 'text' || c.type === 'boolean' || isNumericType(c.type) || c.type === 'date' || c.type === 'timestamp') {
        if (min === null || compareValues(v, min) < 0) min = v;
        if (max === null || compareValues(v, max) > 0) max = v;
      }
    }
    return { columnId: c.id, count: ds.rows.length, nulls, distinct: distinct.size, min, max };
  });
}
