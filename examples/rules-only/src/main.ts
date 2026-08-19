// Rules WITHOUT the kernel: the pure layer standing alone. This file imports
// the condition AST, the rule schemas, and the evaluator — and nothing else:
// no buses, no catalog, no events. The same code runs in a browser (it is
// zod-only by design), which is exactly how a rule-builder UI shows a LIVE
// preview of what a draft rule would do before anyone saves it.
//
// Run it:   pnpm --filter example-rules-only start
//
// Compare with examples/automations — the full governed engine. What's
// missing here is deliberate: no dispatch, no identity, no audit trail. The
// pure layer JUDGES; only the kernel-coupled engine ACTS.

import {
  defineFacts,
  evaluate,
  factDescriptors,
  factsFrom,
  rulesFrom,
  ruleSchema,
  type FactsOf,
} from '@mcorrigan89/kernel/rules';

// ── 0. The typed fact registry: IDE autocomplete for hardcoded rules ────────
// One definition drives everything: `fact:` autocompletes to these names,
// `op:` narrows to what each fact's type supports, and a mismatched value
// is a compile error — try changing '>' to 'contains' below.
const orderFacts = defineFacts({
  'order.total_cents': { type: 'number', label: 'Order total', description: 'Total in cents' },
  'order.shipping': {
    type: 'string',
    label: 'Shipping tier',
    description: "'ground' | 'overnight'",
  },
  'order.tags': { type: 'string[]', label: 'Tags', description: 'Freeform labels' },
});

// policy-as-code: hardcoded rules, type-checked against the registry,
// reviewed in PRs — indistinguishable from stored rules to any RuleStore
const POLICY = rulesFrom(orderFacts, [
  {
    id: 'policy-big-orders',
    name: 'big orders always get reviewed',
    definition: {
      conditions: { all: [{ fact: 'order.total_cents', op: '>', value: 10_000_00 }] },
      actions: [{ command: 'orders.flag_for_review', input: { reason: 'amount policy' } }],
    },
  },
]);
console.log(`policy rules (hardcoded, typed): ${POLICY.map((rule) => rule.name).join(', ')}`);
// ...and the SAME registry renders for builder UIs and agent prompts:
console.log(
  'fact vocabulary:',
  factDescriptors(orderFacts)
    .map((fact) => `${fact.name} (${fact.type})`)
    .join(', '),
  '\n',
);

// ── 1. Authoring: a rule is a DOCUMENT, validated before it exists ──────────
// An LLM or a form-builder UI produces this value; ruleSchema.parse is the
// gate. An invalid rule never gets saved — there is nothing to "run".
const draft = ruleSchema.parse({
  name: 'flag pricey rush orders',
  trigger: 'orders.placed',
  definition: {
    conditions: {
      all: [{ fact: 'order.total_cents', op: '>', value: 100_00 }],
      any: [
        { fact: 'order.shipping', op: '==', value: 'overnight' },
        { fact: 'order.tags', op: 'contains', value: 'rush' },
      ],
    },
    actions: [{ command: 'orders.flag_for_review', input: { reason: 'pricey rush order' } }],
  },
});
console.log(`authored: "${draft.name}" on ${draft.trigger}\n`);

// ── 2. Dry run: judge historical occurrences, show the working ──────────────
// Occurrences are TYPED against the registry too (FactsOf): every fact must
// appear (unresolved is said as `null`, never omitted), with its declared
// type — so the dry-run fixtures can't drift from the vocabulary either.
const occurrences: { label: string; facts: FactsOf<typeof orderFacts> }[] = [
  {
    label: 'big overnight order',
    facts: { 'order.total_cents': 250_00, 'order.shipping': 'overnight', 'order.tags': [] },
  },
  {
    label: 'big order, tagged rush',
    facts: {
      'order.total_cents': 180_00,
      'order.shipping': 'ground',
      'order.tags': ['rush', 'gift'],
    },
  },
  {
    label: 'big but unhurried',
    facts: { 'order.total_cents': 150_00, 'order.shipping': 'ground', 'order.tags': [] },
  },
  {
    label: 'cheap overnight order',
    facts: { 'order.total_cents': 20_00, 'order.shipping': 'overnight', 'order.tags': [] },
  },
  // the fail-closed case: the shipping fact never resolved — `null` is the
  // explicit "no answer". Even an `==` that WOULD have matched can't — and
  // more importantly, a `!=` could never sneak through on a missing answer.
  {
    label: 'shipping fact unresolved',
    facts: { 'order.total_cents': 250_00, 'order.shipping': null, 'order.tags': [] },
  },
];

// In a real app the bag comes from an entity/DTO through a typed ADAPTER —
// factsFrom forces the mapping to be total and correctly typed, so renaming
// a fact breaks the adapter (and every hardcoded rule) at compile time:
interface Order {
  totalCents: number;
  shipping?: string;
  tags: string[];
}
const orderToFacts = factsFrom(orderFacts, (order: Order) => ({
  'order.total_cents': order.totalCents,
  'order.shipping': order.shipping ?? null,
  'order.tags': order.tags,
}));
occurrences.push({
  label: 'via the typed adapter (entity → facts)',
  facts: orderToFacts({ totalCents: 300_00, shipping: 'overnight', tags: [] }) as FactsOf<
    typeof orderFacts
  >,
});

for (const { label, facts } of occurrences) {
  const verdict = evaluate(draft.definition.conditions, facts);
  console.log(`${verdict.matched ? '✔ MATCH  ' : '✘ no match'}  ${label}`);
  // the trail is the explanation: every check, what the fact resolved to,
  // and its verdict — `actual: undefined` reads as "could not be resolved"
  for (const check of verdict.checks) {
    const actual = check.actual === undefined ? '(unresolved)' : JSON.stringify(check.actual);
    console.log(
      `    ${check.fact} ${check.op} ${JSON.stringify(check.expected)}  ·  actual ${actual}  →  ${check.passed}`,
    );
  }
}

// ── 3. What the pure layer will NOT do ──────────────────────────────────────
// draft.definition.actions is data we can display ("this would flag the
// order for review") but not execute — there is no bus here. Executing it
// with governance (cataloged commands only, entitlements, audit, hop caps)
// is the AutomationEngine's job: see examples/automations.
console.log(
  `\nif matched, this rule WOULD: ${draft.definition.actions
    .map((action) => action.command)
    .join(', ')} — but judging and acting are different layers.`,
);
