// Rules WITH the kernel: the governed-automation demo. An event fires, the
// AutomationEngine judges it against declarative rules, and a matched rule
// dispatches a cataloged command THROUGH THE FULL ONION — so the reminder it
// sends is entitlement-checked, transactional, and lands in the event log as
// actor {type:'rule'} at hop 1 with causation pointing at the trigger.
//
// Run it:   pnpm --filter example-automations start
//
// Compare with examples/rules-only — the PURE layer (evaluator, no buses)
// standing alone. This file is what the coupling buys.

import { z } from 'zod';
import { ok } from 'neverthrow';
import {
  Catalog,
  CommandBus,
  callerContext,
  composeModules,
  createMessageKit,
  createTxStorage,
  defineEvent,
  defineModule,
  EntitlementMiddleware,
  InMemoryEventBus,
  LoggingMiddleware,
  QueryBus,
  TransactionMiddleware,
  type EventLogWriter,
  type TransactionRunner,
} from '@mcorrigan89/kernel';
import '@mcorrigan89/kernel/actors';
import {
  AutomationEngine,
  defineFacts,
  memoryRuleRepository,
  ruleActions,
  rulesFrom,
  rulesModule,
  type EvaluationRecord,
} from '@mcorrigan89/kernel/rules';

// ── 1. Identity + kit + a minimal in-memory event log ───────────────────────
const identity = z.object({ tenantId: z.string(), byUserId: z.string() });
const kit = createMessageKit(identity); // the packaged rulesModule takes the kit itself
const { command } = kit;

class Tx {
  private staged: (() => void)[] = [];
  stage(apply: () => void) {
    this.staged.push(apply);
  }
  commit() {
    for (const apply of this.staged) apply();
  }
}
const eventLog: {
  id: string;
  type: string;
  actor: string;
  hop: number;
  causation: string | null;
}[] = [];
const runner: TransactionRunner<Tx> = {
  async run(fn) {
    const tx = new Tx();
    const result = await fn(tx);
    tx.commit();
    return result;
  },
};
const txStorage = createTxStorage<Tx>();
let seq = 0;
const logWriter: EventLogWriter = {
  async write(entries, client) {
    for (const entry of entries) {
      entry.eventLogId = `evt-${++seq}`;
      const row = {
        id: entry.eventLogId,
        type: entry.event.eventType,
        actor: entry.meta.actor.type,
        hop: entry.meta.hop,
        causation: entry.meta.causationEventId ?? null,
      };
      (client as Tx).stage(() => eventLog.push(row));
    }
  },
};

// ── 2. Compose the buses ────────────────────────────────────────────────────
const catalog = new Catalog();
const commandBus = new CommandBus(catalog);
const queryBus = new QueryBus(catalog);
const logger = { info: () => {}, warn: () => {} };
const eventBus = new InMemoryEventBus({
  logWriter,
  rootClient: eventLog,
  txBuffer: txStorage,
  onError: (error, type) => console.error('subscriber failed', type, error),
});
commandBus.use(
  new LoggingMiddleware(logger),
  new EntitlementMiddleware(catalog),
  new TransactionMiddleware(runner, txStorage, eventBus),
);
queryBus.use(new LoggingMiddleware(logger), new EntitlementMiddleware(catalog));

// ── 3. The billing domain: two commands, two events ─────────────────────────
class InvoiceOverdueEvent extends defineEvent<{ invoiceId: string; totalCents: number }>(
  'invoices.overdue',
) {}
class ReminderSentEvent extends defineEvent<{ invoiceId: string; note: string }>(
  'invoices.reminder_sent',
) {}

class MarkOverdueCommand extends command({
  name: 'invoices.mark_overdue',
  module: 'billing',
  description: 'Flag an invoice as overdue (raises the event rules react to).',
  input: z.object({ invoiceId: z.uuid(), totalCents: z.int().min(1) }),
  output: z.object({ flagged: z.boolean() }),
  permission: 'invoices:write',
  agent: { expose: true, ruleAction: false }, // not a sensible automation ACTION — only a trigger
}) {}

class SendReminderCommand extends command({
  name: 'invoices.send_reminder',
  module: 'billing',
  description: 'Send a payment reminder for an invoice.',
  input: z.object({ invoiceId: z.uuid(), note: z.string().default('') }),
  output: z.object({ sent: z.boolean() }),
  permission: 'invoices:write',
  agent: { expose: true }, // ruleAction defaults to allowed → in the vocabulary
}) {}

const billingModule = defineModule('billing', (m) => {
  m.command(MarkOverdueCommand, () => ({
    async handle(msg: InstanceType<typeof MarkOverdueCommand>) {
      await eventBus.publish([new InvoiceOverdueEvent(msg.payload)]);
      return ok({ flagged: true });
    },
  }));
  m.command(SendReminderCommand, () => ({
    async handle(msg: InstanceType<typeof SendReminderCommand>) {
      console.log(`  → reminder sent for ${msg.payload.invoiceId} (“${msg.payload.note}”)`);
      await eventBus.publish([new ReminderSentEvent(msg.payload)]);
      return ok({ sent: true });
    },
  }));
  // the engine is a subscriber like any other — wired WITH the domain,
  // carrying the stable name a durable bus would track deliveries by.
  // (Closure over `engine`, declared below: the factory only runs at
  // composeModules, well after the engine exists.)
  m.onAll('automation-engine', () => engine);
});

// ── 4. The rules: data in a store, judged by the engine ─────────────────────
// The fact vocabulary, declared once — `fact:` and `op:` autocomplete against
// it below, and a typo'd name or an illegal op is a COMPILE error (a bare
// `RuleLike[]` annotation would check nothing: `definition` is `unknown`).
const invoiceFacts = defineFacts({
  'event.totalCents': {
    type: 'number',
    label: 'Overdue amount',
    description: 'From the trigger event, in cents',
  },
  'event.invoiceId': { type: 'string', label: 'Invoice id', description: 'The overdue invoice' },
});

// Source 1 — HARDCODED policy: typed against the registry, reviewed in PRs.
const policyRules = rulesFrom(invoiceFacts, [
  {
    id: 'rule-remind-large',
    name: 'policy: remind on large overdue invoices',
    definition: {
      conditions: { all: [{ fact: 'event.totalCents', op: '>', value: 500_00 }] },
      actions: [{ command: 'invoices.send_reminder', input: { note: 'friendly nudge' } }],
    },
  },
]);

// Source 2 — MANAGED rules: the packaged rulesModule mints rules.list/get/
// create/update/set_status/builder_options/dry_run through THIS app's kit.
// The same registry that types the hardcoded rules feeds builder_options —
// one definition, and the agent's authoring vocabulary derives from it too.
const repository = memoryRuleRepository();
const managed = rulesModule({
  kit,
  repository,
  catalog,
  facts: invoiceFacts,
  triggers: [InvoiceOverdueEvent], // the CLASS, not a string — typo-proof, rename-proof
});

const grants = {
  modules: new Set(['billing', 'automations']),
  permissions: new Set(['invoices:read', 'invoices:write', 'rules:read', 'rules:write']),
};
const evaluations: EvaluationRecord[] = [];

const engine = new AutomationEngine({
  commandBus,
  catalog,
  // THE MERGE: hardcoded policy + runtime-managed rules, one store — the
  // engine can't tell the sources apart, which is the point
  store: {
    async rulesFor(event) {
      if (event.eventType !== 'invoices.overdue') return [];
      return [...policyRules, ...(await repository.rulesFor(event))];
    },
  },
  // YOUR fact vocabulary — here: just the event payload as event.*
  facts: {
    async resolve(_ctx, event) {
      return Object.fromEntries(Object.entries(event.data).map(([k, v]) => [`event.${k}`, v]));
    },
  },
  // what rules act WITH: org authority + a system identity, never a person's
  authority: async () => ({ grants, identity: { tenantId: 'acme', byUserId: 'system' } }),
  logger,
  onEvaluation: (record) => void evaluations.push(record),
  // "act on the thing the event is about": the trigger supplies the subject
  inputFromEvent: (event) => ({ invoiceId: event.data['invoiceId'] }),
  // the fire-once tripwire completes THROUGH the packaged command — the
  // disable lands in the event log as a rule-actor consequence
  onFiredOnce: async (rule, ruleCtx) => {
    await commandBus.send(
      new managed.messages.SetRuleStatusCommand({ ruleId: rule.id, status: 'disabled' }),
      ruleCtx,
    );
  },
});

composeModules({ commandBus, queryBus, eventBus }, [billingModule, managed.module]);

// ── 5. Scenario ─────────────────────────────────────────────────────────────
const ctx = callerContext({
  transport: 'http',
  actor: { type: 'user', userId: 'alice' },
  grants,
  identity: { tenantId: 'acme', byUserId: 'alice' },
});

console.log(
  'rule-actionable commands:',
  ruleActions(catalog).map((entry) => entry.name),
);

const big = '00000000-0000-4000-8000-00000000b16e';
const small = '00000000-0000-4000-8000-000000005a11';
console.log('\nmarking BIG invoice overdue ($900) — policy rule fires:');
await commandBus.send(new MarkOverdueCommand({ invoiceId: big, totalCents: 900_00 }), ctx);
console.log('marking SMALL invoice overdue ($3) — no match:');
await commandBus.send(new MarkOverdueCommand({ invoiceId: small, totalCents: 3_00 }), ctx);

// a rule created AT RUNTIME through the packaged command — the way a UI or
// an agent would author one. Fire-once: it disables itself after matching.
const escalation = (
  await commandBus.send(
    new managed.messages.CreateRuleCommand({
      name: 'managed: one-time escalation',
      trigger: 'invoices.overdue',
      once: true,
      definition: {
        conditions: { all: [{ fact: 'event.totalCents', op: '>', value: 100_00 }] },
        actions: [{ command: 'invoices.send_reminder', input: { note: 'ESCALATION' } }],
      },
    }),
    ctx,
  )
)._unsafeUnwrap();
console.log(`\ncreated at runtime: "${escalation.name}" (fire-once)`);

console.log('marking BIG invoice overdue again — BOTH sources fire, tripwire trips:');
await commandBus.send(new MarkOverdueCommand({ invoiceId: big, totalCents: 900_00 }), ctx);
console.log('marking BIG invoice overdue once more — the fire-once rule is gone:');
await commandBus.send(new MarkOverdueCommand({ invoiceId: big, totalCents: 900_00 }), ctx);
console.log(
  'managed rule status:',
  (
    await queryBus.send(new managed.messages.GetRuleQuery({ ruleId: escalation.id }), ctx)
  )._unsafeUnwrap().status,
);

// ── 6. The receipts: every verdict with its working, then the causal chain ──
console.log('\nevaluations (rule · matched · working):');
for (const record of evaluations) {
  const working = record.checks
    .map((check) => `${check.fact} ${check.op} ${String(check.expected)} → ${check.passed}`)
    .join(', ');
  const outcomes = record.dispatched.map((d) => `${d.command}=${d.outcome}`).join(', ') || '—';
  console.log(
    `  ${record.rule.name}  matched=${record.matched}  [${working}]  actions: ${outcomes}`,
  );
}

console.log('\nevent log (actor · hop · causation):');
for (const row of eventLog) {
  console.log(
    `  ${row.id}  ${row.type.padEnd(26)} ${row.actor.padEnd(6)} hop=${row.hop}  ${row.causation ? '← ' + row.causation : ''}`,
  );
}
