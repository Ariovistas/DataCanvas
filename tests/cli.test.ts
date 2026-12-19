/** The CLI drives the same engine, recipes and archives as the studio. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { syntheticCsv } from '../scripts/bench';
import { parseArgs, run } from '../scripts/cli';

const fx = (n: string) => path.resolve(import.meta.dirname, '../fixtures', n);
const dir = mkdtempSync(path.join(tmpdir(), 'dc-cli-'));
async function cli(...argv: string[]) {
  const lines: string[] = [];
  const code = await run(argv, (s) => lines.push(s));
  return { code, out: lines.join('\n') };
}

describe('cli', () => {
  it('parses flags and positional files', () => {
    expect(parseArgs(['query', 'a.csv', '--by', 'region', '--json'])).toEqual({ cmd: 'query', files: ['a.csv'], flags: { by: 'region', json: true } });
    expect(parseArgs([])).toEqual({ cmd: 'help', files: [], flags: {} });
  });

  it('prints help', async () => {
    const r = await cli('help');
    expect(r.code).toBe(0);
    expect(r.out).toContain('verify  <archive.zip>');
  });

  it('profiles a file, including a semicolon file and quarantine mode', async () => {
    expect((await cli('profile', fx('sensors.csv'))).out).toContain('sensors.csv: 2000 rows, 6 columns');
    const semi = await cli('profile', fx('sales-semicolon.csv'), '--json');
    expect(JSON.parse(semi.out).rows).toBeGreaterThan(0);
    const dirty = await cli('profile', fx('sensors-dirty.csv'), '--quarantine');
    expect(dirty.out).toMatch(/rows set aside/);
  });

  it('runs grouped queries that match the reference evaluator', async () => {
    const r = await cli('query', fx('sales.csv'), '--by', 'region', '--measure', 'sum:quantity', '--json');
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.referenceMatch).toBe(true);
    expect(j.rows).toHaveLength(4);
    const t = await cli('query', fx('sensors.csv'), '--by', 'ts', '--bucket', 'day', '--measure', 'mean:temperature', '--where', "station = 'north'");
    expect(t.out).toContain('17 groups; matches the reference evaluator: true');
  });

  it('rejects unknown columns and bad buckets with a clear message', async () => {
    await expect(cli('query', fx('sales.csv'), '--by', 'nope')).rejects.toThrow(/No column named "nope"/);
    await expect(cli('query', fx('sensors.csv'), '--by', 'ts', '--bucket', 'fortnight')).rejects.toThrow(/--bucket must be one of/);
  });

  it('draws a chart as SVG', async () => {
    const out = path.join(dir, 'h.svg');
    expect((await cli('chart', fx('sensors.csv'), '--kind', 'histogram', '--x', 'temperature', '--out', out)).code).toBe(0);
    const svg = readFileSync(out, 'utf8');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).not.toContain('<script');
  });

  it('writes a report and a portable archive that verifies', async () => {
    const report = path.join(dir, 'r.html');
    expect((await cli('report', fx('sales.csv'), '--join', fx('regions.csv'), '--out', report)).code).toBe(0);
    expect(readFileSync(report, 'utf8')).toContain("default-src 'none'");
    const zip = path.join(dir, 's.zip');
    expect((await cli('pack', fx('sales.csv'), '--join', fx('regions.csv'), '--where', 'quantity > 3', '--out', zip)).code).toBe(0);
    const v = await cli('verify', zip);
    expect(v.code).toBe(0);
    expect(v.out).toContain('engine matches reference: true');
  });

  it('refuses a corrupted archive', async () => {
    const bad = path.join(dir, 'bad.zip');
    writeFileSync(bad, new Uint8Array([80, 75, 3, 4, 1, 2, 3]));
    await expect(cli('verify', bad)).rejects.toThrow();
  });
});

describe('benchmark data', () => {
  it('is deterministic and well formed', () => {
    const a = syntheticCsv(100);
    expect(a).toBe(syntheticCsv(100));
    const lines = a.trimEnd().split('\n');
    expect(lines).toHaveLength(101);
    expect(new Set(lines.map((l) => l.split(',').length))).toEqual(new Set([5]));
  });
});
