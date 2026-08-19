// A complete @mcorrigan89/kernel consumer in one file: an in-memory invoices
// app exercising the whole surface — custom actor vocabulary, message kit,
// entity + events, the middleware onion, transactional event log, a reactive
// subscriber continuing the causal chain, the agent tool inventory, the
// audit surface installed as a PACKAGED DOMAIN (three lines — see section 8),
// and authority declared in modules + resolved from the EntitlementRegistry
// (verified at compose; denial disclosure per caller — sections 4, 7, 9, 10).
//
// Run it:   pnpm --filter example-invoices start   (or: node src/main.ts)

import { z } from 'zod';
import { err, ok } from 'neverthrow';
import {
  BaseEntity,
  callerContext,
  Catalog,
  EntitlementRegistry,
  CommandBus,
  composeModules,
  createMessageKit,
  defineModule,
  createTxStorage,
  DomainError,
  defineEvent,
  EntitlementMiddleware,
  InMemoryEventBus,
  LoggingMiddleware,
  QueryBus,
  reactionContext,
  TransactionMiddleware,
  type EventLogWriter,
  type TransactionRunner,
} from '@mcorrigan89/kernel';
import { agentTools } from '@mcorrigan89/kernel/agent';
import { auditModule, type AuditLogReader, type AuditRow } from '@mcorrigan89/kernel/audit';

// ── 0. The actor vocabulary — THIS app has users and the system, nothing else.
// Augment via the /registry subpath (the declaration site); augmenting the
// package root is a silent no-op. (Alternative:
// `import '@mcorrigan89/kernel/actors'` for the classic five.)
declare module '@mcorrigan89/kernel/registry' {
  interface ActorRegistry {
    user: { userId: string };
    system: { name: string };
  }
}

// ── 1. Identity + the message kit — declared once for the whole app.
const identity = z.object({ tenantId: z.string(), byUserId: z.string() });
const kit = createMessageKit(identity); // packaged domains take the kit itself
const { command, query } = kit;

// ── 2. A fake transactional database (in-memory, staged writes).
// Swap for prismaTransactions/drizzleTransactions/pgTransactions in real apps.
class Tx {
  private staged: (() => void)[] = [];
  stage(apply: () => void) {
    this.staged.push(apply);
  }
  commit() {
    for (const apply of this.staged) apply();
  }
}

interface InvoiceRow {
  id: string;
  amountCents: number;
  sent: boolean;
}
const db = {
  invoices: new Map<string, InvoiceRow>(),
  // AuditRow-shaped on purpose: the audit reader (section 8) reads these
  eventLog: [] as AuditRow[],
};

const runner: TransactionRunner<Tx> = {
  async run(fn) {
    const tx = new Tx();
    const result = await fn(tx);
    tx.commit();
    return result;
  },
};
const txStorage = createTxStorage<Tx>();

// ── 3. The one adapter: events → the event log, atomic with state.
let seq = 0;
const logWriter: EventLogWriter = {
  async write(entries, client) {
    for (const entry of entries) {
      entry.eventLogId = `evt-${++seq}`;
      const row: AuditRow = {
        id: entry.eventLogId,
        eventType: entry.event.eventType,
        occurredAt: entry.event.occurredAt,
        actor: entry.meta.actor,
        hop: entry.meta.hop,
        causationEventId: entry.meta.causationEventId ?? null,
        data: entry.event.data,
      };
      (client as Tx).stage(() => db.eventLog.push(row));
    }
  },
};

// ── 4. Compose — the whole system diagram.
const catalog = new Catalog();
const commandBus = new CommandBus(catalog);
const queryBus = new QueryBus(catalog);
const logger = { info: () => {}, warn: () => {}, error: () => {} };
// the authority vocabulary — DECLARED by modules (section 7), verified at
// compose (section 9), resolved into grants per session (section 10)
const registry = new EntitlementRegistry();
// denial disclosure is a per-caller policy: support staff learn which roles
// hold a permission; everyone else learns only the requirement
const entitlement = new EntitlementMiddleware(catalog, {
  registry,
  disclosure: (ctx) =>
    ctx.grants.permissions.has('entitlements:read') ? 'holders' : 'requirement',
});
const eventBus = new InMemoryEventBus({
  logWriter,
  rootClient: db,
  txBuffer: txStorage,
  onError: (error, type) => console.error('subscriber failed', type, error),
});
commandBus.use(
  new LoggingMiddleware(logger),
  entitlement,
  new TransactionMiddleware(runner, txStorage, eventBus),
);
queryBus.use(new LoggingMiddleware(logger), entitlement);

// ── 5. The domain: one entity, its events, its errors.
class InvoiceCreatedEvent extends defineEvent<{ invoiceId: string; amountCents: number }>(
  'invoices.created',
) {}
class InvoiceSentEvent extends defineEvent<{ invoiceId: string; amountCents: number }>(
  'invoices.sent',
) {}
class ReceiptIssuedEvent extends defineEvent<{ invoiceId: string }>('invoices.receipt_issued') {}

class InvoiceAlreadySent extends DomainError {
  readonly code = 'invoices.already_sent';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'This invoice has already been sent.';
}
class InvoiceNotFound extends DomainError {
  readonly code = 'invoices.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That invoice could not be found.';
}

class Invoice extends BaseEntity {
  sent = false;
  amountCents: number;
  private constructor(id: string, amountCents: number) {
    super(id);
    this.amountCents = amountCents;
  }

  static create(amountCents: number): Invoice {
    const invoice = new Invoice(crypto.randomUUID(), amountCents);
    invoice.addEvent(new InvoiceCreatedEvent({ invoiceId: invoice.id, amountCents }));
    return invoice;
  }

  static fromRow(row: InvoiceRow): Invoice {
    const invoice = new Invoice(row.id, row.amountCents);
    invoice.sent = row.sent;
    return invoice;
  }

  send() {
    if (this.sent) return err(new InvoiceAlreadySent(`invoice ${this.id} already sent`));
    this.sent = true;
    this.addEvent(new InvoiceSentEvent({ invoiceId: this.id, amountCents: this.amountCents }));
    return ok(undefined);
  }
}

const saveInvoice = (invoice: Invoice) => {
  const row = { id: invoice.id, amountCents: invoice.amountCents, sent: invoice.sent };
  const client = txStorage.getClient(db); // ambient tx inside a command
  if (client instanceof Tx) client.stage(() => db.invoices.set(invoice.id, row));
  else db.invoices.set(invoice.id, row);
};

// ── 6. Messages — self-describing; the agent tools derive from these.
const invoiceDTO = z.object({
  id: z.uuid(),
  amountCents: z.int().describe('Integer cents — no floats touch money'),
  sent: z.boolean(),
});

class CreateInvoiceCommand extends command({
  name: 'invoices.create',
  module: 'billing',
  description: 'Create a draft invoice for an amount.',
  input: z.object({
    amountCents: z.int().min(1).describe('Amount in cents, e.g. 15000 = $150.00'),
  }),
  output: invoiceDTO,
  permission: 'invoices:write',
  agent: { expose: true },
}) {}

class SendInvoiceCommand extends command({
  name: 'invoices.send',
  module: 'billing',
  description: 'Send an invoice to its customer. Call only when the user confirms.',
  input: z.object({ invoiceId: z.uuid() }),
  output: invoiceDTO,
  permission: 'invoices:write',
  agent: { expose: true },
}) {}

class GetInvoiceQuery extends query({
  name: 'invoices.get',
  module: 'billing',
  description: 'Fetch one invoice by id.',
  input: z.object({ invoiceId: z.uuid() }),
  output: invoiceDTO,
  permission: 'invoices:read',
  agent: { expose: true },
}) {}

class IssueReceiptCommand extends command({
  name: 'invoices.issue_receipt',
  module: 'billing',
  description: 'Issue a receipt for a sent invoice (system reaction).',
  input: z.object({ invoiceId: z.uuid() }),
  output: z.object({ issued: z.boolean() }),
  agent: { expose: false }, // a consequence, never an agent goal
}) {}

// ── 7. The module — handlers AND the reactive subscriber, declared together.
// In a multi-domain app each domain exports one of these from its own file;
// the composition root imports the values and composes them in one call.
const toDTO = (invoice: Invoice) => ({
  id: invoice.id,
  amountCents: invoice.amountCents,
  sent: invoice.sent,
});

interface Deps {
  commandBus: CommandBus; // for the reactive subscriber's dispatch
  registry: EntitlementRegistry; // the reaction resolves its authority from it
}

const billingModule = defineModule<Deps>('billing', (m) => {
  m.command(CreateInvoiceCommand, () => ({
    async handle(msg) {
      const invoice = Invoice.create(msg.payload.amountCents);
      saveInvoice(invoice);
      await eventBus.publish(invoice.publishEvents());
      return ok(toDTO(invoice));
    },
  }));

  m.command(SendInvoiceCommand, () => ({
    async handle(msg) {
      const row = db.invoices.get(msg.payload.invoiceId);
      if (!row) return err(new InvoiceNotFound(`invoice ${msg.payload.invoiceId} not found`));
      const invoice = Invoice.fromRow(row);
      const sent = invoice.send(); // the entity enforces the rule
      if (sent.isErr()) return err(sent.error);
      saveInvoice(invoice);
      await eventBus.publish(invoice.publishEvents());
      return ok(toDTO(invoice));
    },
  }));

  m.command(IssueReceiptCommand, () => ({
    async handle(msg) {
      await eventBus.publish([new ReceiptIssuedEvent({ invoiceId: msg.payload.invoiceId })]);
      return ok({ issued: true });
    },
  }));

  m.query(GetInvoiceQuery, () => ({
    async handle(msg) {
      const row = db.invoices.get(msg.payload.invoiceId);
      return row ? ok(row) : err(new InvoiceNotFound('missing'));
    },
  }));

  // the domain declares its own authority vocabulary — module key,
  // permissions, baseline role grants. Deleting this domain deletes them.
  m.entitlements((r) =>
    r
      .declareModule('billing')
      .grant('admin', 'invoices:read', 'invoices:write')
      .grant('viewer', 'invoices:read'),
  );

  // the reactive subscriber lives WITH its domain and carries the stable
  // name a durable bus would track deliveries by
  m.on(InvoiceSentEvent, 'receipt-issuer', (deps) => ({
    handle: (event, meta) =>
      deps.commandBus
        .send(
          new IssueReceiptCommand({ invoiceId: event.data.invoiceId }),
          reactionContext({
            meta, // → hop+1, causation = the invoices.sent row
            actor: { type: 'system', name: 'receipt-issuer' },
            grants: {
              modules: new Set(deps.registry.modules),
              permissions: deps.registry.permissionsFor('admin'), // org-level authority
            },
            identity: { tenantId: 'acme', byUserId: 'system' },
          }),
        )
        .then(() => undefined),
  }));
});

// ── 8. The audit surface — a PACKAGED DOMAIN added to an existing app.
// The factory mints audit.list/audit.explain through THIS app's kit, so
// identity injection, entitlements, and catalog registration come out
// native. The reader is ours (~10 lines over the same in-memory log); real
// apps use pgAuditReader with tenancy scopes.
const auditReader: AuditLogReader = {
  async list(args) {
    return db.eventLog
      .filter((row) => (args.eventType ? row.eventType === args.eventType : true))
      .toSorted(
        (a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || b.id.localeCompare(a.id),
      )
      .slice(0, args.limit);
  },
  async byId(id) {
    return db.eventLog.find((row) => row.id === id);
  },
  async causedBy(id) {
    return db.eventLog.filter((row) => row.causationEventId === id);
  },
};
const audit = auditModule({ kit, reader: auditReader });

// ── 9. Compose the modules — one call, before anything dispatches.
// catalog + entitlements present → the authority vocabulary is VERIFIED: a
// typo'd permission on any message stops the boot with the misspelling named.
composeModules(
  { commandBus, queryBus, eventBus, catalog, entitlements: registry },
  { commandBus, registry },
  [billingModule, audit.module],
);

// role grants for PACKAGED domains are the app's call (they declare module +
// permissions; they never know your roles) — and app-level roles live here too:
registry.grant('admin', 'audit:read');
registry.grant('support', 'entitlements:read', 'invoices:read');

// grants resolution collapses to a lookup — this is what makeCallerContext does per session:
const grants = {
  modules: new Set(registry.modules),
  permissions: registry.permissionsFor('admin'),
};

// ── 10. Run a scenario.
// callerContext pins hop 0 and mints the requestId — a real transport wraps
// this in its own makeCallerContext that resolves the session first
const ctx = callerContext({
  transport: 'http',
  actor: { type: 'user', userId: 'alice' },
  grants,
  identity: { tenantId: 'acme', byUserId: 'alice' },
});

const created = await commandBus.send(new CreateInvoiceCommand({ amountCents: 15_000 }), ctx);
const invoice = created._unsafeUnwrap();
console.log('created:', invoice.id, `$${invoice.amountCents / 100}`);

const sent = await commandBus.send(new SendInvoiceCommand({ invoiceId: invoice.id }), ctx);
console.log('sent:', sent.isOk());

// conflict: the entity refuses, everything rolls back, the error is a value
const again = await commandBus.send(new SendInvoiceCommand({ invoiceId: invoice.id }), ctx);
console.log('second send:', again.isErr() ? `refused (${again._unsafeUnwrapErr().code})` : 'BUG');

// entitlement: a viewer cannot write — and what the DENIAL teaches is the
// disclosure policy: a viewer learns only the requirement…
const reader: typeof ctx = {
  ...ctx,
  grants: { modules: new Set(registry.modules), permissions: registry.permissionsFor('viewer') },
};
const denied = await commandBus.send(new SendInvoiceCommand({ invoiceId: invoice.id }), reader);
console.log(
  'viewer sending:',
  denied.isErr() ? `denied (${denied._unsafeUnwrapErr().code})` : 'BUG',
);
console.log(`  viewer guidance:  ${denied._unsafeUnwrapErr().agentGuidance}`);

// …while support staff (entitlements:read) get the ask-an-admin version:
const support: typeof ctx = {
  ...ctx,
  grants: { modules: new Set(registry.modules), permissions: registry.permissionsFor('support') },
};
const supportDenied = await commandBus.send(
  new SendInvoiceCommand({ invoiceId: invoice.id }),
  support,
);
console.log(`  support guidance: ${supportDenied._unsafeUnwrapErr().agentGuidance}`);

// the agent inventory, grants-filtered, glossaries included
const tools = agentTools({ catalog, commandBus, queryBus }, ctx);
console.log(
  'agent tools:',
  tools.map((tool) => tool.name),
);

// the causal chain — through the PACKAGED audit domain, not a hand-rolled
// loop: permission-checked, agent-exposed, same queries a UI would call
const page = (await queryBus.send(new audit.messages.AuditListQuery({}), ctx))._unsafeUnwrap();
console.log('\naudit.list (actor · hop · causation):');
for (const entry of page.entries.toReversed()) {
  console.log(
    `  ${entry.id}  ${entry.eventType.padEnd(24)} ${String(entry.actor['type']).padEnd(7)} hop=${entry.hop}  ${entry.causationEventId ? '← ' + entry.causationEventId : ''}`,
  );
}

// "why did the receipt happen?" — the explain walker answers with receipts
const receipt = page.entries.find((entry) => entry.eventType === 'invoices.receipt_issued')!;
const explained = (
  await queryBus.send(new audit.messages.AuditExplainQuery({ eventId: receipt.id }), ctx)
)._unsafeUnwrap();
console.log(
  `\naudit.explain(${receipt.id}): caused by [${explained.causes.map((entry) => entry.eventType).join(' ← ')}]`,
);
