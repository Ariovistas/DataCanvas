import { DataCanvasError } from './types';

export interface CsvTable {
  header: string[];
  records: string[][];
  /** For each record, whether each cell was quoted (lets "" be told apart from an empty cell). */
  quoted: boolean[][];
  /** For each kept record, its 1-based data row number in the source (stable even when rows are set aside). */
  ordinals: number[];
  /** Rows with the wrong width, when parsed with { quarantine: true }. */
  badRows: { row: number; reason: string; cells: string[] }[];
}

export const DELIMITERS = [',', ';', '\t', '|'] as const;

/**
 * Guess the delimiter from the first lines: the candidate that gives the same cell count (>1)
 * on the most lines wins. Quoted text is skipped so commas inside quotes do not count.
 */
export function sniffDelimiter(text: string): string {
  const lines: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < text.length && lines.length < 30; i++) {
    const ch = text[i];
    if (ch === '"') inQ = !inQ;
    if (!inQ && (ch === '\n' || ch === '\r')) {
      if (cur) lines.push(cur);
      cur = '';
      continue;
    }
    cur += inQ ? (ch === '"' ? '"' : 'x') : ch;
  }
  if (cur && lines.length < 30) lines.push(cur);
  let best = ',';
  let bestScore = -1;
  for (const d of DELIMITERS) {
    const counts = lines.map((l) => l.split(d).length);
    const head = counts[0] ?? 1;
    if (head < 2) continue;
    const score = counts.filter((c) => c === head).length * 1000 + head;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Strict RFC 4180-style parser. Rejects rows whose width differs from the header,
 * unterminated quotes and stray quotes inside unquoted cells. No partial results.
 */
export function parseCsv(text: string, delimiter = ',', opts: { quarantine?: boolean } = {}): CsvTable {
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === '\n' || delimiter === '\r') {
    throw new DataCanvasError('csv.delimiter', `Unsupported delimiter ${JSON.stringify(delimiter)}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  const quotedRows: boolean[][] = [];
  let row: string[] = [];
  let quotedRow: boolean[] = [];
  let cell = '';
  let quoted = false;
  let inQuotes = false;
  let line = 1;
  let i = 0;
  const endCell = () => {
    row.push(cell);
    quotedRow.push(quoted);
    cell = '';
    quoted = false;
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    quotedRows.push(quotedRow);
    row = [];
    quotedRow = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        const next = text[i];
        if (next !== undefined && next !== delimiter && next !== '\n' && next !== '\r') {
          throw new DataCanvasError('csv.quote', `Line ${line}: unexpected character after closing quote`);
        }
        continue;
      }
      if (ch === '\n') line++;
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      if (cell.length > 0) throw new DataCanvasError('csv.quote', `Line ${line}: quote inside an unquoted cell`);
      inQuotes = true;
      quoted = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      endCell();
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRow();
      if (ch === '\r' && text[i + 1] === '\n') i++;
      i++;
      line++;
      continue;
    }
    cell += ch;
    i++;
  }
  if (inQuotes) throw new DataCanvasError('csv.quote', `Line ${line}: unterminated quoted cell`);
  if (cell.length > 0 || quoted || row.length > 0) endRow();
  // Drop fully empty trailing lines.
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '' && !quotedRows[quotedRows.length - 1][0]) {
    rows.pop();
    quotedRows.pop();
  }
  if (rows.length === 0) throw new DataCanvasError('csv.empty', 'The file has no header row');
  const header = rows[0];
  const problems: string[] = [];
  let bad = 0;
  const records: string[][] = [];
  const quotedKept: boolean[][] = [];
  const ordinals: number[] = [];
  const badRows: CsvTable['badRows'] = [];
  for (let r = 1; r < rows.length; r++) {
    if (rows[r].length !== header.length) {
      bad++;
      const reason = `expected ${header.length} cells, found ${rows[r].length}`;
      if (problems.length < 10) problems.push(`Row ${r}: ${reason}`);
      if (opts.quarantine) badRows.push({ row: r, reason, cells: rows[r] });
      continue;
    }
    records.push(rows[r]);
    quotedKept.push(quotedRows[r]);
    ordinals.push(r);
  }
  if (bad && !opts.quarantine) {
    throw new DataCanvasError('csv.width', `${bad} row(s) have the wrong number of cells`, problems);
  }
  return { header, records, quoted: quotedKept, ordinals, badRows };
}

/** Cells that a spreadsheet would run as a formula when opened. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** Spreadsheet-safe text: prefix formula-like cells with an apostrophe (opt-in; changes the value). */
export function neutralizeFormula(s: string): string {
  return FORMULA_START.test(s) && !/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) ? `'${s}` : s;
}

export function csvEscape(s: string, delimiter = ','): string {
  if (s.includes('"') || s.includes(delimiter) || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replaceAll('"', '""') + '"';
  }
  return s;
}
