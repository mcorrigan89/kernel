import '../actors.js';
import { describe, expect, it } from 'vitest';
import { ok } from 'neverthrow';
import { z } from 'zod';
import { Catalog, CommandBus, QueryBus, createMessageKit, type CallerContext } from '../index.js';
import { applyPolicy, diffSurface } from './diff.js';
import type { Blueprint } from './document.js';
import { planBlueprint } from './plan.js';
import { resolveRefs } from './resolve.js';
import { SurfaceRegistry } from './surface.js';

// ── the billing fixture with two live plans: Basic and Pro ──────────────────

const kit = createMessageKit(z.object({ orgId: z.uuid() }));
const settings = z.object({ currency: z.string(), netDays: z.int() });
const reminder = z.object({
  name: z.string(),
  afterDays: z.int(),
  channel: z.enum(['email', 'sms']).default('email'),
});
const reminders = z.array(reminder);
const labels = z.object({ display: z.string(), color: z.string().optional() });

class SettingsQuery extends kit.query({
  name: 'billing.settings',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: settings,
}) {}
class SaveSettingsCommand extends kit.command({
  name: 'billing.save_settings',
  module: 'billing',
  description: 'x',
  input: settings,
  output: settings,
}) {}
class PlansQuery extends kit.query({
  name: 'billing.plans',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: z.array(z.object({ name: z.string(), reminders, labels: labels.optional() })),
}) {}
class SavePlanCommand extends kit.command({
  name: 'billing.save_plan',
  module: 'billing',
  description: 'x',
  input: z.object({ plan: z.string() }),
  output: z.object({}),
}) {}
class OrgRulesQuery extends kit.query({
  name: 'billing.org_rules',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: z.array(z.object({ name: z.string() })),
}) {}
class SaveOrgRulesCommand extends kit.command({
  name: 'billing.save_org_rules',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: z.object({}),
}) {}

type Plans = z.output<typeof PlansQuery.output>;

function setup(live: Plans, orgRules: { name: string }[] = [{ name: 'notify on overdue' }]) {
  const registry = new SurfaceRegistry()
    .declare({
      key: 'settings',
      scope: 'org',
      read: SettingsQuery,
      write: SaveSettingsCommand,
      schema: settings,
      select: (out) => out as z.output<typeof settings>,
      hint: 'x',
      testable: false,
    })
    .declare({
      key: 'orgRules',
      scope: 'org',
      read: OrgRulesQuery,
      write: SaveOrgRulesCommand,
      schema: z.array(z.object({ name: z.string() })),
      select: (out) => out as { name: string }[],
      keyOf: (i) => (i as { name: string }).name,
      hint: 'x',
      testable: false,
    })
    .declare({
      key: 'reminders',
      scope: 'plan',
      read: PlansQuery,
      write: SavePlanCommand,
      schema: reminders,
      select: (out, scope) => (out as Plans).find((p) => p.name === scope.plan)?.reminders,
      keyOf: (i) => (i as { name: string }).name,
      dependsOn: ['labels'],
      onRemoved: 'retire',
      hint: 'x',
      testable: false,
      // feasibility: a reminder may not fire before the app's grace period
      check: (doc, ctx) => {
        const grace = (ctx.app as { graceDays: number } | undefined)?.graceDays ?? 0;
        return doc
          .filter((r) => r.afterDays < grace)
          .map((r) => `reminder '${r.name}' fires before the ${grace}-day grace period`);
      },
    })
    .declare({
      key: 'labels',
      scope: 'plan',
      read: PlansQuery,
      write: SavePlanCommand,
      schema: labels,
      select: (out, scope) => (out as Plans).find((p) => p.name === scope.plan)?.labels,
      hint: 'x',
      testable: false,
    });
  const catalog = new Catalog();
  const queryBus = new QueryBus(catalog);
  const commandBus = new CommandBus(catalog);
  let reads = 0;
  queryBus.register(PlansQuery, () => ({
    handle: async () => {
      reads += 1;
      return ok(live);
    },
  }));
  queryBus.register(SettingsQuery, () => ({
    handle: async () => ok({ currency: 'USD', netDays: 30 }),
  }));
  queryBus.register(OrgRulesQuery, () => ({ handle: async () => ok(orgRules) }));
  commandBus.register(SavePlanCommand, () => ({ handle: async () => ok({}) }));
  commandBus.register(SaveSettingsCommand, () => ({ handle: async () => ok({} as never) }));
  commandBus.register(SaveOrgRulesCommand, () => ({ handle: async () => ok({}) }));
  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u' },
    grants: { modules: new Set(), permissions: new Set() },
    identity: { orgId: '00000000-0000-4000-8000-000000000001' },
    hop: 0,
  };
  return { registry, queryBus, ctx, reads: () => reads };
}

const LIVE: Plans = [
  {
    name: 'Basic',
    reminders: [
      { name: 'gentle', afterDays: 3, channel: 'email' },
      { name: 'final notice', afterDays: 30, channel: 'sms' },
    ],
    labels: { display: 'Basic', color: 'grey' },
  },
  {
    name: 'Pro',
    reminders: [
      { name: 'gentle', afterDays: 5, channel: 'email' },
      { name: 'legacy', afterDays: 60, channel: 'email' },
    ],
    labels: { display: 'Pro' },
  },
];

describe('diffSurface — pure', () => {
  const s = setup(LIVE).registry;
  it('diffs keyed lists per item: create, update, none, remove with the surface policy', () => {
    const changes = diffSurface(s.get('reminders')!, LIVE[1]!.reminders, [
      { name: 'gentle', afterDays: 5, channel: 'email' },
      { name: 'firm', afterDays: 14, channel: 'sms' },
    ]);
    expect(changes.map((c) => `${c.kind}:${c.key}`)).toEqual([
      'none:gentle',
      'create:firm',
      'remove:legacy',
    ]);
    expect(changes[2]).toMatchObject({ onRemoved: 'retire', before: { name: 'legacy' } });
    // the policy's effect on what write receives: kept items ride along, retired ones do not
    expect(applyPolicy(changes, [{ name: 'gentle' }])).toEqual([{ name: 'gentle' }]);
    const keep = diffSurface({ ...s.get('reminders')!, onRemoved: 'keep' }, LIVE[1]!.reminders, []);
    expect(applyPolicy(keep, [])).toEqual(LIVE[1]!.reminders);
  });
  it('diffs whole documents as one change', () => {
    const l = s.get('labels')!;
    expect(diffSurface(l, undefined, { display: 'x' })).toEqual([
      { surface: 'labels', kind: 'create', after: { display: 'x' } },
    ]);
    expect(diffSurface(l, { display: 'x' }, { display: 'x' })[0]?.kind).toBe('none');
    expect(diffSurface(l, { display: 'x' }, { display: 'y' })[0]?.kind).toBe('update');
    expect(diffSurface(l, { display: 'x' }, undefined)).toEqual([]);
  });
});

describe('resolveRefs — against live config, as the caller', () => {
  it('expands copies, inlines same-surface refs as linked, acknowledges cross-surface refs, names the rest', async () => {
    const { registry, queryBus, ctx, reads } = setup(LIVE);
    const doc: Blueprint = {
      scope: { plan: 'Pro' },
      reminders: [
        { name: 'gentle', afterDays: 5 },
        { $ref: 'reminders', from: { plan: 'Basic' }, item: 'final notice' },
        { $ref: 'orgRules', name: 'x', item: 'notify on overdue' } as never,
        { $ref: 'reminders', from: { plan: 'Basic' }, item: 'nope' },
        { $ref: 'reminders', from: { plan: 'Enterprise' }, item: 'gentle' },
      ],
      labels: { $copy: 'labels', from: { plan: 'Basic' } },
      examples: [],
      assumptions: [],
    };
    const r = await resolveRefs(registry, queryBus, ctx, doc);
    expect(r.document.reminders).toEqual([
      { name: 'gentle', afterDays: 5 },
      { name: 'final notice', afterDays: 30, channel: 'sms' },
    ]);
    expect(r.linked).toEqual([
      {
        path: 'reminders[1]',
        ref: expect.objectContaining({ item: 'final notice' }),
        document: { name: 'final notice', afterDays: 30, channel: 'sms' },
      },
    ]);
    expect(r.document.labels).toEqual({ display: 'Basic', color: 'grey' });
    expect(r.copied).toEqual([{ surface: 'labels', from: { plan: 'Basic' } }]);
    expect(r.acknowledged.map((a) => a.path)).toEqual(['reminders[2]']);
    expect(r.unresolved.map((u) => `${u.path}: ${u.reason}`)).toEqual([
      "reminders[3]: reminders of plan 'Basic' has no item 'nope'",
      "reminders[4]: reminders is not configured for plan 'Enterprise'",
    ]);
    expect(reads()).toBe(1); // one live read served every plan reference
  });
});

describe('planBlueprint — the whole answer', () => {
  it('orders changes by dependency, flags linked items, blocks on unresolved refs and failed checks, tallies', async () => {
    const { registry, queryBus, ctx } = setup(LIVE);
    const plan = await planBlueprint(
      registry,
      queryBus,
      ctx,
      'plan',
      {
        scope: { plan: 'Pro' },
        reminders: [
          { name: 'gentle', afterDays: 1 },
          { $ref: 'reminders', from: { plan: 'Basic' }, item: 'final notice' },
          { $ref: 'reminders', from: { plan: 'Basic' }, item: 'nope' },
        ],
        labels: { display: 'Pro', color: 'gold' },
        examples: [],
        assumptions: ['“soon” read as 1 day'],
      },
      { app: { graceDays: 2 } },
    );
    // labels first (reminders depends on it), then reminders in document order, removals last
    expect(
      plan.changes.map((c) => `${c.surface}:${c.kind}:${c.key ?? '-'}${c.linked ? ':linked' : ''}`),
    ).toEqual([
      'labels:update:-',
      'reminders:update:gentle',
      'reminders:create:final notice:linked',
      'reminders:remove:legacy',
    ]);
    expect(plan.blocked).toEqual([
      { path: 'reminders[2]', reason: "reminders of plan 'Basic' has no item 'nope'" },
      { path: 'reminders', reason: "reminder 'gentle' fires before the 2-day grace period" },
    ]);
    expect(plan.summary).toEqual({ create: 1, update: 2, remove: 1, none: 0 });
    expect(plan.assumptions).toEqual(['“soon” read as 1 day']);
    expect(plan.document.reminders).toHaveLength(2);
    expect(plan.version).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a document the scope’s schema refuses is blocked with the paths, and nothing is read', async () => {
    const { registry, queryBus, ctx, reads } = setup(LIVE);
    const plan = await planBlueprint(registry, queryBus, ctx, 'plan', {
      scope: { plan: 'Pro' },
      settings: { currency: 'EUR', netDays: 10 },
      reminders: [{ name: 'x', afterDays: 'soon' }],
      examples: [],
      assumptions: [],
    } as never);
    // the strict schema names the foreign section at the document root; the
    // bad item is reported at its section (a union of item-or-ref)
    expect(plan.blocked.map((b) => b.path)).toEqual(['reminders', '(document)']);
    expect(plan.blocked[1]?.reason).toMatch(/settings/);
    expect(plan.changes).toEqual([]);
    expect(reads()).toBe(0);
  });

  it('an identical document plans as all-none — apply is idempotent from the document', async () => {
    const { registry, queryBus, ctx } = setup(LIVE);
    const plan = await planBlueprint(
      registry,
      queryBus,
      ctx,
      'plan',
      {
        scope: { plan: 'Pro' },
        reminders: LIVE[1]!.reminders,
        labels: LIVE[1]!.labels,
        examples: [],
        assumptions: [],
      },
      { app: { graceDays: 0 } },
    );
    expect(plan.summary).toEqual({ create: 0, update: 0, remove: 0, none: 3 });
    expect(plan.blocked).toEqual([]);
  });
});
