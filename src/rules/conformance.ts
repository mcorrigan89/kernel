// ═══ Conformance vectors: the evaluator's behavior, as DATA ═════════════════
//
// Every vector documents a DECISION, not an example. They live as exported
// data — separate from the spec that runs them — because the point is that a
// second implementation can be held to exactly this list: the browser build
// a rule-preview UI ships, a database-side evaluator, a port to another
// language. A spec full of inline expectations cannot be reused that way.
//
// If a vector's expectation ever needs to change, that is a BREAKING change
// to rule semantics — stored rules will fire differently — and deserves the
// same ceremony as a wire-format break. (It has happened once, deliberately:
// the recursive-grammar adoption changed any([]) from vacuously-true to
// false, equality from identity to structural, and contains-on-strings from
// case-insensitive to case-sensitive.)
//
// Pure layer: this file imports types only.

import type { Conditions, Facts } from './conditions.js';

export interface ConformanceVector {
  name: string;
  conditions: Conditions;
  facts: Facts;
  expected: boolean;
}

export const CONFORMANCE_VECTORS: ConformanceVector[] = [
  // ── identities ──────────────────────────────────────────────────────────
  {
    name: 'all([]) is true — the trigger-only rule convention: "no requirements" means always',
    conditions: { all: [] },
    facts: {},
    expected: true,
  },
  {
    name: 'any([]) is FALSE — the standard identity (some of nothing is nothing); an empty any can never be satisfied',
    conditions: { any: [] },
    facts: {},
    expected: false,
  },
  {
    name: 'all and any in ONE group compose with AND — every all-condition and at least one any-condition',
    conditions: {
      all: [{ fact: 'a', op: '==', value: 1 }],
      any: [
        { fact: 'b', op: '==', value: 2 },
        { fact: 'c', op: '==', value: 3 },
      ],
    },
    facts: { a: 1, b: 9, c: 3 },
    expected: true,
  },
  {
    name: 'a failing all cannot be rescued by a passing any',
    conditions: {
      all: [{ fact: 'a', op: '==', value: 1 }],
      any: [{ fact: 'b', op: '==', value: 2 }],
    },
    facts: { a: 0, b: 2 },
    expected: false,
  },

  // ── nesting and negation ────────────────────────────────────────────────
  {
    name: 'groups nest: all[X, any[Y, Z]] expresses X AND (Y OR Z)',
    conditions: {
      all: [
        { fact: 'total', op: '>', value: 100 },
        {
          any: [
            { fact: 'shipping', op: '==', value: 'overnight' },
            { fact: 'rush', op: '==', value: true },
          ],
        },
      ],
    },
    facts: { total: 150, shipping: 'ground', rush: true },
    expected: true,
  },
  {
    name: 'not negates its child',
    conditions: { not: { fact: 'status', op: '==', value: 'closed' } },
    facts: { status: 'open' },
    expected: true,
  },
  {
    name: 'CAUTION — not flips a fail-closed leaf: not(zone == x) is TRUE when zone never resolved. Guard with exists when absence must not satisfy.',
    conditions: { not: { fact: 'zone', op: '==', value: 'restricted' } },
    facts: {},
    expected: true,
  },
  {
    name: 'the absence idiom: not(exists) matches only when the fact is truly unresolved',
    conditions: { not: { fact: 'archived', op: 'exists' } },
    facts: {},
    expected: true,
  },

  // ── exists: the ONE operator with an opinion about absence ──────────────
  {
    name: 'exists is true for a resolved fact — including falsy values like 0, "" and false',
    conditions: { all: [{ fact: 'count', op: 'exists' }] },
    facts: { count: 0 },
    expected: true,
  },
  {
    name: 'exists treats null as absent — null means "could not be resolved"',
    conditions: { all: [{ fact: 'status', op: 'exists' }] },
    facts: { status: null },
    expected: false,
  },

  // ── fail-closed on absence, for every other operator ────────────────────
  {
    name: 'a missing fact fails == rather than throwing',
    conditions: { all: [{ fact: 'nope', op: '==', value: 1 }] },
    facts: {},
    expected: false,
  },
  {
    name: 'a missing fact fails != too — a fact with no answer must never waive a check',
    conditions: { all: [{ fact: 'zone', op: '!=', value: 'restricted' }] },
    facts: {},
    expected: false,
  },

  // ── equality is STRUCTURAL, never coercing ──────────────────────────────
  {
    name: '"5" does not equal 5 — no coercion, ever',
    conditions: { all: [{ fact: 'n', op: '==', value: 5 }] },
    facts: { n: '5' },
    expected: false,
  },
  {
    name: 'arrays compare structurally: [1,2] equals [1,2]',
    conditions: { all: [{ fact: 'pair', op: '==', value: [1, 2] }] },
    facts: { pair: [1, 2] },
    expected: true,
  },
  {
    name: 'objects compare structurally',
    conditions: { all: [{ fact: 'address', op: '==', value: { city: 'Springfield' } }] },
    facts: { address: { city: 'Springfield' } },
    expected: true,
  },

  // ── ordering: numbers, dates, strings — mixed types fail closed ─────────
  {
    name: 'numbers order numerically',
    conditions: { all: [{ fact: 'n', op: '>=', value: 5 }] },
    facts: { n: 5 },
    expected: true,
  },
  {
    name: 'ISO-8601 strings order as timestamps',
    conditions: { all: [{ fact: 'due', op: '<', value: '2026-02-01' }] },
    facts: { due: '2026-01-15T10:00:00Z' },
    expected: true,
  },
  {
    name: "the Date.parse trap, closed: '10' > 9 is FALSE — only ISO-shaped strings become timestamps; '10' stays a string and a string never orders against a number",
    conditions: { all: [{ fact: 'n', op: '>', value: 9 }] },
    facts: { n: '10' },
    expected: false,
  },
  {
    name: 'non-ISO strings order lexicographically',
    conditions: { all: [{ fact: 'name', op: '<', value: 'b' }] },
    facts: { name: 'apple' },
    expected: true,
  },

  // ── contains: two shapes, one intent ────────────────────────────────────
  {
    name: 'contains on a string fact is CASE-SENSITIVE substring — normalize in your fact resolver if you want looser matching',
    conditions: { all: [{ fact: 'name', op: 'contains', value: 'ACME' }] },
    facts: { name: 'Acme Corp' },
    expected: false,
  },
  {
    name: 'contains on an array fact is structural membership — objects in lists match by shape',
    conditions: { all: [{ fact: 'tags', op: 'contains', value: { kind: 'rush' } }] },
    facts: { tags: [{ kind: 'rush' }, { kind: 'gift' }] },
    expected: true,
  },

  // ── in ──────────────────────────────────────────────────────────────────
  {
    name: 'in is value-list membership, compared structurally',
    conditions: { all: [{ fact: 'status', op: 'in', value: ['open', 'review'] }] },
    facts: { status: 'review' },
    expected: true,
  },
  {
    name: 'in with a non-array value fails closed rather than throwing',
    conditions: { all: [{ fact: 'status', op: 'in', value: 'open' }] },
    facts: { status: 'open' },
    expected: false,
  },

  // ── malformed leaves fail closed — for EVERY operator ───────────────────
  {
    name: 'a comparison with a missing value is malformed, not a wildcard: == fails',
    conditions: { all: [{ fact: 'n', op: '==' } as never] },
    facts: { n: 5 },
    expected: false,
  },
  {
    name: 'a comparison with a missing value fails != too — without this, a bare != would match every resolved fact',
    conditions: { all: [{ fact: 'n', op: '!=' } as never] },
    facts: { n: 5 },
    expected: false,
  },

  // ── numeric edges ────────────────────────────────────────────────────────
  {
    name: 'NaN equals nothing — including itself',
    conditions: { all: [{ fact: 'n', op: '==', value: Number.NaN }] },
    facts: { n: Number.NaN },
    expected: false,
  },
  {
    name: 'non-finite numbers never order: Infinity > 1 is false (comparable() requires finite)',
    conditions: { all: [{ fact: 'n', op: '>', value: 1 }] },
    facts: { n: Number.POSITIVE_INFINITY },
    expected: false,
  },

  // ── structural equality: the honest limitations ──────────────────────────
  {
    name: 'object equality is KEY-ORDER-SENSITIVE (JSON.stringify semantics) — {a,b} ≠ {b,a}; normalize in your resolver if order varies',
    conditions: { all: [{ fact: 'obj', op: '==', value: { a: 1, b: 2 } }] },
    facts: { obj: { b: 2, a: 1 } },
    expected: false,
  },
  {
    name: 'a Date fact never EQUALS an ISO string value (equality is structural, not coercing)…',
    conditions: { all: [{ fact: 'due', op: '==', value: '2026-01-15T00:00:00.000Z' }] },
    facts: { due: new Date('2026-01-15T00:00:00.000Z') },
    expected: false,
  },
  {
    name: '…but a Date fact ORDERS against an ISO string value (both become timestamps)',
    conditions: { all: [{ fact: 'due', op: '<=', value: '2026-01-15T00:00:00.000Z' }] },
    facts: { due: new Date('2026-01-15T00:00:00.000Z') },
    expected: true,
  },
  {
    name: 'an ISO-SHAPED but invalid string stays a string: "2026-99-99" orders lexicographically, not as a date',
    conditions: { all: [{ fact: 's', op: '>', value: '2026-98' }] },
    facts: { s: '2026-99-99' },
    expected: true,
  },

  // ── contains and negation edges ──────────────────────────────────────────
  {
    name: 'contains with the empty string is true for any string fact (substring semantics) — authoring layers should reject empty needles',
    conditions: { all: [{ fact: 'name', op: 'contains', value: '' }] },
    facts: { name: 'anything' },
    expected: true,
  },
  {
    name: 'double negation cancels: not(not(x)) is x',
    conditions: { not: { not: { fact: 'n', op: '==', value: 1 } } },
    facts: { n: 1 },
    expected: true,
  },

  // ── malformed nodes degrade, never crash ────────────────────────────────
  {
    name: 'an unrecognised node shape makes its branch false — a hand-edited or half-migrated rule row must not take down the chain',
    conditions: { all: [{} as never] },
    facts: {},
    expected: false,
  },
];
