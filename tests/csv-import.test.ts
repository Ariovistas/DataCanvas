import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { parseCsv } from '../src/core/csv';
import { commitImport, importCsv, proposeImport, profileColumns, splitUnit } from '../src/core/dataset';
import { DataCanvasError } from '../src/core/types';
import { bytesOf, fixture } from './helpers';

describe('CSV parser', () => {
  it('handles quotes, escaped quotes, CRLF and embedded newlines', () => {
    const t = parseCsv('a,b\r\n"x, y","say ""hi"""\r\n"multi\nline",2\r\n');
    expect(t.header).toEqual(['a', 'b']);
    expect(t.records).toEqual([
      ['x, y', 'say "hi"'],
      ['multi\nline', '2'],
    ]);
  });
  it('rejects rows with the wrong width and reports them', () => {
    expect(() => parseCsv(new TextDecoder().decode(fixture('malformed-width.csv')))).toThrow(/wrong number of cells/);
  });
  it('rejects an unterminated quote', () => {
    expect(() => parseCsv(new TextDecoder().decode(fixture('malformed-quote.csv')))).toThrow(DataCanvasError);
  });
  it('supports another delimiter', () => {
    expect(parseCsv('a;b\n1;2\n', ';').records).toEqual([['1', '2']]);
  });
});

describe('import', () => {
  it('proposes the expected schema for the first-slice fixture', async () => {
    const p = await proposeImport(fixture('slice-10.csv'), 'slice-10.csv');
    expect(p.rowCount).toBe(10);
    expect(p.columns.map((c) => [c.label, c.proposedType, c.unit ?? '', c.nullCount])).toEqual([
      ['station', 'text', '', 0],
      ['ts', 'timestamp', '', 0],
      ['temperature', 'float64', '°C', 1],
      ['humidity', 'int64', '%', 1],
    ]);
  });
  it('hashes the exact source bytes with SHA-256', async () => {
    const b = fixture('slice-10.csv');
    const ds = await importCsv(b, 'slice-10.csv');
    expect(ds.revision.sourceSha256).toBe(createHash('sha256').update(b).digest('hex'));
  });
  it('gives stable row ids in file order and keeps int64 exact', async () => {
    const ds = await importCsv(bytesOf('id,big\n1,9007199254740993\n2,-9223372036854775808\n'), 'big.csv');
    expect(ds.rows.map((r) => r.__row_id)).toEqual([0, 1]);
    expect(ds.rows[0].c1).toBe(9007199254740993n);
    expect(ds.rows[1].c1).toBe(-9223372036854775808n);
  });
  it('is deterministic: same bytes give the same revision and schema hash', async () => {
    const a = await importCsv(fixture('sensors.csv'), 'sensors.csv');
    const b = await importCsv(fixture('sensors.csv'), 'sensors.csv');
    expect(a.revision.revisionId).toBe(b.revision.revisionId);
    expect(a.revision.schemaHash).toBe(b.revision.schemaHash);
  });
  it('rejects the whole import when an override does not fit (no partial publish)', async () => {
    const b = bytesOf('n\n1\nx\n');
    const p = await proposeImport(b, 'n.csv');
    expect(p.columns[0].proposedType).toBe('text');
    await expect(commitImport(b, p, { c0: 'int64' })).rejects.toThrow(/nothing was imported/);
  });
  it('lets the user widen a type on purpose', async () => {
    const b = bytesOf('code\n007\n042\n');
    const p = await proposeImport(b, 'codes.csv');
    const ds = await commitImport(b, p, { c0: 'text' });
    expect(ds.rows.map((r) => r.c0)).toEqual(['007', '042']);
  });
  it('refuses a file that changed between proposal and commit', async () => {
    const p = await proposeImport(bytesOf('a\n1\n'), 'a.csv');
    await expect(commitImport(bytesOf('a\n2\n'), p)).rejects.toThrow(/changed/);
  });
  it('rejects duplicate column names and invalid UTF-8', async () => {
    await expect(proposeImport(bytesOf('a,a\n1,2\n'), 'd.csv')).rejects.toThrow(/Duplicate/);
    await expect(proposeImport(new Uint8Array([0x61, 0x0a, 0xff, 0xfe, 0x0a]), 'bad.csv')).rejects.toThrow(/UTF-8/);
  });
  it('keeps a quoted empty cell as empty text, not NULL', async () => {
    const ds = await importCsv(bytesOf('a,b\n"",1\n,2\n'), 'e.csv');
    expect(ds.rows[0].c0).toBe('');
    expect(ds.rows[1].c0).toBe(null);
  });
  it('splits unit labels and profiles columns', async () => {
    expect(splitUnit('pressure [hPa]')).toEqual({ label: 'pressure', unit: 'hPa' });
    const ds = await importCsv(fixture('slice-10.csv'), 'slice-10.csv');
    const prof = profileColumns(ds);
    expect(prof[2]).toMatchObject({ nulls: 1, min: -1.5, max: 15.25 });
  });
});
