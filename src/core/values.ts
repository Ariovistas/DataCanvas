import type { ColumnType, Value } from './types';

const INT_RE = /^[+-]?\d+$/;
const FLOAT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z?$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Parse one cell as the given type. Returns undefined if the text does not fit the type. */
export function parseCell(text: string, type: ColumnType): Value | undefined {
  switch (type) {
    case 'text':
      return text;
    case 'boolean': {
      const t = text.toLowerCase();
      if (t === 'true') return true;
      if (t === 'false') return false;
      return undefined;
    }
    case 'int64': {
      if (!INT_RE.test(text)) return undefined;
      const v = BigInt(text);
      return v < INT64_MIN || v > INT64_MAX ? undefined : v;
    }
    case 'float64': {
      if (!FLOAT_RE.test(text)) return undefined;
      const v = Number(text);
      return Number.isFinite(v) ? v : undefined;
    }
    case 'date': {
      const m = DATE_RE.exec(text);
      if (!m) return undefined;
      const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
      return formatDate(ms) === text ? text : undefined;
    }
    case 'timestamp': {
      const m = TS_RE.exec(text);
      if (!m) return undefined;
      const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0), +((m[7] ?? '0').padEnd(3, '0')));
      const d = new Date(ms);
      if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[4] > 23 || +m[5] > 59 || +(m[6] ?? 0) > 59) return undefined;
      return ms;
    }
  }
}

export function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** UTC timestamp in a form both DuckDB and people read: 'YYYY-MM-DD HH:MM:SS.sss'. */
export function formatTimestampSql(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

export function formatTimestampIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Text form used in exports and the normalized engine CSV. Exact for int64 and float64. */
export function valueToText(v: Value, type: ColumnType, mode: 'export' | 'sql' = 'export'): string {
  if (v === null) return '';
  switch (type) {
    case 'timestamp':
      return mode === 'sql' ? formatTimestampSql(v as number) : formatTimestampIso(v as number);
    case 'float64':
      return String(v); // shortest round-trip representation
    default:
      return String(v);
  }
}

export function isNumericType(t: ColumnType): boolean {
  return t === 'int64' || t === 'float64';
}

export function isQuantitative(t: ColumnType): boolean {
  return isNumericType(t) || t === 'date' || t === 'timestamp';
}

/** Numeric position for plotting/brushing (dates and timestamps become epoch ms). */
export function toPlotNumber(v: Value, type: ColumnType): number | null {
  if (v === null) return null;
  if (type === 'int64') return Number(v as bigint);
  if (type === 'float64' || type === 'timestamp') return v as number;
  if (type === 'date') return Date.parse((v as string) + 'T00:00:00Z');
  return null;
}

/** Inverse of toPlotNumber for brush endpoints, keeping the column's own type. */
export function fromPlotNumber(n: number, type: ColumnType, side: 'lo' | 'hi'): Value {
  switch (type) {
    case 'int64':
      return BigInt(side === 'lo' ? Math.ceil(n) : Math.floor(n));
    case 'float64':
      return n;
    case 'timestamp':
      return side === 'lo' ? Math.ceil(n) : Math.floor(n);
    case 'date': {
      const day = 86_400_000;
      const ms = side === 'lo' ? Math.ceil(n / day) * day : Math.floor(n / day) * day;
      return formatDate(ms);
    }
    default:
      throw new Error(`Cannot brush a ${type} column`);
  }
}

/** Compare two non-null values of the same type. */
export function compareValues(a: Value, b: Value): number {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
