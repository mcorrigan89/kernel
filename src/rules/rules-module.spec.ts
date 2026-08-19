import '../actors.js';
import { describe, expect, it } from 'vitest';
import { ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  EntitlementMiddleware,
  QueryBus,
  type CallerContext,
  type EventMeta,
} from '../index.js';
import { captureEventBus } from '../testing/index.js';
import type { IEventBus } from '../events/event-bus.js';
import type { DomainEventLike } from '../events/event.js';
import { defineEvent } from '../events/event.js';
import { AutomationEngine } from './engine.js';
import {
  memoryRuleRepository,
  RuleNotFound,
  rulesModule,
  RuleValidationFailed,
} from './rules-module.js';

const ORG = '00000000-0000-4000-8000-000000000001';

function setup(overrides?: Partial<Parameters<typeof rulesModule>[0]>) {
  const kit = createMessageKit(z.object({ orgId: z.uuid() }));
  const repository = memoryRuleRepository();
  const catalog = new Catalog();
  const buses = {
    commandBus: new CommandBus(catalog),
    queryBus: new QueryBus(catalog),
    eventBus: captureEventBus() as IEventBus,
  };
  buses.commandBus.use(new EntitlementMiddleware(catalog));
  buses.queryBus.use(new EntitlementMiddleware(catalog));

  // one rule-actionable command for the vocabulary + engine to hit
  const reminded: Record<string, unknown>[] = [];
  class SendReminderCommand extends kit.command({
    name: 'invoices.send_reminder',
    module: 'billing',
    description: 'Send a payment reminder.',
    input: z.object({ invoiceId: z.string() }),
    output: z.object({ sent: z.boolean() }),
    agent: { expose: true },
  }) {}
  buses.commandBus.register(SendReminderCommand, () => ({
    async handle(msg: InstanceType<typeof SendReminderCommand>) {
      reminded.push(msg.payload);
      return ok({ sent: true });
    },
  }));

  // trigger list from the event CLASS — refactor-safe, typo-proof
  class InvoiceOverdueEvent extends defineEvent(
    'invoices.overdue',
    z.object({ invoiceId: z.string(), totalCents: z.int() }),
  ) {}
  const rules = rulesModule({
    kit,
    repository,
    catalog,
    facts: { 'event.totalCents': { type: 'number', label: 'Amount', description: 'cents' } },
    triggers: [InvoiceOverdueEvent],
    ...overrides,
  });
  composeModules(buses, {}, [rules.module]);

  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u1' },
    grants: {
      modules: new Set(['automations', 'billing']),
      permissions: new Set(['rules:read', 'rules:write', 'invoices:write']),
    },
    identity: { orgId: ORG },
    hop: 0,
  };
  return { kit, repository, catalog, buses, rules, ctx, reminded };
}

const DEFINITION = {
  conditions: { all: [{ fact: 'event.totalCents', op: '>' as const, value: 500_00 }] },
  actions: [{ command: 'invoices.send_reminder', input: {} }],
};

describe('rulesModule — the packaged rule-management domain', () => {
  it('mints the seven messages with read/write permissions and no ruleAction anywhere', () => {
    const t = setup();
    expect(t.catalog.get('rules.list')!.permission).toBe('rules:read');
    expect(t.catalog.get('rules.create')!.permission).toBe('rules:write');
    expect(t.catalog.get('rules.set_status')!.kind).toBe('command');
    for (const name of [
      'rules.list',
      'rules.get',
      'rules.create',
      'rules.update',
      'rules.set_status',
      'rules.builder_options',
      'rules.dry_run',
    ]) {
      const entry = t.catalog.get(name)!;
      expect(entry.agent).toEqual({ expose: true, ruleAction: false }); // rules never author rules
    }
  });

  it('create → list → get → update round-trips through the repository', async () => {
    const t = setup();
    const created = (
      await t.buses.commandBus.send(
        new t.rules.messages.CreateRuleCommand({
          name: 'remind big',
          trigger: 'invoices.overdue',
          definition: DEFINITION,
        }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(created).toMatchObject({ name: 'remind big', status: 'active', once: false });

    const listed = (
      await t.buses.queryBus.send(new t.rules.messages.ListRulesQuery({}), t.ctx)
    )._unsafeUnwrap();
    expect(listed.rules).toHaveLength(1);

    const updated = (
      await t.buses.commandBus.send(
        new t.rules.messages.UpdateRuleCommand({
          ruleId: created.id,
          name: 'remind bigger',
          trigger: 'invoices.overdue',
          definition: DEFINITION,
          once: true,
        }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(updated).toMatchObject({ name: 'remind bigger', once: true });

    const missing = await t.buses.queryBus.send(
      new t.rules.messages.GetRuleQuery({ ruleId: 'nope' }),
      t.ctx,
    );
    expect(missing._unsafeUnwrapErr()).toBeInstanceOf(RuleNotFound);
  });

  it('authoring is gated: unknown triggers and out-of-vocabulary actions are validation errors', async () => {
    const t = setup();
    const badTrigger = await t.buses.commandBus.send(
      new t.rules.messages.CreateRuleCommand({
        name: 'bad trigger',
        trigger: 'nope.event',
        definition: DEFINITION,
      }),
      t.ctx,
    );
    expect(badTrigger._unsafeUnwrapErr()).toBeInstanceOf(RuleValidationFailed);

    const badAction = await t.buses.commandBus.send(
      new t.rules.messages.CreateRuleCommand({
        name: 'bad action',
        trigger: 'invoices.overdue',
        definition: { ...DEFINITION, actions: [{ command: 'rules.create', input: {} }] }, // meta-loop attempt
      }),
      t.ctx,
    );
    const error = badAction._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(RuleValidationFailed);
    expect(error.message).toContain('rules.create'); // named, correctable

    const malformed = await t.buses.commandBus.send(
      new t.rules.messages.CreateRuleCommand({
        name: 'x',
        trigger: 'invoices.overdue',
        definition: { nope: true } as never,
      }),
      t.ctx,
    );
    expect(malformed._unsafeUnwrapErr().code).toBe('kernel.invalid_input'); // wire schema, before the handler
  });

  it('builder_options assembles the whole authoring vocabulary; dry_run judges without saving', async () => {
    const t = setup();
    const vocabulary = (
      await t.buses.queryBus.send(new t.rules.messages.BuilderOptionsQuery({}), t.ctx)
    )._unsafeUnwrap();
    expect(vocabulary.facts[0]).toMatchObject({ name: 'event.totalCents', type: 'number' });
    expect(vocabulary.actions.map((action) => action.name)).toEqual(['invoices.send_reminder']); // rules.* excluded
    expect(vocabulary.triggers).toEqual(['invoices.overdue']);

    const dry = (
      await t.buses.queryBus.send(
        new t.rules.messages.DryRunRuleQuery({
          definition: DEFINITION,
          facts: { 'event.totalCents': 900_00 },
        }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(dry.matched).toBe(true);
    expect(dry.checks[0]).toMatchObject({ fact: 'event.totalCents', passed: true });
    expect(t.repository.rules.size).toBe(0); // nothing saved, nothing acted
  });

  it('closes the manage→fire loop: created rules fire, disabled ones do not, fire-once self-disables THROUGH the packaged command', async () => {
    const t = setup();
    const created = (
      await t.buses.commandBus.send(
        new t.rules.messages.CreateRuleCommand({
          name: 'remind once',
          trigger: 'invoices.overdue',
          definition: DEFINITION,
          once: true,
        }),
        t.ctx,
      )
    )._unsafeUnwrap();

    const engine = new AutomationEngine({
      commandBus: t.buses.commandBus,
      catalog: t.catalog,
      store: t.repository, // the SAME object the messages manage
      facts: {
        async resolve(_ctx, event) {
          return { 'event.totalCents': event.data['totalCents'] };
        },
      },
      authority: async () => ({
        grants: t.ctx.grants, // includes rules:write — the self-disable dispatch needs it
        identity: { orgId: ORG },
      }),
      logger: { info: () => {}, warn: () => {} },
      inputFromEvent: (event) => ({ invoiceId: event.data['invoiceId'] }),
      // the govwell tripwire, packaged: completion is an audited dispatch
      onFiredOnce: async (rule, ctx) => {
        const disabled = await t.buses.commandBus.send(
          new t.rules.messages.SetRuleStatusCommand({ ruleId: rule.id, status: 'disabled' }),
          ctx,
        );
        expect(disabled.isOk()).toBe(true);
      },
    });

    const overdue: DomainEventLike = {
      eventType: 'invoices.overdue',
      occurredAt: new Date(),
      data: { invoiceId: 'i1', totalCents: 900_00 },
    };
    const meta: EventMeta = { actor: { type: 'user', userId: 'u1' }, hop: 0, eventLogId: 'evt-1' };

    await engine.handle(overdue, meta);
    expect(t.reminded).toHaveLength(1); // fired
    expect(t.repository.rules.get(created.id)!.status).toBe('disabled'); // tripwire completed

    await engine.handle(overdue, meta);
    expect(t.reminded).toHaveLength(1); // disabled rules are invisible to rulesFor
  });

  it('calling the factory twice trips duplicate protection; names/permissions are overridable', () => {
    const t = setup();
    const again = rulesModule({ kit: t.kit, repository: t.repository });
    expect(() => composeModules(t.buses, {}, [again.module])).toThrow(
      /already registered|duplicate/,
    );

    const custom = setup({
      module: 'workflows',
      permissions: { read: 'wf:read', write: 'wf:write' },
      names: { list: 'workflows.rules' },
    });
    expect(custom.catalog.get('workflows.rules')!.permission).toBe('wf:read');
    expect(custom.catalog.get('rules.create')!.module).toBe('workflows');
  });
});

describe('rulesModule — edges', () => {
  it('set_status and update on unknown rules return RuleNotFound; update revalidates the vocabulary', async () => {
    const t = setup();
    const missing = await t.buses.commandBus.send(
      new t.rules.messages.SetRuleStatusCommand({ ruleId: 'nope', status: 'disabled' }),
      t.ctx,
    );
    expect(missing._unsafeUnwrapErr()).toBeInstanceOf(RuleNotFound);

    const created = (
      await t.buses.commandBus.send(
        new t.rules.messages.CreateRuleCommand({
          name: 'valid rule',
          trigger: 'invoices.overdue',
          definition: DEFINITION,
        }),
        t.ctx,
      )
    )._unsafeUnwrap();
    const badUpdate = await t.buses.commandBus.send(
      new t.rules.messages.UpdateRuleCommand({
        ruleId: created.id,
        name: 'valid rule',
        trigger: 'nope.event',
        definition: DEFINITION,
        once: false,
      }),
      t.ctx,
    );
    expect(badUpdate._unsafeUnwrapErr()).toBeInstanceOf(RuleValidationFailed);
  });

  it('dry_run handles the recursive grammar — exists, not, nesting — with the trail', async () => {
    const t = setup();
    const dry = (
      await t.buses.queryBus.send(
        new t.rules.messages.DryRunRuleQuery({
          definition: {
            conditions: {
              all: [
                { fact: 'event.totalCents', op: 'exists' },
                { not: { any: [{ fact: 'event.totalCents', op: '<', value: 100 }] } },
              ],
            },
            actions: [{ command: 'invoices.send_reminder', input: {} }],
          },
          facts: { 'event.totalCents': 900 },
        }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(dry.matched).toBe(true);
    expect(dry.checks).toHaveLength(2);
  });

  it('builder_options degrades gracefully without catalog/facts/triggers', async () => {
    const kit = createMessageKit(z.object({ orgId: z.uuid() }));
    const catalog = new Catalog();
    const buses = {
      commandBus: new CommandBus(catalog),
      queryBus: new QueryBus(catalog),
      eventBus: captureEventBus() as IEventBus,
    };
    const bare = rulesModule({ kit, repository: memoryRuleRepository() }); // no catalog/facts/triggers
    composeModules(buses, {}, [bare.module]);
    const ctx: CallerContext = {
      requestId: 'r',
      transport: 'test',
      actor: { type: 'user', userId: 'u1' },
      grants: { modules: new Set(['automations']), permissions: new Set(['rules:read']) },
      identity: { orgId: ORG },
      hop: 0,
    };
    const vocabulary = (
      await buses.queryBus.send(new bare.messages.BuilderOptionsQuery({}), ctx)
    )._unsafeUnwrap();
    expect(vocabulary).toEqual({ facts: [], actions: [], triggers: [] });
  });
});
