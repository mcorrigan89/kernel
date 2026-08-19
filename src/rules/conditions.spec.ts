import { describe, expect, it } from 'vitest';
import { evaluate, type Conditions } from './conditions.js';
import { ruleRefs } from './rule.js';

const cond = (fact: string, op: string, value: unknown) =>
  ({ fact, op, value }) as Conditions['all'] extends (infer T)[] | undefined ? T : never;

describe('evaluate — operators', () => {
  it('equality, inequality, and numeric comparisons', () => {
    const facts = { n: 5, s: 'open' };
    expect(evaluate({ all: [cond('s', '==', 'open')] }, facts).matched).toBe(true);
    expect(evaluate({ all: [cond('s', '!=', 'closed')] }, facts).matched).toBe(true);
    expect(
      evaluate(
        { all: [cond('n', '>', 4), cond('n', '>=', 5), cond('n', '<', 6), cond('n', '<=', 5)] },
        facts,
      ).matched,
    ).toBe(true);
    expect(evaluate({ all: [cond('n', '>', 5)] }, facts).matched).toBe(false);
  });

  it('numeric ops fail closed on type mismatches — no coercion', () => {
    expect(evaluate({ all: [cond('n', '>', 4)] }, { n: '5' }).matched).toBe(false);
    expect(evaluate({ all: [cond('n', '>', '4' as never)] }, { n: 5 }).matched).toBe(false);
  });

  it('contains: case-insensitive substring for strings, membership for arrays', () => {
    expect(
      evaluate({ all: [cond('name', 'contains', 'ACME')] }, { name: 'Acme Corp' }).matched,
    ).toBe(true);
    expect(
      evaluate({ all: [cond('tags', 'contains', 'urgent')] }, { tags: ['urgent', 'new'] }).matched,
    ).toBe(true);
    expect(evaluate({ all: [cond('tags', 'contains', 'urgent')] }, { tags: ['new'] }).matched).toBe(
      false,
    );
  });

  it('in: value-list membership', () => {
    expect(
      evaluate({ all: [cond('status', 'in', ['open', 'review'])] }, { status: 'review' }).matched,
    ).toBe(true);
    expect(evaluate({ all: [cond('status', 'in', ['open'])] }, { status: 'closed' }).matched).toBe(
      false,
    );
  });
});

describe('evaluate — fail-closed and composition', () => {
  it('missing facts fail EVERY operator — including the negative ones', () => {
    // without this, `zone != 'restricted'` would pass when the fact simply
    // had no answer — a missing fact must never waive a check
    const result = evaluate({ all: [cond('zone', '!=', 'restricted')] }, {});
    expect(result.matched).toBe(false);
    expect(result.checks[0]).toMatchObject({ actual: undefined, passed: false });
    expect(evaluate({ all: [cond('zone', '==', null as never)] }, { zone: null }).matched).toBe(
      false,
    );
  });

  it('all AND any compose; empty conditions match', () => {
    const both: Conditions = {
      all: [cond('a', '==', 1)],
      any: [cond('b', '==', 2), cond('c', '==', 3)],
    };
    expect(evaluate(both, { a: 1, b: 2 }).matched).toBe(true);
    expect(evaluate(both, { a: 1, b: 9, c: 9 }).matched).toBe(false);
    expect(evaluate(both, { a: 0, b: 2 }).matched).toBe(false);
    expect(evaluate({}, {}).matched).toBe(true);
  });

  it('the trail is complete: every branch of `any` evaluates even after one passes', () => {
    const result = evaluate({ any: [cond('a', '==', 1), cond('b', '==', 2)] }, { a: 1, b: 9 });
    expect(result.matched).toBe(true);
    expect(result.checks).toHaveLength(2); // dry-run explanations need the full working
    expect(result.checks.map((c) => c.passed)).toEqual([true, false]);
  });
});

describe('ruleRefs — the extraction primitive for indexes', () => {
  it('extracts deduplicated facts (across all+any) and commands', () => {
    const refs = ruleRefs({
      conditions: {
        all: [
          { fact: 'order.total_cents', op: '>', value: 1 },
          { fact: 'order.status', op: '==', value: 'open' },
        ],
        any: [
          { fact: 'order.total_cents', op: '<', value: 9 }, // duplicate fact
          { fact: 'order.rush', op: '==', value: true },
        ],
      },
      actions: [
        { command: 'orders.flag', input: {} },
        { command: 'orders.notify', input: {} },
        { command: 'orders.flag', input: { again: true } }, // duplicate command
      ],
    });
    expect(refs.facts).toEqual(['order.total_cents', 'order.status', 'order.rush']);
    expect(refs.commands).toEqual(['orders.flag', 'orders.notify']);
  });
});
