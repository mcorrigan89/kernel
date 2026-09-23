import '../actors.js';
import { describe, expect, it } from 'vitest';
import { ok } from 'neverthrow';
import { z } from 'zod';
import { Catalog, QueryBus, createMessageKit, type CallerContext } from '../index.js';
import { describeChanges } from './changes.js';
import { diffSurface } from './diff.js';
import { blueprintSchema, type Blueprint } from './document.js';
import { runExamples } from './examples.js';
import { planBlueprint } from './plan.js';
import { SurfaceRegistry } from './surface.js';

// ── a café permit: a fee list and a whole-document form ─────────────────────

const kit = createMessageKit(z.object({ orgId: z.uuid() }));
const fee = z.object({ name: z.string(), centsPerSeat: z.int() });
const form = z.object({ fields: z.array(z.object({ key: z.string(), label: z.string() })) });
type Live = { fees: z.output<typeof fee>[]; form: z.output<typeof form> };

class ConfigQuery extends kit.query({
  name: 'cafe.config',
  module: 'cafe',
  description: 'x',
  input: z.object({}),
  output: z.object({ fees: z.array(fee), form }),
}) {}
class SaveCommand extends kit.command({
  name: 'cafe.save',
  module: 'cafe',
  description: 'x',
  input: z.object({}),
  output: z.object({}),
}) {}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

function setup(live: Live) {
  const registry = new SurfaceRegistry()
    .declare({
      key: 'fees',
      scope: 'permit',
      title: 'Fees',
      read: ConfigQuery,
      write: SaveCommand,
      schema: z.array(fee),
      select: (out) => (out as Live).fees,
      keyOf: (i) => (i as { name: string }).name,
      hint: 'x',
      describe: (items) =>
        items.map((f) => `- **${f.name}**, ${money(f.centsPerSeat)} per seat.`).join('\n'),
      evaluator: (items, facts) => ({
        total: items.reduce(
          (sum, f) => sum + f.centsPerSeat * Number(facts['intake.seats'] ?? 0),
          0,
        ),
      }),
    })
    .declare({
      key: 'form',
      scope: 'permit',
      title: 'Intake form',
      read: ConfigQuery,
      write: SaveCommand,
      schema: form,
      select: (out) => (out as Live).form,
      hint: 'x',
      testable: false,
      describe: (f) => ['Form.', ...f.fields.map((x) => `- **${x.label}**.`)].join('\n'),
      // a fee on seats needs the form to ask for seats — with a fix
      check: (f, ctx) => {
        const fees = (ctx.sections.fees ?? []) as z.output<typeof fee>[];
        if (fees.length === 0 || f.fields.some((x) => x.key === 'seats')) return [];
        return [
          {
            message: 'The seat fee needs the form to ask how many seats there are.',
            fixes: [
              {
                label: 'Add the question',
                patch: {
                  section: 'form',
                  op: 'replace',
                  document: { fields: [...f.fields, { key: 'seats', label: 'Number of seats' }] },
                },
              },
            ],
          },
          'a plain-sentence reason still works',
        ];
      },
    });
  const catalog = new Catalog();
  const queryBus = new QueryBus(catalog);
  queryBus.register(ConfigQuery, () => ({ handle: async () => ok(live) }));
  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u' },
    grants: { modules: new Set(), permissions: new Set() },
    identity: { orgId: '00000000-0000-4000-8000-000000000001' },
    hop: 0,
  };
  return { registry, queryBus, ctx };
}

const LIVE: Live = {
  fees: [{ name: 'Seat fee', centsPerSeat: 6000 }],
  form: {
    fields: [
      { key: 'business', label: 'Business name' },
      { key: 'seats', label: 'Number of seats' },
    ],
  },
};
const label = { scope: {}, label: (_s: string, k: string) => k };

describe('describeChanges — changes in the surfaces’ own words', () => {
  const { registry } = setup(LIVE);

  it('an updated list item reads as its line before and after', () => {
    const changes = diffSurface(registry.get('fees')!, LIVE.fees, [
      { name: 'Seat fee', centsPerSeat: 7500 },
    ]);
    expect(describeChanges(registry, changes, label)).toEqual([
      {
        surface: 'fees',
        title: 'Fees',
        key: 'Seat fee',
        kind: 'update',
        removed: ['**Seat fee**, $60.00 per seat.'],
        added: ['**Seat fee**, $75.00 per seat.'],
      },
    ]);
  });

  it('a whole-document edit keeps only the lines that differ; unchanged items are left out', () => {
    const changes = [
      ...diffSurface(registry.get('form')!, LIVE.form, {
        fields: [...LIVE.form.fields, { key: 'heaters', label: 'Outdoor heaters' }],
      }),
      ...diffSurface(registry.get('fees')!, LIVE.fees, LIVE.fees),
    ];
    const described = describeChanges(registry, changes, label);
    expect(described).toHaveLength(1);
    expect(described[0]).toMatchObject({
      surface: 'form',
      removed: [],
      added: ['**Outdoor heaters**.'],
    });
  });

  it('created and removed items read as added or removed lines', () => {
    const changes = diffSurface(registry.get('fees')!, LIVE.fees, [
      { name: 'Heater fee', centsPerSeat: 500 },
    ]);
    const described = describeChanges(registry, changes, label);
    expect(described.map((d) => [d.kind, d.removed, d.added])).toEqual([
      ['create', [], ['**Heater fee**, $5.00 per seat.']],
      ['remove', ['**Seat fee**, $60.00 per seat.'], []],
    ]);
  });
});

describe('plan — blockers with fixes, and questions', () => {
  it('a check may return findings with fixes beside plain reasons', async () => {
    const { registry, queryBus, ctx } = setup(LIVE);
    const doc: Blueprint = {
      scope: {},
      fees: LIVE.fees,
      form: { fields: [{ key: 'business', label: 'Business name' }] },
      examples: [],
      assumptions: [],
    };
    const plan = await planBlueprint(registry, queryBus, ctx, 'permit', doc);
    expect(plan.blocked).toEqual([
      {
        path: 'form',
        reason: 'The seat fee needs the form to ask how many seats there are.',
        fixes: [
          {
            label: 'Add the question',
            patch: {
              section: 'form',
              op: 'replace',
              document: {
                fields: [
                  { key: 'business', label: 'Business name' },
                  { key: 'seats', label: 'Number of seats' },
                ],
              },
            },
          },
        ],
      },
      { path: 'form', reason: 'a plain-sentence reason still works' },
    ]);
  });

  it('questions ride through the plan; the schema wants 2–5 choices', async () => {
    const { registry, queryBus, ctx } = setup(LIVE);
    const q = {
      question: 'Is the seating fee per seat, or one flat fee?',
      choices: ['The seating fee is $60 per seat.', 'The seating fee is a flat $60.'],
      about: 'fees',
    };
    const doc: Blueprint = {
      scope: {},
      fees: LIVE.fees,
      examples: [],
      assumptions: [],
      questions: [q],
    };
    const plan = await planBlueprint(registry, queryBus, ctx, 'permit', doc);
    expect(plan.questions).toEqual([q]);
    const schema = blueprintSchema(registry, 'permit');
    expect(schema.safeParse({ ...doc, questions: [{ ...q, choices: ['only one'] }] }).success).toBe(
      false,
    );
    expect(schema.parse({ scope: {} }).questions).toEqual([]);
  });
});

describe('suggested examples', () => {
  it('a proposed example’s results say so; a stated one’s do not', async () => {
    const { registry } = setup(LIVE);
    const doc: Blueprint = { scope: {}, fees: LIVE.fees, examples: [], assumptions: [] };
    const results = await runExamples(registry, 'permit', doc, [
      {
        name: '12 seats owes $720',
        facts: { 'intake.seats': 12 },
        expect: { fees: { total: 72000 } },
      },
      {
        name: 'A café with no seats',
        facts: { 'intake.seats': 0 },
        expect: { fees: { total: 0 } },
        suggested: true,
      },
    ]);
    expect(results.map((r) => [r.example, r.passed, r.suggested])).toEqual([
      ['12 seats owes $720', true, undefined],
      ['A café with no seats', true, true],
    ]);
  });
});
