/**
 * Relational transforms (C05). One bounded equijoin: a many-to-one LEFT lookup join.
 * The lookup side must have a unique, non-null key, so the result has exactly one row per base
 * row and keeps the base row identity. Many-to-many joins are refused (cardinality guard).
 */
import { canonicalJson, sha256Hex } from './hash';
import { DataCanvasError, type Column, type ColumnType, type DatasetRevision, type LoadedDataset, type Row, type Value } from './types';

export const MAX_LOOKUP_ROWS = 100_000;
export const MAX_JOIN_COLUMNS = 16;
const JOINABLE: ColumnType[] = ['text', 'int64', 'date', 'boolean'];

export interface LookupJoinSpec {
  baseKey: string;
  lookupKey: string;
  /** Lookup column ids to bring across (not the key). */
  columns: string[];
}

export interface JoinReport {
  baseRows: number;
  matchedRows: number;
  unmatchedRows: number;
  unmatchedKeys: string[];
  lookupRows: number;
  unusedLookupRows: number;
  /** Map from lookup column id to its new id in the joined dataset. */
  columnMap: Record<string, string>;
}

function keyText(v: Value): string {
  return `${typeof v}:${String(v)}`;
}

export function checkJoin(base: DatasetRevision, lookup: DatasetRevision, spec: LookupJoinSpec): { bk: Column; lk: Column; cols: Column[] } {
  const bk = base.columns.find((c) => c.id === spec.baseKey);
  const lk = lookup.columns.find((c) => c.id === spec.lookupKey);
  if (!bk || !lk) throw new DataCanvasError('join.key', 'Pick a key column on both sides');
  if (!JOINABLE.includes(bk.type)) throw new DataCanvasError('join.key', `Join keys must be text, integer, date or boolean (not ${bk.type})`);
  if (bk.type !== lk.type) throw new DataCanvasError('join.type', `Key types differ: ${bk.label} is ${bk.type}, ${lk.label} is ${lk.type}`);
  if (spec.columns.length < 1 || spec.columns.length > MAX_JOIN_COLUMNS) throw new DataCanvasError('join.columns', `Bring across 1 to ${MAX_JOIN_COLUMNS} columns`);
  const cols = spec.columns.map((id) => {
    const c = lookup.columns.find((x) => x.id === id);
    if (!c) throw new DataCanvasError('join.columns', `Unknown lookup column ${id}`);
    if (c.id === lk.id) throw new DataCanvasError('join.columns', 'The key is already in the base table');
    return c;
  });
  if (lookup.rowCount > MAX_LOOKUP_ROWS) throw new DataCanvasError('join.size', `Lookup tables are limited to ${MAX_LOOKUP_ROWS.toLocaleString('en-US')} rows`);
  return { bk, lk, cols };
}

/** Run the join in plain TypeScript. The result is a new immutable dataset revision with lineage. */
export async function lookupJoin(base: LoadedDataset, lookup: LoadedDataset, spec: LookupJoinSpec): Promise<{ dataset: LoadedDataset; report: JoinReport }> {
  const { bk, lk, cols } = checkJoin(base.revision, lookup.revision, spec);
  const index = new Map<string, Row>();
  const dups: string[] = [];
  let nullKeys = 0;
  for (const r of lookup.rows) {
    const k = r[lk.id];
    if (k === null) {
      nullKeys++;
      continue;
    }
    const kt = keyText(k);
    if (index.has(kt)) {
      if (dups.length < 5 && !dups.includes(String(k))) dups.push(String(k));
      continue;
    }
    index.set(kt, r);
  }
  if (dups.length) {
    throw new DataCanvasError('join.cardinality', `"${lk.label}" is not unique in ${lookup.revision.sourceName}, so the join could multiply rows. Refused.`, dups.map((d) => `duplicate key: ${d}`));
  }
  if (nullKeys) throw new DataCanvasError('join.cardinality', `${nullKeys} lookup row(s) have an empty "${lk.label}"`);

  const used = new Set(base.revision.columns.map((c) => c.label));
  const nextId = base.revision.columns.reduce((m, c) => Math.max(m, Number(c.id.slice(1)) + 1), 0);
  const columnMap: Record<string, string> = {};
  const stem = lookup.revision.sourceName.replace(/\.[^.]+$/, '');
  const newCols: Column[] = cols.map((c, i) => {
    let label = c.label;
    if (used.has(label)) label = `${c.label} (${stem})`;
    for (let n = 2; used.has(label); n++) label = `${c.label} (${stem} ${n})`;
    used.add(label);
    const id = `c${nextId + i}`;
    columnMap[c.id] = id;
    return { id, label, type: c.type, nullable: true, ...(c.unit ? { unit: c.unit } : {}) };
  });

  let matched = 0;
  const unmatchedKeys = new Set<string>();
  const hit = new Set<string>();
  const rows: Row[] = base.rows.map((r) => {
    const k = r[bk.id];
    const m = k === null ? undefined : index.get(keyText(k));
    const out: Row = { ...r };
    if (m) {
      matched++;
      hit.add(keyText(k));
    } else if (k !== null && unmatchedKeys.size < 10) unmatchedKeys.add(String(k));
    cols.forEach((c, i) => {
      out[newCols[i].id] = m ? m[c.id] : null;
    });
    return out;
  });
  // A joined column is nullable only if a NULL actually occurs.
  newCols.forEach((c) => {
    c.nullable = rows.some((r) => r[c.id] === null);
  });

  const columns = [...base.revision.columns, ...newCols];
  const lineage = {
    kind: 'lookup-join' as const,
    base: { revisionId: base.revision.revisionId, sourceSha256: base.revision.sourceSha256, sourceName: base.revision.sourceName },
    lookup: { revisionId: lookup.revision.revisionId, sourceSha256: lookup.revision.sourceSha256, sourceName: lookup.revision.sourceName },
    baseKey: spec.baseKey,
    lookupKey: spec.lookupKey,
    columns: spec.columns,
  };
  const lineageHash = await sha256Hex(canonicalJson(lineage));
  const schemaHash = await sha256Hex(canonicalJson({ columns, options: base.revision.importOptions, lineageHash }));
  const revision: DatasetRevision = {
    ...base.revision,
    datasetId: `${base.revision.datasetId}_j${lineageHash.slice(0, 6)}`,
    revisionId: `rev_${(await sha256Hex(lineageHash + schemaHash)).slice(0, 12)}`,
    schemaHash,
    columns,
    lineage: { ...lineage, lineageHash },
  };
  return {
    dataset: { revision, rows, ...(base.quarantined ? { quarantined: base.quarantined } : {}) },
    report: {
      baseRows: base.rows.length,
      matchedRows: matched,
      unmatchedRows: base.rows.length - matched,
      unmatchedKeys: [...unmatchedKeys],
      lookupRows: lookup.rows.length,
      unusedLookupRows: lookup.rows.length - hit.size,
      columnMap,
    },
  };
}
