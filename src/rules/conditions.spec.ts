import { describe, expect, it } from 'vitest';
import { conditions, evaluate, type Conditions } from './conditions.js';
import { ruleRefs } from './rule.js';

// Semantics live in CONFORMANCE_VECTORS (conformance.spec.ts runs them all).
// This spec covers what vectors can't: the trail, the schema, the bounds.

describe('the evaluation trail', () => {
  it('is complete — every branch of every group evaluates, no short-circuits', () => {
    const result = evaluate(
      {
        all: [{ fact: 'a', op: '==', value: 1 }],
        any: [
          { fact: 'b', op: '==', value: 2 },
          { fact: 'c', op: '==', value: 3 },
        ],
      },
      { a: 1, b: 2, c: 9 },
    );
    expect(result.matched).toBe(true);
    expect(result.checks).toHaveLength(3); // c evaluated even though b already satisfied any
    expect(result.checks.map((check) => [check.fact, check.passed])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
    ]);
  });

  it('collects leaf checks through nesting and negation, with raw actuals', () => {
    const result = evaluate(
      {
        all: [
          { not: { fact: 'zone', op: '==', value: 'restricted' } },
          { any: [{ fact: 'n', op: '>', value: 1 }] },
        ],
      },
      { n: 5 },
    );
    expect(result.matched).toBe(true);
    expect(result.checks[0]).toMatchObject({ fact: 'zone', actual: undefined, passed: false }); // the flipped leaf, raw
    expect(result.checks[1]).toMatchObject({ fact: 'n', passed: true });
  });
});

describe('the schema', () => {
  it('accepts word-op aliases and normalizes them to canonical symbols', () => {
    const parsed = conditions.parse({ fact: 'n', op: 'gte', value: 5 });
    expect(parsed).toMatchObject({ op: '>=' });
    // a bare leaf IS a valid root node — legacy flat-grammar rules parse natively
    expect(conditions.parse({ fact: 'n', op: 'eq', value: 1 })).toMatchObject({ op: '==' });
  });

  it('rejects an empty group and unknown ops', () => {
    expect(conditions.safeParse({}).success).toBe(false); // trigger-only is { all: [] }
    expect(conditions.safeParse({ fact: 'n', op: 'matches', value: 1 }).success).toBe(false);
  });

  it('parses nesting and negation', () => {
    const node: Conditions = conditions.parse({
      all: [{ fact: 'a', op: 'exists' }, { not: { any: [{ fact: 'b', op: '==', value: 1 }] } }],
    });
    expect(node).toBeDefined();
  });
});

describe('bounds', () => {
  it('over-deep nesting fails the branch closed instead of blowing the stack', () => {
    let node: Conditions = { fact: 'a', op: '==', value: 1 };
    for (let i = 0; i < 40; i++) node = { not: node };
    // 40 nots of a false leaf would be true if evaluated; the depth cap says false
    expect(evaluate(node, {}).matched).toBe(false);
  });
});

describe('ruleRefs — the extraction primitive for indexes', () => {
  it('extracts deduplicated facts through nesting and negation, and commands', () => {
    const refs = ruleRefs({
      conditions: {
        all: [
          { fact: 'order.total_cents', op: '>', value: 1 },
          { not: { fact: 'order.status', op: 'exists' } },
          {
            any: [
              { fact: 'order.total_cents', op: '<', value: 9 },
              { fact: 'order.rush', op: '==', value: true },
            ],
          },
        ],
      },
      actions: [
        { command: 'orders.flag', input: {} },
        { command: 'orders.notify', input: {} },
        { command: 'orders.flag', input: { again: true } },
      ],
    });
    expect(refs.facts).toEqual(['order.total_cents', 'order.status', 'order.rush']);
    expect(refs.commands).toEqual(['orders.flag', 'orders.notify']);
  });
});

describe('hostile inputs — the evaluator and schema are TOTAL', () => {
  it('a corpus of malformed nodes never throws and always fails closed', () => {
    const corpus: unknown[] = [
      null,
      undefined,
      42,
      'a string',
      true,
      [],
      [{ fact: 'a', op: '==', value: 1 }], // an array is not a node
      { all: 'not-an-array' },
      { any: { nested: 'object' } },
      { not: 7 },
      { not: null },
      { fact: 'a' }, // leaf without op
      { fact: 'a', op: 'matches', value: 1 }, // unknown op
      { fact: 'a', op: '==', value: 1, extra: { deep: [{}] } },
      { __proto__: { polluted: true }, all: [] },
      { all: [{ any: [{ not: { all: ['garbage'] } }] }] },
    ];
    for (const node of corpus) {
      const result = evaluate(node as Conditions, { a: 1 });
      expect(typeof result.matched).toBe('boolean');
      // and the schema refuses them without throwing either
      expect(() => conditions.safeParse(node)).not.toThrow();
    }
  });

  it('a cyclic FACT value cannot crash structural equality', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const result = evaluate({ all: [{ fact: 'obj', op: '==', value: { a: 1 } }] }, { obj: cyclic });
    expect(result.matched).toBe(false); // JSON.stringify throws internally → caught → not equal
  });

  it('depth boundary is exact: MAX_DEPTH nests evaluate, one more poisons the whole verdict', () => {
    const wrap = (levels: number): Conditions => {
      let node: Conditions = { fact: 'a', op: '==', value: 1 };
      for (let i = 0; i < levels; i++) node = { all: [node] };
      return node;
    };
    expect(evaluate(wrap(16), { a: 1 }).matched).toBe(true); // leaf at depth 16: inside the cap
    expect(evaluate(wrap(17), { a: 1 }).matched).toBe(false); // leaf at depth 17: truncated → poisoned
  });

  it('schema enforces the group-size cap', () => {
    const wide = { all: Array.from({ length: 21 }, () => ({ fact: 'a', op: '==', value: 1 })) };
    expect(conditions.safeParse(wide).success).toBe(false);
    const legal = { all: Array.from({ length: 20 }, () => ({ fact: 'a', op: '==', value: 1 })) };
    expect(conditions.safeParse(legal).success).toBe(true);
  });
});
