/** C02/C03: delimiter sniffing, opt-in quarantine, limits and column profiling. */
import { describe, expect, it } from 'vitest';
import { parseCsv, sniffDelimiter, neutralizeFormula } from '../src/core/csv';
import { commitImport, importCsv, proposeImport } from '../src/core/dataset';
import { profileDataset, WARNING_TEXT } from '../src/core/profile';
import { bytesOf, fixture, load } from './helpers';

describe('delimiter sniffing', () => {
  it('finds comma, semicolon, tab and pipe', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3\n')).toBe(',');
    expect(sniffDelimiter('a;b;c\n1;2;3\n')).toBe(';');
    expect(sniffDelimiter('a\tb\n1\t2\n')).toBe('\t');
    expect(sniffDelimiter('a|b\n1|2\n')).toBe('|');
  });
  it('ignores delimiters inside quotes', () => {
    expect(sniffDelimiter('name;note\n"Smith, J";"a, b, c"\n"Lee, K";x\n')).toBe(';');
  });
  it('sniffs the semicolon fixture and imports it', async () => {
    const bytes = fixture('sales-semicolon.csv');
    const d = sniffDelimiter(new TextDecoder().decode(bytes));
    expect(d).toBe(';');
    const ds = await importCsv(bytes, 'sales-semicolon.csv', { delimiter: d, header: true, emptyIsNull: true });
    expect(ds.revision.rowCount).toBe(40);
    expect(ds.revision.columns.map((c) => c.type)).toEqual(['int64', 'date', 'text', 'text', 'int64', 'int64']);
  });
});

describe('quarantine is opt-in', () => {
  const dirty = () => fixture('sensors-dirty.csv');
  it('rejects the dirty file by default with row-level reasons', async () => {
    await expect(proposeImport(dirty(), 'dirty.csv')).rejects.toMatchObject({ code: 'csv.width' });
  });
  it('quarantines width and type errors, keeps stable row ids, records a digest', async () => {
    const opts = { delimiter: ',', header: true as const, emptyIsNull: true, badRows: 'quarantine' as const };
    const p = await proposeImport(dirty(), 'dirty.csv', opts);
    expect(p.widthProblems).toBe(2);
    expect(p.columns[0].proposedType).toBe('text'); // 2026-02-31 is not a real date, so inference falls back to text
    const ds = await commitImport(dirty(), p, { c0: 'timestamp', c2: 'float64', c3: 'boolean' });
    expect(ds.quarantined!.map((q) => q.row)).toEqual([3, 4, 6, 7]);
    expect(ds.rows.map((r) => r.__row_id)).toEqual([0, 1, 4, 7]);
    expect(ds.revision.quarantine!.rows).toBe(4);
    expect(ds.revision.quarantine!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ds.quarantined![0].reason).toMatch(/not a valid float64/);
    expect(ds.quarantined![1].reason).toMatch(/expected 4 cells, found 3/);
  });
  it('the default revision id does not change because the option exists', async () => {
    const a = await load('slice-10.csv');
    const b = await importCsv(fixture('slice-10.csv'), 'slice-10.csv', { delimiter: ',', header: true, emptyIsNull: true });
    expect(a.revision.revisionId).toBe(b.revision.revisionId);
  });
  it('parseCsv reports ordinals for kept rows', () => {
    const t = parseCsv('a,b\n1,2\n3\n4,5\n', ',', { quarantine: true });
    expect(t.ordinals).toEqual([1, 3]);
    expect(t.badRows).toEqual([{ row: 2, reason: 'expected 2 cells, found 1', cells: ['3'] }]);
  });
});

describe('adversarial labels stay data', () => {
  it('imports markup, SQL-looking text, formulas and multi-line cells as plain text', async () => {
    const ds = await load('adversarial-labels.csv');
    expect(ds.revision.rowCount).toBe(5);
    const labels = ds.rows.map((r) => r.c0);
    expect(labels).toContain('<img src=x onerror=alert(1)>');
    expect(labels).toContain("x'); DROP TABLE t; --");
    expect(labels).toContain('multi\nline');
    expect(ds.revision.columns[1].label).toBe('note, with comma');
  });
  it('spreadsheet-safe mode neutralizes formula cells but not numbers', () => {
    expect(neutralizeFormula('=1+2')).toBe("'=1+2");
    expect(neutralizeFormula('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(neutralizeFormula('-5')).toBe('-5');
    expect(neutralizeFormula('+3.5e2')).toBe('+3.5e2');
    expect(neutralizeFormula('-x')).toBe("'-x");
    expect(neutralizeFormula('plain')).toBe('plain');
  });
});

describe('limits', () => {
  it('refuses too many columns', async () => {
    const header = Array.from({ length: 600 }, (_, i) => `c${i}`).join(',');
    await expect(proposeImport(bytesOf(header + '\n' + header + '\n'), 'wide.csv')).rejects.toMatchObject({ code: 'import.columns' });
  });
});

describe('profiling', () => {
  it('profiles every column of the sensors file', async () => {
    const ds = await load('sensors.csv');
    const p = profileDataset(ds);
    const temp = p.find((x) => x.label === 'temperature')!;
    expect(temp.nulls).toBe(72);
    expect(temp.unit).toBe('°C');
    expect(temp.spark!.reduce((a, b) => a + b, 0)).toBe(1928);
    expect(temp.mean).toBeCloseTo(5.60003, 4);
    const station = p.find((x) => x.label === 'station')!;
    expect(station.distinct).toBe(5);
    expect(station.top[0].n).toBe(400);
    expect(station.textLength).toEqual({ min: 4, max: 5 });
    const valid = p.find((x) => x.label === 'valid')!;
    expect(valid.top.map((t) => t.value)).toEqual([true, false]);
  });
  it('raises data-quality warnings', async () => {
    const ds = await importCsv(
      bytesOf('id,city,empty,const,pct [%]\n' + Array.from({ length: 30 }, (_, i) => `${i},${i % 2 ? 'Pune' : ' pune'},,7,${i === 3 ? -1 : 5}`).join('\n') + '\n'),
      'q.csv',
    );
    const w = Object.fromEntries(profileDataset(ds).map((p) => [p.label, p.warnings]));
    expect(w.id).toContain('unique-id');
    expect(w.city).toEqual(expect.arrayContaining(['whitespace', 'case-variants']));
    expect(w.empty).toContain('all-null');
    expect(w.const).toContain('constant');
    expect(w.pct).toContain('negative-values');
    expect(Object.keys(WARNING_TEXT)).toHaveLength(7);
  });
});
