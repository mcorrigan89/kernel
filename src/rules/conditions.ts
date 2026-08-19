// ═══ The condition AST + evaluator — the PURE layer ═════════════════════════
//
// Conditions are DATA: a typed, RECURSIVE JSON AST. That one decision —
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
//   4. EXPLANATION — the evaluation trail (every leaf check, its inputs, its
//                    verdict) is stored, so "why did/didn't this fire?" has
//                    a precise answer
//
// THE GRAMMAR — four node shapes, freely nested:
//
//   { fact, op, value }        a comparison leaf
//   { fact, op: 'exists' }     the ONE operator with an opinion about absence
//   { all?: [...], any?: [...] }  a group: every `all` child AND at least one
//                                 `any` child (both keys may co-occur)
//   { not: <node> }            negation
//
// Recursion is bounded (depth cap in the evaluator, array caps in the
// schema). Builder UIs that want a simpler authoring surface expose the flat
// subset — the typed registry (facts.ts) does exactly that — the grammar
// permitting depth doesn't force any UI to render it.
//
// SEMANTICS worth stating (pinned as CONFORMANCE_VECTORS — change one there
// and you have made a breaking change to what stored rules mean):
//   · fail closed on absence: a missing/null fact fails every operator —
//     including '!=' — except `exists`. NOTE the negation interplay: `not`
//     flips a fail-closed leaf, so not(x == v) is TRUE when x never
//     resolved; guard with exists when absence must not satisfy.
//   · all([]) is true (trigger-only rules); any([]) is FALSE (the standard
//     identity — some of nothing is nothing).
//   · equality is STRUCTURAL (arrays/objects by shape, Dates by time) and
//     never coerces: '5' ≠ 5.
//   · ordering compares numbers, Dates, and ISO-8601-shaped strings as
//     timestamps; other strings lexicographically; mixed types fail closed.
//     Only ISO-shaped strings become timestamps — Date.parse reads '10' as
//     a year, which once silently turned '10' > 9 into a numeric comparison.
//   · contains: case-sensitive substring on strings, structural membership
//     on arrays. Normalize case in your fact resolver if you want looser
//     string matching.
//
// Operator spellings: canonical ops are symbols ('==', '>', …); the word
// aliases ('eq', 'gt', …) are ACCEPTED at parse time and normalized — so
// rules authored under word-op grammars parse without a converter.
//
// IMPORT HYGIENE — this file (and rule.ts) imports zod and NOTHING else, so
// it runs anywhere: the same evaluator that fires automations server-side
// can drive live rule-preview in a browser. Keep it that way — no kernel
// imports, no node builtins.

import { z } from 'zod';

/** canonical comparison operators (exists is its own leaf shape) */
export type ComparisonOp = '==' | '!=' | '>' | '>=' | '<' | '<=' | 'contains' | 'in';

const OP_ALIASES: Record<string, ComparisonOp> = {
  eq: '==',
  ne: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

export const conditionOp = z
  .enum(['==', '!=', '>', '>=', '<', '<=', 'contains', 'in', 'eq', 'ne', 'gt', 'gte', 'lt', 'lte'])
  .transform((op): ComparisonOp => OP_ALIASES[op] ?? (op as ComparisonOp));

export interface ComparisonCondition {
  fact: string;
  op: ComparisonOp;
  value?: unknown;
}

export interface ExistsCondition {
  fact: string;
  op: 'exists';
}

export interface GroupCondition {
  all?: Conditions[] | undefined;
  any?: Conditions[] | undefined;
}

export interface NotCondition {
  not: Conditions;
}

export type Conditions = ComparisonCondition | ExistsCondition | GroupCondition | NotCondition;
export type Condition = Conditions;

const existsCondition = z.object({
  fact: z.string().min(1).describe("A fact name, e.g. 'invoice.total_cents'"),
  op: z.literal('exists').describe('True iff the fact resolved (null/undefined = absent)'),
});

const comparisonCondition = z.object({
  fact: z.string().min(1).describe("A fact name, e.g. 'invoice.total_cents' or 'event.status'"),
  op: conditionOp,
  value: z.unknown().describe('Compared structurally — arrays and objects match by shape'),
});

export const condition: z.ZodType<Conditions> = z.lazy(() =>
  z.union([
    existsCondition,
    comparisonCondition,
    z.object({ not: condition }),
    z
      .object({
        all: z.array(condition).max(20).optional().describe('Every condition must hold'),
        any: z
          .array(condition)
          .max(20)
          .optional()
          .describe('At least one must hold (empty = never)'),
      })
      .refine((group) => group.all !== undefined || group.any !== undefined, {
        message: 'a group needs all, any, or both',
      }),
  ]),
) as z.ZodType<Conditions>;

/** the root of a rule's conditions — any node shape; the trigger-only
 *  convention is `{ all: [] }` (matches always) */
export const conditions = condition;

/** One row of the evaluation trail: a LEAF check, what the fact actually
 *  resolved to, and the verdict. `actual` is recorded RAW — null/undefined
 *  in the trail is how an explanation distinguishes "could not be resolved"
 *  from "resolved and didn't match". Group/not nodes contribute no rows;
 *  the trail is the flat list of every leaf that ran. */
export interface ConditionCheck {
  fact: string;
  op: ComparisonOp | 'exists';
  expected: unknown;
  actual: unknown;
  passed: boolean;
}

export interface Evaluation {
  matched: boolean;
  /** the complete working — every leaf check that ran, in evaluation order */
  checks: ConditionCheck[];
}

/** The fact bag: whatever the resolver produced for this occurrence. Values
 *  are unknown on purpose — type discipline lives in the operators, which
 *  fail closed on mismatches rather than coercing. */
export type Facts = Record<string, unknown>;

/** recursion bound: a stored document must never be able to blow the stack */
const MAX_DEPTH = 16;

// The evaluator is deliberately boring: deterministic, no wall clock, no
// randomness, no I/O — facts come in, a verdict and its complete working
// come out. Same facts, same verdict, forever: that determinism is what
// makes dry-run honest and stored trails trustworthy as audit evidence.
//
// It is also TOTAL: malformed nodes, unknown ops, and over-deep nesting make
// their branch false — every caller is reacting to something that already
// happened and cannot be retried into correctness.
//
// NO SHORT-CIRCUITS: every branch of every group evaluates even after the
// verdict is decided, so the trail is complete — "it matched because b
// passed" is only half an explanation if nobody can see whether a and c
// passed too.
export function evaluate(input: Conditions, facts: Facts): Evaluation {
  const checks: ConditionCheck[] = [];
  // over-deep nesting poisons the WHOLE evaluation, not one branch — a
  // branch-local false would be flipped back by enclosing `not`s
  let truncated = false;

  const walk = (node: Conditions, depth: number): boolean => {
    if (depth > MAX_DEPTH) {
      truncated = true;
      return false;
    }
    if (typeof node !== 'object' || node === null) return false;

    if ('not' in node) return !walk((node as NotCondition).not, depth + 1);

    if ('fact' in node) {
      const leaf = node as ComparisonCondition | ExistsCondition;
      const actual = facts[leaf.fact];
      const passed = check(leaf, actual);
      checks.push({
        fact: leaf.fact,
        op: leaf.op,
        expected: 'value' in leaf ? leaf.value : undefined,
        actual,
        passed,
      });
      return passed;
    }

    if ('all' in node || 'any' in node) {
      const group = node as GroupCondition;
      // a group whose key is not an array is malformed — fail the branch
      // (the totality guard the schema provides for parsed rules, restated
      // here because evaluate() also accepts hand-built nodes)
      if (group.all !== undefined && !Array.isArray(group.all)) return false;
      if (group.any !== undefined && !Array.isArray(group.any)) return false;
      // map, not every/some — evaluate ALL children for the complete trail
      const allResults = (group.all ?? []).map((child) => walk(child, depth + 1));
      const allPassed = allResults.every(Boolean);
      const anyPassed =
        group.any === undefined
          ? true
          : group.any.map((child) => walk(child, depth + 1)).includes(true);
      return allPassed && anyPassed;
    }

    return false; // unrecognised node shape — degrade, never crash
  };

  const matched = walk(input, 0);
  return { matched: matched && !truncated, checks };
}

function check(leaf: ComparisonCondition | ExistsCondition, actual: unknown): boolean {
  // `exists` is the only operator with an opinion about absence; every other
  // one FAILS CLOSED against a fact that is not there — including '!=',
  // because a missing fact must never waive a check.
  if (leaf.op === 'exists') return actual !== undefined && actual !== null;
  if (actual === undefined || actual === null) return false;
  // a comparison with no value is malformed, not a wildcard — without this,
  // {fact, op: '!='} with a missing value would match every resolved fact
  if (!('value' in leaf) || leaf.value === undefined) return false;
  const value = (leaf as ComparisonCondition).value;

  switch (leaf.op) {
    case '==':
      return equals(actual, value);
    case '!=':
      return !equals(actual, value);
    case 'in':
      return Array.isArray(value) && value.some((entry) => equals(actual, entry));
    case 'contains':
      // structural membership for arrays; CASE-SENSITIVE substring for strings
      if (Array.isArray(actual)) return actual.some((entry) => equals(entry, value));
      return typeof actual === 'string' && typeof value === 'string' && actual.includes(value);
    case '>':
    case '>=':
    case '<':
    case '<=':
      return ordered(leaf.op, actual, value);
    default:
      return false; // unknown op (a rule from a future grammar) — fail closed
  }
}

/** Structural for arrays and plain objects; Dates by time; identity otherwise. */
function equals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    // cyclic — not equal to any finite literal, and certainly not a crash
    return false;
  }
}

/**
 * Numbers and Dates compare by value; ISO-8601-shaped strings as timestamps;
 * other strings lexicographically. Mixed types are NOT coerced — '10' > 9 is
 * false rather than true, because an author who compared a string to a
 * number made a mistake, and silently guessing which they meant produces a
 * rule that fires unpredictably.
 */
function ordered(op: '>' | '>=' | '<' | '<=', actual: unknown, value: unknown): boolean {
  const left = comparable(actual);
  const right = comparable(value);
  if (left === null || right === null || typeof left !== typeof right) return false;

  switch (op) {
    case '>':
      return left > right;
    case '>=':
      return left >= right;
    case '<':
      return left < right;
    case '<=':
      return left <= right;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function comparable(value: unknown): number | string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    // Only ISO-8601-shaped strings become timestamps. Date.parse is far more
    // permissive — it reads '10' as a year — which once silently turned
    // '10' > 9 into a NUMERIC comparison. Anything else stays a string.
    if (ISO_DATE.test(value)) {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return value;
  }
  return null;
}
