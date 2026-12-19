import type { DerivedColumn, Expr, TypeEnv } from './expr';
import { typeOf } from './expr';
import { DataCanvasError, type ColumnType, type Value } from './types';
import { formatTimestampSql } from './values';

/** Parameter values are always sent with an explicit CAST, so the engine never guesses a type. */
export type ParamValue = string | number | boolean;

export interface SqlCtx {
  env: TypeEnv;
  derived: Map<string, DerivedColumn>;
  params: ParamValue[];
}

const ID_RE = /^(c|d)\d+$|^__row_id$/;

export function sqlType(t: ColumnType): string {
  return { boolean: 'BOOLEAN', int64: 'BIGINT', float64: 'DOUBLE', date: 'DATE', timestamp: 'TIMESTAMP', text: 'VARCHAR' }[t];
}

/** Quote an internally generated identifier. User labels never reach SQL. */
export function ident(id: string): string {
  if (!ID_RE.test(id)) throw new DataCanvasError('compile.ident', `Refusing to quote non-generated identifier ${JSON.stringify(id)}`);
  return `"${id}"`;
}

export function bindParam(ctx: SqlCtx, type: ColumnType, v: Value): string {
  if (v === null) throw new DataCanvasError('compile.param', 'NULL cannot be bound as a parameter');
  let p: ParamValue;
  switch (type) {
    case 'int64':
      p = (v as bigint).toString();
      break;
    case 'timestamp':
      p = formatTimestampSql(v as number);
      break;
    case 'float64':
      p = v as number;
      break;
    case 'boolean':
      p = v as boolean;
      break;
    default:
      p = String(v);
  }
  // Numbered parameters ($1, $2, ...) so a compiled fragment can appear anywhere, or twice, in the SQL text.
  ctx.params.push(p);
  return `CAST($${ctx.params.length} AS ${sqlType(type)})`;
}

function asDouble(sql: string, t: ColumnType): string {
  return t === 'float64' ? sql : `CAST(${sql} AS DOUBLE)`;
}

/** Lower an expression to SQL. Only the enumerated operations below exist; anything else fails. */
export function compileExpr(e: Expr, ctx: SqlCtx): string {
  switch (e.k) {
    case 'lit':
      if (e.type === 'null') throw new DataCanvasError('compile.null', 'Bare NULL literal');
      return bindParam(ctx, e.type, e.value);
    case 'col': {
      const d = ctx.derived.get(e.id);
      if (d) return `(${compileExpr(d.expr, ctx)})`;
      if (!ctx.env.has(e.id)) throw new DataCanvasError('compile.col', `Unknown column ${e.id}`);
      return ident(e.id);
    }
    case 'unary':
      return e.op === 'NOT' ? `(NOT ${compileExpr(e.arg, ctx)})` : `(-${compileExpr(e.arg, ctx)})`;
    case 'bin': {
      const lt = typeOf(e.left, ctx.env).type;
      const rt = typeOf(e.right, ctx.env).type;
      const l = compileExpr(e.left, ctx);
      const r = compileExpr(e.right, ctx);
      if (e.op === 'AND' || e.op === 'OR') return `(${l} ${e.op} ${r})`;
      const mixed = (lt === 'int64' && rt === 'float64') || (lt === 'float64' && rt === 'int64');
      const L = mixed ? asDouble(l, lt) : l;
      const R = mixed ? asDouble(r, rt) : r;
      if (e.op === '/') return `(${asDouble(l, lt)} / NULLIF(${asDouble(r, rt)}, 0))`;
      const op = e.op === '==' ? '=' : e.op === '!=' ? '<>' : e.op;
      return `(${L} ${op} ${R})`;
    }
    case 'call': {
      const types = e.args.map((a) => typeOf(a, ctx.env).type);
      // round()'s digit count is inlined as a checked integer, so only its first argument is compiled.
      const args = (e.fn === 'round' ? e.args.slice(0, 1) : e.args).map((a) => compileExpr(a, ctx));
      switch (e.fn) {
        case 'abs':
          return `abs(${args[0]})`;
        case 'round': {
          const digits = e.args[1] ? Number((e.args[1] as { value: bigint }).value) : 0;
          return `round(${asDouble(args[0], types[0])}, ${digits})`;
        }
        case 'coalesce': {
          const unified = typeOf(e, ctx.env).type;
          return `COALESCE(${args.map((a, i) => (unified === 'float64' ? asDouble(a, types[i]) : a)).join(', ')})`;
        }
        case 'lower':
        case 'upper':
          return `${e.fn}(${args[0]})`;
        case 'year':
        case 'month':
          return `CAST(${e.fn}(${args[0]}) AS BIGINT)`;
      }
      throw new DataCanvasError('compile.fn', 'Unsupported function');
    }
    case 'isnull':
      return `(${compileExpr(e.arg, ctx)} IS ${e.negate ? 'NOT ' : ''}NULL)`;
    case 'in': {
      const t = typeOf(e.arg, ctx.env).type;
      const arg = compileExpr(e.arg, ctx);
      const vals = e.values.map((v) => {
        const vt = typeOf(v, ctx.env).type;
        const s = compileExpr(v, ctx);
        return t !== vt ? asDouble(s, vt) : s;
      });
      const needDouble = e.values.some((v) => typeOf(v, ctx.env).type !== t);
      return `(${needDouble ? asDouble(arg, t) : arg} IN (${vals.join(', ')}))`;
    }
    case 'between': {
      const t = typeOf(e.arg, ctx.env).type;
      const parts = [e.arg, e.lo, e.hi];
      const ts = parts.map((p) => typeOf(p, ctx.env).type);
      const mixed = ts.some((x) => x !== t);
      const [a, lo, hi] = parts.map((p, i) => {
        const s = compileExpr(p, ctx);
        return mixed ? asDouble(s, ts[i]) : s;
      });
      return `(${a} BETWEEN ${lo} AND ${hi})`;
    }
  }
}

/** SQL for the numeric plotting position of a value (epoch ms for dates/timestamps). */
export function plotNumberSql(sql: string, t: ColumnType): string {
  switch (t) {
    case 'int64':
      return `CAST(${sql} AS DOUBLE)`;
    case 'float64':
      return sql;
    case 'timestamp':
      return `CAST(epoch_ms(${sql}) AS DOUBLE)`;
    case 'date':
      return `CAST(epoch_ms(CAST(${sql} AS TIMESTAMP)) AS DOUBLE)`;
    default:
      throw new DataCanvasError('compile.plot', `${t} is not a quantitative type`);
  }
}
