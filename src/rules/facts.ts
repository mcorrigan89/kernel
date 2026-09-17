// ═══ The typed fact registry — autocomplete for rule authoring ══════════════
//
// One registry definition, three consumers:
//
//   1. COMPILE TIME — ConditionOf<> derives a discriminated union where the
//      chosen fact narrows the legal ops AND the value type. In an IDE:
//      autocomplete on `fact:` lists every registered name, autocomplete on
//      `op:` lists only what that fact's type supports, and a wrong value
//      is a squiggle. This is the layer for rules HARDCODED in app code —
//      policy-as-code that gets reviewed in PRs and type-checked in CI.
//   2. UIs & AGENTS — factDescriptors() renders the same registry as the
//      FactDescriptor list builder dropdowns and agent prompts consume.
//   3. (the runtime twin — a registry-refined zod schema rejecting illegal
//      documents at authoring time — derives from the same shape when
//      needed; stored rules keep the generic schema + fail-closed
//      evaluation regardless.)
//
// Same import hygiene as the rest of the pure layer — this file imports
// NOTHING. It is types and two passthrough functions.

import type { Conditions, Facts } from './conditions.js';
import type { FactDescriptor, RuleAction, RuleLike } from './rule.js';

/** every value type a fact may declare. `integer` and `money` (minor units,
 *  e.g. cents) are numbers with a stricter domain; `datetime`/`date` are
 *  ISO-8601 strings (or Dates in-process) the evaluator orders as
 *  timestamps. The facts layer (facts/definition.ts) mirrors this union as a
 *  zod enum — the two are checked against each other at compile time. */
export type FactValueType =
  | 'string'
  | 'number'
  | 'integer'
  | 'money'
  | 'boolean'
  | 'datetime'
  | 'date'
  | 'string[]'
  | 'number[]';

export interface FactDef {
  type: FactValueType;
  label: string;
  description: string;
}

export type FactRegistry = Record<string, FactDef>;

/** Declare the fact vocabulary once, literally:
 *
 *    const orderFacts = defineFacts({
 *      'order.total_cents': { type: 'number', label: 'Order total', description: '…' },
 *      'order.shipping':    { type: 'string', label: 'Shipping tier', description: '…' },
 *      'order.tags':        { type: 'string[]', label: 'Tags', description: '…' },
 *    });
 *
 *  The `const` type parameter preserves every literal — fact names AND their
 *  declared types — which is what the condition types below key off. */
export function defineFacts<const F extends FactRegistry>(facts: F): F {
  return facts;
}

// ── the type machinery: fact → legal ops → matching value ───────────────────
//
// One arm per declared type, mirroring the evaluator's semantics EXACTLY
// (conditions.ts is the source of truth — if an operator's runtime behavior
// changes, this table must move with it):
//
//   every kind   exists (no value — "did this fact resolve?")
//   number       == != > >= < <=  ·  in (number[])     (integer, money too)
//   string       == != contains (case-sensitive)  ·  in (string[])
//   datetime     == != > >= < <=  against an ISO-8601 string   (date too)
//   boolean      == !=
//   T[]          contains (one T — structural membership)
//
// The typed layer deliberately exposes the FLAT subset (leafs in all/any) —
// nesting and `not` are authored via the plain Conditions type.

type ConditionFor<K, T extends FactValueType> =
  | { fact: K; op: 'exists' } // every kind: "did this fact resolve at all?"
  | (T extends 'number' | 'integer' | 'money'
      ?
          | { fact: K; op: '==' | '!=' | '>' | '>=' | '<' | '<='; value: number }
          | { fact: K; op: 'in'; value: number[] }
      : T extends 'string'
        ?
            | { fact: K; op: '==' | '!=' | 'contains'; value: string }
            | { fact: K; op: 'in'; value: string[] }
        : T extends 'datetime' | 'date'
          ? { fact: K; op: '==' | '!=' | '>' | '>=' | '<' | '<='; value: string }
          : T extends 'boolean'
            ? { fact: K; op: '==' | '!='; value: boolean }
            : T extends 'string[]'
              ? { fact: K; op: 'contains'; value: string }
              : T extends 'number[]'
                ? { fact: K; op: 'contains'; value: number }
                : never);

/** The discriminated union of every legal condition over a registry — the
 *  autocomplete surface. Annotate with it directly, or get it inferred via
 *  rulesFrom(). */
export type ConditionOf<F extends FactRegistry> = {
  [K in keyof F & string]: ConditionFor<K, F[K]['type']>;
}[keyof F & string];

export type ConditionsOf<F extends FactRegistry> = {
  all?: ConditionOf<F>[];
  any?: ConditionOf<F>[];
};

export interface TypedRule<F extends FactRegistry> {
  id: string;
  name: string;
  once?: boolean;
  definition: {
    conditions: ConditionsOf<F>;
    actions: RuleAction[];
  };
}

/** Author hardcoded rules WITH autocomplete — the facts argument exists only
 *  to drive inference, so conditions typecheck against the registry:
 *
 *    const POLICY: RuleLike[] = rulesFrom(orderFacts, [
 *      { id: 'p1', name: 'flag big orders',
 *        definition: {
 *          conditions: { all: [{ fact: 'order.total_cents', op: '>', value: 100_00 }] },
 *          actions: [{ command: 'orders.flag_for_review', input: {} }] } },
 *    ]);
 *
 *  A typo'd fact, an op the fact's type doesn't support, or a mismatched
 *  value is a compile error. The return is plain RuleLike[] — hardcoded and
 *  stored rules are indistinguishable to the RuleStore and the engine. */
export function rulesFrom<F extends FactRegistry>(_facts: F, rules: TypedRule<F>[]): RuleLike[] {
  return rules;
}

/** the in-process value a declared type admits — what a resolver returns */
export type FactValueFor<T extends FactValueType> = T extends 'string'
  ? string
  : T extends 'number' | 'integer' | 'money'
    ? number
    : T extends 'boolean'
      ? boolean
      : T extends 'datetime' | 'date'
        ? string | Date
        : T extends 'string[]'
          ? string[]
          : number[];

/** The TYPED fact bag: every registered fact, with its declared type —
 *  `| null` because "could not be resolved" is a first-class answer (the
 *  evaluator fails closed on it). Annotating a bag with this makes the
 *  registry total: a missing fact is a compile error (say `null`, don't
 *  omit), a wrong type is a compile error, an unregistered key is a compile
 *  error. Use it for dry-run occurrences and resolver outputs alike. */
export type FactsOf<F extends FactRegistry> = {
  [K in keyof F]: FactValueFor<F[K]['type']> | null;
};

/** Force a source shape (an entity, a DTO, a row) to conform to the
 *  registry — the typed adapter at the end of fact resolution:
 *
 *    const orderToFacts = factsFrom(orderFacts, (order: OrderDetail) => ({
 *      'order.total_cents': order.totalCents,          // must be number
 *      'order.shipping':    order.shipping ?? null,    // null = unresolved
 *      'order.tags':        order.tags,                // must be string[]
 *    }));
 *    // in the FactResolver: return { ...eventFacts, ...orderToFacts(order) }
 *
 *  The mapper must produce EVERY fact in the registry it is given (slice
 *  registries per source and spread-merge them for the authoring registry:
 *  defineFacts({ ...orderFacts, ...eventFacts }) keeps all the literals).
 *  Renaming a fact then breaks every adapter and every hardcoded rule that
 *  used it — at compile time, which is the point. */
export function factsFrom<F extends FactRegistry, TSource>(
  _facts: F,
  map: (source: TSource) => FactsOf<F>,
): (source: TSource) => Facts {
  return (source) => map(source) as Facts;
}

/** The same registry as typed conditions, for humans and models — feed
 *  builder dropdowns and agent authoring prompts. */
export function factDescriptors(facts: FactRegistry): FactDescriptor[] {
  return Object.entries(facts).map(([name, def]) => ({
    name,
    label: def.label,
    type: def.type,
    description: def.description,
  }));
}

/** Escape hatch for interop: a typed conditions value IS a valid generic
 *  Conditions value (the types narrow, the runtime shape is identical). */
export function asConditions<F extends FactRegistry>(conditions: ConditionsOf<F>): Conditions {
  return conditions as Conditions;
}
