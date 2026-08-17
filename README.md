# kernal

A CQRS + event kernel, domain-blind by construction: typed messages on a bus,
a self-describing catalog, a middleware onion (logging → entitlement →
transaction), and an atomic event log with after-commit delivery.

Extracted from a working prototype where the same registry powers a web API,
an in-app AI agent, an MCP server, and an automation engine — the design bet
is that **every operation is a typed message, so every surface derives itself
from one definition**. Add a command and it is simultaneously: validated,
entitlement-guarded, transactionally wrapped, audit-logged with
actor/hop/causation, and self-describing enough to become an agent tool.

Dependencies: `zod` and `neverthrow` (peers), Node ≥ 20.19. Nothing else —
no ORM, no framework, no HTTP library. The kernel's only database opinion is
one interface (`TransactionRunner`: a callback that commits on resolve and
rolls back on throw), with structural adapters shipped for Prisma,
callback-style ORMs (Drizzle/Kysely/knex), and raw SQL over a pg pool. You
bring one ~20-line adapter (the event-log writer) and your own transports.

## The five-minute wiring

```ts
import { z } from 'zod';
import {
  Catalog, CommandBus, QueryBus, InMemoryEventBus,
  LoggingMiddleware, EntitlementMiddleware, TransactionMiddleware,
  createMessageKit, createTxStorage, prismaTransactions, type EventLogWriter,
} from 'kernal';

// 1. Your identity shape — whatever scopes YOUR app. Declared once; the bus
//    merges ctx.identity into every payload, so wire schemas never mention
//    it and callers can never supply it.
const identity = z.object({ organizationId: z.uuid(), byUserId: z.uuid() });
export const { command, query } = createMessageKit(identity);

// 2. The ambient-transaction store, typed to your ORM's tx client.
const txStorage = createTxStorage<Prisma.TransactionClient>();

// 3. The ONE adapter: persist events to your event-log table with the given
//    client (the tx client inside a command — atomic with the state change).
const logWriter: EventLogWriter = {
  async write(entries, client) {
    for (const e of entries) {
      const row = await (client as Prisma.TransactionClient).eventLog.create({
        data: { eventType: e.event.eventType, payload: e.event.data,
                actor: e.meta.actor, hop: e.meta.hop,
                causationEventId: e.meta.causationEventId ?? null },
      });
      e.eventLogId = row.id; // delivery hands subscribers the row id
    }
  },
};

// 4. Compose. This is the whole system diagram.
const catalog = new Catalog();
export const commandBus = new CommandBus(catalog);
export const queryBus = new QueryBus(catalog);
export const eventBus = new InMemoryEventBus({
  logWriter, rootClient: prisma, txBuffer: txStorage,
  onError: (err, type) => logger.error({ err, type }, 'subscriber failed'),
});
commandBus.use(
  new LoggingMiddleware(logger),                       // outermost: sees everything, incl. denials
  new EntitlementMiddleware(catalog),                  // deny before paying for a transaction
  new TransactionMiddleware(prismaTransactions(prisma), txStorage, eventBus, { timeout: 60_000 }),
);
queryBus.use(new LoggingMiddleware(logger), new EntitlementMiddleware(catalog));
```

## An operation, end to end

```ts
import { defineEvent, DomainError } from 'kernal';

export class InvoiceSentEvent extends defineEvent<{
  invoiceId: string; totalCents: number;
}>('invoices.sent') {}

export class InvoiceAlreadySent extends DomainError {
  readonly code = 'invoices.already_sent';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'This invoice has already been sent.';
}

export class SendInvoiceCommand extends command({
  name: 'invoices.send',
  module: 'billing',                       // entitlement: what the org bought
  permission: 'invoices:write',            // authorization: who the caller is
  description: 'Send a draft invoice to its customer. Call only when the user confirms.',
  input: z.object({ invoiceId: z.uuid() }),   // wire schema — identity-free
  output: invoiceDTO,                      // derives the Result type + documents results
  agent: { expose: true },
}) {}

commandBus.register(SendInvoiceCommand, () => new SendInvoiceHandler({ invoices, eventBus }));

// any transport:
const result = await commandBus.send(new SendInvoiceCommand({ invoiceId }), callerContext);
// → Result<z.output<typeof invoiceDTO>, DomainError>, fully inferred
```

Inside the handler nothing kernel-specific appears: your repository calls
`txStorage.getClient(prisma)` and is automatically inside the command's
transaction; `eventBus.publish(entity.publishEvents())` writes event-log rows
atomically with your state and delivers to subscribers strictly after commit.
Return an `Err` and everything — state, log rows, deliveries — unwinds.

## Bring your own database

The transaction boundary is the `TransactionRunner` interface — pick the
adapter matching your stack (all structurally typed; no driver imports):

```ts
import { prismaTransactions, drizzleTransactions, callbackTransactions, pgTransactions } from 'kernal';

// Prisma (or anything $transaction-shaped)
const runner = prismaTransactions(prisma);
const txStorage = createTxStorage<Prisma.TransactionClient>();

// Drizzle — isolation/access config fixed at construction; timeouts are a
// pool/session concern in drizzle, so kernel per-call timeouts are ignored
const runner = drizzleTransactions(db, { isolationLevel: 'read committed' });
const txStorage = createTxStorage<DrizzleTx>();

// Kysely / knex / TypeORM — the catch-all for any transaction callback
const runner = callbackTransactions<Transaction<DB>>((fn) => kysely.transaction().execute(fn));

// Raw SQL over a pg Pool: BEGIN/COMMIT/ROLLBACK on a dedicated connection.
// The tx client repositories get from getClient() IS the checked-out
// connection, so every query in the handler rides the same transaction.
const runner = pgTransactions(pool);
const txStorage = createTxStorage<PoolClient>();
```

The `EventLogWriter` is equally client-agnostic — it receives whatever client
the current path holds (the tx client inside a command, your root client
outside one), so the raw-SQL version is just:

```ts
const logWriter: EventLogWriter = {
  async write(entries, client) {
    for (const e of entries) {
      e.eventLogId = crypto.randomUUID();
      await (client as PoolClient).query(
        'INSERT INTO event_log (id, event_type, payload, actor, hop, causation_event_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [e.eventLogId, e.event.eventType, e.event.data, e.meta.actor, e.meta.hop, e.meta.causationEventId ?? null],
      );
    }
  },
};
```

## What the kernel guarantees

- **Wire validation before anything** — malformed payloads return
  `Err(kernel.invalid_input)` as a value; no middleware runs.
- **Identity is never caller-supplied** — the bus overwrites payload identity
  fields from `ctx.identity` after parsing; spoofing is structurally ignored.
- **Deny before the transaction** — entitlement (module) and authorization
  (permission) are checked from catalog metadata; a denial never opens a tx.
- **State + audit commit atomically** — event-log rows are written with the
  ambient tx client; an `Err` result rolls both back together.
- **Subscribers run strictly post-commit** — they can never observe state
  that later rolled back, and each delivery carries the event's own log row
  id (the causation link for reactive dispatches).
- **Failures are values, for three audiences** — `message` (logs),
  `userMessage` (humans), `agentGuidance` (LLM agents, with per-kind retry
  policies built in).
- **Wiring is correct or the process doesn't boot** — duplicate registrations
  and duplicate catalog names throw at startup.

## Domain modeling: deliberately small

`BaseEntity` (event collection), `TrackedChild` (dirty flags), and
`syncChildren` (the unit-of-work sweep) are the entire domain-modeling
surface — ~60 lines. Entities, repositories, and read models stay
hand-written app code on purpose: invariants are the part you want to read,
and a mapping DSL is how kernels become frameworks.

## Roadmap

- `kernal/agent` — catalog → LLM tool list (grants-filtered), a no-throw
  executor that maps DomainErrors to guidance envelopes, and result-field
  glossaries generated from `output` schema descriptions.
- `kernal/mcp` — the same catalog as an MCP server, with `outputSchema`.
- A durable event-bus adapter (outbox polling + redelivery) behind the same
  `IEventBus` interface.
