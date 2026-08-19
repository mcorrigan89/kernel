import '../actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  createMessageKit,
  DomainError,
  type CallerContext,
  type EventMeta,
} from '../index.js';
import type { DomainEventLike } from '../events/event.js';
import { AutomationEngine, ruleActions, type EvaluationRecord } from './engine.js';
import type { RuleLike } from './rule.js';

const { command } = createMessageKit(z.object({ orgId: z.uuid() }));
const ORG = '00000000-0000-4000-8000-000000000001';

class SendReminderCommand extends command({
  name: 'invoices.send_reminder',
  module: 'billing',
  description: 'x',
  input: z.object({ invoiceId: z.uuid(), note: z.string().optional() }),
  output: z.object({ sent: z.boolean() }),
  agent: { expose: true }, // ruleAction defaults to allowed
}) {}

class EscalateCommand extends command({
  name: 'invoices.escalate',
  module: 'billing',
  description: 'x',
  input: z.object({ invoiceId: z.uuid() }),
  output: z.object({ ok: z.boolean() }),
  agent: { expose: true, ruleAction: false }, // exposed to the agent, NOT to rules
}) {}

class InternalCommand extends command({
  name: 'invoices.internal',
  module: 'billing',
  description: 'x',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  // no agent config at all
}) {}

class ReminderFailed extends DomainError {
  readonly code = 'invoices.reminder_failed';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'x';
}

const INVOICE = '00000000-0000-4000-8000-00000000fee1';
const overdueEvent: DomainEventLike = {
  eventType: 'invoices.overdue',
  occurredAt: new Date(),
  data: { invoiceId: INVOICE, totalCents: 9000 },
};
const meta = (over?: Partial<EventMeta>): EventMeta => ({
  actor: { type: 'user', userId: 'u1' },
  hop: 0,
  eventLogId: 'evt-42',
  ...over,
});

const RULE: RuleLike = {
  id: 'rule-1',
  name: 'remind on overdue',
  definition: {
    conditions: { all: [{ fact: 'event.totalCents', op: '>', value: 5000 }] },
    actions: [{ command: 'invoices.send_reminder', input: { note: 'auto' } }],
  },
};

function setup(
  rules: RuleLike[],
  overrides?: Partial<ConstructorParameters<typeof AutomationEngine>[0]>,
) {
  const catalog = new Catalog();
  const commandBus = new CommandBus(catalog);
  const seen: { payload: Record<string, unknown>; ctx?: CallerContext }[] = [];
  commandBus.register(SendReminderCommand, () => ({
    async handle(msg: InstanceType<typeof SendReminderCommand>) {
      seen.push({ payload: msg.payload });
      return msg.payload.note === 'fail' ? err(new ReminderFailed('x')) : ok({ sent: true });
    },
  }));
  commandBus.register(EscalateCommand, () => ({
    async handle() {
      return ok({ ok: true });
    },
  }));
  commandBus.register(InternalCommand, () => ({
    async handle() {
      return ok({ ok: true });
    },
  }));

  const evaluations: EvaluationRecord[] = [];
  const logs: string[] = [];
  const storeCalls: string[] = [];
  const engine = new AutomationEngine({
    commandBus,
    catalog,
    store: {
      async rulesFor(event) {
        storeCalls.push(event.eventType);
        return rules;
      },
    },
    facts: {
      async resolve(_ctx, event) {
        return Object.fromEntries(Object.entries(event.data).map(([k, v]) => [`event.${k}`, v]));
      },
    },
    authority: async () => ({
      grants: { modules: new Set(['billing']), permissions: new Set(['invoices:write']) },
      identity: { orgId: ORG },
    }),
    logger: { info: (_o, m) => logs.push(m), warn: (_o, m) => logs.push(m) },
    onEvaluation: (record) => void evaluations.push(record),
    inputFromEvent: (event) => ({ invoiceId: event.data['invoiceId'] }),
    ...overrides,
  });
  return { engine, catalog, seen, evaluations, logs, storeCalls };
}

describe('AutomationEngine — the governed dispatch', () => {
  it('a matched rule dispatches a cataloged command with rule actor, hop+1, causation, and injected identity', async () => {
    const t = setup([RULE]);
    await t.engine.handle(overdueEvent, meta());

    expect(t.seen).toHaveLength(1);
    // inputFromEvent merged UNDER action.input; identity injected by the bus
    expect(t.seen[0]!.payload).toEqual({ invoiceId: INVOICE, note: 'auto', orgId: ORG });
    expect(t.evaluations[0]).toMatchObject({
      matched: true,
      eventLogId: 'evt-42',
      dispatched: [{ command: 'invoices.send_reminder', outcome: 'ok' }],
    });
    expect(t.evaluations[0]!.checks[0]).toMatchObject({ fact: 'event.totalCents', passed: true });
    expect(t.logs).toContain('automation fired');
  });

  it('non-matching rules dispatch nothing but still record their working', async () => {
    const t = setup([RULE]);
    await t.engine.handle(
      { ...overdueEvent, data: { invoiceId: INVOICE, totalCents: 100 } },
      meta(),
    );
    expect(t.seen).toHaveLength(0);
    expect(t.evaluations[0]).toMatchObject({ matched: false, dispatched: [] });
  });

  it('the hop cap stops the chain BEFORE loading rules; rule-caused events are skipped', async () => {
    const t = setup([RULE]);
    await t.engine.handle(overdueEvent, meta({ hop: 3 }));
    expect(t.storeCalls).toEqual([]); // never even loaded
    expect(t.logs).toContain('automation hop cap reached — chain stopped');

    await t.engine.handle(overdueEvent, meta({ actor: { type: 'rule', ruleId: 'other' } }));
    expect(t.storeCalls).toEqual([]); // one-directional chains
  });

  it('an invalid stored definition is skipped and reported, never a crash', async () => {
    const t = setup([{ id: 'bad', name: 'bad', definition: { nope: true } }, RULE]);
    await t.engine.handle(overdueEvent, meta());
    expect(t.logs).toContain('automation rule definition invalid — skipped');
    expect(t.seen).toHaveLength(1); // the valid rule still fired
  });

  it('action guards: unknown, not-rule-actionable, and invalid input become outcomes, not crashes', async () => {
    const rule: RuleLike = {
      id: 'r2',
      name: 'many actions',
      definition: {
        conditions: { all: [] },
        actions: [
          { command: 'nope.missing', input: {} },
          { command: 'invoices.escalate', input: {} }, // ruleAction: false — enforced at dispatch
          { command: 'invoices.internal', input: {} }, // not agent-exposed at all
          { command: 'invoices.send_reminder', input: { invoiceId: 'not-a-uuid' } },
        ],
      },
    };
    const t = setup([rule]);
    await t.engine.handle(overdueEvent, meta());
    expect(t.seen).toHaveLength(0);
    expect(t.evaluations[0]!.dispatched.map((d) => d.outcome)).toEqual([
      'unknown_command',
      'not_rule_actionable',
      'not_rule_actionable',
      expect.stringContaining('invalid_input'),
    ]);
  });

  it('a handler Err is an outcome; fire-once completion runs only on a match', async () => {
    const failing: RuleLike = {
      ...RULE,
      id: 'r3',
      once: true,
      definition: {
        conditions: { all: [] },
        actions: [{ command: 'invoices.send_reminder', input: { note: 'fail' } }],
      },
    };
    const completed: string[] = [];
    const t = setup([failing], {
      onFiredOnce: async (rule, ctx) => void completed.push(`${rule.id}:${ctx.actor.type}`),
    });
    await t.engine.handle(overdueEvent, meta());
    expect(t.evaluations[0]!.dispatched[0]!.outcome).toBe('error: invoices.reminder_failed');
    expect(completed).toEqual(['r3:rule']); // fired (even though the action errored) → completes

    const unmatched: RuleLike = {
      ...RULE,
      id: 'r4',
      once: true,
      definition: {
        conditions: { all: [{ fact: 'event.totalCents', op: '>', value: 999999 }] },
        actions: [{ command: 'invoices.send_reminder', input: {} }],
      },
    };
    const t2 = setup([unmatched], { onFiredOnce: async (rule) => void completed.push(rule.id) });
    await t2.engine.handle(overdueEvent, meta());
    expect(completed).toEqual(['r3:rule']); // no match → no completion
  });

  it('a telemetry failure never undoes the actions', async () => {
    const t = setup([RULE], {
      onEvaluation: () => {
        throw new Error('telemetry db down');
      },
    });
    await t.engine.handle(overdueEvent, meta());
    expect(t.seen).toHaveLength(1); // action dispatched and stayed dispatched
    expect(t.logs).toContain('automation telemetry write failed');
  });

  it('ruleActions() is the enforced vocabulary: exposed commands minus ruleAction:false', async () => {
    const t = setup([]);
    expect(ruleActions(t.catalog).map((entry) => entry.name)).toEqual(['invoices.send_reminder']);
  });
});

describe('AutomationEngine — isolation and context edges', () => {
  it('a crashing authority() skips THAT rule and its siblings still fire', async () => {
    const second: RuleLike = { ...RULE, id: 'rule-2', name: 'second' };
    let calls = 0;
    const t = setup([RULE, second], {
      authority: async () => {
        if (calls++ === 0) throw new Error('grants service down');
        return {
          grants: { modules: new Set(['billing']), permissions: new Set(['invoices:write']) },
          identity: { orgId: ORG },
        };
      },
    });
    await t.engine.handle(overdueEvent, meta());
    expect(t.seen).toHaveLength(1); // the second rule fired despite the first crashing
    expect(t.logs).toContain('automation rule crashed — skipped');
  });

  it('a crashing facts.resolve() is isolated the same way', async () => {
    const second: RuleLike = { ...RULE, id: 'rule-2', name: 'second' };
    let calls = 0;
    const t = setup([RULE, second], {
      facts: {
        async resolve(_ctx, event) {
          if (calls++ === 0) throw new Error('query bus exploded');
          return Object.fromEntries(Object.entries(event.data).map(([k, v]) => [`event.${k}`, v]));
        },
      },
    });
    await t.engine.handle(overdueEvent, meta());
    expect(t.seen).toHaveLength(1);
    expect(t.logs).toContain('automation rule crashed — skipped');
  });

  it('a crashing inputFromEvent becomes an action OUTCOME; sibling actions still dispatch', async () => {
    const rule: RuleLike = {
      id: 'r-multi',
      name: 'two actions',
      definition: {
        conditions: { all: [] },
        actions: [
          { command: 'invoices.send_reminder', input: {} },
          { command: 'invoices.send_reminder', input: { invoiceId: INVOICE, note: 'explicit' } },
        ],
      },
    };
    let calls = 0;
    const t = setup([rule], {
      inputFromEvent: () => {
        if (calls++ === 0) throw new Error('bad event shape');
        return {};
      },
    });
    await t.engine.handle(overdueEvent, meta());
    expect(t.evaluations[0]!.dispatched.map((d) => d.outcome)).toEqual([
      'crashed',
      'ok', // the author-supplied invoiceId carried the second action
    ]);
    expect(t.seen).toHaveLength(1);
  });

  it('rule dispatches carry the full reaction context: rule actor, hop+1, causation, automation transport', async () => {
    const t = setup([RULE]);
    const contexts: CallerContext[] = [];
    // a spy middleware sees exactly what every other middleware would
    t.engine['deps'].commandBus.use({
      async execute(_message, ctx, next) {
        contexts.push(ctx);
        return next();
      },
    });
    await t.engine.handle(overdueEvent, meta({ hop: 1, eventLogId: 'evt-99' }));
    expect(contexts[0]).toMatchObject({
      actor: { type: 'rule', ruleId: 'rule-1' },
      hop: 2,
      causationEventId: 'evt-99',
      transport: 'automation',
    });
  });

  it('rules with nested/not/exists conditions evaluate through the engine with a full trail', async () => {
    const nested: RuleLike = {
      id: 'r-nested',
      name: 'nested',
      definition: {
        conditions: {
          all: [
            { fact: 'event.totalCents', op: 'exists' },
            { not: { fact: 'event.totalCents', op: '<', value: 5000 } }, // 9000 is not below the floor
          ],
        },
        actions: [{ command: 'invoices.send_reminder', input: {} }],
      },
    };
    const t = setup([nested]);
    await t.engine.handle(overdueEvent, meta());
    expect(t.seen).toHaveLength(1);
    expect(t.evaluations[0]!.checks.map((check) => [check.op, check.passed])).toEqual([
      ['exists', true],
      ['<', false], // the raw leaf verdict; not() flipped it to satisfy the rule
    ]);
  });
});
