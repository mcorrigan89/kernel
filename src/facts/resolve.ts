// ═══ Resolution: subjects in, OUTCOMES out ══════════════════════════════════
//
// The flat fact bag (Facts) the evaluator reads is a VIEW. Underneath, every
// fact resolves to one of four outcomes, and the difference matters to
// whoever asks "why didn't this fire?":
//
//   resolved   a value of the declared type
//   absent     the recipe ran and there is no value — a null property, a
//              ref that isn't set, a subject that does not exist
//   abstained  a recipe declined to answer (a deriver unsure of itself, a
//              definition out of scope for this subject)
//   error      the recipe could not run — a resolver threw, a path names a
//              property the graph no longer has, a value of the wrong type
//
// The evaluator keeps failing closed on everything but `resolved`; what
// changes is the explanation. annotateChecks() joins a trail to its
// outcomes so a check row says WHICH non-resolution it hit.
//
// Set-oriented by design: resolveFacts takes refs (a report's page, an
// engine's one subject as a set of one), loads each root ONCE through the
// graph, and memoises every path step within the call — two facts sharing a
// prefix walk it once.
//
// THE GRAPH is the app's: how to load a subject, how to read one property
// of a loaded node. Resolve THROUGH the query bus in root()/read() and fact
// resolution inherits tenancy, permissions, and logging like every other
// read — the same discipline the engine's FactResolver asks for.

import type { CallerContext } from '../context.js';
import type { ConditionCheck, Facts } from '../rules/conditions.js';
import type { FactType } from './definition.js';
import type { CatalogedFact, FactCatalog } from './catalog.js';
import {
  ExpressionError,
  evaluateExpression,
  expressionRefs,
  parseExpression,
  type EvalEnv,
} from './expression.js';
import type { PropertyCatalog } from './path.js';

export type Outcome =
  | { status: 'resolved'; value: unknown }
  | { status: 'absent' }
  | { status: 'abstained'; reason: string }
  | { status: 'error'; error: string };

export interface SubjectRef {
  subject: string;
  id: string;
}

/** a loaded subject (or a node reached by walking from one) */
export interface Node {
  subject: string;
  value: unknown;
}

export interface FactGraph {
  properties: PropertyCatalog;
  /** load the subject — null when it does not exist (or the caller may not
   *  see it: resolve through the query bus and both look the same, which is
   *  the point) */
  root(ctx: CallerContext, ref: SubjectRef): Promise<unknown>;
  /** one step: the named property of a loaded node. For a `ref` property
   *  return the related subject's loaded value (or null); for a scalar the
   *  value. Called once per (node, property) per resolution. */
  read(ctx: CallerContext, node: Node, property: string): Promise<unknown>;
}

export interface ResolveOptions {
  /** narrow to these keys (default: every fact about the subject) */
  keys?: string[] | undefined;
  /** the resolution scope definitions are matched against ({ recordTypeId }) */
  scope?: Record<string, string> | undefined;
}

export interface Resolution {
  ref: SubjectRef;
  outcomes: Record<string, Outcome>;
  /** the definition version each outcome was produced by — pin it into
   *  evaluation records and stored values */
  versions: Record<string, string>;
}

export interface FactResolverDeps {
  graph: FactGraph;
  catalog: FactCatalog;
}

/** Resolve the facts of many subjects. Missing subjects resolve every fact
 *  to `error: subject not found` — never a throw, never an empty bag that
 *  looks like "no facts about this". */
export async function resolveFacts(
  deps: FactResolverDeps,
  ctx: CallerContext,
  refs: SubjectRef[],
  options: ResolveOptions = {},
): Promise<Resolution[]> {
  const out: Resolution[] = [];
  for (const ref of refs) {
    let root: unknown;
    try {
      root = await deps.graph.root(ctx, ref);
    } catch (error) {
      root = { __error: describe(error) };
    }
    out.push(await resolveNode(deps, ctx, ref, root, options));
  }
  return out;
}

/** Resolve from a subject the caller ALREADY loaded — the engine's
 *  FactResolver has the record detail in hand; a report engine streams
 *  pages of them. Same outcomes, no second load. */
export async function resolveLoaded(
  deps: FactResolverDeps,
  ctx: CallerContext,
  node: Node & { id: string },
  options: ResolveOptions = {},
): Promise<Resolution> {
  return resolveNode(deps, ctx, { subject: node.subject, id: node.id }, node.value, options);
}

async function resolveNode(
  deps: FactResolverDeps,
  ctx: CallerContext,
  ref: SubjectRef,
  rootValue: unknown,
  options: ResolveOptions,
): Promise<Resolution> {
  const wanted = options.keys ? new Set(options.keys) : null;
  const facts = deps.catalog
    .forSubject(ref.subject, options.scope ?? {})
    .filter((f) => !wanted || wanted.has(f.definition.key));

  const outcomes: Record<string, Outcome> = {};
  const versions: Record<string, string> = {};
  const loadError = (rootValue as { __error?: string } | null)?.__error;
  const missing: Outcome | null =
    rootValue === null || rootValue === undefined
      ? { status: 'error', error: 'subject not found' }
      : loadError
        ? { status: 'error', error: `load failed: ${loadError}` }
        : null;

  // one memo per resolution: (node value, property) → the read, so facts
  // sharing a path prefix walk it once and the graph sees one read per edge
  const reads = new Map<unknown, Map<string, Promise<unknown>>>();
  const read = (node: Node, property: string): Promise<unknown> => {
    let perNode = reads.get(node.value);
    if (!perNode) {
      perNode = new Map();
      reads.set(node.value, perNode);
    }
    let pending = perNode.get(property);
    if (!pending) {
      pending = deps.graph.read(ctx, node, property);
      perNode.set(property, pending);
    }
    return pending;
  };

  // each fact resolves once per resolution — a formula pulls its inputs
  // through the same memo, whether or not they were requested
  const memo = new Map<string, Promise<Outcome>>();
  const resolving = new Set<string>();
  const root: Node = { subject: ref.subject, value: rootValue };
  const resolveOne = (key: string): Promise<Outcome> => {
    const hit = memo.get(key);
    if (hit) return hit;
    const fact = deps.catalog.get(key);
    if (!fact || fact.definition.subject !== ref.subject) {
      return Promise.resolve({ status: 'error', error: `unknown fact '${key}'` });
    }
    if (resolving.has(key)) {
      return Promise.resolve({ status: 'error', error: 'circular reference' });
    }
    resolving.add(key);
    const pending = resolveFact(fact, root, deps, ctx, read, resolveOne).finally(() =>
      resolving.delete(key),
    );
    memo.set(key, pending);
    return pending;
  };

  for (const fact of facts) {
    versions[fact.definition.key] = fact.version;
    outcomes[fact.definition.key] = missing ?? (await resolveOne(fact.definition.key));
  }
  return { ref, outcomes, versions };
}

async function resolveFact(
  fact: CatalogedFact,
  root: Node,
  deps: FactResolverDeps,
  ctx: CallerContext,
  read: (node: Node, property: string) => Promise<unknown>,
  resolveOne: (key: string) => Promise<Outcome>,
): Promise<Outcome> {
  const { definition } = fact;
  try {
    switch (definition.recipe.kind) {
      case 'code': {
        if (!fact.resolver) return { status: 'error', error: 'no resolver registered' };
        return typed(fact.resolver(root.value as never), definition.type);
      }
      case 'path': {
        let node = root;
        for (const [index, step] of definition.recipe.steps.entries()) {
          const property = deps.graph.properties[node.subject]?.[step.property];
          if (!property) {
            return {
              status: 'error',
              error: `'${node.subject}' has no property '${step.property}'`,
            };
          }
          const value = await read(node, step.property);
          const last = index === definition.recipe.steps.length - 1;
          if (property.kind === 'scalar') {
            if (!last) return { status: 'error', error: `'${step.property}' is a value` };
            return typed(value, definition.type);
          }
          if (property.kind === 'collection') {
            return { status: 'error', error: `'${step.property}' is a collection` };
          }
          if (value === null || value === undefined) return { status: 'absent' };
          node = { subject: property.subject, value };
        }
        return { status: 'error', error: 'path ended on a subject' };
      }
      case 'formula': {
        // pre-resolve everything the expression reads, then evaluate
        // synchronously: inputs are facts of this subject (through the memo)
        // and the subject's collections with the item properties named
        const expr = parseExpression(definition.recipe.expression);
        const refs = expressionRefs(expr);
        const inputs = new Map<string, unknown>();
        for (const key of refs.facts) {
          const outcome = await resolveOne(key);
          if (outcome.status === 'error') {
            return { status: 'error', error: `${key}: ${outcome.error}` };
          }
          if (outcome.status === 'resolved') inputs.set(key, outcome.value);
        }
        const collections = new Map<string, Record<string, unknown>[]>();
        for (const { name, properties } of refs.collections) {
          const property = deps.graph.properties[root.subject]?.[name];
          if (property?.kind !== 'collection') {
            return { status: 'error', error: `'${name}' is not a collection` };
          }
          const raw = await read(root, name);
          const items = Array.isArray(raw) ? raw : [];
          const rows: Record<string, unknown>[] = [];
          for (const item of items) {
            const row: Record<string, unknown> = {};
            for (const prop of properties) {
              row[prop] = await deps.graph.read(
                ctx,
                { subject: property.subject, value: item },
                prop,
              );
            }
            rows.push(row);
          }
          collections.set(name, rows);
        }
        const env: EvalEnv = {
          fact: (key) => inputs.get(key),
          items: (name) => collections.get(name) ?? [],
          now: new Date(),
        };
        return typed(evaluateExpression(expr, env), definition.type);
      }
      default:
        return { status: 'error', error: 'unknown recipe' };
    }
  } catch (error) {
    if (error instanceof ExpressionError) return { status: 'error', error: error.message };
    return { status: 'error', error: describe(error) };
  }
}

/** the declared type is a CONTRACT: a resolver returning the wrong shape is
 *  an error outcome, never a value the evaluator half-understands */
function typed(value: unknown, type: FactType): Outcome {
  if (value === null || value === undefined) return { status: 'absent' };
  if (conforms(value, type)) return { status: 'resolved', value };
  return { status: 'error', error: `expected ${type}, got ${describeType(value)}` };
}

export function conforms(value: unknown, type: FactType): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
    case 'money':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'datetime':
    case 'date':
      return (
        (value instanceof Date && !Number.isNaN(value.getTime())) ||
        (typeof value === 'string' && ISO_SHAPED.test(value))
      );
    case 'string[]':
      return Array.isArray(value) && value.every((v) => typeof v === 'string');
    case 'number[]':
      return Array.isArray(value) && value.every((v) => typeof v === 'number');
  }
}

const ISO_SHAPED = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function describeType(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'Date';
  return typeof value;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** the evaluator's view: resolved values only. Anything else is simply not
 *  in the bag, and every operator but `exists` fails closed on it. */
export function toFacts(outcomes: Record<string, Outcome>): Facts {
  const facts: Facts = {};
  for (const [key, outcome] of Object.entries(outcomes)) {
    if (outcome.status === 'resolved') facts[key] = outcome.value;
  }
  return facts;
}

export type AnnotatedCheck = ConditionCheck & {
  /** why `actual` is what it is — 'resolved' when a value was there,
   *  otherwise which non-resolution; 'unknown' for a fact outside the
   *  resolution (an event.* fact the app layered on, a typo) */
  outcome: Outcome['status'] | 'unknown';
  detail?: string | undefined;
};

/** Join an evaluation trail to its outcomes: the check row now says whether
 *  the fact was absent, abstained, or errored — the explanation a person
 *  needs, and the one the audit page shows. */
export function annotateChecks(
  checks: ConditionCheck[],
  outcomes: Record<string, Outcome>,
): AnnotatedCheck[] {
  return checks.map((check) => {
    const outcome = outcomes[check.fact];
    if (!outcome) return { ...check, outcome: 'unknown' };
    const detail =
      outcome.status === 'error'
        ? outcome.error
        : outcome.status === 'abstained'
          ? outcome.reason
          : undefined;
    return { ...check, outcome: outcome.status, detail };
  });
}
