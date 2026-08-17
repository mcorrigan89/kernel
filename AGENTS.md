# @mcorrigan89/kernel — agent guide

Instructions for AI coding agents working in a codebase that uses `@mcorrigan89/kernel`
(a CQRS + event kernel). Dense by design; the README has the prose.

## What this package is

Every operation is a typed message (command = writes, query = reads)
dispatched on a bus through middleware (logging → entitlement → transaction)
to one handler. Events raised by entities are written to an event log
atomically with state and delivered to subscribers strictly after commit.
A `Catalog` holds every operation's metadata (name, schemas, permission).

## Rules — do not violate these

1. **Never throw for business failures.** Handlers return neverthrow
   `Result<T, DomainError>`. `err(...)` triggers transaction rollback of
   state AND event-log rows together. Throwing is for programmer error only.
2. **Never put identity in wire schemas or payloads.** The bus merges
   `ctx.identity` into every payload after validation; caller-supplied
   identity fields are stripped. Handlers read identity off `msg.payload`.
3. **Never dispatch from a subscriber without `reactionContext()`.** It sets
   `hop + 1` and `causationEventId` = the triggering event's log row id —
   skipping it silently breaks the causal audit chain.
4. **Never call the DB for domain state outside a repository**, and inside
   repositories always get the client via `txStorage.getClient(root)` — that
   is what joins the ambient transaction.
5. **Entities raise events; handlers publish them.** Call domain methods,
   then `eventBus.publish(entity.publishEvents())` inside the handler.
   Never publish inside entity code; never skip publishing after a mutation.
6. **`register` each new message exactly once** in the app's composition/
   module wiring. Duplicates throw at startup — that's intended.
7. **Registration is an explicit CALL, never a module side effect.** Each
   domain exports one `defineModule<Deps>('name', (m) => { m.command(...);
   m.query(...); m.on(Event, 'subscriber-name', ...); })` value; the
   composition root calls `composeModules(buses, deps, [modules])` before
   anything dispatches. Side-effect imports (`import './handlers.js'`)
   register in module-evaluation order — reorder an import and you get "No
   handler registered" at runtime. Never register directly on a bus from a
   domain file.
8. **CallerContexts are built per request, never shared.** A module-level
   `export const ctx` means every caller acts as the same user with the same
   grants and one requestId forever. Transports own a `makeCallerContext(...)`
   builder that resolves identity/grants and delegates to the kernel's
   `callerContext(...)` (hop 0, fresh requestId); reactive code uses
   `reactionContext(...)` (hop+1, causation). Never hand-write the literal.

## Idioms — copy these shapes

Define an operation (the app has ONE message kit; find and reuse it):

```ts
export class SendInvoiceCommand extends command({
  name: 'invoices.send',            // dotted, stable — the routing + audit id
  module: 'billing',                // entitlement key (org-level feature gate)
  permission: 'invoices:write',     // role permission
  description: 'Send a draft invoice. Call only when the user confirms.',
  input: z.object({ invoiceId: z.uuid() }),  // wire schema — NO identity fields
  output: invoiceDTO,               // success shape; derives the Result type
  agent: { expose: true },          // opt-in visibility to agent surfaces
}) {}
```

Handler (result type is inferred from `output` — don't re-declare it):

```ts
class SendInvoiceHandler {
  async handle(msg: InstanceType<typeof SendInvoiceCommand>) {
    const { invoiceId, /* identity fields present here */ } = msg.payload;
    const found = await repo.byId(invoiceId);          // uses getClient inside
    if (found.isErr()) return err(found.error);
    const done = found.value.send();                    // entity enforces rules
    if (done.isErr()) return err(done.error);
    await repo.save(found.value);
    await eventBus.publish(found.value.publishEvents());
    return ok(toDTO(found.value));
  }
}
```

Reactive subscriber (event in → command back out, chain intact — declared
inside the domain's `defineModule` with its stable name):

```ts
m.on(InvoiceSentEvent, 'follow-upper', (deps) => ({
  handle: (event, meta) =>
    deps.commandBus.send(new FollowUpCommand({ ... }),
      reactionContext({ meta, actor: { type: 'system', name: 'follow-upper' },
                        grants: deps.grants, identity: deps.identity })),
}));
```

Errors — three audiences, always all three:

```ts
export class InvoiceAlreadySent extends DomainError {
  readonly code = 'invoices.already_sent';   // stable, dotted, machine-read
  readonly kind = 'conflict' as const;       // → HTTP status + default agent guidance
  readonly userMessage = 'This invoice has already been sent.'; // human-safe
  // override get agentGuidance() only when the default per-kind text is not enough
}
```

## Errors you may hit and what they mean

- **`Actor` is `never` / cannot construct a CallerContext** → the app hasn't
  declared its actor vocabulary. Either `import '@mcorrigan89/kernel/actors'` (classic
  five) or a `declare module '@mcorrigan89/kernel' { interface ActorRegistry {...} }`
  block. Look for an existing one before adding.
- **`Err(kernel.invalid_input)`** → payload failed the message's `input`
  schema. Fix the call site's data, not the schema, unless the schema is
  genuinely wrong.
- **`Err(kernel.module_not_enabled)` / `Err(kernel.permission_denied)`** →
  the caller's `grants` lack the message's `module`/`permission`. This is
  entitlement working; do not weaken metadata to make a call pass.
- **`bus: handler already registered` / `catalog: duplicate message name`**
  (thrown at startup) → a message was registered twice; remove one.
- **`event-bus: publish outside a transaction requires explicit meta`** →
  publishing from outside a command (script/seed): pass `meta` explicitly.

## Durable-bus + idempotency rules (when the app uses DurableEventBus)

- Subscribers REQUIRE a stable `{ name }` — never rename one casually
  (pending deliveries for the old name will dead-letter). Convention: match
  the actor name the subscriber dispatches with.
- Delivery is at-least-once: subscriber logic must tolerate redelivery. For
  command-dispatching subscribers this is automatic when the
  IdempotencyMiddleware is wired (causation-derived keys).
- Treat `Err(kernel.duplicate_operation)` as SUCCESS in reactive code
  (`isDuplicateOperation(error)`) — it means the work already happened.
- Never bypass the outbox by calling handlers directly; redelivery and
  dead-lettering only see what went through publish/deliver.

## Extension points (interfaces, not forks)

- Database: `TransactionRunner` — shipped adapters `prismaTransactions`,
  `drizzleTransactions`, `callbackTransactions`, `pgTransactions`.
- Event persistence: `EventLogWriter` (shipped: `pgEventLogWriter`; ORM
  writers are ~15 lines of app code).
- Actor vocabulary: augment `ActorRegistry` (additive, compile-time only).
- Middleware: implement `IBusMiddleware`; order in `use()` is outermost-first.

When editing a codebase built on this kernel, mirror its existing domain layout
before inventing one — the catalog (`catalog.list()`) is the authoritative
inventory of what the app can already do.
