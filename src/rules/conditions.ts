// ═══ The condition AST + evaluator — the PURE layer ═════════════════════════
//
// Conditions are DATA: a typed, non-recursive JSON AST. That one decision —
// rules are documents, not programs — is what the whole surface stands on.
// Because a rule is a zod-validated VALUE, the same schema serves four
// moments in a rule's life:
//
//   1. AUTHORING   — a builder UI (or an LLM) validates the document before
//                    it is ever saved; invalid rules can't exist
//   2. FIRE TIME   — the engine re-parses defensively, so a rule that was
//                    valid under an old schema is skipped and reported,
//                    never a crash mid-chain
//   3. DRY RUN     — historical events replay through a draft rule before
//                    anyone activates it, using this exact evaluator
//   4. EXPLANATION — the evaluation trail (every check, its inputs, its
//                    verdict) is stored, so "why did/didn't this fire?" has
//                    a precise answer
//
// Code-as-data is also the safety story for exposing automation to a model:
// an LLM can author {fact, op, value} triples; it cannot author behavior.
//
// WHY NON-RECURSIVE: `all` + `any` (AND of the first, OR of the second) is
// deliberately the whole grammar — no nested groups, no NOT. Every level of
// nesting multiplies what a builder UI must render, what an explanation
// must narrate, and what an author can get wrong. Real automation rules
// overwhelmingly fit "all of these, and at least one of those"; the ones
// that don't are usually better written as two rules. The .max(20) caps are
// the same instinct: a rule pushing them is a program wearing a rule's
// clothes.
//
// IMPORT HYGIENE — this file (and rule.ts) imports zod and NOTHING else, so
// it runs anywhere: the same evaluator that fires automations server-side
// can drive live rule-preview in a browser form builder. Keep it that way —
// no kernel imports, no node builtins.

import { z } from 'zod';

export const conditionOp = z.enum(['==', '!=', '>', '>=', '<', '<=', 'contains', 'in']);

/** One check: does the named fact stand in the given relation to the value?
 *  Facts are dotted names by convention — 'event.totalCents' (trigger
 *  payload), 'invoice.status' (resolved state) — but the evaluator treats
 *  them as opaque keys; the VOCABULARY is the app's (see FactDescriptor). */
export const condition = z.object({
  fact: z.string().min(1).describe("A fact name, e.g. 'invoice.total_cents' or 'event.status'"),
  op: conditionOp,
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
});

export const conditions = z
  .object({
    all: z.array(condition).max(20).optional().describe('Every condition must hold'),
    any: z.array(condition).max(20).optional().describe('At least one must hold'),
  })
  .describe('Matches when ALL of `all` hold AND (if present) at least one of `any` holds');

export type Condition = z.output<typeof condition>;
export type Conditions = z.output<typeof conditions>;

/** One row of the evaluation trail: the check, what the fact actually
 *  resolved to, and the verdict. `actual` is recorded RAW — null/undefined
 *  in the trail is how an explanation distinguishes "could not be resolved"
 *  from "resolved and didn't match". */
export interface ConditionCheck {
  fact: string;
  op: Condition['op'];
  expected: Condition['value'];
  actual: unknown;
  passed: boolean;
}

export interface Evaluation {
  matched: boolean;
  /** the complete working — every check that ran, in order */
  checks: ConditionCheck[];
}

/** The fact bag: whatever the resolver produced for this occurrence. Values
 *  are unknown on purpose — type discipline lives in the operators, which
 *  fail closed on mismatches rather than coercing. */
export type Facts = Record<string, unknown>;

// The evaluator is deliberately boring: deterministic, no wall clock, no
// randomness, no I/O — facts come in, a verdict and its complete working
// come out. Same facts, same verdict, forever: that determinism is what
// makes dry-run honest (a draft rule replayed over last month's events
// gives exactly the answer live firing would have) and what makes stored
// trails trustworthy as audit evidence.
export function evaluate(input: Conditions, facts: Facts): Evaluation {
  const checks: ConditionCheck[] = [];

  const run = (c: Condition): boolean => {
    const actual = facts[c.fact];
    const passed = check(c, actual);
    checks.push({ fact: c.fact, op: c.op, expected: c.value, actual, passed });
    return passed;
  };

  // `all` may short-circuit (every() stops at the first failure — the trail
  // shows how far it got, which is itself explanatory)...
  const allPassed = (input.all ?? []).every(run);
  const anyList = input.any ?? [];
  // ...but `any` must NOT short-circuit: map() evaluates every branch so the
  // dry-run trail is complete. "It matched because b passed" is only half an
  // explanation if nobody can see whether a and c passed too.
  const anyPassed = anyList.length === 0 || anyList.map(run).includes(true);

  // absent `all` is vacuously true (every() on []), absent `any` likewise —
  // so `{}` matches everything. A trigger-only rule ("on every
  // invoices.overdue, do X") is legitimate; the trigger is the filter.
  return { matched: allPassed && anyPassed, checks };
}

function check(c: Condition, actual: unknown): boolean {
  // FAIL CLOSED on missing/unresolved facts — for EVERY operator, including
  // the negative ones. This is the evaluator's most important line. Without
  // it, `zone != 'restricted'` would pass when the zone fact simply had no
  // answer — a missing fact would silently WAIVE a check, and the rules most
  // likely to misfire would be exactly the protective ones. A fact that
  // can't be resolved means the rule can't be satisfied, full stop.
  if (actual === null || actual === undefined) return false;
  switch (c.op) {
    case '==':
      // strict equality, no coercion: '5' == 5 is false here on purpose —
      // coercion bugs in a rules engine surface as automations misfiring in
      // production, the least debuggable place possible
      return actual === c.value;
    case '!=':
      return actual !== c.value;
    case '>':
    case '>=':
    case '<':
    case '<=': {
      // numeric ops demand numbers on BOTH sides — a string fact against a
      // numeric threshold fails closed rather than comparing lexically
      if (typeof actual !== 'number' || typeof c.value !== 'number') return false;
      if (c.op === '>') return actual > c.value;
      if (c.op === '>=') return actual >= c.value;
      if (c.op === '<') return actual < c.value;
      return actual <= c.value;
    }
    case 'contains':
      // two shapes, one intent: substring for strings (case-insensitive —
      // rule authors type 'acme', data says 'Acme Corp'), membership for
      // arrays (exact — tags are identifiers, not prose)
      return typeof actual === 'string' && typeof c.value === 'string'
        ? actual.toLowerCase().includes(c.value.toLowerCase())
        : Array.isArray(actual) && actual.includes(c.value);
    case 'in':
      // the mirror of contains-for-arrays: is the FACT one of the listed
      // values — the idiomatic way to write status ∈ {open, review}
      return Array.isArray(c.value) && c.value.includes(actual as string | number);
  }
}
