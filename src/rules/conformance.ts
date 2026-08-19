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
// same ceremony as a wire-format break.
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
    name: 'empty conditions match — a trigger-only rule is legitimate; the trigger is the filter',
    conditions: {},
    facts: {},
    expected: true,
  },
  {
    name: 'all([]) is vacuously true — "no requirements" means always, not never',
    conditions: { all: [] },
    facts: {},
    expected: true,
  },
  {
    name: 'any([]) is vacuously true — an absent or empty `any` imposes nothing (differs from engines where any([]) is false)',
    conditions: { any: [] },
    facts: {},
    expected: true,
  },

  // ── fail-closed on absence ──────────────────────────────────────────────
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
  {
    name: 'null is "could not be resolved", and fails closed like absence',
    conditions: { all: [{ fact: 'zone', op: '==', value: 'restricted' }] },
    facts: { zone: null },
    expected: false,
  },

  // ── strictness ──────────────────────────────────────────────────────────
  {
    name: '== is strict — no coercion: "5" does not equal 5',
    conditions: { all: [{ fact: 'n', op: '==', value: 5 }] },
    facts: { n: '5' },
    expected: false,
  },
  {
    name: 'numeric ops need numbers on BOTH sides — a string fact fails closed, never compares lexically',
    conditions: { all: [{ fact: 'n', op: '>', value: 4 }] },
    facts: { n: '5' },
    expected: false,
  },
  {
    name: 'numeric comparison works when both sides are numbers',
    conditions: { all: [{ fact: 'n', op: '>=', value: 5 }] },
    facts: { n: 5 },
    expected: true,
  },

  // ── contains: two shapes, one intent ────────────────────────────────────
  {
    name: 'contains on a string fact is case-insensitive substring',
    conditions: { all: [{ fact: 'name', op: 'contains', value: 'ACME' }] },
    facts: { name: 'Acme Corp' },
    expected: true,
  },
  {
    name: 'contains on an array fact is exact membership — tags are identifiers, not prose',
    conditions: { all: [{ fact: 'tags', op: 'contains', value: 'Rush' }] },
    facts: { tags: ['rush'] },
    expected: false,
  },

  // ── in ──────────────────────────────────────────────────────────────────
  {
    name: 'in is value-list membership',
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

  // ── composition ─────────────────────────────────────────────────────────
  {
    name: 'all AND any compose: every `all` must hold and at least one `any`',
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
    name: 'a failing `all` cannot be rescued by a passing `any`',
    conditions: {
      all: [{ fact: 'a', op: '==', value: 1 }],
      any: [{ fact: 'b', op: '==', value: 2 }],
    },
    facts: { a: 0, b: 2 },
    expected: false,
  },
];
