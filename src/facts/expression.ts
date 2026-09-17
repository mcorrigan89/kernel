// ═══ The formula expression language — the PURE layer ═══════════════════════
//
// A `formula` recipe is a small, typed expression over OTHER facts. It exists
// so "days waiting on the applicant", "valuation per square foot", "count of
// failed inspections" and "which fee tier" are rows, not releases. The
// language is deliberately narrow — arithmetic, comparison, boolean logic,
// date differences, a handful of functions, first-match-wins `case`, and
// aggregates over a subject's collections — and deliberately TYPED: an
// expression is checked against the catalog at save, so a formula that
// names a fact that isn't there, or adds a string to a number, cannot exist.
//
//   intake.valuation * 0.01
//   days_since(record.submitted_at) > 30 and record.status == 'Under Review'
//   case when intake.valuation > 100000 then 'major' when intake.valuation > 25000 then 'minor' else 'exempt' end
//   count(inspections where status == 'Failed')
//   sum(fees.amount_cents where status == 'Due')
//   coalesce(intake.dwellingUnits, 1)
//
// Names: a DOTTED identifier is a fact key of the same subject; a BARE
// identifier is a property — of an aggregate's item inside `where`, or the
// subject's collection as an aggregate's target. Keywords are lowercase.
//
// SEMANTICS worth stating:
//   · null PROPAGATES: arithmetic, comparison, functions and boolean ops over
//     a null input yield null, and a null result is an ABSENT outcome — the
//     evaluator then fails closed exactly as it does for any absent fact.
//     coalesce() and case/else are how an author says otherwise.
//   · numbers are one family (number, integer, money); + - * % of two
//     integers is an integer, / is always a number.
//   · dates are ISO strings or Dates; days_* round DOWN to whole days.
//   · aggregates ignore null items; avg/min/max of nothing is null, count and
//     sum of nothing are 0.
//   · division by zero and a runtime type mismatch are ERRORS, not nulls —
//     the outcome names them.
//
// IMPORT HYGIENE — this file imports types only. It runs in a browser: the
// Define dialog parses and types a draft with the same code the server uses.

import type { FactType } from './definition.js';

// ── AST ─────────────────────────────────────────────────────────────────────

export type Expr =
  | { kind: 'literal'; value: number | string | boolean | null }
  | { kind: 'fact'; key: string }
  | { kind: 'ident'; name: string }
  | { kind: 'unary'; op: '-' | 'not'; arg: Expr }
  | { kind: 'binary'; op: BinaryOp; left: Expr; right: Expr }
  | { kind: 'call'; fn: string; args: Expr[] }
  | {
      kind: 'aggregate';
      fn: AggregateFn;
      collection: string;
      property?: string | undefined;
      where?: Expr | undefined;
    }
  | { kind: 'case'; whens: { when: Expr; result: Expr }[]; otherwise?: Expr | undefined };

export type BinaryOp =
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'and'
  | 'or';

export type AggregateFn = 'count' | 'sum' | 'avg' | 'min' | 'max';
const AGGREGATES = new Set<string>(['count', 'sum', 'avg', 'min', 'max']);

export class ExpressionError extends Error {
  constructor(
    message: string,
    public readonly position?: number,
  ) {
    super(message);
  }
}

// ── tokens ──────────────────────────────────────────────────────────────────

type Token =
  | { t: 'num'; v: number; at: number }
  | { t: 'str'; v: string; at: number }
  | { t: 'id'; v: string; at: number }
  | { t: 'op'; v: string; at: number }
  | { t: 'eof'; at: number };

const KEYWORDS = new Set([
  'and',
  'or',
  'not',
  'case',
  'when',
  'then',
  'else',
  'end',
  'where',
  'true',
  'false',
  'null',
]);
const OPS = ['==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ','];

export const MAX_EXPRESSION_LENGTH = 2000;

function tokenize(source: string): Token[] {
  if (source.length > MAX_EXPRESSION_LENGTH) {
    throw new ExpressionError(`expression longer than ${MAX_EXPRESSION_LENGTH} characters`);
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(source.slice(i))!;
      tokens.push({ t: 'num', v: Number(m[0]), at: i });
      i += m[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let out = '';
      while (j < source.length && source[j] !== c) {
        if (source[j] === '\\' && j + 1 < source.length) {
          out += source[j + 1];
          j += 2;
        } else {
          out += source[j];
          j += 1;
        }
      }
      if (j >= source.length) throw new ExpressionError('unterminated string', i);
      tokens.push({ t: 'str', v: out, at: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*/.exec(source.slice(i))!;
      tokens.push({ t: 'id', v: m[0], at: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => source.startsWith(o, i));
    if (!op) throw new ExpressionError(`unexpected character '${c}'`, i);
    tokens.push({ t: 'op', v: op, at: i });
    i += op.length;
  }
  tokens.push({ t: 'eof', at: source.length });
  return tokens;
}

// ── parser (precedence climbing) ────────────────────────────────────────────

const MAX_DEPTH = 32;

export function parseExpression(source: string): Expr {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = () => tokens[pos]!;
  const next = () => tokens[pos++]!;
  const isOp = (v: string) => peek().t === 'op' && (peek() as { v: string }).v === v;
  const isKw = (v: string) => peek().t === 'id' && (peek() as { v: string }).v === v;
  const expect = (v: string) => {
    if (!isOp(v) && !isKw(v)) throw new ExpressionError(`expected '${v}'`, peek().at);
    next();
  };

  const guard = (depth: number) => {
    if (depth > MAX_DEPTH) throw new ExpressionError('expression nested too deeply');
  };

  function parseOr(depth: number): Expr {
    guard(depth);
    let left = parseAnd(depth + 1);
    while (isKw('or')) {
      next();
      left = { kind: 'binary', op: 'or', left, right: parseAnd(depth + 1) };
    }
    return left;
  }
  function parseAnd(depth: number): Expr {
    let left = parseNot(depth + 1);
    while (isKw('and')) {
      next();
      left = { kind: 'binary', op: 'and', left, right: parseNot(depth + 1) };
    }
    return left;
  }
  function parseNot(depth: number): Expr {
    if (isKw('not')) {
      next();
      return { kind: 'unary', op: 'not', arg: parseNot(depth + 1) };
    }
    return parseComparison(depth + 1);
  }
  function parseComparison(depth: number): Expr {
    const left = parseAdditive(depth + 1);
    for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
      if (isOp(op)) {
        next();
        return { kind: 'binary', op, left, right: parseAdditive(depth + 1) };
      }
    }
    return left;
  }
  function parseAdditive(depth: number): Expr {
    let left = parseMultiplicative(depth + 1);
    for (;;) {
      if (isOp('+') || isOp('-')) {
        const op = (next() as { v: '+' | '-' }).v;
        left = { kind: 'binary', op, left, right: parseMultiplicative(depth + 1) };
      } else return left;
    }
  }
  function parseMultiplicative(depth: number): Expr {
    let left = parseUnary(depth + 1);
    for (;;) {
      if (isOp('*') || isOp('/') || isOp('%')) {
        const op = (next() as { v: '*' | '/' | '%' }).v;
        left = { kind: 'binary', op, left, right: parseUnary(depth + 1) };
      } else return left;
    }
  }
  function parseUnary(depth: number): Expr {
    guard(depth);
    if (isOp('-')) {
      next();
      return { kind: 'unary', op: '-', arg: parseUnary(depth + 1) };
    }
    return parsePrimary(depth + 1);
  }
  function parsePrimary(depth: number): Expr {
    const token = next();
    if (token.t === 'num') return { kind: 'literal', value: token.v };
    if (token.t === 'str') return { kind: 'literal', value: token.v };
    if (token.t === 'op' && token.v === '(') {
      const inner = parseOr(depth + 1);
      expect(')');
      return inner;
    }
    if (token.t === 'id') {
      if (token.v === 'true') return { kind: 'literal', value: true };
      if (token.v === 'false') return { kind: 'literal', value: false };
      if (token.v === 'null') return { kind: 'literal', value: null };
      if (token.v === 'case') return parseCase(depth + 1);
      if (KEYWORDS.has(token.v)) throw new ExpressionError(`unexpected '${token.v}'`, token.at);
      if (isOp('(')) {
        next();
        if (AGGREGATES.has(token.v)) {
          const aggregate = tryAggregate(token.v as AggregateFn, depth + 1);
          if (aggregate) return aggregate;
        }
        const args: Expr[] = [];
        if (!isOp(')')) {
          args.push(parseOr(depth + 1));
          while (isOp(',')) {
            next();
            args.push(parseOr(depth + 1));
          }
        }
        expect(')');
        return { kind: 'call', fn: token.v, args };
      }
      return token.v.includes('.')
        ? { kind: 'fact', key: token.v }
        : { kind: 'ident', name: token.v };
    }
    throw new ExpressionError('unexpected end of expression', token.at);
  }
  /** `fn(collection[.property] [where …])` — an aggregate iff the single
   *  argument is a bare (undotted-first-segment) identifier target */
  function tryAggregate(fn: AggregateFn, depth: number): Expr | null {
    const save = pos;
    const token = peek();
    if (token.t !== 'id' || KEYWORDS.has(token.v)) return null;
    next();
    const [collection, ...rest] = token.v.split('.');
    // a dotted name whose FIRST segment is a fact namespace is a fact, not a
    // collection: only `collection` or `collection.property` shapes qualify
    if (rest.length > 1) {
      pos = save;
      return null;
    }
    let where: Expr | undefined;
    if (isKw('where')) {
      next();
      where = parseOr(depth + 1);
    } else if (!isOp(')')) {
      // `max(a, b)` — a scalar call after all
      pos = save;
      return null;
    }
    expect(')');
    return { kind: 'aggregate', fn, collection: collection!, property: rest[0], where };
  }
  function parseCase(depth: number): Expr {
    const whens: { when: Expr; result: Expr }[] = [];
    while (isKw('when')) {
      next();
      const when = parseOr(depth + 1);
      expect('then');
      whens.push({ when, result: parseOr(depth + 1) });
    }
    if (whens.length === 0)
      throw new ExpressionError("'case' needs at least one 'when'", peek().at);
    let otherwise: Expr | undefined;
    if (isKw('else')) {
      next();
      otherwise = parseOr(depth + 1);
    }
    expect('end');
    return { kind: 'case', whens, otherwise };
  }

  const expr = parseOr(0);
  if (peek().t !== 'eof') throw new ExpressionError('unexpected input after expression', peek().at);
  return expr;
}

// ── references ──────────────────────────────────────────────────────────────

export interface ExpressionRefs {
  /** fact keys read (dotted identifiers) */
  facts: string[];
  /** collections aggregated, with the item properties each reads */
  collections: { name: string; properties: string[] }[];
}

export function expressionRefs(expr: Expr): ExpressionRefs {
  const facts = new Set<string>();
  const collections = new Map<string, Set<string>>();
  const walk = (node: Expr, items: Set<string> | null): void => {
    switch (node.kind) {
      case 'fact':
        facts.add(node.key);
        return;
      case 'ident':
        items?.add(node.name);
        return;
      case 'unary':
        walk(node.arg, items);
        return;
      case 'binary':
        walk(node.left, items);
        walk(node.right, items);
        return;
      case 'call':
        for (const arg of node.args) walk(arg, items);
        return;
      case 'aggregate': {
        const props = collections.get(node.collection) ?? new Set<string>();
        if (node.property) props.add(node.property);
        if (node.where) walk(node.where, props);
        collections.set(node.collection, props);
        return;
      }
      case 'case':
        for (const w of node.whens) {
          walk(w.when, items);
          walk(w.result, items);
        }
        if (node.otherwise) walk(node.otherwise, items);
        return;
      default:
        return;
    }
  };
  walk(expr, null);
  return {
    facts: [...facts],
    collections: [...collections].map(([name, props]) => ({ name, properties: [...props] })),
  };
}

// ── typing ──────────────────────────────────────────────────────────────────

/** what the type checker asks of the catalog */
export interface TypeScope {
  /** the type of a fact key of this subject, or undefined if unknown */
  fact(key: string): FactType | undefined;
  /** a collection property of the subject → the item subject */
  collection(name: string): string | undefined;
  /** a scalar property of a subject, or undefined */
  property(subject: string, name: string): FactType | undefined;
}

const NUMERIC = new Set<FactType>(['number', 'integer', 'money']);
const DATES = new Set<FactType>(['datetime', 'date']);
const LISTS = new Set<FactType>(['string[]', 'number[]']);

function family(t: FactType): 'number' | 'date' | 'list' | FactType {
  if (NUMERIC.has(t)) return 'number';
  if (DATES.has(t)) return 'date';
  if (LISTS.has(t)) return 'list';
  return t;
}

function common(types: FactType[], what: string): FactType {
  const first = types[0];
  if (!first) throw new ExpressionError(`${what} has no branches`);
  if (types.every((t) => t === first)) return first;
  if (types.every((t) => NUMERIC.has(t))) return 'number';
  throw new ExpressionError(`${what} mixes ${[...new Set(types)].join(' and ')}`);
}

/** Infer the expression's type against the scope, or throw an
 *  ExpressionError naming what is wrong. Runs at save (a bad formula cannot
 *  exist) and in the browser as the author types. */
export function inferType(expr: Expr, scope: TypeScope, itemSubject?: string): FactType {
  const infer = (node: Expr): FactType => inferType(node, scope, itemSubject);
  switch (expr.kind) {
    case 'literal':
      if (expr.value === null) throw new ExpressionError('null has no type — use coalesce or case');
      return typeof expr.value === 'number'
        ? Number.isInteger(expr.value)
          ? 'integer'
          : 'number'
        : typeof expr.value === 'boolean'
          ? 'boolean'
          : 'string';
    case 'fact': {
      const t = scope.fact(expr.key);
      if (!t) throw new ExpressionError(`unknown fact '${expr.key}'`);
      return t;
    }
    case 'ident': {
      if (!itemSubject) {
        throw new ExpressionError(
          `'${expr.name}' is not a fact — facts are dotted (record.status); bare names belong inside an aggregate`,
        );
      }
      const t = scope.property(itemSubject, expr.name);
      if (!t) throw new ExpressionError(`'${itemSubject}' has no property '${expr.name}'`);
      return t;
    }
    case 'unary': {
      const t = infer(expr.arg);
      if (expr.op === '-') {
        if (!NUMERIC.has(t)) throw new ExpressionError(`unary - needs a number, got ${t}`);
        return t;
      }
      if (t !== 'boolean') throw new ExpressionError(`not needs a boolean, got ${t}`);
      return 'boolean';
    }
    case 'binary': {
      const l = infer(expr.left);
      const r = infer(expr.right);
      switch (expr.op) {
        case '+':
        case '-':
        case '*':
        case '%':
          if (!NUMERIC.has(l) || !NUMERIC.has(r)) {
            throw new ExpressionError(`${expr.op} needs numbers, got ${l} and ${r}`);
          }
          return l !== 'number' && r !== 'number' ? 'integer' : 'number';
        case '/':
          if (!NUMERIC.has(l) || !NUMERIC.has(r)) {
            throw new ExpressionError(`/ needs numbers, got ${l} and ${r}`);
          }
          return 'number';
        case '<':
        case '<=':
        case '>':
        case '>=':
          if (family(l) !== family(r) || family(l) === 'boolean' || family(l) === 'list') {
            throw new ExpressionError(`${expr.op} cannot compare ${l} with ${r}`);
          }
          return 'boolean';
        case '==':
        case '!=':
          if (family(l) !== family(r)) {
            throw new ExpressionError(`${expr.op} cannot compare ${l} with ${r}`);
          }
          return 'boolean';
        case 'and':
        case 'or':
          if (l !== 'boolean' || r !== 'boolean') {
            throw new ExpressionError(`${expr.op} needs booleans, got ${l} and ${r}`);
          }
          return 'boolean';
      }
      break;
    }
    case 'call':
      return inferCall(expr.fn, expr.args.map(infer));
    case 'aggregate': {
      const subject = scope.collection(expr.collection);
      if (!subject) throw new ExpressionError(`'${expr.collection}' is not a collection`);
      if (expr.where) {
        const w = inferType(expr.where, scope, subject);
        if (w !== 'boolean') throw new ExpressionError(`where needs a boolean, got ${w}`);
      }
      if (expr.fn === 'count') {
        if (expr.property) throw new ExpressionError('count takes the collection, not a property');
        return 'integer';
      }
      if (!expr.property) {
        throw new ExpressionError(
          `${expr.fn} needs a property: ${expr.fn}(${expr.collection}.amount)`,
        );
      }
      const p = scope.property(subject, expr.property);
      if (!p) throw new ExpressionError(`'${subject}' has no property '${expr.property}'`);
      if (!NUMERIC.has(p)) throw new ExpressionError(`${expr.fn} needs a number, got ${p}`);
      return expr.fn === 'avg'
        ? 'number'
        : expr.fn === 'sum'
          ? p === 'number'
            ? 'number'
            : 'integer'
          : p;
    }
    case 'case': {
      for (const w of expr.whens) {
        const c = infer(w.when);
        if (c !== 'boolean') throw new ExpressionError(`when needs a boolean, got ${c}`);
      }
      const branches = expr.whens.map((w) => infer(w.result));
      if (expr.otherwise) branches.push(infer(expr.otherwise));
      return common(branches, 'case');
    }
  }
  throw new ExpressionError('unknown expression');
}

function inferCall(fn: string, args: FactType[]): FactType {
  const need = (n: number) => {
    if (args.length !== n)
      throw new ExpressionError(`${fn} takes ${n} argument${n === 1 ? '' : 's'}`);
  };
  const numeric = (t: FactType | undefined, i: number) => {
    if (!t || !NUMERIC.has(t))
      throw new ExpressionError(`${fn}: argument ${i + 1} must be a number`);
  };
  const date = (t: FactType | undefined, i: number) => {
    if (!t || !DATES.has(t)) throw new ExpressionError(`${fn}: argument ${i + 1} must be a date`);
  };
  switch (fn) {
    case 'days_since':
    case 'days_until':
      need(1);
      date(args[0], 0);
      return 'integer';
    case 'days_between':
      need(2);
      date(args[0], 0);
      date(args[1], 1);
      return 'integer';
    case 'now':
      need(0);
      return 'datetime';
    case 'coalesce':
      if (args.length < 2) throw new ExpressionError('coalesce takes at least 2 arguments');
      return common(args, 'coalesce');
    case 'if':
      need(3);
      if (args[0] !== 'boolean') throw new ExpressionError('if: the condition must be a boolean');
      return common([args[1]!, args[2]!], 'if');
    case 'lower':
    case 'upper':
      need(1);
      if (args[0] !== 'string') throw new ExpressionError(`${fn} takes a string`);
      return 'string';
    case 'len':
      need(1);
      if (args[0] !== 'string' && !LISTS.has(args[0]!)) {
        throw new ExpressionError('len takes a string or a list');
      }
      return 'integer';
    case 'abs':
      need(1);
      numeric(args[0], 0);
      return args[0]!;
    case 'round':
      if (args.length < 1 || args.length > 2)
        throw new ExpressionError('round takes 1 or 2 arguments');
      numeric(args[0], 0);
      if (args.length === 2) numeric(args[1], 1);
      return args.length === 1 ? 'integer' : 'number';
    case 'min':
    case 'max':
      if (args.length < 2)
        throw new ExpressionError(`${fn} takes 2 or more values, or a collection`);
      args.forEach(numeric);
      return common(args, fn);
    case 'contains':
      need(2);
      if (args[0] === 'string') {
        if (args[1] !== 'string') throw new ExpressionError('contains: a string contains strings');
      } else if (args[0] === 'string[]') {
        if (args[1] !== 'string')
          throw new ExpressionError('contains: a string list contains strings');
      } else if (args[0] === 'number[]') {
        numeric(args[1], 1);
      } else throw new ExpressionError('contains takes a string or a list first');
      return 'boolean';
    default:
      throw new ExpressionError(`unknown function '${fn}'`);
  }
}

// ── evaluation ──────────────────────────────────────────────────────────────

export type Value = unknown;

/** what the evaluator reads — everything pre-resolved, so evaluation is
 *  synchronous, deterministic, and I/O-free */
export interface EvalEnv {
  fact(key: string): Value;
  /** the items of a collection, each as a record of the properties read */
  items(collection: string): Record<string, Value>[];
  now: Date;
}

const isNil = (v: Value): v is null | undefined => v === null || v === undefined;

function toDate(v: Value, what: string): Date | null {
  if (isNil(v)) return null;
  const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) throw new ExpressionError(`${what}: not a date`);
  return d;
}

function num(v: Value, what: string): number | null {
  if (isNil(v)) return null;
  if (typeof v !== 'number' || !Number.isFinite(v))
    throw new ExpressionError(`${what}: not a number`);
  return v;
}

const DAY = 86_400_000;

function equal(a: Value, b: Value): boolean {
  if (a instanceof Date || b instanceof Date) {
    const x = toDate(a, '==');
    const y = toDate(b, '==');
    return x !== null && y !== null && x.getTime() === y.getTime();
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  }
  return a === b;
}

function ordered(op: '<' | '<=' | '>' | '>=', a: Value, b: Value): boolean | null {
  if (isNil(a) || isNil(b)) return null;
  let x: number | string;
  let y: number | string;
  if (typeof a === 'number' && typeof b === 'number') {
    x = a;
    y = b;
  } else if (typeof a === 'string' && typeof b === 'string' && !(ISO.test(a) && ISO.test(b))) {
    x = a;
    y = b;
  } else {
    x = toDate(a, op)!.getTime();
    y = toDate(b, op)!.getTime();
  }
  switch (op) {
    case '<':
      return x < y;
    case '<=':
      return x <= y;
    case '>':
      return x > y;
    case '>=':
      return x >= y;
  }
}

const ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Evaluate a checked expression. A null result means ABSENT; a throw means
 *  ERROR — callers turn both into outcomes. */
export function evaluateExpression(expr: Expr, env: EvalEnv, item?: Record<string, Value>): Value {
  const ev = (node: Expr): Value => evaluateExpression(node, env, item);
  switch (expr.kind) {
    case 'literal':
      return expr.value;
    case 'fact':
      return env.fact(expr.key) ?? null;
    case 'ident':
      if (!item) throw new ExpressionError(`'${expr.name}' outside an aggregate`);
      return item[expr.name] ?? null;
    case 'unary': {
      const v = ev(expr.arg);
      if (isNil(v)) return null;
      if (expr.op === '-') return -num(v, '-')!;
      if (typeof v !== 'boolean') throw new ExpressionError('not: not a boolean');
      return !v;
    }
    case 'binary': {
      if (expr.op === 'and' || expr.op === 'or') {
        // three-valued: a DECIDED side wins (false wins `and`, true wins
        // `or`) whichever side it is on; otherwise a null side makes null
        const l = ev(expr.left);
        if (expr.op === 'and' && l === false) return false;
        if (expr.op === 'or' && l === true) return true;
        const r = ev(expr.right);
        if (expr.op === 'and' && r === false) return false;
        if (expr.op === 'or' && r === true) return true;
        if (isNil(l) || isNil(r)) return null;
        return expr.op === 'and' ? Boolean(l) && Boolean(r) : Boolean(l) || Boolean(r);
      }
      const l = ev(expr.left);
      const r = ev(expr.right);
      if (expr.op === '==') return isNil(l) || isNil(r) ? null : equal(l, r);
      if (expr.op === '!=') return isNil(l) || isNil(r) ? null : !equal(l, r);
      if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
        return ordered(expr.op, l, r);
      }
      const x = num(l, expr.op);
      const y = num(r, expr.op);
      if (x === null || y === null) return null;
      switch (expr.op) {
        case '+':
          return x + y;
        case '-':
          return x - y;
        case '*':
          return x * y;
        case '/':
          if (y === 0) throw new ExpressionError('division by zero');
          return x / y;
        case '%':
          if (y === 0) throw new ExpressionError('division by zero');
          return x % y;
      }
      break;
    }
    case 'call':
      return evaluateCall(expr.fn, expr.args, env, ev);
    case 'aggregate': {
      const items = env.items(expr.collection).filter((it) => {
        if (!expr.where) return true;
        return evaluateExpression(expr.where, env, it) === true;
      });
      if (expr.fn === 'count') return items.length;
      const values = items
        .map((it) => it[expr.property!])
        .filter((v): v is number => !isNil(v))
        .map((v) => num(v, expr.fn)!);
      switch (expr.fn) {
        case 'sum':
          return values.reduce((a, b) => a + b, 0);
        case 'avg':
          return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
        case 'min':
          return values.length === 0 ? null : Math.min(...values);
        case 'max':
          return values.length === 0 ? null : Math.max(...values);
      }
      break;
    }
    case 'case': {
      for (const w of expr.whens) if (ev(w.when) === true) return ev(w.result);
      return expr.otherwise ? ev(expr.otherwise) : null;
    }
  }
  throw new ExpressionError('unknown expression');
}

function evaluateCall(fn: string, args: Expr[], env: EvalEnv, ev: (e: Expr) => Value): Value {
  switch (fn) {
    case 'now':
      return env.now;
    case 'coalesce':
      for (const a of args) {
        const v = ev(a);
        if (!isNil(v)) return v;
      }
      return null;
    case 'if': {
      const c = ev(args[0]!);
      if (isNil(c)) return null;
      return c === true ? ev(args[1]!) : ev(args[2]!);
    }
  }
  const values = args.map(ev);
  if (values.some(isNil)) return null;
  switch (fn) {
    case 'days_since':
      return Math.floor((env.now.getTime() - toDate(values[0], fn)!.getTime()) / DAY);
    case 'days_until':
      return Math.floor((toDate(values[0], fn)!.getTime() - env.now.getTime()) / DAY);
    case 'days_between':
      return Math.floor(
        (toDate(values[1], fn)!.getTime() - toDate(values[0], fn)!.getTime()) / DAY,
      );
    case 'lower':
      return String(values[0]).toLowerCase();
    case 'upper':
      return String(values[0]).toUpperCase();
    case 'len':
      return Array.isArray(values[0]) ? values[0].length : String(values[0]).length;
    case 'abs':
      return Math.abs(num(values[0], fn)!);
    case 'round': {
      const digits = values.length === 2 ? num(values[1], fn)! : 0;
      const factor = 10 ** digits;
      return Math.round(num(values[0], fn)! * factor) / factor;
    }
    case 'min':
      return Math.min(...values.map((v) => num(v, fn)!));
    case 'max':
      return Math.max(...values.map((v) => num(v, fn)!));
    case 'contains': {
      const [hay, needle] = values;
      if (Array.isArray(hay)) return hay.some((v) => equal(v, needle));
      return String(hay).includes(String(needle));
    }
    default:
      throw new ExpressionError(`unknown function '${fn}'`);
  }
}
