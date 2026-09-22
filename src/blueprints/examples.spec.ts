import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMessageKit } from '../index.js';
import type { Blueprint } from './document.js';
import { runExamples, subsetOf, summarize } from './examples.js';
import { SurfaceRegistry } from './surface.js';

const kit = createMessageKit(z.object({ orgId: z.uuid() }));
class Q extends kit.query({
  name: 'x.q',
  module: 'x',
  description: 'x',
  input: z.object({}),
  output: z.unknown(),
}) {}
class C extends kit.command({
  name: 'x.c',
  module: 'x',
  description: 'x',
  input: z.object({}),
  output: z.unknown(),
}) {}

const fees = z.array(z.object({ name: z.string(), cents: z.int(), when: z.string().optional() }));
const registry = new SurfaceRegistry()
  .declare({
    key: 'fees',
    scope: 'plan',
    read: Q,
    write: C,
    schema: fees,
    select: () => undefined,
    keyOf: (i) => (i as { name: string }).name,
    hint: 'x',
    // the evaluator's raw output: every item with an applied flag
    evaluator: (doc, facts) =>
      doc.map((f) => ({ ...f, applied: !f.when || Boolean(facts[f.when]) })),
    // a friendlier expectation: { total } or [{ name, cents }] of applied fees
    compare: (actual, expected) => {
      const applied = (actual as { name: string; cents: number; applied: boolean }[]).filter(
        (f) => f.applied,
      );
      if (Array.isArray(expected)) {
        const got = applied.map((f) => `${f.name}=${f.cents}`).join(',');
        const want = (expected as { name: string; cents: number }[])
          .map((f) => `${f.name}=${f.cents}`)
          .join(',');
        return got === want ? [] : [`applied fees: expected ${want}, got ${got}`];
      }
      const total = applied.reduce((a, f) => a + f.cents, 0);
      const want = (expected as { total: number }).total;
      return total === want ? [] : [`total: expected ${want}, got ${total}`];
    },
    toWrite: () => [],
  })
  .declare({
    key: 'gates',
    scope: 'plan',
    read: Q,
    write: C,
    schema: z.record(z.string(), z.string()),
    select: () => undefined,
    hint: 'x',
    evaluator: (doc, facts) =>
      Object.fromEntries(Object.entries(doc).map(([k, fact]) => [k, Boolean(facts[fact])])),
    compare: subsetOf,
    toWrite: () => [],
  })
  .declare({
    key: 'untestable',
    scope: 'plan',
    read: Q,
    write: C,
    schema: z.string(),
    select: () => undefined,
    hint: 'x',
    testable: false,
    toWrite: () => [],
  });

const doc: Blueprint = {
  scope: { plan: 'x' },
  fees: [
    { name: 'base', cents: 100 },
    { name: 'rush', cents: 50, when: 'rush' },
  ],
  gates: { ship: 'paid', close: 'signed' },
  examples: [],
  assumptions: [],
};

describe('runExamples — the spec’s examples as assertions', () => {
  it('evaluates each expectation with the surface evaluator and compares by the surface’s rule', async () => {
    const results = await runExamples(registry, 'plan', doc, [
      {
        name: 'plain order',
        facts: { rush: false, paid: true },
        expect: { fees: { total: 100 }, gates: { ship: true } },
      },
      {
        name: 'rush order',
        facts: { rush: true },
        expect: {
          fees: [
            { name: 'base', cents: 100 },
            { name: 'rush', cents: 50 },
          ],
          gates: { ship: false, close: false },
        },
      },
      {
        name: 'wrong',
        facts: { rush: true },
        expect: { fees: { total: 100 }, gates: { ship: true } },
      },
    ]);
    expect(
      results.map((r) => `${r.example}/${r.surface}:${r.passed ? 'ok' : r.mismatches.join('; ')}`),
    ).toEqual([
      'plain order/fees:ok',
      'plain order/gates:ok',
      'rush order/fees:ok',
      'rush order/gates:ok',
      'wrong/fees:total: expected 100, got 150',
      'wrong/gates:ship: expected true, got false',
    ]);
    expect(summarize(results)).toEqual({ passed: 4, failed: 2 });
  });

  it('names an unknown section, an untestable one, a missing section, and a subject without a resolver', async () => {
    const results = await runExamples(registry, 'plan', { ...doc, gates: undefined } as never, [
      { name: 'e', facts: {}, expect: { nope: 1, untestable: 'x', gates: {} } },
      { name: 'pinned', subject: { subject: 'order', id: 'o-1' }, expect: { fees: { total: 0 } } },
    ]);
    expect(results.map((r) => r.mismatches[0])).toEqual([
      "no section 'nope' in a plan blueprint",
      "'untestable' is not testable by example",
      "the blueprint has no 'gates' section",
      'examples pinned to a subject need a fact resolver',
    ]);
  });

  it('a pinned subject resolves through the seam, with inline facts overriding', async () => {
    const results = await runExamples(
      registry,
      'plan',
      doc,
      [
        {
          name: 'pinned',
          subject: { subject: 'order', id: 'o-1' },
          facts: { rush: true },
          expect: { fees: { total: 150 }, gates: { ship: true } },
        },
      ],
      { resolveFacts: async () => ({ rush: false, paid: true }) },
    );
    expect(results.every((r) => r.passed)).toBe(true);
  });
});
