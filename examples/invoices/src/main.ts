// A complete @mcorrigan89/kernel consumer in one file: an in-memory invoices
// app exercising the whole surface — custom actor vocabulary, message kit,
// entity + events, the middleware onion, transactional event log, a reactive
// subscriber continuing the causal chain, and the agent tool inventory.
//
// Run it:   pnpm --filter example-invoices start   (or: node src/main.ts)

import { z } from 'zod';
import { err, ok } from 'neverthrow';
import {
  BaseEntity,
  Catalog,
  CommandBus,
  createMessageKit,
  createTxStorage,
  DomainError,
  defineEvent,
  EntitlementMiddleware,
  InMemoryEventBus,
  LoggingMiddleware,
  QueryBus,
  reactionContext,
  TransactionMiddleware,
  type CallerContext,
  type EventLogWriter,
  type TransactionRunner,
} from '@mcorrigan89/kernel';
import { agentTools } from '@mcorrigan89/kernel/agent';

// ── 0. The actor vocabulary — THIS app has users and the system, nothing else.
// (Alternative: `import '@mcorrigan89/kernel/actors'` for the classic five.)
declare module '@mcorrigan89/kernel' {
  interface ActorRegistry {
    user: { userId: string };
    system: { name: string };
  }
}

// ── 1. Identity + the message kit — declared once for the whole app.
const identity = z.object({ tenantId: z.string(), byUserId: z.string() });
const { command, query } = createMessageKit(identity);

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
  eventLog: [] as {
    id: string;
    type: string;
    actor: string;
    hop: number;
    causation: string | null;
  }[],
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
      const row = {
        id: entry.eventLogId,
        type: entry.event.eventType,
        actor: entry.meta.actor.type,
        hop: entry.meta.hop,
        causation: entry.meta.causationEventId ?? null,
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
const eventBus = new InMemoryEventBus({
  logWriter,
  rootClient: db,
  txBuffer: txStorage,
  onError: (error, type) => console.error('subscriber failed', type, error),
});
commandBus.use(
  new LoggingMiddleware(logger),
  new EntitlementMiddleware(catalog),
  new TransactionMiddleware(runner, txStorage, eventBus),
);
queryBus.use(new LoggingMiddleware(logger), new EntitlementMiddleware(catalog));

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
  input: z.object({ amountCents: z.int().min(1).describe('Amount in cents, e.g. 15000 = $150.00') }),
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

// ── 7. Handlers — the five beats, then registration.
const toDTO = (invoice: Invoice) => ({
  id: invoice.id,
  amountCents: invoice.amountCents,
  sent: invoice.sent,
});

commandBus.register(CreateInvoiceCommand, () => ({
  async handle(msg: InstanceType<typeof CreateInvoiceCommand>) {
    const invoice = Invoice.create(msg.payload.amountCents);
    saveInvoice(invoice);
    await eventBus.publish(invoice.publishEvents());
    return ok(toDTO(invoice));
  },
}));

commandBus.register(SendInvoiceCommand, () => ({
  async handle(msg: InstanceType<typeof SendInvoiceCommand>) {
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

class IssueReceiptCommand extends command({
  name: 'invoices.issue_receipt',
  module: 'billing',
  description: 'Issue a receipt for a sent invoice (system reaction).',
  input: z.object({ invoiceId: z.uuid() }),
  output: z.object({ issued: z.boolean() }),
  agent: { expose: false }, // a consequence, never an agent goal
}) {}

commandBus.register(IssueReceiptCommand, () => ({
  async handle(msg: InstanceType<typeof IssueReceiptCommand>) {
    await eventBus.publish([new ReceiptIssuedEvent({ invoiceId: msg.payload.invoiceId })]);
    return ok({ issued: true });
  },
}));

queryBus.register(GetInvoiceQuery, () => ({
  async handle(msg: InstanceType<typeof GetInvoiceQuery>) {
    const row = db.invoices.get(msg.payload.invoiceId);
    return row ? ok(row) : err(new InvoiceNotFound('missing'));
  },
}));

// ── 8. A reactive subscriber — the causal chain continues through it.
const grants = {
  modules: new Set(['billing']),
  permissions: new Set(['invoices:read', 'invoices:write']),
};
eventBus.subscribe(InvoiceSentEvent, {
  handle: (event, meta) =>
    commandBus
      .send(
        new IssueReceiptCommand({ invoiceId: event.data.invoiceId }),
        reactionContext({
          meta, // → hop+1, causation = the invoices.sent row
          actor: { type: 'system', name: 'receipt-issuer' },
          grants,
          identity: { tenantId: 'acme', byUserId: 'system' },
        }),
      )
      .then(() => undefined),
});

// ── 9. Run a scenario.
const ctx: CallerContext<{ tenantId: string; byUserId: string }> = {
  requestId: 'req-1',
  transport: 'http',
  actor: { type: 'user', userId: 'alice' },
  grants,
  identity: { tenantId: 'acme', byUserId: 'alice' },
  hop: 0,
};

const created = await commandBus.send(new CreateInvoiceCommand({ amountCents: 15_000 }), ctx);
const invoice = created._unsafeUnwrap();
console.log('created:', invoice.id, `$${invoice.amountCents / 100}`);

const sent = await commandBus.send(new SendInvoiceCommand({ invoiceId: invoice.id }), ctx);
console.log('sent:', sent.isOk());

// conflict: the entity refuses, everything rolls back, the error is a value
const again = await commandBus.send(new SendInvoiceCommand({ invoiceId: invoice.id }), ctx);
console.log('second send:', again.isErr() ? `refused (${again._unsafeUnwrapErr().code})` : 'BUG');

// entitlement: a reader cannot write
const reader: typeof ctx = {
  ...ctx,
  grants: { modules: new Set(['billing']), permissions: new Set(['invoices:read']) },
};
const denied = await commandBus.send(new SendInvoiceCommand({ invoiceId: invoice.id }), reader);
console.log('reader sending:', denied.isErr() ? `denied (${denied._unsafeUnwrapErr().code})` : 'BUG');

// the agent inventory, grants-filtered, glossaries included
const tools = agentTools({ catalog, commandBus, queryBus }, ctx);
console.log(
  'agent tools:',
  tools.map((tool) => tool.name),
);

// the event log — the causal chain, readable
console.log('\nevent log (actor · hop · causation):');
for (const row of db.eventLog) {
  console.log(
    `  ${row.id}  ${row.type.padEnd(24)} ${row.actor.padEnd(7)} hop=${row.hop}  ${row.causation ? '← ' + row.causation : ''}`,
  );
}
