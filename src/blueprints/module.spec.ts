import '../actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  defineModule,
  DomainError,
  EntitlementMiddleware,
  QueryBus,
  type CallerContext,
} from '../index.js';
import { captureEventBus } from '../testing/index.js';
import type { IEventBus } from '../events/event-bus.js';
import { applyPlan, stepsFor } from './apply.js';
import {
  BlueprintNotApplied,
  BlueprintInvalidPatch,
  blueprintsModule,
  restoreVerbatim,
} from './module.js';
import { planBlueprint } from './plan.js';
import { memorySpecStore } from './store.js';
import { surfacePatchTools } from './tools.js';
import { SurfaceRegistry } from './surface.js';

// ── a two-surface billing app with WORKING writes: plans are stored in a map
// the handlers mutate, so an apply changes what the next read returns ───────

const kit = createMessageKit(z.object({ orgId: z.uuid() }));
const reminder = z.object({
  name: z.string(),
  afterDays: z.int(),
  channel: z.enum(['email', 'sms']).default('email'),
});
const reminders = z.array(reminder);
const labels = z.object({ display: z.string(), color: z.string().optional() });
type Plan = {
  id: string;
  name: string;
  reminders: z.output<typeof reminders>;
  labels?: z.output<typeof labels>;
};

class PlansQuery extends kit.query({
  name: 'billing.plans',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: z.array(
    z.object({ id: z.string(), name: z.string(), reminders, labels: labels.optional() }),
  ),
}) {}
class SavePlanCommand extends kit.command({
  name: 'billing.save_plan',
  module: 'billing',
  description: 'x',
  input: z.object({
    id: z.string().optional(),
    name: z.string(),
    reminders,
    labels: labels.optional(),
  }),
  output: z.object({ id: z.string() }),
}) {}
class RetireReminderCommand extends kit.command({
  name: 'billing.retire_reminder',
  module: 'billing',
  description: 'x',
  input: z.object({ plan: z.string(), name: z.string() }),
  output: z.object({}),
}) {}

class Refused extends DomainError {
  readonly code = 'billing.refused';
  readonly kind = 'validation' as const;
  readonly userMessage = 'refused';
}

function setup(
  opts: {
    failSave?: boolean;
    compile?: (args: {
      prompt: string;
      markdown: string;
      repair?: { reply: string; error: string } | undefined;
    }) => Promise<unknown>;
  } = {},
) {
  const live = new Map<string, Plan>([
    [
      'Basic',
      {
        id: 'p1',
        name: 'Basic',
        reminders: [{ name: 'gentle', afterDays: 3, channel: 'email' }],
        labels: { display: 'Basic' },
      },
    ],
    [
      'Pro',
      {
        id: 'p2',
        name: 'Pro',
        reminders: [
          { name: 'gentle', afterDays: 5, channel: 'email' },
          { name: 'legacy', afterDays: 60, channel: 'email' },
        ],
        labels: { display: 'Pro' },
      },
    ],
  ]);
  const retired: string[] = [];
  const dispatched: string[] = [];

  const registry = new SurfaceRegistry({ configNamespaces: ['billing'] });
  const catalog = new Catalog();
  const commandBus = new CommandBus(catalog);
  const queryBus = new QueryBus(catalog);
  commandBus.use(new EntitlementMiddleware(catalog));
  queryBus.use(new EntitlementMiddleware(catalog));

  const planFor = (raw: unknown, scope: Record<string, string>) =>
    (raw as Plan[]).find((p) => p.name === scope.plan);
  // both surfaces write ONE record — the applier dedupes the identical step
  const savePlan = (ctx: {
    scope: Record<string, string>;
    sections: Record<string, unknown>;
    currentSections: Record<string, unknown>;
    raw: unknown;
    raws: Record<string, unknown>;
    changes: { kind: string; onRemoved?: string; before?: unknown }[];
  }) => {
    const existing = planFor(ctx.raw, ctx.scope);
    const desiredReminders = (ctx.sections.reminders ??
      ctx.currentSections.reminders ??
      []) as z.output<typeof reminders>;
    const steps = [
      {
        command: SavePlanCommand,
        input: {
          ...(existing ? { id: existing.id } : {}),
          name: ctx.scope.plan,
          reminders: desiredReminders,
          labels: (ctx.sections.labels ?? ctx.currentSections.labels) as
            | z.output<typeof labels>
            | undefined,
        },
        label: `save plan ${ctx.scope.plan}`,
      },
    ];
    for (const c of ctx.changes) {
      if (c.kind === 'remove' && c.onRemoved === 'retire') {
        steps.push({
          command: RetireReminderCommand,
          input: { plan: ctx.scope.plan, name: (c.before as { name: string }).name },
          label: `retire reminder ${(c.before as { name: string }).name}`,
        } as never);
      }
    }
    return steps;
  };

  const billing = { module: undefined as unknown };
  billing.module = defineModule('billing', (m) => {
    m.query(PlansQuery, () => ({ handle: async () => ok([...live.values()]) }));
    m.command(SavePlanCommand, () => ({
      handle: async (cmd: SavePlanCommand) => {
        dispatched.push('save');
        if (opts.failSave) return err(new Refused('no'));
        const { id, name, reminders: r, labels: l } = cmd.payload;
        live.set(name, {
          id: id ?? `p${live.size + 1}`,
          name,
          reminders: r,
          ...(l ? { labels: l } : {}),
        });
        return ok({ id: id ?? 'new' });
      },
    }));
    m.command(RetireReminderCommand, () => ({
      handle: async (cmd: RetireReminderCommand) => {
        dispatched.push('retire');
        retired.push(cmd.payload.name);
        return ok({});
      },
    }));
    m.configSurface({
      key: 'labels',
      scope: 'plan',
      read: PlansQuery,
      write: SavePlanCommand,
      schema: labels,
      select: (out, scope) => planFor(out, scope)?.labels,
      hint: 'x',
      testable: false,
      toWrite: savePlan as never,
    });
    m.configSurface({
      key: 'reminders',
      scope: 'plan',
      read: PlansQuery,
      write: SavePlanCommand,
      alsoWrites: [RetireReminderCommand],
      schema: reminders,
      select: (out, scope) => planFor(out, scope)?.reminders,
      keyOf: (i) => (i as { name: string }).name,
      dependsOn: ['labels'],
      onRemoved: 'retire',
      hint: 'x',
      evaluator: (doc, facts) =>
        (doc as { name: string; afterDays: number }[])
          .filter((r) => r.afterDays <= Number(facts['daysOverdue']))
          .map((r) => r.name),
      toWrite: savePlan as never,
    });
  });

  const store = memorySpecStore();
  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u1' },
    grants: {
      modules: new Set(['billing', 'blueprints']),
      permissions: new Set(['blueprints:read', 'blueprints:write', 'blueprints:apply']),
    },
    identity: { orgId: '00000000-0000-4000-8000-000000000001' },
    hop: 0,
  };
  const eventBus = captureEventBus();
  const blueprints = blueprintsModule({
    kit,
    registry,
    queryBus,
    commandBus,
    eventBus,
    store,
    context: () => ctx,
    scopeNameOf: (scope) => (scope.plan ? 'plan' : undefined),
    words: { title: (_n, scope) => `${scope.plan} plan`, scopeLabel: (s) => `the ${s.plan} plan` },
    eventData: (payload) => ({ orgId: payload.orgId }),
    compile: opts.compile,
    inventory: () => 'plans: Basic, Pro',
  });
  composeModules(
    { commandBus, queryBus, eventBus: eventBus as IEventBus, catalog, surfaces: registry },
    [billing.module as never, blueprints.module],
  );
  return {
    catalog,
    registry,
    queryBus,
    commandBus,
    ctx,
    store,
    live,
    retired,
    dispatched,
    eventBus,
    M: blueprints.messages,
  };
}

describe('apply — a plan as dispatches', () => {
  it('dedupes the shared save step, dispatches retirements, and a second apply is a no-op', async () => {
    const { registry, queryBus, commandBus, ctx, live, retired, dispatched } = setup();
    const desired = {
      scope: { plan: 'Pro' },
      labels: { display: 'Pro', color: 'gold' },
      reminders: [
        { name: 'gentle', afterDays: 5, channel: 'email' as const },
        { name: 'firm', afterDays: 14, channel: 'sms' as const },
      ],
      examples: [],
      assumptions: [],
    };
    const plan = await planBlueprint(registry, queryBus, ctx, 'plan', desired);
    expect(stepsFor(registry, plan).steps.map((s) => s.label)).toEqual([
      'save plan Pro',
      'retire reminder legacy',
    ]);
    const result = await applyPlan(registry, commandBus, ctx, plan);
    expect(result.failed).toBeUndefined();
    expect(result.applied.map((a) => a.label)).toEqual(['save plan Pro', 'retire reminder legacy']);
    expect(live.get('Pro')).toMatchObject({
      id: 'p2',
      labels: { display: 'Pro', color: 'gold' },
      reminders: [{ name: 'gentle' }, { name: 'firm' }],
    });
    expect(retired).toEqual(['legacy']);
    // idempotent: the same document now plans as all-none and dispatches nothing
    const again = await planBlueprint(registry, queryBus, ctx, 'plan', desired);
    expect(again.summary).toEqual({ create: 0, update: 0, remove: 0, none: 3 });
    expect(stepsFor(registry, again).steps).toEqual([]);
    expect((await applyPlan(registry, commandBus, ctx, again)).applied).toEqual([]);
    expect(dispatched).toEqual(['save', 'retire']);
  });

  it('refuses a blocked plan, and stops at the first failed step naming what remains', async () => {
    const { registry, queryBus, commandBus, ctx } = setup({ failSave: true });
    const plan = await planBlueprint(registry, queryBus, ctx, 'plan', {
      scope: { plan: 'Pro' },
      reminders: [{ name: 'gentle', afterDays: 5, channel: 'email' as const }],
      examples: [],
      assumptions: [],
    });
    const result = await applyPlan(registry, commandBus, ctx, plan);
    expect(result.failed).toMatchObject({ label: 'save plan Pro', error: 'no' });
    expect(result.remaining.map((r) => r.label)).toEqual(['retire reminder legacy']);
    const blocked = await applyPlan(registry, commandBus, ctx, {
      ...plan,
      blocked: [{ path: 'x', reason: 'y' }],
    });
    expect(blocked.refused).toMatch(/1 blocker/);
  });
});

describe('apply — section by section, with ids from earlier sections', () => {
  it('a later section sees the id an earlier one created, and a section an earlier save satisfied is skipped', async () => {
    // a plan store (id by name) and a notes store keyed by plan ID — notes
    // cannot be written until the plan exists
    const plans = new Map<string, { id: string; name: string; display: string }>();
    const notes = new Map<string, string>();
    class PlansQ extends kit.query({
      name: 'x.plans',
      module: 'x',
      description: 'x',
      input: z.object({}),
      output: z.unknown(),
    }) {}
    class SavePlanC extends kit.command({
      name: 'x.save_plan',
      module: 'x',
      description: 'x',
      input: z.object({ name: z.string(), display: z.string() }),
      output: z.unknown(),
    }) {}
    class SaveNoteC extends kit.command({
      name: 'x.save_note',
      module: 'x',
      description: 'x',
      input: z.object({ planId: z.uuid(), text: z.string() }),
      output: z.unknown(),
    }) {}
    const catalog = new Catalog();
    const commandBus = new CommandBus(catalog);
    const queryBus = new QueryBus(catalog);
    const dispatched: string[] = [];
    queryBus.register(PlansQ, () => ({
      handle: async () => ok([...plans.values()].map((p) => ({ ...p, note: notes.get(p.id) }))),
    }));
    commandBus.register(SavePlanC, () => ({
      handle: async (c: SavePlanC) => {
        dispatched.push(`save_plan ${c.payload.name}`);
        const id = plans.get(c.payload.name)?.id ?? crypto.randomUUID();
        plans.set(c.payload.name, { id, name: c.payload.name, display: c.payload.display });
        return ok({ id });
      },
    }));
    commandBus.register(SaveNoteC, () => ({
      handle: async (c: SaveNoteC) => {
        dispatched.push(`save_note ${c.payload.planId.slice(0, 4)}`);
        notes.set(c.payload.planId, c.payload.text);
        return ok({});
      },
    }));
    type Row = { id: string; name: string; display: string; note?: string };
    const find = (raw: unknown, scope: Record<string, string>) =>
      (raw as Row[] | undefined)?.find((p) => p.name === scope.plan);
    const registry = new SurfaceRegistry()
      .declare({
        key: 'plan',
        scope: 'plan',
        read: PlansQ,
        write: SavePlanC,
        schema: z.object({ display: z.string() }),
        select: (out, scope) => {
          const p = find(out, scope);
          return p ? { display: p.display } : undefined;
        },
        hint: 'x',
        testable: false,
        toWrite: ({ scope, desired }) => [
          {
            command: SavePlanC,
            input: { name: scope.plan!, ...(desired as { display: string }) },
            label: `save plan ${scope.plan}`,
          },
        ],
      })
      .declare({
        key: 'note',
        scope: 'plan',
        read: PlansQ,
        write: SaveNoteC,
        schema: z.string(),
        select: (out, scope) => find(out, scope)?.note,
        dependsOn: ['plan'],
        hint: 'x',
        testable: false,
        // needs the plan's id: a placeholder when it does not exist yet
        toWrite: ({ scope, desired, raw }) => [
          {
            command: SaveNoteC,
            input: { planId: find(raw, scope)?.id ?? '(pending)', text: desired as string },
            label: 'save note',
          },
        ],
      });
    const ctx: CallerContext = {
      requestId: 'r',
      transport: 'test',
      actor: { type: 'user', userId: 'u1' },
      grants: { modules: new Set(['x']), permissions: new Set() },
      identity: { orgId: '00000000-0000-4000-8000-000000000001' },
      hop: 0,
    };
    const doc = {
      scope: { plan: 'Enterprise' },
      plan: { display: 'Enterprise' },
      note: 'priority support',
      examples: [],
      assumptions: [],
    };
    const plan = await planBlueprint(registry, queryBus, ctx, 'plan', doc);
    // the preview can only show the placeholder…
    expect(
      stepsFor(registry, plan).steps.map((s) => (s.input as { planId?: string }).planId ?? s.label),
    ).toEqual(['save plan Enterprise', '(pending)']);
    // …without re-reads the placeholder is dispatched and refused by the note's schema
    const blind = await applyPlan(registry, commandBus, ctx, plan);
    expect(blind.failed?.label).toBe('save note');
    plans.clear();
    dispatched.length = 0;
    // …with them, the note is written against the id the plan save created
    const result = await applyPlan(registry, commandBus, ctx, plan, { queryBus });
    expect(result.failed).toBeUndefined();
    expect(result.applied.map((a) => a.label)).toEqual(['save plan Enterprise', 'save note']);
    expect(notes.get(plans.get('Enterprise')!.id)).toBe('priority support');
    // and a second apply of the same document dispatches nothing
    const again = await planBlueprint(registry, queryBus, ctx, 'plan', doc);
    expect((await applyPlan(registry, commandBus, ctx, again, { queryBus })).applied).toEqual([]);
  });
});

describe('blueprintsModule — draft, patch, apply, revisions', () => {
  it('draft from live → patch one section → apply with confirm → revision applied, event published', async () => {
    const { commandBus, queryBus, ctx, M, store, live, eventBus } = setup();
    const scope = { plan: 'Pro' };
    const draft = (
      await commandBus.send(new M.DraftBlueprintCommand({ scope, markdown: '# Pro' }), ctx)
    )._unsafeUnwrap();
    expect(draft).toMatchObject({ status: 'draft', revision: 1, markdown: '# Pro' });
    expect(draft.plan?.summary).toEqual({ create: 0, update: 0, remove: 0, none: 3 });

    const patched = (
      await commandBus.send(
        new M.PatchBlueprintCommand({
          scope,
          section: 'reminders',
          op: 'set',
          document: { name: 'firm', afterDays: 14, channel: 'sms' },
        }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(patched.plan.summary).toEqual({ create: 1, update: 0, remove: 0, none: 3 });
    expect(patched.plan.steps.map((s) => s.label)).toEqual(['save plan Pro']);
    const removed = (
      await commandBus.send(
        new M.PatchBlueprintCommand({ scope, section: 'reminders', op: 'remove', key: 'legacy' }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(removed.plan.summary).toEqual({ create: 1, update: 0, remove: 1, none: 2 });
    // the plan says the changes in words: the new reminder and the retired one
    expect(removed.plan.described.map((d) => [d.kind, d.key])).toEqual([
      ['create', 'firm'],
      ['remove', 'legacy'],
    ]);
    expect(removed.plan.described[0]!.added.join(' ')).toContain('firm');

    // a bad patch is named, not saved
    const bad = await commandBus.send(
      new M.PatchBlueprintCommand({
        scope,
        section: 'reminders',
        op: 'set',
        document: { name: 'x', afterDays: 'soon' },
      }),
      ctx,
    );
    expect(bad._unsafeUnwrapErr()).toBeInstanceOf(BlueprintInvalidPatch);
    const wrongSection = await commandBus.send(
      new M.PatchBlueprintCommand({ scope, section: 'settings', op: 'replace', document: {} }),
      ctx,
    );
    expect(wrongSection._unsafeUnwrapErr().message).toMatch(/not a section of a plan blueprint/);

    // apply needs confirmation
    const unconfirmed = await commandBus.send(new M.ApplyBlueprintCommand({ scope }), ctx);
    expect(unconfirmed._unsafeUnwrapErr()).toBeInstanceOf(BlueprintNotApplied);
    expect(unconfirmed._unsafeUnwrapErr().message).toMatch(/confirm required — 2 step/);

    const applied = (
      await commandBus.send(new M.ApplyBlueprintCommand({ scope, confirm: true }), ctx)
    )._unsafeUnwrap();
    expect(applied.applied.map((a) => a.label)).toEqual([
      'save plan Pro',
      'retire reminder legacy',
    ]);
    expect(applied.revision).toMatchObject({
      status: 'applied',
      revision: 1,
      version: expect.any(String),
    });
    expect(live.get('Pro')?.reminders.map((r) => r.name)).toEqual(['gentle', 'firm']);
    expect(eventBus.published.map((p) => p.event.eventType)).toEqual(['blueprints.applied']);
    expect(eventBus.published[0]?.event.data).toMatchObject({
      scopeName: 'plan',
      steps: 2,
      orgId: ctx.identity.orgId,
    });

    const revisions = (await queryBus.send(new M.RevisionsQuery({ scope }), ctx))._unsafeUnwrap()
      .revisions;
    expect(revisions.map((r) => `${r.revision}:${r.status}`)).toEqual(['1:applied']);
    expect(store.revisions.size).toBe(1);

    // rollback: apply an earlier document (here, an inline one) → previous applied is superseded
    const back = (
      await commandBus.send(
        new M.ApplyBlueprintCommand({
          scope,
          document: { scope, reminders: [{ name: 'gentle', afterDays: 5, channel: 'email' }] },
          confirm: true,
        }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(back.revision).toMatchObject({ status: 'applied', revision: 2 });
    const after = (await queryBus.send(new M.RevisionsQuery({ scope }), ctx))._unsafeUnwrap()
      .revisions;
    expect(after.map((r) => `${r.revision}:${r.status}`)).toEqual(['1:superseded', '2:applied']);
  });

  it('test runs the draft’s examples plus inline ones over the resolved document', async () => {
    const { commandBus, queryBus, ctx, M } = setup();
    const scope = { plan: 'Pro' };
    await commandBus.send(new M.DraftBlueprintCommand({ scope }), ctx);
    const r = (
      await queryBus.send(
        new M.TestBlueprintQuery({
          scope,
          examples: [
            {
              name: 'a week overdue',
              facts: { daysOverdue: 7 },
              expect: { reminders: ['gentle'] },
            },
            { name: 'two months', facts: { daysOverdue: 61 }, expect: { reminders: ['gentle'] } },
          ],
        }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(r.passed).toBe(1);
    expect(r.failed).toBe(1);
    expect(r.results[1]?.mismatches[0]).toBe('expected ["gentle"], got ["gentle","legacy"]');
    expect(r.blocked).toEqual([]);
    // a document of examples alone tests LIVE configuration
    const liveOnly = (
      await queryBus.send(
        new M.TestBlueprintQuery({
          scope,
          document: {
            scope,
            examples: [
              {
                name: 'live',
                facts: { daysOverdue: 61 },
                expect: { reminders: ['gentle', 'legacy'] },
              },
            ],
          },
        }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(liveOnly.passed).toBe(1);
  });

  it('compile: the seam gets the assembled prompt (hints, inventory, previous revision); its document becomes the draft', async () => {
    const prompts: string[] = [];
    const { commandBus, queryBus, ctx, M } = setup({
      compile: async ({ prompt, markdown }) => {
        prompts.push(prompt);
        return markdown.includes('firm')
          ? '```json\n{"reminders":[{"name":"gentle","afterDays":5},{"name":"firm","afterDays":14,"channel":"sms"}],"assumptions":["“firm” read as SMS"]}\n```'
          : { reminders: [{ name: 'gentle', afterDays: 5 }] };
      },
    });
    const scope = { plan: 'Pro' };
    const first = (
      await commandBus.send(
        new M.CompileBlueprintCommand!({
          scope,
          markdown: '# Pro\nA gentle reminder after 5 days.',
        }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(first.revision).toMatchObject({
      status: 'draft',
      revision: 1,
      markdown: '# Pro\nA gentle reminder after 5 days.',
    });
    expect(first.plan.summary).toEqual({ create: 0, update: 0, remove: 1, none: 1 });
    expect(prompts[0]).toContain('- reminders: x');
    expect(prompts[0]).toContain('plans: Basic, Pro');
    expect(prompts[0]).not.toContain('previous specification');
    // incremental: the second compile sees the first spec and document; fenced JSON is accepted
    const second = (
      await commandBus.send(
        new M.CompileBlueprintCommand!({
          scope,
          markdown: '# Pro\nA gentle reminder after 5 days, then a firm one at 14.',
        }),
        ctx,
      )
    )._unsafeUnwrap();
    expect(prompts[1]).toContain('--- previous specification ---');
    expect(second.revision.revision).toBe(1); // the draft was replaced, not a new revision
    expect(second.plan.summary).toEqual({ create: 1, update: 0, remove: 1, none: 1 });
    expect(second.revision.blueprint.assumptions).toEqual(['“firm” read as SMS']);
    const revisions = (await queryBus.send(new M.RevisionsQuery({ scope }), ctx))._unsafeUnwrap()
      .revisions;
    expect(revisions).toHaveLength(1);
  });

  it('compile refuses junk and a document that does not fit the scope, naming why', async () => {
    let reply: unknown = 'not json at all';
    const { commandBus, ctx, M } = setup({ compile: async () => reply });
    const scope = { plan: 'Pro' };
    const junk = await commandBus.send(
      new M.CompileBlueprintCommand!({ scope, markdown: 'x' }),
      ctx,
    );
    expect(junk._unsafeUnwrapErr().message).toBe('the reply was not a JSON document');
    reply = { settings: { currency: 'EUR' }, reminders: [{ name: 'x', afterDays: 'soon' }] };
    const unfit = await commandBus.send(
      new M.CompileBlueprintCommand!({ scope, markdown: 'x' }),
      ctx,
    );
    expect(unfit._unsafeUnwrapErr().code).toBe('blueprints.compile_failed');
    expect(unfit._unsafeUnwrapErr().message).toMatch(/reminders/);
  });

  it('compile repairs a reply once: the seam sees its reply and what was wrong, then the fixed one is kept', async () => {
    const calls: { repair: { reply: string; error: string } | undefined }[] = [];
    const { commandBus, ctx, M } = setup({
      compile: async ({ repair }) => {
        calls.push({ repair });
        // first a misspelled envelope key (the strict schema refuses it), then the fix
        return repair
          ? { reminders: [{ name: 'gentle', afterDays: 5 }] }
          : { reminders: [{ name: 'gentle', afterDays: 5 }], specVersal: 1 };
      },
    });
    const compiled = await commandBus.send(
      new M.CompileBlueprintCommand!({
        scope: { plan: 'Pro' },
        markdown: '# Pro\nA gentle reminder after 5 days.',
      }),
      ctx,
    );
    expect(compiled.isOk()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.repair).toBeUndefined();
    expect(calls[1]!.repair!.reply).toContain('specVersal');
    expect(calls[1]!.repair!.error).toMatch(/specVersal/);

    // a second bad reply is the end of it: the error names what was wrong
    let n = 0;
    const stubborn = setup({
      compile: async () => {
        n += 1;
        return { reminders: [{ name: 'gentle', afterDays: 'soon' }] };
      },
    });
    const failed = await stubborn.commandBus.send(
      new stubborn.M.CompileBlueprintCommand!({ scope: { plan: 'Pro' }, markdown: 'x' }),
      stubborn.ctx,
    );
    expect(n).toBe(2);
    expect(failed._unsafeUnwrapErr().message).toMatch(/reminders/);
  });

  it('restoreVerbatim gives back the spec’s typography, and leaves unmatched strings alone', () => {
    const spec = 'Resolved from the city’s layers. Say “hi”. Plain text.';
    expect(
      restoreVerbatim(
        { a: "the city's layers", b: ['Say "hi"'], c: 'Plain text', d: 'not in the spec', n: 3 },
        spec,
      ),
    ).toEqual({
      a: 'the city’s layers',
      b: ['Say “hi”'],
      c: 'Plain text',
      d: 'not in the spec',
      n: 3,
    });
  });

  it('surfacePatchTools: one typed tool per surface over blueprints.patch, as the caller', async () => {
    const { commandBus, queryBus, ctx, registry, catalog } = setup();
    const deps = { catalog, commandBus, queryBus };
    const calls: string[] = [];
    const tools = surfacePatchTools(
      registry,
      deps,
      ctx,
      { onToolCall: (n) => calls.push(n) },
      {
        scopeHint: { plan: "{ plan: '<plan name>' }" },
      },
    );
    expect(tools.map((t) => t.name)).toEqual(['blueprint_labels', 'blueprint_reminders']);
    const reminders = tools.find((t) => t.name === 'blueprint_reminders')!;
    // the section's own shape is in the tool definition
    expect(JSON.stringify(reminders.inputJsonSchema)).toContain('afterDays');
    expect(reminders.description).toContain("{ plan: '<plan name>' }");
    const set = JSON.parse(
      await reminders.run({
        scope: { plan: 'Pro' },
        op: 'set',
        item: { name: 'firm', afterDays: 14, channel: 'sms' },
      }),
    );
    expect(set.status).toBe('success');
    expect(set.data.plan.summary).toEqual({ create: 1, update: 0, remove: 0, none: 3 });
    const bad = JSON.parse(
      await reminders.run({
        scope: { plan: 'Pro' },
        op: 'set',
        item: { name: 'x', afterDays: 'soon' },
      }),
    );
    expect(bad).toMatchObject({ status: 'error', code: 'blueprints.invalid_patch' });
    const labels = tools.find((t) => t.name === 'blueprint_labels')!;
    const replaced = JSON.parse(
      await labels.run({ scope: { plan: 'Pro' }, document: { display: 'Pro+', color: 'gold' } }),
    );
    expect(
      replaced.data.plan.changes.find((c: { surface: string }) => c.surface === 'labels').kind,
    ).toBe('update');
    expect(calls).toEqual(['blueprint_reminders', 'blueprint_reminders', 'blueprint_labels']);
    // no grant to patch → no tools
    const reader = {
      ...ctx,
      grants: { modules: ctx.grants.modules, permissions: new Set(['blueprints:read']) },
    };
    expect(surfacePatchTools(registry, deps, reader)).toEqual([]);
  });

  it('without a compile seam there is no compile message', () => {
    const { M } = setup();
    expect(M.CompileBlueprintCommand).toBeUndefined();
  });

  it('render goes through the module with the app’s words; plan of the org scope is refused for an unknown scope', async () => {
    const { queryBus, ctx, M } = setup();
    const rendered = (
      await queryBus.send(new M.RenderBlueprintQuery({ scope: { plan: 'Basic' } }), ctx)
    )._unsafeUnwrap();
    expect(rendered.markdown.startsWith('# Basic plan\n')).toBe(true);
    expect(rendered.markdown).toContain('## reminders');
    const unknown = await queryBus.send(
      new M.PlanBlueprintQuery({ document: { scope: { nope: 'x' } } }),
      ctx,
    );
    expect(unknown._unsafeUnwrapErr().code).toBe('blueprints.unknown_scope');
  });
});
