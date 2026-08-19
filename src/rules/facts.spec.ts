import { describe, expect, it } from 'vitest';
import { evaluate } from './conditions.js';
import {
  asConditions,
  defineFacts,
  factDescriptors,
  factsFrom,
  rulesFrom,
  type ConditionOf,
  type FactsOf,
} from './facts.js';

const orderFacts = defineFacts({
  'order.total_cents': { type: 'number', label: 'Order total', description: 'Total in cents' },
  'order.shipping': { type: 'string', label: 'Shipping tier', description: 'ground | overnight' },
  'order.rush': { type: 'boolean', label: 'Rush flag', description: 'Marked rush at checkout' },
  'order.tags': { type: 'string[]', label: 'Tags', description: 'Freeform labels' },
});

describe('defineFacts — the compile-time layer', () => {
  it('legal conditions compile and evaluate; the types mirror the evaluator', () => {
    const conditions: { all: ConditionOf<typeof orderFacts>[] } = {
      all: [
        { fact: 'order.total_cents', op: '>', value: 100_00 },
        { fact: 'order.shipping', op: 'contains', value: 'night' },
        { fact: 'order.rush', op: '==', value: true },
        { fact: 'order.tags', op: 'contains', value: 'gift' },
        { fact: 'order.total_cents', op: 'in', value: [100_00, 200_00] },
      ],
    };
    const verdict = evaluate(asConditions(conditions), {
      'order.total_cents': 200_00,
      'order.shipping': 'overnight',
      'order.rush': true,
      'order.tags': ['gift'],
    });
    expect(verdict.matched).toBe(true);
  });

  it('illegal conditions fail to COMPILE — the autocomplete contract', () => {
    // @ts-expect-error — typo'd fact name
    const typo: ConditionOf<typeof orderFacts> = { fact: 'order.total_cent', op: '>', value: 1 };
    // @ts-expect-error — '>' is not a string op
    const wrongOp: ConditionOf<typeof orderFacts> = { fact: 'order.shipping', op: '>', value: 5 };
    // @ts-expect-error — numeric fact, string value
    const wrongValue: ConditionOf<typeof orderFacts> = {
      fact: 'order.total_cents',
      op: '==',
      value: 'x',
    };
    // @ts-expect-error — in-list elements must match the fact type
    const wrongList: ConditionOf<typeof orderFacts> = {
      fact: 'order.total_cents',
      op: 'in',
      value: ['a'],
    };
    // @ts-expect-error — boolean facts support only == and !=
    const boolOp: ConditionOf<typeof orderFacts> = {
      fact: 'order.rush',
      op: 'contains',
      value: true,
    };
    void [typo, wrongOp, wrongValue, wrongList, boolOp];
    expect(true).toBe(true);
  });

  it('rulesFrom returns plain RuleLike[] — hardcoded and stored rules are indistinguishable', () => {
    const rules = rulesFrom(orderFacts, [
      {
        id: 'p1',
        name: 'flag big rush orders',
        definition: {
          conditions: { all: [{ fact: 'order.total_cents', op: '>', value: 100_00 }] },
          actions: [{ command: 'orders.flag_for_review', input: { reason: 'policy' } }],
        },
      },
    ]);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.id).toBe('p1');
    expect(rules[0]!.definition).toHaveProperty('conditions');
  });

  it('factsFrom forces a source shape to conform to the registry — totally', () => {
    interface Order {
      totalCents: number;
      shipping?: string;
      rush: boolean;
      tags: string[];
    }
    const orderToFacts = factsFrom(orderFacts, (order: Order) => ({
      'order.total_cents': order.totalCents,
      'order.shipping': order.shipping ?? null, // null = "could not resolve", said explicitly
      'order.rush': order.rush,
      'order.tags': order.tags,
    }));

    expect(orderToFacts({ totalCents: 250_00, rush: true, tags: ['gift'] })).toEqual({
      'order.total_cents': 250_00,
      'order.shipping': null,
      'order.rush': true,
      'order.tags': ['gift'],
    });

    // the compile contract: missing fact, wrong type, unregistered key
    // @ts-expect-error — 'order.rush' missing: the mapper must be TOTAL (say null, don't omit)
    factsFrom(orderFacts, (o: Order) => ({
      'order.total_cents': o.totalCents,
      'order.shipping': null,
      'order.tags': o.tags,
    }));
    // @ts-expect-error — string into a numeric fact
    factsFrom(orderFacts, (o: Order) => ({
      'order.total_cents': String(o.totalCents),
      'order.shipping': null,
      'order.rush': o.rush,
      'order.tags': o.tags,
    }));
    // unregistered keys: excess-property checking fires on direct annotation
    // (through factsFrom's generic return inference it does not — annotate
    // hand-built bags with FactsOf to get this check)
    const bag: FactsOf<typeof orderFacts> = {
      'order.total_cents': 1,
      'order.shipping': null,
      'order.rush': true,
      'order.tags': [],
      // @ts-expect-error — 'order.color' is not a registered fact
      'order.color': 'red',
    };
    void bag;
  });

  it('FactsOf types a hand-written bag (dry-run occurrences) the same way', () => {
    const occurrence: FactsOf<typeof orderFacts> = {
      'order.total_cents': 250_00,
      'order.shipping': 'overnight',
      'order.rush': false,
      'order.tags': [],
    };
    const verdict = evaluate(
      asConditions<typeof orderFacts>({
        all: [{ fact: 'order.total_cents', op: '>', value: 100_00 }],
      }),
      occurrence,
    );
    expect(verdict.matched).toBe(true);
  });

  it('factDescriptors renders the registry for UIs and agents', () => {
    expect(factDescriptors(orderFacts)).toContainEqual({
      name: 'order.total_cents',
      label: 'Order total',
      type: 'number',
      description: 'Total in cents',
    });
    expect(factDescriptors(orderFacts)).toHaveLength(4);
  });
});
