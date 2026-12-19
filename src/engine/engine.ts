import { csvEscape } from '../core/csv';
import { fingerprint, tableName, type CompiledQuery, type View } from '../core/query';
import { compileQuery, type QuerySpec } from '../core/query';
import { sqlType } from '../core/compile';
import { DataCanvasError, type ColumnType, type LoadedDataset, type Value } from '../core/types';
import { formatDate, valueToText } from '../core/values';

/** The engine port. DuckDB-Wasm runs behind it in a Web Worker (browser) or in-process (Node). */
export interface SqlRunner {
  registerText(name: string, text: string): Promise<void>;
  exec(sql: string): Promise<void>;
  query(sql: string, params: (string | number | boolean)[]): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

/**
 * Rewrite the imported rows as a normalized CSV with the stable row id first, then let DuckDB
 * read it with explicit types (no auto-detection), so engine rows match the import exactly.
 */
export function loadStatements(ds: LoadedDataset): { fileName: string; csv: string; sql: string } {
  const cols = ds.revision.columns;
  const fileName = `${tableName(ds.revision)}.csv`;
  const lines = [['__row_id', ...cols.map((c) => c.id)].join(',')];
  for (const r of ds.rows) {
    const cells = cols.map((c) => {
      const v = r[c.id];
      if (v === null) return ''; // unquoted empty = NULL
      if (v === '') return '""'; // quoted empty = empty text, not NULL
      return csvEscape(valueToText(v, c.type, 'sql'));
    });
    lines.push([String(r.__row_id), ...cells].join(','));
  }
  const colSpec = [`'__row_id': 'BIGINT'`, ...cols.map((c) => `'${c.id}': '${sqlType(c.type)}'`)].join(', ');
  const sql =
    `CREATE OR REPLACE TABLE ${tableName(ds.revision)} AS SELECT * FROM read_csv('${fileName}', header = true, auto_detect = false, ` +
    `delim = ',', quote = '"', escape = '"', nullstr = '', allow_quoted_nulls = false, columns = {${colSpec}}) ORDER BY "__row_id"`;
  return { fileName, csv: lines.join('\n') + '\n', sql };
}

/** Convert raw engine values into the typed Value contract. */
export function normalize(raw: unknown, type: ColumnType): Value {
  if (raw === null || raw === undefined) return null;
  switch (type) {
    case 'int64':
      return typeof raw === 'bigint' ? raw : BigInt(Math.trunc(Number(raw)));
    case 'float64': {
      const n = typeof raw === 'bigint' ? Number(raw) : Number(raw);
      return Number.isNaN(n) ? null : n;
    }
    case 'boolean':
      return Boolean(raw);
    case 'date': {
      const ms = raw instanceof Date ? raw.getTime() : Number(raw);
      return formatDate(ms);
    }
    case 'timestamp': {
      const ms = raw instanceof Date ? raw.getTime() : typeof raw === 'bigint' ? Number(raw) : Number(raw);
      return Math.round(ms);
    }
    case 'text':
      return String(raw);
  }
}

export interface QueryResult {
  rows: Record<string, Value>[];
  fingerprint: string;
  sql: string;
  cached: boolean;
  ms: number;
}

export interface EngineOptions {
  maxCacheEntries?: number;
  /** Abandon a query after this long. With a runner factory the engine then restarts itself. */
  timeoutMs?: number;
  /** Creates a fresh runner after a timeout or crash (C17 recovery). */
  factory?: () => Promise<SqlRunner>;
  /** How many recent queries the diagnostics trace keeps. */
  traceSize?: number;
}

export interface TraceEntry {
  at: string;
  sql: string;
  params: number;
  ms: number;
  rows: number;
  cached: boolean;
  outcome: 'ok' | 'error' | 'timeout';
  error?: string;
}

export interface EngineStats {
  queriesRun: number;
  cacheHits: number;
  cacheEntries: number;
  errors: number;
  timeouts: number;
  restarts: number;
  loadedDatasets: number;
  p50ms: number | null;
  p95ms: number | null;
}

export class QueryTimeoutError extends DataCanvasError {
  constructor(ms: number) {
    super('engine.timeout', `The query took longer than ${ms} ms and was stopped. Try a narrower filter or fewer bins.`);
  }
}

/**
 * Query coordinator: compiles specs, runs them one at a time, and caches by semantic fingerprint
 * (LRU). Style-only changes never reach here, so they never run queries. Keeps a short trace of
 * recent queries for the diagnostics panel, and can restart the engine after a timeout.
 */
export class Engine {
  private loaded = new Map<string, LoadedDataset>();
  private cache = new Map<string, Record<string, Value>[]>();
  private queue: Promise<unknown> = Promise.resolve();
  private trace: TraceEntry[] = [];
  private durations: number[] = [];
  private opts: Required<Omit<EngineOptions, 'factory' | 'timeoutMs'>> & Pick<EngineOptions, 'factory' | 'timeoutMs'>;
  queriesRun = 0;
  cacheHits = 0;
  errors = 0;
  timeouts = 0;
  restarts = 0;

  constructor(
    private runner: SqlRunner,
    options: number | EngineOptions = {},
  ) {
    const o = typeof options === 'number' ? { maxCacheEntries: options } : options;
    this.opts = { maxCacheEntries: o.maxCacheEntries ?? 64, traceSize: o.traceSize ?? 200, timeoutMs: o.timeoutMs, factory: o.factory };
  }

  async load(ds: LoadedDataset): Promise<void> {
    const key = ds.revision.revisionId;
    if (this.loaded.has(key)) return;
    await this.loadInto(this.runner, ds);
    this.loaded.set(key, ds);
  }

  private async loadInto(runner: SqlRunner, ds: LoadedDataset) {
    const st = loadStatements(ds);
    await this.serial(async () => {
      await runner.registerText(st.fileName, st.csv);
      await runner.exec(st.sql);
    });
    const [{ n }] = await runner.query(`SELECT count(*) AS n FROM ${tableName(ds.revision)}`, []);
    if (Number(n) !== ds.rows.length) throw new DataCanvasError('engine.load', `Engine loaded ${n} rows, expected ${ds.rows.length}`);
  }

  isLoaded(revisionId: string) {
    return this.loaded.has(revisionId);
  }

  compile(view: View, spec: QuerySpec): CompiledQuery {
    return compileQuery(view, spec);
  }

  async run(view: View, spec: QuerySpec): Promise<QueryResult> {
    if (!this.loaded.has(view.dataset.revisionId)) throw new DataCanvasError('engine.notLoaded', 'Dataset is not loaded in the engine');
    const q = compileQuery(view, spec);
    const fp = await fingerprint(view, spec);
    const hit = this.cache.get(fp);
    if (hit) {
      this.cache.delete(fp);
      this.cache.set(fp, hit);
      this.cacheHits++;
      this.record({ sql: q.sql, params: q.params.length, ms: 0, rows: hit.length, cached: true, outcome: 'ok' });
      return { rows: hit, fingerprint: fp, sql: q.sql, cached: true, ms: 0 };
    }
    const t0 = performance.now();
    let raw: Record<string, unknown>[];
    try {
      raw = await this.serial(() => this.withTimeout(this.runner.query(q.sql, q.params)));
    } catch (e) {
      const ms = performance.now() - t0;
      if (e instanceof QueryTimeoutError) {
        this.timeouts++;
        this.record({ sql: q.sql, params: q.params.length, ms, rows: 0, cached: false, outcome: 'timeout', error: e.message });
        await this.restart();
      } else {
        this.errors++;
        this.record({ sql: q.sql, params: q.params.length, ms, rows: 0, cached: false, outcome: 'error', error: (e as Error).message });
      }
      throw e;
    }
    this.queriesRun++;
    const rows = raw.map((r) => {
      const out: Record<string, Value> = {};
      for (const o of q.outputs) out[o.name] = normalize(r[o.name], o.type);
      return out;
    });
    const ms = performance.now() - t0;
    this.durations.push(ms);
    if (this.durations.length > 500) this.durations.shift();
    this.record({ sql: q.sql, params: q.params.length, ms, rows: rows.length, cached: false, outcome: 'ok' });
    this.cache.set(fp, rows);
    if (this.cache.size > this.opts.maxCacheEntries) this.cache.delete(this.cache.keys().next().value!);
    return { rows, fingerprint: fp, sql: q.sql, cached: false, ms };
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    const ms = this.opts.timeoutMs;
    if (!ms) return p;
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new QueryTimeoutError(ms)), ms)))]).finally(() => clearTimeout(timer));
  }

  /**
   * Replace the runner with a fresh one and reload every dataset from the in-memory rows.
   * Without a factory this is a no-op (the Node runner is in-process and cannot be interrupted).
   */
  async restart(): Promise<boolean> {
    if (!this.opts.factory) return false;
    const old = this.runner;
    this.queue = Promise.resolve();
    old.close().catch(() => undefined);
    const fresh = await this.opts.factory();
    this.runner = fresh;
    this.cache.clear();
    for (const ds of this.loaded.values()) await this.loadInto(fresh, ds);
    this.restarts++;
    return true;
  }

  private record(e: Omit<TraceEntry, 'at'>) {
    this.trace.push({ at: new Date().toISOString(), ...e, sql: e.sql.length > 2000 ? `${e.sql.slice(0, 2000)}…` : e.sql });
    if (this.trace.length > this.opts.traceSize) this.trace.shift();
  }

  recentQueries(limit = 50): TraceEntry[] {
    return this.trace.slice(-limit).reverse();
  }

  stats(): EngineStats {
    const sorted = [...this.durations].sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
    return {
      queriesRun: this.queriesRun,
      cacheHits: this.cacheHits,
      cacheEntries: this.cache.size,
      errors: this.errors,
      timeouts: this.timeouts,
      restarts: this.restarts,
      loadedDatasets: this.loaded.size,
      p50ms: pct(0.5),
      p95ms: pct(0.95),
    };
  }

  clearCache() {
    this.cache.clear();
  }

  /** One active analytical request per connection. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  close() {
    return this.runner.close();
  }
}
