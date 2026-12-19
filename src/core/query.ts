import { bindParam, compileExpr, ident, plotNumberSql, type ParamValue, type SqlCtx } from './compile';
import { canonicalExpr, typeEnv, typeOf, type DerivedColumn, type Expr } from './expr';
import { canonicalJson, sha256Hex } from './hash';
import { DataCanvasError, ENGINE_LOCK, SEMANTIC_VERSION, type ColumnType, type DatasetRevision, type Value } from './types';
import { isNumericType, isQuantitative } from './values';

/** Everything a query needs to know about the analytical domain. */
export interface View {
  dataset: DatasetRevision;
  derived: DerivedColumn[];
}

export interface OrderKey {
  id: string;
  desc?: boolean;
}

export type QuerySpec =
  | { kind: 'rows'; filter: Expr | null; columns: string[]; orderBy?: OrderKey[]; limit: number; offset?: number }
  | { kind: 'count'; filter: Expr | null }
  | { kind: 'stats'; filter: Expr | null; field: string }
  | { kind: 'histogram'; filter: Expr | null; field: string; edges: number[] }
  | { kind: 'extent'; filter: Expr | null; fields: string[] }
  | { kind: 'points'; filter: Expr | null; x: string; y: string; limit: number }
  | { kind: 'density'; filter: Expr | null; x: string; y: string; xDomain: [number, number]; yDomain: [number, number]; nx: number; ny: number }
  | { kind: 'corr'; filter: Expr | null; x: string; y: string }
  | AggregateSpec
  | LineSpec;

export type TimeBucket = 'hour' | 'day' | 'week' | 'month' | 'year';
export const TIME_BUCKETS: TimeBucket[] = ['hour', 'day', 'week', 'month', 'year'];
export type MeasureOp = 'count' | 'sum' | 'mean' | 'min' | 'max';
export interface Measure {
  op: MeasureOp;
  /** Field for sum/mean/min/max. For count: omitted = rows, given = non-null values. */
  field?: string;
}

/** Group-by aggregate (C05/C10): one key, optional time bucket, up to 4 measures, bounded groups. */
export interface AggregateSpec {
  kind: 'aggregate';
  filter: Expr | null;
  by: string;
  bucket?: TimeBucket;
  measures: Measure[];
  /** 'key' sorts by group key (NULL last); 'm0'.. sorts by that measure. Ties break by key. */
  orderBy: 'key' | `m${number}`;
  desc?: boolean;
  limit: number;
}

/** Line envelope (C10): equal-width x buckets with count, mean, min and max of y, per series. */
export interface LineSpec {
  kind: 'line';
  filter: Expr | null;
  x: string;
  y: string;
  /** Optional category field that splits the line into series. */
  series?: string;
  /** Only these series values are kept (the caller picks the top-k). */
  seriesValues?: Value[];
  edges: [number, number, number]; // lo, hi, bucket count
}

export const MAX_GROUPS = 200;
export const MAX_SERIES = 8;
export const MAX_LINE_BUCKETS = 1000;

export interface OutputColumn {
  name: string;
  type: ColumnType;
}

export interface CompiledQuery {
  spec: QuerySpec;
  sql: string;
  params: ParamValue[];
  outputs: OutputColumn[];
}

export const MAX_ROWS_PER_QUERY = 10_000;

export function tableName(ds: DatasetRevision): string {
  return `t_${ds.revisionId.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export function fieldType(view: View, id: string): ColumnType {
  const c = view.dataset.columns.find((x) => x.id === id);
  if (c) return c.type;
  const d = view.derived.find((x) => x.id === id);
  if (d) return d.type;
  throw new DataCanvasError('query.field', `Unknown field ${id}`);
}

function ctxFor(view: View): SqlCtx {
  return { env: typeEnv(view.dataset.columns, view.derived), derived: new Map(view.derived.map((d) => [d.id, d])), params: [] };
}

function fieldSql(view: View, id: string, ctx: SqlCtx): string {
  return compileExpr({ k: 'col', id }, ctx);
}

function where(filter: Expr | null, ctx: SqlCtx, extra: string[] = []): string {
  const parts = [...extra];
  if (filter) {
    const t = typeOf(filter, ctx.env);
    if (t.type !== 'boolean') throw new DataCanvasError('query.filter', 'Filter must be boolean');
    parts.unshift(compileExpr(filter, ctx));
  }
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
}

/** Compile a query spec into one parameterized statement. */
export function compileQuery(view: View, spec: QuerySpec): CompiledQuery {
  const ctx = ctxFor(view);
  const T = tableName(view.dataset);
  switch (spec.kind) {
    case 'rows': {
      if (spec.limit < 0 || spec.limit > MAX_ROWS_PER_QUERY) throw new DataCanvasError('query.limit', `Row limit must be 0..${MAX_ROWS_PER_QUERY}`);
      const cols = spec.columns.map((id) => `${fieldSql(view, id, ctx)} AS ${ident(id)}`);
      const w = where(spec.filter, ctx);
      const order = (spec.orderBy ?? []).map((k) => `${fieldSql(view, k.id, ctx)} ${k.desc ? 'DESC' : 'ASC'} NULLS LAST`);
      order.push(`"__row_id" ASC`); // stable tie-break by row identity
      const sql = `SELECT "__row_id", ${cols.join(', ')} FROM ${T}${w} ORDER BY ${order.join(', ')} LIMIT ${spec.limit | 0} OFFSET ${(spec.offset ?? 0) | 0}`;
      return {
        spec,
        sql,
        params: ctx.params,
        outputs: [{ name: '__row_id', type: 'int64' }, ...spec.columns.map((id) => ({ name: id, type: fieldType(view, id) }))],
      };
    }
    case 'count': {
      const sql = `SELECT count(*) AS n FROM ${T}${where(spec.filter, ctx)}`;
      return { spec, sql, params: ctx.params, outputs: [{ name: 'n', type: 'int64' }] };
    }
    case 'stats': {
      const t = fieldType(view, spec.field);
      if (t !== 'int64' && t !== 'float64') throw new DataCanvasError('query.stats', 'Statistics need a numeric field');
      const x = fieldSql(view, spec.field, ctx);
      const w = where(spec.filter, ctx);
      const F = 'FILTER (WHERE isfinite(v))';
      const sql =
        `SELECT count(*) AS rows, count(v) AS nonnull, count(v) ${F} AS valid, ` +
        `avg(v) ${F} AS mean, var_samp(v) ${F} AS variance, min(x) ${F} AS min, max(x) ${F} AS max, ` +
        `quantile_cont(v, 0.25) ${F} AS q25, quantile_cont(v, 0.5) ${F} AS q50, quantile_cont(v, 0.75) ${F} AS q75 ` +
        `FROM (SELECT ${x} AS x, CAST(${x} AS DOUBLE) AS v FROM ${T}${w}) s`;
      return {
        spec,
        sql,
        params: ctx.params,
        outputs: [
          { name: 'rows', type: 'int64' },
          { name: 'nonnull', type: 'int64' },
          { name: 'valid', type: 'int64' },
          { name: 'mean', type: 'float64' },
          { name: 'variance', type: 'float64' },
          { name: 'min', type: t },
          { name: 'max', type: t },
          { name: 'q25', type: 'float64' },
          { name: 'q50', type: 'float64' },
          { name: 'q75', type: 'float64' },
        ],
      };
    }
    case 'histogram': {
      const t = fieldType(view, spec.field);
      if (!isQuantitative(t)) throw new DataCanvasError('query.hist', 'Histogram needs a numeric, date or timestamp field');
      checkEdges(spec.edges);
      const nb = spec.edges.length - 1;
      const lo = spec.edges[0];
      const hi = spec.edges[nb];
      const width = nb === 1 && lo === hi ? 1 : (hi - lo) / nb;
      const v = plotNumberSql(fieldSql(view, spec.field, ctx), t);
      const w = where(spec.filter, ctx);
      const p = (n: number) => bindParam(ctx, 'float64', n);
      const sql =
        `SELECT CASE WHEN v IS NULL OR NOT isfinite(v) THEN -2 WHEN v < ${p(lo)} OR v > ${p(hi)} THEN -1 ` +
        `ELSE LEAST(CAST(floor((v - ${p(lo)}) / ${p(width)}) AS BIGINT), ${nb - 1}) END AS bin, count(*) AS n ` +
        `FROM (SELECT ${v} AS v FROM ${T}${w}) s GROUP BY 1 ORDER BY 1`;
      return { spec, sql, params: ctx.params, outputs: [{ name: 'bin', type: 'int64' }, { name: 'n', type: 'int64' }] };
    }
    case 'extent': {
      const sel = spec.fields.flatMap((id, i) => {
        const v = plotNumberSql(fieldSql(view, id, ctx), fieldType(view, id));
        return [`min(${v}) AS lo${i}`, `max(${v}) AS hi${i}`];
      });
      const sql = `SELECT count(*) AS n, ${sel.join(', ')} FROM ${T}${where(spec.filter, ctx)}`;
      return {
        spec,
        sql,
        params: ctx.params,
        outputs: [{ name: 'n', type: 'int64' }, ...spec.fields.flatMap((_, i) => [{ name: `lo${i}`, type: 'float64' as const }, { name: `hi${i}`, type: 'float64' as const }])],
      };
    }
    case 'points': {
      if (spec.limit > 200_000) throw new DataCanvasError('query.limit', 'Point limit too large');
      const xt = fieldType(view, spec.x);
      const yt = fieldType(view, spec.y);
      const xs = fieldSql(view, spec.x, ctx);
      const ys = fieldSql(view, spec.y, ctx);
      const w = where(spec.filter, ctx, [`${xs} IS NOT NULL`, `${ys} IS NOT NULL`]);
      const sql = `SELECT "__row_id", ${plotNumberSql(xs, xt)} AS px, ${plotNumberSql(ys, yt)} AS py FROM ${T}${w} ORDER BY "__row_id" LIMIT ${spec.limit | 0}`;
      return {
        spec,
        sql,
        params: ctx.params,
        outputs: [
          { name: '__row_id', type: 'int64' },
          { name: 'px', type: 'float64' },
          { name: 'py', type: 'float64' },
        ],
      };
    }
    case 'density': {
      const xs = plotNumberSql(fieldSql(view, spec.x, ctx), fieldType(view, spec.x));
      const ys = plotNumberSql(fieldSql(view, spec.y, ctx), fieldType(view, spec.y));
      const w = where(spec.filter, ctx);
      const p = (n: number) => bindParam(ctx, 'float64', n);
      const cell = (v: string, d: [number, number], n: number) => {
        const width = d[1] > d[0] ? (d[1] - d[0]) / n : 1;
        return `LEAST(GREATEST(CAST(floor((${v} - ${p(d[0])}) / ${p(width)}) AS BIGINT), 0), ${n - 1})`;
      };
      const sql = `SELECT ${cell('px', spec.xDomain, spec.nx)} AS bx, ${cell('py', spec.yDomain, spec.ny)} AS by, count(*) AS n FROM (SELECT ${xs} AS px, ${ys} AS py FROM ${T}${w}) s WHERE px IS NOT NULL AND py IS NOT NULL GROUP BY 1, 2 ORDER BY 1, 2`;
      return {
        spec,
        sql,
        params: ctx.params,
        outputs: [
          { name: 'bx', type: 'int64' },
          { name: 'by', type: 'int64' },
          { name: 'n', type: 'int64' },
        ],
      };
    }
    case 'corr': {
      const xs = plotNumberSql(fieldSql(view, spec.x, ctx), fieldType(view, spec.x));
      const ys = plotNumberSql(fieldSql(view, spec.y, ctx), fieldType(view, spec.y));
      const sql = `SELECT count(*) AS n, corr(px, py) AS r FROM (SELECT ${xs} AS px, ${ys} AS py FROM ${T}${where(spec.filter, ctx)}) s WHERE px IS NOT NULL AND py IS NOT NULL AND isfinite(px) AND isfinite(py)`;
      return { spec, sql, params: ctx.params, outputs: [{ name: 'n', type: 'int64' }, { name: 'r', type: 'float64' }] };
    }
    case 'aggregate':
      return compileAggregate(view, spec, ctx, T);
    case 'line':
      return compileLine(view, spec, ctx, T);
  }
}

/** The output type of a group key (bucketed timestamps stay timestamps, bucketed dates stay dates). */
export function keyType(view: View, spec: AggregateSpec): ColumnType {
  return fieldType(view, spec.by);
}

export function measureType(view: View, m: Measure): ColumnType {
  if (m.op === 'count') return 'int64';
  const t = fieldType(view, m.field!);
  if (m.op === 'mean') return 'float64';
  return t;
}

export function checkAggregate(view: View, spec: AggregateSpec) {
  const kt = fieldType(view, spec.by);
  if (kt === 'float64') throw new DataCanvasError('query.group', 'Group by a category, integer, date or time field (use a histogram for decimals)');
  if (spec.bucket && kt !== 'date' && kt !== 'timestamp') throw new DataCanvasError('query.group', 'Time buckets need a date or timestamp field');
  if (spec.bucket === 'hour' && kt === 'date') throw new DataCanvasError('query.group', 'Dates cannot be bucketed by hour');
  if (spec.bucket && !TIME_BUCKETS.includes(spec.bucket)) throw new DataCanvasError('query.group', 'Unknown time bucket');
  if (spec.measures.length < 1 || spec.measures.length > 4) throw new DataCanvasError('query.measures', 'Use 1 to 4 measures');
  if (!(spec.limit >= 1 && spec.limit <= MAX_GROUPS)) throw new DataCanvasError('query.limit', `Show 1 to ${MAX_GROUPS} groups`);
  for (const m of spec.measures) {
    if (m.op === 'count') {
      if (m.field) fieldType(view, m.field);
      continue;
    }
    if (!m.field) throw new DataCanvasError('query.measures', `${m.op} needs a field`);
    const t = fieldType(view, m.field);
    if ((m.op === 'sum' || m.op === 'mean') && !isNumericType(t)) throw new DataCanvasError('query.measures', `${m.op} needs a numeric field`);
    if ((m.op === 'min' || m.op === 'max') && !isQuantitative(t)) throw new DataCanvasError('query.measures', `${m.op} needs a numeric, date or time field`);
  }
  if (spec.orderBy !== 'key') {
    const i = Number(spec.orderBy.slice(1));
    if (!(Number.isInteger(i) && i >= 0 && i < spec.measures.length)) throw new DataCanvasError('query.order', 'Sort by the key or one of the measures');
  }
}

function compileAggregate(view: View, spec: AggregateSpec, ctx: SqlCtx, T: string): CompiledQuery {
  checkAggregate(view, spec);
  const kt = fieldType(view, spec.by);
  const k = fieldSql(view, spec.by, ctx);
  const BUCKET_SQL: Record<TimeBucket, string> = { hour: "'hour'", day: "'day'", week: "'week'", month: "'month'", year: "'year'" };
  const keySql = !spec.bucket ? k : kt === 'date' ? `CAST(date_trunc(${BUCKET_SQL[spec.bucket]}, ${k}) AS DATE)` : `CAST(date_trunc(${BUCKET_SQL[spec.bucket]}, ${k}) AS TIMESTAMP)`;
  const inner: string[] = [`${keySql} AS k`];
  const sel: string[] = ['k AS "key"'];
  spec.measures.forEach((m, i) => {
    if (m.op === 'count') {
      if (m.field) inner.push(`${fieldSql(view, m.field, ctx)} AS v${i}`);
      sel.push(m.field ? `count(v${i}) AS m${i}` : `count(*) AS m${i}`);
      return;
    }
    const t = fieldType(view, m.field!);
    inner.push(`${fieldSql(view, m.field!, ctx)} AS v${i}`);
    const fin = t === 'float64' ? ` FILTER (WHERE isfinite(v${i}))` : '';
    if (m.op === 'sum') sel.push(t === 'int64' ? `CAST(sum(v${i}) AS BIGINT) AS m${i}` : `sum(v${i})${fin} AS m${i}`);
    else if (m.op === 'mean') sel.push(`avg(CAST(v${i} AS DOUBLE))${fin} AS m${i}`);
    else sel.push(`${m.op}(v${i})${fin} AS m${i}`);
  });
  sel.push('count(*) OVER () AS groups');
  const dir = spec.desc ? 'DESC' : 'ASC';
  const order = spec.orderBy === 'key' ? `k ${dir} NULLS LAST` : `${spec.orderBy} ${dir} NULLS LAST, k ASC NULLS LAST`;
  const sql = `SELECT ${sel.join(', ')} FROM (SELECT ${inner.join(', ')} FROM ${T}${where(spec.filter, ctx)}) s GROUP BY k ORDER BY ${order} LIMIT ${spec.limit | 0}`;
  return {
    spec,
    sql,
    params: ctx.params,
    outputs: [
      { name: 'key', type: keyType(view, spec) },
      ...spec.measures.map((m, i) => ({ name: `m${i}`, type: measureType(view, m) })),
      { name: 'groups', type: 'int64' as const },
    ],
  };
}

export function checkLine(view: View, spec: LineSpec) {
  const xt = fieldType(view, spec.x);
  const yt = fieldType(view, spec.y);
  if (!isQuantitative(xt)) throw new DataCanvasError('query.line', 'The line x field must be numeric, a date or a time');
  if (!isNumericType(yt)) throw new DataCanvasError('query.line', 'The line y field must be numeric');
  const [lo, hi, n] = spec.edges;
  if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo)) throw new DataCanvasError('query.line', 'Line range must be finite and increasing');
  if (!(Number.isInteger(n) && n >= 1 && n <= MAX_LINE_BUCKETS)) throw new DataCanvasError('query.line', `Use 1 to ${MAX_LINE_BUCKETS} line buckets`);
  if (spec.series) {
    const st = fieldType(view, spec.series);
    if (st === 'float64') throw new DataCanvasError('query.line', 'Split series by a category field');
    if (spec.seriesValues && (spec.seriesValues.length < 1 || spec.seriesValues.length > MAX_SERIES)) {
      throw new DataCanvasError('query.line', `Show 1 to ${MAX_SERIES} series`);
    }
  }
}

function compileLine(view: View, spec: LineSpec, ctx: SqlCtx, T: string): CompiledQuery {
  checkLine(view, spec);
  const [lo, hi, n] = spec.edges;
  const width = hi > lo ? (hi - lo) / n : 1;
  const xs = plotNumberSql(fieldSql(view, spec.x, ctx), fieldType(view, spec.x));
  const ys = plotNumberSql(fieldSql(view, spec.y, ctx), fieldType(view, spec.y));
  const ss = spec.series ? fieldSql(view, spec.series, ctx) : 'NULL';
  const extra: string[] = [];
  if (spec.series && spec.seriesValues) {
    const st = fieldType(view, spec.series);
    const nonNull = spec.seriesValues.filter((v) => v !== null);
    const parts: string[] = [];
    if (nonNull.length) parts.push(`${ss} IN (${nonNull.map((v) => bindParam(ctx, st, v)).join(', ')})`);
    if (nonNull.length !== spec.seriesValues.length) parts.push(`${ss} IS NULL`);
    extra.push(`(${parts.join(' OR ')})`);
  }
  const w = where(spec.filter, ctx, extra);
  const p = (v: number) => bindParam(ctx, 'float64', v);
  const sql =
    `SELECT s AS series, LEAST(CAST(floor((px - ${p(lo)}) / ${p(width)}) AS BIGINT), ${n - 1}) AS bin, ` +
    `count(*) AS n, avg(py) AS mean, min(py) AS lo, max(py) AS hi ` +
    `FROM (SELECT ${ss} AS s, ${xs} AS px, ${ys} AS py FROM ${T}${w}) q ` +
    `WHERE px IS NOT NULL AND py IS NOT NULL AND isfinite(px) AND isfinite(py) AND px >= ${p(lo)} AND px <= ${p(hi)} ` +
    `GROUP BY 1, 2 ORDER BY 1 ASC NULLS LAST, 2 ASC`;
  const st: ColumnType = spec.series ? fieldType(view, spec.series) : 'text';
  return {
    spec,
    sql,
    params: ctx.params,
    outputs: [
      { name: 'series', type: st },
      { name: 'bin', type: 'int64' },
      { name: 'n', type: 'int64' },
      { name: 'mean', type: 'float64' },
      { name: 'lo', type: 'float64' },
      { name: 'hi', type: 'float64' },
    ],
  };
}

export function checkEdges(edges: number[]) {
  if (edges.length < 2 || edges.length > 257) throw new DataCanvasError('query.hist', 'Histogram needs 1 to 256 bins');
  for (let i = 1; i < edges.length; i++) {
    if (!(edges[i] >= edges[i - 1])) throw new DataCanvasError('query.hist', 'Histogram edges must be increasing');
  }
  // Beta: equal-width bins only (computed by floor((x - lo) / width)).
  const w = (edges[edges.length - 1] - edges[0]) / (edges.length - 1);
  const tol = 1e-9 * Math.max(1, Math.abs(edges[0]), Math.abs(edges[edges.length - 1]));
  if (edges.some((e, i) => Math.abs(e - (edges[0] + i * w)) > tol)) throw new DataCanvasError('query.hist', 'Beta histograms need equal-width edges');
}

/** Stable fingerprint of what a query means: plan, data revision, engine and parameters. */
export async function fingerprint(view: View, spec: QuerySpec): Promise<string> {
  const canon = JSON.parse(
    canonicalJson({
      ...spec,
      filter: spec.filter ? canonicalExpr(spec.filter) : null,
    }),
  );
  return sha256Hex(
    canonicalJson({
      spec: canon,
      dataset: view.dataset.revisionId,
      schema: view.dataset.schemaHash,
      derived: view.derived.map((d) => ({ id: d.id, expr: canonicalExpr(d.expr) })),
      engine: ENGINE_LOCK,
      semantics: SEMANTIC_VERSION,
    }),
  );
}
