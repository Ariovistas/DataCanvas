import { DataCanvasError, type Column, type ColumnType, type Value } from './types';
import { parseCell } from './values';

export interface Span {
  start: number;
  end: number;
}

export type BinaryOp = '+' | '-' | '*' | '/' | '==' | '!=' | '<' | '<=' | '>' | '>=' | 'AND' | 'OR';
export const FUNCTIONS = ['abs', 'round', 'coalesce', 'lower', 'upper', 'year', 'month'] as const;
export type FnName = (typeof FUNCTIONS)[number];

export type Expr =
  | { k: 'lit'; type: ColumnType | 'null'; value: Value; span?: Span }
  | { k: 'col'; id: string; span?: Span }
  | { k: 'unary'; op: '-' | 'NOT'; arg: Expr; span?: Span }
  | { k: 'bin'; op: BinaryOp; left: Expr; right: Expr; span?: Span }
  | { k: 'call'; fn: FnName; args: Expr[]; span?: Span }
  | { k: 'isnull'; arg: Expr; negate: boolean; span?: Span }
  | { k: 'in'; arg: Expr; values: Expr[]; span?: Span }
  | { k: 'between'; arg: Expr; lo: Expr; hi: Expr; span?: Span };

export interface TypeInfo {
  type: ColumnType;
  nullable: boolean;
}

export interface DerivedColumn {
  id: string; // d0, d1 ...
  name: string;
  source: string;
  expr: Expr;
  type: ColumnType;
  nullable: boolean;
}

export const LIMITS = { maxNodes: 256, maxDepth: 24, maxLiteralBytes: 1024, maxSetSize: 1000 };

// ---------------------------------------------------------------- builders
export const col = (id: string): Expr => ({ k: 'col', id });
export const lit = (type: ColumnType, value: Value): Expr => ({ k: 'lit', type, value });
export const bin = (op: BinaryOp, left: Expr, right: Expr): Expr => ({ k: 'bin', op, left, right });
export const and = (...xs: Expr[]): Expr => xs.reduce((a, b) => bin('AND', a, b));
export const between = (arg: Expr, lo: Expr, hi: Expr): Expr => ({ k: 'between', arg, lo, hi });

// ---------------------------------------------------------------- tokenizer
type Tok =
  | { t: 'num'; v: string; s: number; e: number }
  | { t: 'str'; v: string; s: number; e: number }
  | { t: 'id'; v: string; s: number; e: number }
  | { t: 'op'; v: string; s: number; e: number }
  | { t: 'eof'; v: ''; s: number; e: number };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const s = i;
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))!;
      i += m[0].length;
      out.push({ t: 'num', v: m[0], s, e: i });
      continue;
    }
    if (ch === "'") {
      let v = '';
      i++;
      while (true) {
        if (i >= src.length) throw err('Unterminated text literal', s, i);
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            v += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        v += src[i++];
      }
      out.push({ t: 'str', v, s, e: i });
      continue;
    }
    if (ch === '[') {
      const end = src.indexOf(']', i);
      if (end < 0) throw err('Unclosed [column name]', s, src.length);
      out.push({ t: 'id', v: src.slice(i + 1, end), s, e: end + 1 });
      i = end + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      i += m[0].length;
      out.push({ t: 'id', v: m[0], s, e: i });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '<>'].includes(two)) {
      i += 2;
      out.push({ t: 'op', v: two === '<>' ? '!=' : two, s, e: i });
      continue;
    }
    if ('+-*/<>(),='.includes(ch)) {
      i++;
      out.push({ t: 'op', v: ch === '=' ? '==' : ch, s, e: i });
      continue;
    }
    throw err(`Unexpected character "${ch}"`, s, s + 1);
  }
  out.push({ t: 'eof', v: '', s: src.length, e: src.length });
  return out;
}

function err(msg: string, start: number, end: number): DataCanvasError {
  return new DataCanvasError('expr.syntax', `${msg} (at ${start + 1}-${end})`);
}

// ---------------------------------------------------------------- parser
export interface NameScope {
  /** Resolve a user-visible name to a stable id. */
  resolve(name: string): string | undefined;
}

export function scopeFor(columns: Column[], derived: DerivedColumn[] = []): NameScope {
  const map = new Map<string, string>();
  for (const c of columns) map.set(c.label, c.id);
  for (const d of derived) map.set(d.name, d.id);
  return { resolve: (n) => map.get(n) };
}

const KW = new Set(['AND', 'OR', 'NOT', 'TRUE', 'FALSE', 'NULL', 'IS', 'IN', 'BETWEEN']);

/** Parse a formula like `temperature * 1.8 + 32` or `station IN ('A','B') AND flag`. */
export function parseExpr(src: string, scope: NameScope): Expr {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const kw = (word: string) => peek().t === 'id' && peek().v.toUpperCase() === word && !(toks[p].s < src.length && src[toks[p].s] === '[');
  const take = () => toks[p++];
  const expectOp = (v: string) => {
    const t = take();
    if (t.t !== 'op' || t.v !== v) throw err(`Expected "${v}"`, t.s, t.e);
    return t;
  };
  const sp = (s: number): Span => ({ start: s, end: toks[p - 1].e });

  function orExpr(): Expr {
    let left = andExpr();
    while (kw('OR')) {
      const s = left.span!.start;
      take();
      left = { k: 'bin', op: 'OR', left, right: andExpr(), span: undefined };
      left.span = sp(s);
    }
    return left;
  }
  function andExpr(): Expr {
    let left = notExpr();
    while (kw('AND')) {
      const s = left.span!.start;
      take();
      left = { k: 'bin', op: 'AND', left, right: notExpr() };
      left.span = sp(s);
    }
    return left;
  }
  function notExpr(): Expr {
    if (kw('NOT')) {
      const s = take().s;
      const arg = notExpr();
      return { k: 'unary', op: 'NOT', arg, span: sp(s) };
    }
    return cmpExpr();
  }
  function cmpExpr(): Expr {
    const left = addExpr();
    const s = left.span!.start;
    const t = peek();
    if (t.t === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.v)) {
      take();
      const right = addExpr();
      return { k: 'bin', op: t.v as BinaryOp, left, right, span: sp(s) };
    }
    if (kw('IS')) {
      take();
      let negate = false;
      if (kw('NOT')) {
        take();
        negate = true;
      }
      if (!kw('NULL')) throw err('Expected NULL after IS', peek().s, peek().e);
      take();
      return { k: 'isnull', arg: left, negate, span: sp(s) };
    }
    if (kw('IN')) {
      take();
      expectOp('(');
      const values: Expr[] = [];
      do {
        if (values.length && peek().t === 'op' && peek().v === ',') take();
        values.push(addExpr());
      } while (peek().t === 'op' && peek().v === ',');
      expectOp(')');
      return { k: 'in', arg: left, values, span: sp(s) };
    }
    if (kw('BETWEEN')) {
      take();
      const lo = addExpr();
      if (!kw('AND')) throw err('Expected AND in BETWEEN', peek().s, peek().e);
      take();
      const hi = addExpr();
      return { k: 'between', arg: left, lo, hi, span: sp(s) };
    }
    return left;
  }
  function addExpr(): Expr {
    let left = mulExpr();
    while (peek().t === 'op' && (peek().v === '+' || peek().v === '-')) {
      const s = left.span!.start;
      const op = take().v as BinaryOp;
      left = { k: 'bin', op, left, right: mulExpr() };
      left.span = sp(s);
    }
    return left;
  }
  function mulExpr(): Expr {
    let left = unary();
    while (peek().t === 'op' && (peek().v === '*' || peek().v === '/')) {
      const s = left.span!.start;
      const op = take().v as BinaryOp;
      left = { k: 'bin', op, left, right: unary() };
      left.span = sp(s);
    }
    return left;
  }
  function unary(): Expr {
    if (peek().t === 'op' && peek().v === '-') {
      const s = take().s;
      const arg = unary();
      if (arg.k === 'lit' && (arg.type === 'int64' || arg.type === 'float64')) {
        const value = arg.type === 'int64' ? -(arg.value as bigint) : -(arg.value as number);
        return { k: 'lit', type: arg.type, value, span: sp(s) };
      }
      return { k: 'unary', op: '-', arg, span: sp(s) };
    }
    return primary();
  }
  function primary(): Expr {
    const t = take();
    if (t.t === 'num') {
      const isInt = /^\d+$/.test(t.v);
      const v = parseCell(t.v, isInt ? 'int64' : 'float64');
      if (v === undefined) throw err(`Number out of range: ${t.v}`, t.s, t.e);
      return { k: 'lit', type: isInt ? 'int64' : 'float64', value: v, span: { start: t.s, end: t.e } };
    }
    if (t.t === 'str') {
      if (new TextEncoder().encode(t.v).length > LIMITS.maxLiteralBytes) throw err('Text literal is too long', t.s, t.e);
      return { k: 'lit', type: 'text', value: t.v, span: { start: t.s, end: t.e } };
    }
    if (t.t === 'op' && t.v === '(') {
      const e = orExpr();
      expectOp(')');
      return e;
    }
    if (t.t === 'id') {
      const bracketed = src[t.s] === '[';
      const upper = t.v.toUpperCase();
      if (!bracketed && (upper === 'TRUE' || upper === 'FALSE')) {
        return { k: 'lit', type: 'boolean', value: upper === 'TRUE', span: { start: t.s, end: t.e } };
      }
      if (!bracketed && upper === 'NULL') return { k: 'lit', type: 'null', value: null, span: { start: t.s, end: t.e } };
      if (!bracketed && KW.has(upper)) throw err(`Unexpected keyword ${upper}`, t.s, t.e);
      if (!bracketed && peek().t === 'op' && peek().v === '(') {
        const fn = t.v.toLowerCase();
        if (!(FUNCTIONS as readonly string[]).includes(fn)) throw err(`Unknown function "${t.v}"`, t.s, t.e);
        take();
        const args: Expr[] = [];
        if (!(peek().t === 'op' && peek().v === ')')) {
          args.push(orExpr());
          while (peek().t === 'op' && peek().v === ',') {
            take();
            args.push(orExpr());
          }
        }
        expectOp(')');
        return { k: 'call', fn: fn as FnName, args, span: sp(t.s) };
      }
      const id = scope.resolve(t.v);
      if (!id) throw new DataCanvasError('expr.name', `Unknown column "${t.v}" (at ${t.s + 1}-${t.e})`);
      return { k: 'col', id, span: { start: t.s, end: t.e } };
    }
    throw err(t.t === 'eof' ? 'Unexpected end of formula' : `Unexpected "${t.v}"`, t.s, t.e);
  }

  const e = orExpr();
  if (peek().t !== 'eof') throw err(`Unexpected "${peek().v}"`, peek().s, peek().e);
  checkSize(e);
  return e;
}

// ---------------------------------------------------------------- static checks
export function children(e: Expr): Expr[] {
  switch (e.k) {
    case 'lit':
    case 'col':
      return [];
    case 'unary':
    case 'isnull':
      return [e.arg];
    case 'bin':
      return [e.left, e.right];
    case 'call':
      return e.args;
    case 'in':
      return [e.arg, ...e.values];
    case 'between':
      return [e.arg, e.lo, e.hi];
  }
}

export function checkSize(e: Expr) {
  let nodes = 0;
  const walk = (x: Expr, depth: number) => {
    if (depth > LIMITS.maxDepth) throw new DataCanvasError('expr.limit', `Formula is nested more than ${LIMITS.maxDepth} levels`);
    if (++nodes > LIMITS.maxNodes) throw new DataCanvasError('expr.limit', `Formula has more than ${LIMITS.maxNodes} parts`);
    if (x.k === 'in' && x.values.length > LIMITS.maxSetSize) throw new DataCanvasError('expr.limit', 'IN list is too long');
    children(x).forEach((c) => walk(c, depth + 1));
  };
  walk(e, 1);
}

export type TypeEnv = Map<string, TypeInfo>;

export function typeEnv(columns: Column[], derived: DerivedColumn[] = []): TypeEnv {
  const env: TypeEnv = new Map();
  for (const c of columns) env.set(c.id, { type: c.type, nullable: c.nullable });
  for (const d of derived) env.set(d.id, { type: d.type, nullable: d.nullable });
  return env;
}

const NUM = (t: ColumnType) => t === 'int64' || t === 'float64';
function family(t: ColumnType): string {
  return NUM(t) ? 'number' : t;
}
function texpr(msg: string, e: Expr) {
  const at = e.span ? ` (at ${e.span.start + 1}-${e.span.end})` : '';
  return new DataCanvasError('expr.type', msg + at);
}

/** Infer and check the type of an expression. Throws on any type error. */
export function typeOf(e: Expr, env: TypeEnv): TypeInfo {
  switch (e.k) {
    case 'lit':
      if (e.type === 'null') throw texpr('A bare NULL has no type; use IS NULL or coalesce()', e);
      return { type: e.type, nullable: false };
    case 'col': {
      const t = env.get(e.id);
      if (!t) throw texpr(`Unknown column id ${e.id}`, e);
      return t;
    }
    case 'unary': {
      const a = typeOf(e.arg, env);
      if (e.op === 'NOT') {
        if (a.type !== 'boolean') throw texpr('NOT needs a true/false value', e);
        return a;
      }
      if (!NUM(a.type)) throw texpr('Minus needs a number', e);
      return a;
    }
    case 'bin': {
      const l = typeOf(e.left, env);
      const r = typeOf(e.right, env);
      const nullable = l.nullable || r.nullable;
      if (e.op === 'AND' || e.op === 'OR') {
        if (l.type !== 'boolean' || r.type !== 'boolean') throw texpr(`${e.op} needs true/false values on both sides`, e);
        return { type: 'boolean', nullable };
      }
      if (['+', '-', '*', '/'].includes(e.op)) {
        if (!NUM(l.type) || !NUM(r.type)) throw texpr(`"${e.op}" needs numbers on both sides (got ${l.type} and ${r.type})`, e);
        if (e.op === '/') return { type: 'float64', nullable: true }; // division by zero gives NULL
        return { type: l.type === 'int64' && r.type === 'int64' ? 'int64' : 'float64', nullable };
      }
      if (family(l.type) !== family(r.type)) throw texpr(`Cannot compare ${l.type} with ${r.type}`, e);
      return { type: 'boolean', nullable };
    }
    case 'call': {
      const args = e.args.map((a) => typeOf(a, env));
      const arity = (n: number | [number, number]) => {
        const [lo, hi] = typeof n === 'number' ? [n, n] : n;
        if (args.length < lo || args.length > hi) throw texpr(`${e.fn}() takes ${lo === hi ? lo : `${lo} to ${hi}`} argument(s)`, e);
      };
      switch (e.fn) {
        case 'abs':
          arity(1);
          if (!NUM(args[0].type)) throw texpr('abs() needs a number', e);
          return args[0];
        case 'round':
          arity([1, 2]);
          if (!NUM(args[0].type)) throw texpr('round() needs a number', e);
          if (args[1] && !(e.args[1].k === 'lit' && e.args[1].type === 'int64')) throw texpr('round() digits must be a whole-number literal', e);
          if (args[1] && ((e.args[1] as { value: bigint }).value < 0n || (e.args[1] as { value: bigint }).value > 15n)) throw texpr('round() digits must be 0 to 15', e);
          return { type: 'float64', nullable: args[0].nullable };
        case 'coalesce': {
          if (args.length < 2) throw texpr('coalesce() needs at least two arguments', e);
          const fam = family(args[0].type);
          if (args.some((a) => family(a.type) !== fam)) throw texpr('coalesce() arguments must have the same kind of type', e);
          const type = args.every((a) => a.type === args[0].type) ? args[0].type : 'float64';
          return { type, nullable: args.every((a) => a.nullable) };
        }
        case 'lower':
        case 'upper':
          arity(1);
          if (args[0].type !== 'text') throw texpr(`${e.fn}() needs text`, e);
          return args[0];
        case 'year':
        case 'month':
          arity(1);
          if (args[0].type !== 'date' && args[0].type !== 'timestamp') throw texpr(`${e.fn}() needs a date or timestamp`, e);
          return { type: 'int64', nullable: args[0].nullable };
      }
      break;
    }
    case 'isnull':
      typeOf(e.arg, env);
      return { type: 'boolean', nullable: false };
    case 'in': {
      const a = typeOf(e.arg, env);
      for (const v of e.values) {
        if (v.k !== 'lit') throw texpr('IN (...) takes literal values only', v);
        if (family(typeOf(v, env).type) !== family(a.type)) throw texpr(`IN value has the wrong type for ${a.type}`, v);
      }
      return { type: 'boolean', nullable: a.nullable };
    }
    case 'between': {
      const a = typeOf(e.arg, env);
      const lo = typeOf(e.lo, env);
      const hi = typeOf(e.hi, env);
      if (family(lo.type) !== family(a.type) || family(hi.type) !== family(a.type)) throw texpr('BETWEEN bounds must match the value type', e);
      return { type: 'boolean', nullable: a.nullable || lo.nullable || hi.nullable };
    }
  }
  throw texpr('Unsupported expression', e);
}

/** Check that a formula is usable as a filter: boolean type. */
export function checkPredicate(e: Expr, env: TypeEnv) {
  const t = typeOf(e, env);
  if (t.type !== 'boolean') throw new DataCanvasError('expr.type', `A filter must be true/false, but this formula is ${t.type}`);
}

/** Collect ids referenced by an expression. */
export function references(e: Expr, out = new Set<string>()): Set<string> {
  if (e.k === 'col') out.add(e.id);
  children(e).forEach((c) => references(c, out));
  return out;
}

/** Add a derived column, rejecting cycles and type errors. */
export function defineDerived(
  name: string,
  source: string,
  columns: Column[],
  existing: DerivedColumn[],
): DerivedColumn {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new DataCanvasError('derived.name', 'Use letters, digits and _ for a derived column name');
  if (columns.some((c) => c.label === name) || existing.some((d) => d.name === name)) {
    throw new DataCanvasError('derived.name', `"${name}" is already used`);
  }
  if (existing.length >= 20) throw new DataCanvasError('derived.limit', 'At most 20 derived columns');
  const id = `d${existing.reduce((m, d) => Math.max(m, Number(d.id.slice(1)) + 1), 0)}`;
  const expr = coerceLiterals(parseExpr(source, scopeFor(columns, existing)), typeEnv(columns, existing));
  // Derived columns can only refer to earlier ones, so cycles cannot form; double-check anyway.
  for (const ref of references(expr)) if (ref === id) throw new DataCanvasError('derived.cycle', 'A derived column cannot refer to itself');
  const t = typeOf(expr, typeEnv(columns, existing));
  return { id, name, source, expr, type: t.type, nullable: t.nullable };
}

/** Strip spans so two equal formulas produce the same fingerprint. */
export function canonicalExpr(e: Expr): unknown {
  const { span: _span, ...rest } = e as Expr & { span?: Span };
  const out: Record<string, unknown> = { ...rest };
  for (const key of ['arg', 'left', 'right', 'lo', 'hi'] as const) if (key in out) out[key] = canonicalExpr(out[key] as Expr);
  if ('args' in out) out.args = (out.args as Expr[]).map(canonicalExpr);
  if ('values' in out) out.values = (out.values as Expr[]).map(canonicalExpr);
  return out;
}

/**
 * Turn text literals compared with a date or timestamp into typed literals,
 * e.g. ts >= '2026-03-01 06:00'. Unparseable text stays text and fails type checking.
 */
export function coerceLiterals(e: Expr, env: TypeEnv): Expr {
  const fix = (x: Expr, target: ColumnType): Expr => {
    if (x.k === 'lit' && x.type === 'text' && (target === 'date' || target === 'timestamp')) {
      const v = parseCell(x.value as string, target);
      if (v !== undefined) return { ...x, type: target, value: v };
    }
    return x;
  };
  const rec = (x: Expr): Expr => {
    switch (x.k) {
      case 'lit':
      case 'col':
        return x;
      case 'unary':
        return { ...x, arg: rec(x.arg) };
      case 'isnull':
        return { ...x, arg: rec(x.arg) };
      case 'call':
        return { ...x, args: x.args.map(rec) };
      case 'bin': {
        const left = rec(x.left);
        const right = rec(x.right);
        const lt = left.k === 'col' ? env.get(left.id)?.type : undefined;
        const rt = right.k === 'col' ? env.get(right.id)?.type : undefined;
        return { ...x, left: rt ? fix(left, rt) : left, right: lt ? fix(right, lt) : right };
      }
      case 'in': {
        const arg = rec(x.arg);
        const t = arg.k === 'col' ? env.get(arg.id)?.type : undefined;
        return { ...x, arg, values: x.values.map((v) => (t ? fix(v, t) : v)) };
      }
      case 'between': {
        const arg = rec(x.arg);
        const t = arg.k === 'col' ? env.get(arg.id)?.type : undefined;
        return { ...x, arg, lo: t ? fix(rec(x.lo), t) : rec(x.lo), hi: t ? fix(rec(x.hi), t) : rec(x.hi) };
      }
    }
  };
  return rec(e);
}

/** Parse, coerce and type-check a filter formula against the dataset. */
export function parseFilter(src: string, columns: Column[], derived: DerivedColumn[] = []): Expr {
  const env = typeEnv(columns, derived);
  const e = coerceLiterals(parseExpr(src, scopeFor(columns, derived)), env);
  checkPredicate(e, env);
  return e;
}
