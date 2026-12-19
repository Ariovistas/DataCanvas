/** Core data contracts. Nothing in src/core imports React or the engine. */

export type ColumnType = 'boolean' | 'int64' | 'float64' | 'date' | 'timestamp' | 'text';

/**
 * A typed cell value.
 * - int64 is a bigint (never silently coerced to Number)
 * - float64 is a number
 * - date is a 'YYYY-MM-DD' string
 * - timestamp is UTC epoch milliseconds (number)
 */
export type Value = null | boolean | bigint | number | string;

export interface Column {
  /** Stable internal id, also the generated SQL name. Never derived from the user label. */
  id: string;
  /** Original header text (without the unit suffix). */
  label: string;
  type: ColumnType;
  nullable: boolean;
  /** Unit label parsed from "name [unit]". Metadata only, never converted. */
  unit?: string;
}

export interface ImportOptions {
  delimiter: string;
  header: true;
  /** When true, an empty cell is NULL. When false, an empty cell is an empty string (text only). */
  emptyIsNull: boolean;
  /**
   * 'reject' (default, also when omitted): any bad row stops the import, nothing is published.
   * 'quarantine': bad rows are set aside with a reason, the rest is published, and the revision
   * records how many rows were quarantined and a digest of the quarantine report.
   */
  badRows?: 'reject' | 'quarantine';
}

export interface QuarantinedRow {
  /** 1-based data row number in the source (header excluded). */
  row: number;
  reason: string;
  cells: string[];
}

/** Provenance for a dataset produced by a transform instead of a file import. */
export interface Lineage {
  kind: 'lookup-join';
  base: { revisionId: string; sourceSha256: string; sourceName: string };
  lookup: { revisionId: string; sourceSha256: string; sourceName: string };
  baseKey: string;
  lookupKey: string;
  columns: string[];
  lineageHash: string;
}

export const DEFAULT_IMPORT_OPTIONS: ImportOptions = { delimiter: ',', header: true, emptyIsNull: true };

export interface DatasetRevision {
  datasetId: string;
  revisionId: string;
  format: 'csv';
  encoding: 'utf-8';
  sourceName: string;
  sourceSha256: string;
  sourceBytes: number;
  rowCount: number;
  importOptions: ImportOptions;
  schemaHash: string;
  columns: Column[];
  quarantine?: { rows: number; sha256: string };
  lineage?: Lineage;
}

/** A row keyed by column id, plus the stable ordinal captured at import. */
export interface Row {
  __row_id: number;
  [columnId: string]: Value;
}

export interface LoadedDataset {
  revision: DatasetRevision;
  rows: Row[];
  /** Rows set aside at import (only with badRows: 'quarantine'). */
  quarantined?: QuarantinedRow[];
}

export const ENGINE_LOCK = 'duckdb-wasm@1.32.0';
export const SEMANTIC_VERSION = 'datacanvas-semantics/1.0';
export const APP_VERSION = '1.0.0';

export class DataCanvasError extends Error {
  constructor(public code: string, message: string, public details: string[] = []) {
    super(message);
    this.name = 'DataCanvasError';
  }
}
