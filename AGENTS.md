# @mcorrigan89/kernel — agent guide

Instructions for AI coding agents working in a codebase that uses `@mcorrigan89/kernel`
(a CQRS + event kernel). Dense by design; the README has the prose.

## What this package is

Every operation is a typed message (command = writes, query = reads)
dispatched on a bus through middleware (logging → entitlement → transaction)
to one handler. Events raised by entities are written to an event log
atomically with state and delivered to subscribers strictly after commit.
A `Catalog` holds every operation's metadata (name, schemas, permission).

## Entry points

| Import                               | Gives you                                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mcorrigan89/kernel`                | everything core: buses, catalog, middleware, entities, errors, modules, adapters                                                                                                |
| `@mcorrigan89/kernel/actors`         | the five-actor preset (`user`/`agent`/`rule`/`system`/`seed`) — a side-effect import                                                                                            |
| `@mcorrigan89/kernel/registry`       | the `ActorRegistry` declaration site — the ONLY correct augmentation target for custom vocabularies                                                                             |
| `@mcorrigan89/kernel/agent`          | `agentTools`, `executeEntry`, `anthropicTools`, `TOOL_DISCIPLINE_PROMPT` — the grants-filtered tool inventory + the SDK adapter and prompt for conversation loops               |
| `@mcorrigan89/kernel/mcp`            | `mcpTools`, `handleMcpToolCall` — the same inventory, MCP-shaped                                                                                                                |
| `@mcorrigan89/kernel/rules`          | governed automations: evaluator + typed fact registries (pure, browser-safe), `AutomationEngine`, and the packaged `rulesModule`                                                |
| `@mcorrigan89/kernel/facts`          | facts as DATA: `factDefinition` + path recipes over a `PropertyCatalog`, `codeFacts`/`factCatalog` (the merged registry), `resolveFacts` → outcomes, the packaged `factsModule` |
| `@mcorrigan89/kernel/blueprints`     | tenant config as a desired-state document: `SurfaceRegistry` + `m.configSurface(...)` declarations and the boot cross-check (step 1 of docs/blueprints.md)                      |
| `@mcorrigan89/kernel/audit`          | the packaged audit domain: `auditModule` (list + explain over the event log), readers                                                                                           |
| `@mcorrigan89/kernel/event-sourcing` | opt-in per-aggregate ES: `EventSourcedEntity`, `applies` fold, repository, snapshots, checkpoints                                                                               |
| `@mcorrigan89/kernel/projections`    | rebuildable read models: `defineProjection`, `ProjectionRunner`                                                                                                                 |
| `@mcorrigan89/kernel/testing`        | `makeCtx`, `grantsFor`, `captureEventBus` — spec helpers                                                                                                                        |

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
5. **`publishImmediate` is the audit carve-out, not a convenience.** It
   escapes the ambient transaction (root client, delivers now) so an event
   survives a rollback — failed logins, security denials. Domain events use
   `publish()`; never "fix" one into the other in either direction.
6. **Secrets go in `event.transient`, never `event.data`.** `data` is the
   audit trail, persisted forever; `transient` reaches live subscribers only
   and is structurally excluded from log writers (and absent on redelivery —
   subscribers treat it as best-effort). A raw token or email body in `data`
   is a security bug.
7. **Entities raise events; handlers publish them.** Call domain methods,
   then `eventBus.publish(entity.publishEvents())` inside the handler.
   Never publish inside entity code; never skip publishing after a mutation.
8. **`register` each new message exactly once** in the app's composition/
   module wiring. Duplicates throw at startup — that's intended.
9. **Registration is an explicit CALL, never a module side effect.** Each
   domain ships a factory that takes ITS OWN typed deps and returns a
   `defineModule('name', (m) => { m.command(...); m.query(...);
m.on(Event, 'subscriber-name', ...); })` value whose wire callback closes
   over them; the composition root calls the factories and then
   `composeModules(buses, [modules])` before anything dispatches. Side-effect imports (`import './handlers.js'`)
   register in module-evaluation order — reorder an import and you get "No
   handler registered" at runtime. Never register directly on a bus from a
   domain file.
10. **CallerContexts are built per request, never shared.** A module-level
    `export const ctx` means every caller acts as the same user with the same
    grants and one requestId forever. Transports own a `makeCallerContext(...)`
    builder that resolves identity/grants and delegates to the kernel's
    `callerContext(...)` (hop 0, fresh requestId); reactive code uses
    `reactionContext(...)` (hop+1, causation). Never hand-write the literal.
11. **Declare authority in the module, resolve grants from the registry.**
    Each module's `m.entitlements((r) => r.declareModule(...).grant(...))`
    declares its module key, permissions, and baseline role grants; packaged
    domains declare module + permissions only (roles are the app's). Compose
    with `catalog` + `entitlements` present and the vocabulary is verified at
    boot — never add a permission string to a message without declaring it.
    Denial disclosure ('none' | 'requirement' | 'holders') is a per-caller
    policy on the EntitlementMiddleware; `registry.snapshot()` is exposed
    only behind a permission-gated message, never freely.
12. **A command that writes tenant configuration belongs to a `configSurface`.**
    When the app composes a `SurfaceRegistry` (`buses.surfaces`), every
    command in its config modules/namespaces must be some surface's `write`
    or `alsoWrites`, or be named in `exempt` — the boot refuses otherwise.
    Declare the surface in the domain's module beside its commands (key,
    scope, read, write, schema, select, hint; `keyOf` for lists;
    `dependsOn` for ordering; `evaluator` or `testable: false`; `toWrite`
    mapping a desired section to write steps). Never apply a blueprint by
    hand-dispatching its writes — `blueprints.apply` (confirm: true) does,
    as the caller, and records the revision.
13. **Declare the actor vocabulary via the preset import or the /registry
    subpath — never a root augmentation.** Either
    `import '@mcorrigan89/kernel/actors'` once, anywhere in the build graph,
    or `declare module '@mcorrigan89/kernel/registry' { interface
ActorRegistry {...} }` for a custom vocabulary. `declare module
'@mcorrigan89/kernel' { ... }` **does not work** — see the actor entry
    under "Errors you may hit".

## Idioms — copy these shapes

Define an operation (the app has ONE message kit; find and reuse it):

```ts
export class SendInvoiceCommand extends command({
  name: 'invoices.send', // dotted, stable — the routing + audit id
  module: 'billing', // entitlement key (org-level feature gate)
  permission: 'invoices:write', // role permission
  description: 'Send a draft invoice. Call only when the user confirms.',
  input: z.object({ invoiceId: z.uuid() }), // wire schema — NO identity fields
  output: invoiceDTO, // success shape; derives the Result type
  agent: { expose: true }, // opt-in visibility to agent surfaces
}) {}
```

Wire a domain — handlers, queries, and subscribers in one exported value:

```ts
// the factory takes THIS domain's deps — never an app-wide bag — and the
// wire callback closes over them; function application IS the injection
export function invoicesModule(deps: { db: Db; mailer: Mailer }) {
  return defineModule('invoices', (m) => {
    m.command(SendInvoiceCommand, () => new SendInvoiceHandler(deps));
    m.query(GetInvoiceQuery, () => new GetInvoiceHandler(deps));
    m.on(InvoiceSentEvent, 'receipt-issuer', () => receiptIssuer(deps));
    m.onAll('audit-sink', () => auditSink(deps)); // wildcard: every event
  });
}

// composition root, once, before anything dispatches:
composeModules({ commandBus, queryBus, eventBus }, [invoicesModule({ db, mailer })]);
```

Handler (result type is inferred from `output` — don't re-declare it):

```ts
class SendInvoiceHandler {
  async handle(msg: InstanceType<typeof SendInvoiceCommand>) {
    const { invoiceId /* identity fields present here */ } = msg.payload;
    const found = await repo.byId(invoiceId); // uses getClient inside
    if (found.isErr()) return err(found.error);
    const done = found.value.send(); // entity enforces rules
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
m.on(InvoiceSentEvent, 'follow-upper', () => ({
  handle: (event, meta) =>
    deps.commandBus.send(new FollowUpCommand({ ... }), // deps: the factory's closure
      reactionContext({ meta, actor: { type: 'system', name: 'follow-upper' },
                        grants: deps.grants, identity: deps.identity })),
}));
```

Errors — three audiences, always all three:

```ts
export class InvoiceAlreadySent extends DomainError {
  readonly code = 'invoices.already_sent'; // stable, dotted, machine-read
  readonly kind = 'conflict' as const; // → HTTP status + default agent guidance
  readonly userMessage = 'This invoice has already been sent.'; // human-safe
  // override get agentGuidance() only when the default per-kind text is not enough
}
```

Specs — use the shipped helpers instead of hand-rolling context and buses:

```ts
import { captureEventBus, grantsFor, makeCtx } from '@mcorrigan89/kernel/testing';

const events = captureEventBus(); // records instead of persisting
const ctx = makeCtx({
  actor: { type: 'user', userId: 'u1' },
  identity: { tenantId: 't1', byUserId: 'u1' },
  grants: grantsFor(catalog), // every module/permission in the catalog
});
// …dispatch, then assert on events.published / events.delivered
```

Event-sourced aggregate (only in domains that use
`@mcorrigan89/kernel/event-sourcing` — check before assuming):

```ts
class Account extends EventSourcedEntity {
  static blank(id: string) { return new Account(id); }  // for replay
  withdraw(cents: number) {
    if (cents > this.balance) return err(new InsufficientFunds(...));
    this.raise(new WithdrewEvent({ cents }));  // NEVER assign fields in domain methods —
    return ok(undefined);                      // applyEvent is the only mutator
  }
  // pure fold — no clocks, no randomness, no I/O. Use applies(): payload
  // types flow from the event class (no casts), schema-form events are
  // parsed on replay, unknown event types throw. NEVER delete an on(...)
  // for an event type that still exists in replayable history — retire one
  // deliberately with { unknown: 'ignore' } and a comment saying why.
  protected applyEvent = applies((on) => {
    on(WithdrewEvent, ({ cents }) => { this.balance -= cents; });
  });
}
// handler: load → domain method → save. NO eventBus.publish — the append IS
// the save, and save() returns Result (StaleStreamError on concurrent write):
const saved = await accounts.save(account);
if (saved.isErr()) return err(saved.error);
```

Snapshots (only if the repository has a `snapshots` config): the aggregate
implements `toSnapshot()`/`fromSnapshot(state)` as an explicit hand-written
pair. After changing the snapshot's shape, bump the repository's
`snapshots.schemaVersion` — NEVER write snapshot-migration code; stale
snapshots are ignored and replay rebuilds them.

## Choosing `kind` — it sets the agent's retry policy

Pick by what the caller should DO next, not by where the failure came from:

| kind          | Meaning                      | Guidance encoded                      |
| ------------- | ---------------------------- | ------------------------------------- |
| `validation`  | input malformed              | fix the named field, retry once       |
| `not_found`   | referent doesn't exist       | verify the id with a query first      |
| `conflict`    | valid input, state disagrees | do NOT retry same input; ask the user |
| `permission`  | role doesn't allow it        | do not retry                          |
| `entitlement` | org/plan doesn't include it  | do not retry                          |
| `transient`   | timing/infrastructure        | retry once, then stop                 |
| `internal`    | our bug                      | nothing the caller can do             |

Getting this wrong makes models flail (retrying a `conflict`) or give up too
early (treating a `transient` as fatal). `DEFAULT_GUIDANCE[kind]` is the text.

## Repo layout — where things go

Apps scaffolded by `npx kernel init` / `npx kernel add domain <name>` (and
apps following the same convention by hand) use folders for what grows,
single files for what doesn't:

```
src/
  init.ts          # composition root — buses, onion, composeModules([...])
  messages.ts      # the ONE message kit (identity schema lives here)
  context.ts       # makeCallerContext — per-request, wraps callerContext()
  identity.ts      # actor vocabulary + grants
  db.ts            # tx runner + txStorage + event-log writer
  domains/<name>/
    module.ts      # the domain's ONE export — every operation, one line each
    entities/      # one aggregate per file
    operations/    # ONE FILE PER OPERATION: message + handler together
    reactions/     # subscribers (reactionContext, stable durable-bus names)
    events.ts  errors.ts  dto.ts  repository.ts
```

To add an operation: create `domains/<name>/operations/<verb-noun>.ts`
exporting the message class and its handler factory (copy an existing file's
shape), then add one `m.command(...)`/`m.query(...)` line in the domain's
`module.ts`. The catalog name maps to the path — `invoices.send` lives in
`domains/invoices/operations/send-invoice.ts`. `init.ts` carries
`// kernel:` marker comments; `kernel add domain` inserts below them — do
not remove them.

## Errors you may hit and what they mean

- **`Actor` is `never` / cannot construct a CallerContext** → the app hasn't
  declared its actor vocabulary. Add `import '@mcorrigan89/kernel/actors';`
  once. Look for an existing one before adding.
- **`Type '"user"' is not assignable to type '"agent"'`** (or any actor type
  rejected in favor of a smaller set) → someone wrote `declare module
'@mcorrigan89/kernel' { interface ActorRegistry {...} }`. That is a SILENT
  NO-OP: `ActorRegistry` is declared in the package's internal context module
  and only re-exported from the root, so augmenting the root creates a new,
  unrelated interface and your actor types never merge. Target the
  declaration site instead: `declare module '@mcorrigan89/kernel/registry'
{ interface ActorRegistry {...} }`. It compiles, so the
  only symptom is the confusing mismatch above — the surviving types are
  whatever the preset or `/agent` (which augments correctly, internally)
  contributed. Delete the block and import the preset. A custom vocabulary is
  not currently augmentable from outside the package.
- **`Err(kernel.invalid_input)`** → payload failed the message's `input`
  schema. Fix the call site's data, not the schema, unless the schema is
  genuinely wrong.
- **`Err(kernel.module_not_enabled)` / `Err(kernel.permission_denied)`** →
  the caller's `grants` lack the message's `module`/`permission`. This is
  entitlement working; do not weaken metadata to make a call pass.
- **Agent conversations**: never hand-roll the tool_use/tool_result loop —
  use Anthropic's SDK tool runner with `anthropicTools(deps, ctx)` and
  compose `TOOL_DISCIPLINE_PROMPT` into the system prompt AFTER the domain
  framing. If the executeEntry envelope's fields ever change, the prompt
  constant changes in the same commit (a spec enforces the pairing).
- **Audit** (only if the app wires `@mcorrigan89/kernel/audit`): the
  `audit.list`/`audit.explain` queries (and `audit.event_types`, iff the
  reader implements `eventTypes()`) come from the `auditModule` factory —
  never define competing audit messages; extend via the factory's options
  (names/module/permission) or the reader. The factory is called ONCE, in
  the composition root. Packaged domains in general: a package ships a
  factory taking the app's kit; messages are minted at composition time so
  identity injection and the catalog work natively.
- **Per-message identity requirements**: kit identity fields stay optional
  (pre-auth messages exist); a message that needs them declares
  `identity: ['scopeId']` — typed non-optional in the handler payload,
  enforced at dispatch (`kernel.missing_identity`), typo'd keys don't
  compile. Messages that must run with NO grants (login) are keyed to a
  public module listed in `EntitlementMiddleware`'s `publicModules`.
- **Automations** (only if the app wires `@mcorrigan89/kernel/rules`):
  the condition grammar is recursive — leafs, `{all/any}` groups (both keys
  AND-compose; `any: []` is FALSE), and `not`. `exists` is the only operator
  that passes on absence; everything else fails closed — and `not` FLIPS a
  fail-closed leaf, so when authoring `not(x == v)`, add an
  `{fact: x, op: 'exists'}` guard if absence must not satisfy. Equality is
  structural, `contains` on strings is case-sensitive. Semantics are pinned
  in CONFORMANCE_VECTORS — never change a vector's expectation.
  Rules are data (`ruleSchema`), actions must be cataloged commands in the
  `ruleActions(catalog)` vocabulary — mark commands whose inputs are
  unknowable at authoring time with `agent: { expose: true, ruleAction:
false }`. Never dispatch from a rule outside the engine; never raise the
  hop cap to "fix" a stopped chain — the chain stopping IS the protection.
  Rules PERSIST as atomic documents (the definition is one value — jsonb,
  TEXT, a file; any store works): never normalize the definition into rows
  on the execution path — fire time must parse the document a UI/agent
  authored, not something reassembled from a join. For relational questions
  ("which rules read fact X / dispatch command Y?") maintain derived ref
  tables fed by `ruleRefs(definition)` in the same transaction as the
  document write; they are disposable index data, never truth.
  If the app wires `rulesModule`, manage rules ONLY through its messages
  (`rules.create`/`rules.update`/`rules.set_status` — never write the rule
  store directly), consult `rules.builder_options` before authoring, and
  `rules.dry_run` a draft when correctness matters. The factory is called
  once, in the composition root, like `auditModule`.
  HARDCODED rules must be authored via `rulesFrom(facts, [...])` against the
  app's `defineFacts` registry — never as a bare `RuleLike[]` literal, whose
  `definition: unknown` typechecks anything including typo'd facts and
  illegal ops. Look for an existing registry before defining facts; new
  facts need label + description (they feed builder UIs and agent prompts
  via `factDescriptors`). Fact BAGS are typed the same way: entity→facts
  mappings go through `factsFrom(facts, map)` (total, typed, no extras) and
  dry-run/test fixtures are annotated `FactsOf<typeof facts>` — an
  unresolved fact is written as `null`, NEVER omitted (the evaluator fails
  closed on null; an omitted key hides the unresolved state from the types).
  Adding a fact to a registry will break its adapters until they map it —
  that is the feature, not a nuisance.
  If the app wires `factsModule` (`@mcorrigan89/kernel/facts`), the fact
  vocabulary is the MERGED catalog: code facts registered via
  `codeFacts(subject<Shape>('name'), registry, resolvers)` (one resolver per
  key, total) plus stored `FactDefinition` rows (path recipes over the app's
  `PropertyCatalog`). Consult `facts.list` / `facts.paths` before defining a
  fact; define stored facts ONLY through `facts.define` (it validates the
  path against the catalog and the declared type against what the path
  yields); never write the definition store directly; never redefine a code
  key. Resolution goes through `resolveFacts`/`resolveLoaded` and yields
  OUTCOMES (`resolved`/`absent`/`abstained`/`error`) — `toFacts()` is the
  evaluator's view, `annotateChecks()` explains a trail. Pin
  `Resolution.versions` into evaluation records. `facts.remove` is refused
  while `dependents` reports references — fix the referrers, don't bypass;
  `facts.retire` is the way to take a fact out of the authoring vocabulary
  while what reads it keeps resolving. Consult `facts.usage` before editing.
  FORMULA facts (`recipe: { kind: 'formula', expression }`) are typed
  expressions over the subject's other facts — arithmetic, comparison,
  and/or/not, days_since/days_between/now, coalesce/if/case, count/sum/avg/
  min/max over the subject's collections (`count(inspections where status ==
'Failed')`). Dotted names are facts, bare names are item properties inside
  an aggregate. Null propagates (absent in → absent out); coalesce/case-else
  stop it. Always `facts.preview` a draft before `facts.define`; never hand-
  parse an expression — `parseExpression`/`inferType`/`expressionRefs` are
  the one grammar, and they run in the browser too.
- **Read models: bus subscriber vs projection** — reactions with external
  side effects go through the event bus (`m.on(...)`, at-least-once);
  derived query tables go through `@mcorrigan89/kernel/projections`
  (`defineProjection` + `ProjectionRunner`, exactly-once, rebuildable).
  Never build a queryable table in a bus subscriber — it can't rebuild and
  it double-applies on redelivery.
- **Schema evolution in sourced domains** — three tiers, use the smallest:
  new fields → defaults in the applier; renamed/reshaped events → register
  BOTH classes with `on(...)`; true remodel → a checkpoint event (see the
  repository's `checkpoint` config) written by a migration script. Only a
  checkpoint below an event type permits deleting its applier.
- **`kernel.stale_stream` (StaleStreamError)** → an event-sourced save lost
  an optimistic-concurrency race. Not a bug: reload the aggregate, re-apply
  the intent, retry once. Never bump `persistedVersion` by hand.
- **`composeModules: entitlement vocabulary check failed`** (thrown at
  startup) → a message references a permission or module no module declared.
  Fix the typo, or add the declaration to the owning module's
  `m.entitlements(...)` — never by removing the registry from compose.
- **`bus: handler already registered` / `catalog: duplicate message name`**
  (thrown at startup) → a message was registered twice; remove one.
- **`module '<name>': ...`** → a wiring failure inside `defineModule`; the
  prefix names the module, the rest is the underlying bus/catalog error.
- **`composeModules: duplicate module name '<name>'`** → two modules claim one
  name. That's a wiring bug, not a merge — rename one.
- **`event-bus: publish outside a transaction requires explicit meta`** →
  publishing from outside a command (script/seed): pass `meta` explicitly.

## Durable-bus + idempotency rules (when the app uses DurableEventBus)

- Subscribers REQUIRE a stable `{ name }` — never rename one casually
  (pending deliveries for the old name will dead-letter). `m.on(Event, name,
...)` supplies it; the in-memory bus ignores it, so modules stay portable.
- Delivery is at-least-once: subscriber logic must tolerate redelivery. For
  command-dispatching subscribers this is automatic when the
  IdempotencyMiddleware is wired (causation-derived keys).
- Treat `Err(kernel.duplicate_operation)` as SUCCESS in reactive code
  (`isDuplicateOperation(error)`) — it means the work already happened.
- Never bypass the outbox by calling handlers directly; redelivery and
  dead-lettering only see what went through publish/deliver.
- Storage is pluggable: `OutboxStore` (shipped: `pgOutboxStore`) and
  `IdempotencyStore` (shipped: `pgIdempotencyStore`). `OutboxDispatcher`
  drains the outbox.

## Extension points (interfaces, not forks)

- Database: `TransactionRunner` — shipped adapters `prismaTransactions`,
  `drizzleTransactions`, `callbackTransactions`, `pgTransactions`.
- Event persistence: `EventLogWriter` (shipped: `pgEventLogWriter`; ORM
  writers are ~15 lines of app code).
- Actor vocabulary: `import '@mcorrigan89/kernel/actors'` (additive,
  compile-time only). Not augmentable from app code — see rule 12.
- Middleware: implement `IBusMiddleware`; order in `use()` is outermost-first.

## Smaller helpers worth knowing before you write your own

- `TrackedChild` + `syncChildren(children, { create, update })` — child
  collections on an aggregate. The child carries `isNew`/`isChanged`; your
  repository keeps the column mapping, `syncChildren` owns only the loop.
- `encodeCursor(createdAt, id)` / `decodeCursor(cursor)` — opaque keyset
  pagination cursors. Don't hand-roll offset paging.
- `dispatchableEntries(catalog, ctx)` — the grants-filtered catalog slice:
  everything this caller may dispatch, whatever the transport. What a UI
  asks before showing a button.
- `visibleEntries(catalog, ctx)` — the agent-exposed subset of that; both the
  agent and MCP surfaces are built from it. Don't use it to decide what a
  person may do — an entry that isn't a tool (a file upload) is still theirs.
- `checkPath(subject, recipe, catalog)` / `reachablePaths(subject, catalog)` —
  validate a path fact against the property catalog, or list what one may
  name. Never walk a PropertyCatalog by hand.
- `factVersion(definition)` — the content hash of a fact definition's
  MEANING (labels excluded). The version evaluation records pin.
- `ruleRefs(definition)` — the facts and commands a rule references,
  deduplicated. The extraction walk behind any rule index — never re-walk
  the conditions AST by hand.

When editing a codebase built on this kernel, mirror its existing domain layout
before inventing one — the catalog (`catalog.list()`) is the authoritative
inventory of what the app can already do.
