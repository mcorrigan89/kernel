# @mcorrigan89/kernel

A CQRS + event kernel, domain-blind by construction: typed messages on a bus,
a self-describing catalog, a middleware onion (logging → entitlement →
transaction), and an atomic event log with after-commit delivery.

The design bet: **every operation is a typed message, so every surface
derives itself from one definition** — a web API, an in-app AI agent, an MCP
server, and an automation engine can all run off the same registry. Add a
command and it is simultaneously: validated, entitlement-guarded,
transactionally wrapped, audit-logged with actor/hop/causation, and
self-describing enough to become an agent tool.

Dependencies: `zod` and `neverthrow` (peers), Node ≥ 22.18. Nothing else —
no ORM, no framework, no HTTP library. The kernel's only database opinion is
one interface (`TransactionRunner`: a callback that commits on resolve and
rolls back on throw), with structural adapters shipped for Prisma,
callback-style ORMs (Drizzle/Kysely/knex), and raw SQL over a pg pool. You
bring one ~20-line adapter (the event-log writer — or use the shipped
raw-SQL one) and your own transports.

## Install

Published to the **GitHub Packages** npm registry. One caveat to know up
front: GitHub's npm registry requires authentication to install — even for
public packages — so every consumer (laptop, CI, deploy containers) needs a
token. The git-dep flow below stays supported as the zero-auth alternative.

### From GitHub Packages (registry semantics, prebuilt tarball)

Add to the consuming project's `.npmrc` (only the `@mcorrigan89` scope routes
to GitHub — everything else keeps resolving from npmjs):

```ini
@mcorrigan89:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

with `NODE_AUTH_TOKEN` set to a **classic** PAT with the `read:packages`
scope (fine-grained tokens historically don't cover Packages). In GitHub
Actions under the same owner, the built-in `GITHUB_TOKEN` with
`packages: read` permission works instead. Then:

```sh
pnpm add @mcorrigan89/kernel zod neverthrow
```

You get real semver ranges, dist-tags, immutable versions, and a PREBUILT
tarball — no compile on install. `zod` and `neverthrow` are peer
dependencies; install them alongside.

### From GitHub directly (no auth, builds on install)

```sh
pnpm add github:mcorrigan89/kernel zod neverthrow
pnpm add github:mcorrigan89/kernel#v0.1.0     # pin a tag
pnpm add github:mcorrigan89/kernel#abc1234    # pin a commit
```

The `prepare` script compiles on install, so no checked-in build is needed —
at the cost of each consumer running tsc once and pinning by tag/commit
instead of semver range.

### Releasing (maintainer)

**The tag is the version** — there is no version bump to commit. Either:

```sh
git tag v0.2.0 && git push --tags     # CLI
```

…or create a release (with a new `vX.Y.Z` tag) in the GitHub Releases UI —
both fire the Publish workflow, which stamps `package.json` from the tag,
runs the full gate suite, and publishes with the built-in `GITHUB_TOKEN`.
The committed `package.json` version stays `0.0.0-dev` deliberately: a
version is stated in exactly one place, ever. (Git-dep installs will show
`0.0.0-dev` in lockfiles — they pin by commit, so the version string is
cosmetic there.)

## Working with AI coding agents

The package ships an [`AGENTS.md`](./AGENTS.md) — a dense, agent-oriented
guide to the rules and idioms (never throw for business failures, identity
never in payloads, `reactionContext` for reactive dispatches, …). Nothing
auto-loads instructions from `node_modules`, so point your agent at it from
your project's own instructions file:

```md
<!-- in your AGENTS.md / CLAUDE.md -->

This app is built on the `@mcorrigan89/kernel` CQRS kernel.
Read node_modules/@mcorrigan89/kernel/AGENTS.md before adding or changing operations.
```

## Complete examples

Three runnable single-file apps, each `pnpm --filter <name> start`:

- [`examples/invoices`](./examples/invoices/src/main.ts) — the whole core
  architecture: custom actor vocabulary, entity + events, the onion,
  transactional event log, a reactive subscriber, the agent tool inventory,
  the audit surface installed as a packaged domain (its finale asks
  `audit.explain` "why did the receipt happen?" — through the bus), and
  grants resolved from the EntitlementRegistry — with the same denial shown
  at two disclosure tiers, viewer vs support.
- [`examples/automations`](./examples/automations/src/main.ts) — rules WITH
  the kernel, from BOTH sources: hardcoded typed policy and a rule created
  at runtime through the packaged `rulesModule`, merged in one store the
  engine can't tell apart. The fire-once rule self-disables through
  `rules.set_status`, the log shows rule actors at hop 1 with causation,
  and every evaluation prints with its working.
- [`examples/rules-only`](./examples/rules-only/src/main.ts) — the PURE
  rules layer standing alone: authoring validation, dry-run verdicts with
  explanation trails, fail-closed semantics. No buses — the same zod-only
  code a browser rule-builder runs for live preview.
- [`examples/agent-chat`](./examples/agent-chat/src/main.ts) — the agent
  conversation via the SDK's tool runner: `anthropicTools` + the discipline
  prompt wired in ~15 lines. Prints the derived surface without an API key;
  runs a live tool-using conversation with one.

## Scaffolding: `kernel init` / `kernel add domain`

The package ships a `kernel` bin that scaffolds these conventions into an
existing repo. Templates are real compiling TypeScript shipped inside the
package — output is version-locked to the installed kernel and generation is
identifier renaming, never string interpolation:

```sh
npx kernel init --orm pg                 # the app shell, once
npx kernel add domain invoices           # a domain slice, repeatedly
```

`init` writes the once-per-app layer — `init.ts` (composition root),
`messages.ts` (the one kit), `context.ts`, `identity.ts`, `db.ts`
(picked by `--orm memory|prisma|drizzle|pg`), and `logging.ts`. `--actors
preset|custom` picks the five-actor import or a `/registry` augmentation to
edit. `--demo` adds a runnable sample domain + scenario (in-memory db only).
No transport is generated — your repo already has one; wire it to the buses
through `context.ts`'s `makeCallerContext` (see "Wiring rules" above for the
route-handler shape).

`add domain <name>` writes the repeated layer, renamed from the sample —
folders for what grows, single files for what doesn't:

```
src/domains/invoices/
  module.ts        # the domain's ONE export — its table of contents
  entities/        # one aggregate per file
  operations/      # one file per operation: message + handler together
  reactions/       # subscribers, with their durable-bus names
  events.ts  errors.ts  dto.ts  repository.ts
```

…and wires the module into `init.ts` via its `// kernel:` marker comments
(if you've removed them, it prints the two lines instead). Existing files
are never overwritten (skipped and reported; `--force` to override), and
`package.json`/`tsconfig.json` are never edited — `init` prints a checklist
of anything missing.

## The five-minute wiring

```ts
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  QueryBus,
  InMemoryEventBus,
  LoggingMiddleware,
  EntitlementMiddleware,
  TransactionMiddleware,
  createMessageKit,
  createTxStorage,
  prismaTransactions,
  type EventLogWriter,
} from '@mcorrigan89/kernel';

// 0. Your actor vocabulary — the classic five in one import, or declare your
//    own (see "The actor vocabulary is yours" below). Without this, Actor is
//    `never` and no caller context can be constructed — by design.
import '@mcorrigan89/kernel/actors';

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
        data: {
          eventType: e.event.eventType,
          payload: e.event.data,
          actor: e.meta.actor,
          hop: e.meta.hop,
          causationEventId: e.meta.causationEventId ?? null,
        },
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
  logWriter,
  rootClient: prisma,
  txBuffer: txStorage,
  onError: (err, type) => logger.error({ err, type }, 'subscriber failed'),
});
commandBus.use(
  new LoggingMiddleware(logger), // outermost: sees everything, incl. denials
  new EntitlementMiddleware(catalog), // deny before paying for a transaction
  new TransactionMiddleware(prismaTransactions(prisma), txStorage, eventBus, { timeout: 60_000 }),
);
queryBus.use(new LoggingMiddleware(logger), new EntitlementMiddleware(catalog));
```

## An operation, end to end

```ts
import { defineEvent, DomainError } from '@mcorrigan89/kernel';

export class InvoiceSentEvent extends defineEvent<{
  invoiceId: string;
  totalCents: number;
}>('invoices.sent') {}

export class InvoiceAlreadySent extends DomainError {
  readonly code = 'invoices.already_sent';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'This invoice has already been sent.';
}

export class SendInvoiceCommand extends command({
  name: 'invoices.send',
  module: 'billing', // entitlement: what the org bought
  permission: 'invoices:write', // authorization: who the caller is
  description: 'Send a draft invoice to its customer. Call only when the user confirms.',
  input: z.object({ invoiceId: z.uuid() }), // wire schema — identity-free
  output: invoiceDTO, // derives the Result type + documents results
  identity: ['organizationId'], // REQUIRED identity keys — see below
  agent: { expose: true },
}) {}

// the domain ships a FACTORY taking its own typed deps; the wire callback
// closes over them — function application is the dependency injection
export function billingModule(deps: { db: Db; mailer: Mailer }) {
  return defineModule('billing', (m) => {
    m.command(SendInvoiceCommand, () => new SendInvoiceHandler(deps));
    m.on(InvoiceSentEvent, 'receipt-issuer', () => receiptIssuer(deps));
  });
}
// …in the composition root, once, before anything dispatches:
composeModules({ commandBus, queryBus, eventBus }, [
  billingModule({ db, mailer }),
  customers.module,
]);

// any transport:
const result = await commandBus.send(
  new SendInvoiceCommand({ invoiceId }),
  makeCallerContext(session),
);
// → Result<z.output<typeof invoiceDTO>, DomainError>, fully inferred
```

Inside the handler nothing kernel-specific appears: your repository calls
`txStorage.getClient(prisma)` and is automatically inside the command's
transaction; `eventBus.publish(entity.publishEvents())` writes event-log rows
atomically with your state and delivers to subscribers strictly after commit.
Return an `Err` and everything — state, log rows, deliveries — unwinds.

Two wiring rules worth stating before they bite:

- **Registration is an explicit call from one composition root.** Each
  domain exports a `defineModule(...)` value; `composeModules(...)` wires them
  all before anything dispatches. Side-effect imports (`import './handlers.js'`)
  work until an import reordering makes something dispatch first, and then
  fail at runtime with "No handler registered". Handler factories stay lazy
  (constructed on first dispatch); `m.on(Event, 'name', factory)` carries the
  stable subscriber name the durable bus tracks deliveries by, so modules are
  portable across both buses.
- **Caller contexts are per-request values, not singletons.** A shared
  `export const ctx` makes every caller the same user forever. Transports own
  a builder:

The context is built by YOUR transport — identity resolution is app code,
and it's the one place identity enters the system (never from payloads).
`callerContext(...)` encodes the entry-point invariants (hop 0, fresh
requestId); your transport wraps it with the resolution:

```ts
export function makeCallerContext(session: Session) {
  return callerContext({
    transport: 'http',
    actor: { type: 'user', userId: session.userId },
    grants: resolveGrants(session), // org modules + role permissions
    identity: { organizationId: session.orgId, byUserId: session.userId },
  }); // → hop 0; reactions use reactionContext
}
```

## Bring your own database

The transaction boundary is the `TransactionRunner` interface — pick the
adapter matching your stack (all structurally typed; no driver imports):

```ts
import {
  prismaTransactions,
  drizzleTransactions,
  callbackTransactions,
  pgTransactions,
} from '@mcorrigan89/kernel';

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

The event side has the same seam: `EventLogWriter` receives whatever client
the current path holds (the tx client inside a command, your root client
outside one). For raw SQL there's a shipped adapter where the schema is
explicit config — it pairs naturally with `pgTransactions`, so the INSERT
rides the same BEGIN/COMMIT as your state writes:

```ts
import { pgEventLogWriter } from '@mcorrigan89/kernel';

const logWriter = pgEventLogWriter(); // event_log, snake_case columns
const logWriter = pgEventLogWriter({ table: 'audit_events', columns: { eventType: 'kind' } });
// suggested DDL lives in the adapter's doc comment (jsonb payload/actor,
// indexes on event_type and causation_event_id)
```

ORM writers stay ~15 lines of app code on purpose — a shipped `prisma` or
`drizzle` writer would have to assume your model names and columns, which is
schema-by-stealth. The wiring example above IS the Prisma recipe.

## Causation: answering "why did this happen?"

Every event-log row carries `actor`, `hop`, and `causationEventId` — and the
delivery meta hands each subscriber the event's own row id. Continuing the
chain from a reactive subscriber is one call:

```ts
m.on(InvoiceSentEvent, 'follow-upper', () => ({
  handle: async (event, meta) => {
    await deps.commandBus.send(
      // deps: the module factory's closure
      new FollowUpCommand({ invoiceId: event.data.invoiceId }),
      reactionContext({
        meta, // → hop+1, causation = this event's row
        actor: { type: 'system', name: 'follow-upper' },
        grants: deps.orgGrants,
        identity: deps.systemIdentity,
      }),
    );
  },
}));
```

The resulting rows read as a causal tree: the original event at hop 0 with no
causation, every consequence pointing at the row that triggered it. Cap `hop`
in your reactive engines and chains terminate structurally.

One deliberate escape hatch: **`publishImmediate(events, meta)`** persists
and delivers with the ROOT client, outside any ambient transaction — for
events that must SURVIVE a rollback (the canonical case: a failed login
returns `err()`, rolling the command back, but failed logins are exactly
what a security audit needs recorded). Domain events never use it: an event
that outlives its rolled-back state change is a lie in the audit trail.

Events also carry an optional **transient** side channel —
`defineEvent<Data, Transient>` — for subscriber-only values that must never
persist: a raw verification token the email subscriber needs, a request body
too sensitive to log. Log writers and event stores write `data` and nothing
else, so a secret in `transient` STRUCTURALLY cannot enter the audit trail —
and is absent on redelivery/replay, so subscribers treat it as best-effort.

## What the kernel guarantees

- **Wire validation before anything** — malformed payloads return
  `Err(kernel.invalid_input)` as a value; no middleware runs.
- **Identity is never caller-supplied** — the bus overwrites payload identity
  fields from `ctx.identity` after parsing; spoofing is structurally ignored.
- **Required identity is enforced, typed** — kit identity fields are optional
  (login runs before identity exists), so a message declares
  `identity: ['organizationId']` per its needs: those keys become
  NON-OPTIONAL in the handler's payload type (a typo'd key is a compile
  error — the list is checked against the kit's identity schema), and a
  dispatch whose ctx lacks one fails `Err(kernel.missing_identity)` instead
  of handing the handler `undefined`.
- **Pre-auth messages get a lane, not a hole** — key them to one module and
  pass `new EntitlementMiddleware(catalog, { publicModules: ['public'] })`:
  that module is enabled for every caller, while `permission` checks still
  apply.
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

## The actor vocabulary is yours

The core ships an EMPTY `ActorRegistry` — the kernel never branches on actor
types (it carries and records them; their semantics are your conventions), so
it doesn't dictate which actors your app has. Declare exactly what's true of
your system:

```ts
// a users-and-system app declares precisely that — nothing phantom.
// Augment via the /registry subpath (the declaration site) — augmenting
// the package ROOT is a silent no-op that surfaces later as baffling
// actor-type mismatches:
declare module '@mcorrigan89/kernel/registry' {
  interface ActorRegistry {
    user: { userId: string };
    system: { name: string };
  }
}
```

…or opt into the classic five (`user`/`agent`/`rule`/`system`/`seed`) with
one import:

```ts
import '@mcorrigan89/kernel/actors';
```

Declarations compose additively, so layers can bring their own vocabulary —
a rules engine augments `rule` into existence, an agent integration `agent` —
each present exactly when the code that needs it is in the build. Until
something declares at least one member, `Actor` is `never` and no context can
be constructed: the compiler forcing the vocabulary to be stated is the
point. Exhaustive `switch`es over `actor.type` then cover your real actors,
not a superset.

## Declaring authority: the EntitlementRegistry

The middleware always ENFORCED entitlements; the registry is where the
vocabulary is DECLARED — with the domain, collected at composition, so
deleting a domain removes its module key and grants (no orphaned
`gis:write` in anyone's role):

```ts
const registry = new EntitlementRegistry();

// in each module's wiring — its module key, permissions, baseline role grants:
m.entitlements((r) => r.declareModule('billing').grant('admin', 'invoices:write'));
// packaged domains declare module + permissions; ROLES are always yours to grant:
registry.grant('admin', 'audit:read', 'rules:read', 'rules:write');

// compose with catalog + registry and the vocabulary is VERIFIED at boot —
// a typo'd permission on a message stops the process with the misspelling
// named, instead of creating an operation nobody can ever call:
composeModules({ ...buses, catalog, entitlements: registry }, deps, modules);

// the transport's grants resolution collapses to a lookup:
grants: { modules: tenantModules, permissions: registry.permissionsFor(session.role) }
```

`registry.crossCheck(catalog)` also reports `unusedPermissions` (drift, not
errors), and `registry.snapshot({ role: filter })` renders the permissions
matrix for admin UIs — never wired to any transport by the kernel; exposing
it is an app decision behind a permission-gated message.

**Denial disclosure is a per-caller policy.** Authorization topology is
reconnaissance data, so what a DENIED caller's error teaches is graduated:

```ts
new EntitlementMiddleware(catalog, {
  registry,
  disclosure: (ctx) =>
    ctx.grants.permissions.has('entitlements:read')
      ? 'holders' // "held by roles: admin" — staff agents
      : 'requirement', // names the permission (the default)
  // 'none' — generic denial, nothing learned
});
```

Whatever the caller learns, logs always get full detail — disclosure gates
model/user context, never observability.

## Domain modeling: deliberately small

`BaseEntity` (event collection), `TrackedChild` (dirty flags), and
`syncChildren` (the unit-of-work sweep) are the entire domain-modeling
surface — ~60 lines. Entities, repositories, and read models stay
hand-written app code on purpose: invariants are the part you want to read,
and a mapping DSL is how kernels become frameworks.

## The agent surfaces

```ts
import { agentTools } from '@mcorrigan89/kernel/agent';
import { mcpTools, handleMcpToolCall } from '@mcorrigan89/kernel/mcp';

// grants-filtered tool descriptors: name, glossaried description, schemas,
// and a no-throw run() returning envelopes a model can always parse.
// SDK-agnostic — maps onto Anthropic's tool runner (or any SDK) in 2 lines:
const tools = agentTools({ catalog, commandBus, queryBus }, ctx).map((t) =>
  betaZodTool({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema as z.ZodObject,
    run: t.run,
  }),
);

// the same catalog as an MCP server (outputSchema + structuredContent
// included) — wire the two functions into the official SDK in ~12 lines;
// see the doc comment in the mcp module.
```

Importing `/agent` augments the ActorRegistry with the `agent` actor — the
vocabulary arrives exactly when the code that needs it does. Failures reach
the model as `{code, kind, user_message, guidance, retryable}`; unexpected
crashes are sanitized (full detail to your logger, never into model context).

## The audit surface: a packaged domain

`@mcorrigan89/kernel/audit` ships two queries over the event log —
`audit.list` (pageable activity, newest first, filterable by event type and
actor kind) and `audit.explain` (the causal chain UP to the root action and
the consequence tree DOWN, cycle-guarded and capped) — as the kernel's first
**packaged domain**: a module factory, because messages must be minted by
the APP's kit (identity injection is the security model, and it only works
with one kit per app):

```ts
import { auditModule, pgAuditReader } from '@mcorrigan89/kernel/audit';

const audit = auditModule({
  kit, // YOUR message kit
  reader: pgAuditReader({
    client: pool,
    scopes: [{ column: 'organization_id', payloadKey: 'organizationId' }], // tenancy
  }),
  // module: 'audit', permission: 'audit:read', names: {...} — all overridable
  // app-specific list filters: merged into audit.list's input and passed to
  // your reader via `payload` — the package never interprets them
  extendListInput: { subjectId: z.uuid().optional() },
  // display data the log rows can't carry: ONE batch call per response,
  // extras merged over each entry (returning `summary` overrides the
  // summarizer). Declare the extra fields so schemas document them.
  extendEntryDTO: { actorLabel: z.string().optional() },
  enrich: async (rows) => new Map(rows.map((r) => [r.id, { actorLabel: labelFor(r.actor) }])),
});
composeModules(buses, deps, [...yourModules, audit.module]);
// transports dispatch audit.messages.AuditListQuery like any app message
```

Entries carry a one-line human `summary`, fed by an
`EventSummarizerRegistry`: each domain registers descriptions for its OWN
events (`m.summaries({ 'invoices.sent': (d) => \`Invoice ${d.invoiceId} sent\` })`in its module), compose the registry alongside the buses, and pass it to`auditModule({ summarizer })`. Summarizers see `data`only — never`transient`— and NEVER throw: a stale one degrades a single row to its
event name, because the audit trail matters most exactly when something is
wrong. Without a registry,`summary` falls back to the event type.

`audit.list` also takes `from`/`to` (whole UTC days, `to` inclusive — readers
receive an exclusive upper bound) and answers with `total` when the reader
implements the optional `count()` (null otherwise — the package never guesses).
A reader that implements the optional `eventTypes()` additionally gets an
`audit.event_types` query minted — filter-dropdown fuel for UIs and agents;
without it, no such message exists.

Because the queries land in YOUR catalog, the installed domain appears in
every derived surface automatically — agent tools (the .describe()s above
become the glossary: an agent can answer "what happened?" and "why did this
happen?" with receipts), MCP, entitlement-gated routes. Tenancy stays
app-interpreted: the reader receives each dispatch's full payload (wire
input + bus-injected identity, unforgeable) and your scopes config maps
identity fields onto columns. The package owns the DTOs deliberately — an
audit entry's shape IS the kernel's log schema. Call the factory once per
app; a second call trips the duplicate-registration throw at startup.

## The rules surface: governed automations

`@mcorrigan89/kernel/rules` is the fourth derived surface (web API, agent,
MCP, and this) running off the same catalog. Rules are DATA — a zod-validated
JSON AST, not code — so a builder UI or an LLM authors a document, never a
program:

```ts
import {
  AutomationEngine,
  defineFacts,
  factsFrom,
  ruleActions,
  rulesFrom,
} from '@mcorrigan89/kernel/rules';

// the fact vocabulary, declared once — autocomplete + compile checking for
// hardcoded rules, descriptors for builder UIs and agent prompts
const invoiceFacts = defineFacts({
  'event.totalCents': {
    type: 'number',
    label: 'Overdue amount',
    description: 'From the trigger, in cents',
  },
  'invoice.status': { type: 'string', label: 'Status', description: 'Current invoice status' },
});

// entities conform to the registry through a typed adapter: the mapping must
// be TOTAL (unresolved is `null`, never omitted) and correctly typed — so
// renaming a fact breaks adapters and hardcoded rules at compile time
const invoiceToFacts = factsFrom(invoiceFacts, (invoice: InvoiceDTO) => ({
  'event.totalCents': null, // this slice comes from the trigger, not the entity
  'invoice.status': invoice.status ?? null,
}));

// a rule: conditions + cataloged-command actions. `fact:` autocompletes,
// `op:` narrows to the fact's type, a mismatched value is a compile error.
// (Stored/LLM-authored rules validate through ruleSchema instead — same AST.)
const policyRules = rulesFrom(invoiceFacts, [
  {
    id: 'remind-large',
    name: 'remind on large overdue',
    definition: {
      conditions: { all: [{ fact: 'event.totalCents', op: '>', value: 5000 }] },
      actions: [{ command: 'invoices.send_reminder', input: { note: 'auto' } }],
    },
  },
]);

const engine = new AutomationEngine({
  commandBus,
  catalog,
  logger,
  store: { rulesFor: (event, meta) => loadEnabledRules(event) }, // YOUR persistence + scoping
  facts: { resolve: (ctx, event) => factsFor(ctx, event) }, // YOUR vocabulary, via the query bus
  authority: async (rule) => ({ grants: orgGrants, identity: systemIdentity }), // what rules act WITH
  inputFromEvent: (event) => ({ invoiceId: event.data['invoiceId'] }), // defaults under action.input
  onEvaluation: (record) => saveEvaluation(record), // telemetry: every verdict + its working
  onFiredOnce: (rule, ctx) => disableRule(rule, ctx), // fire-once rules complete themselves
});
// wire it like any subscriber:
m.onAll('automation-engine', (d) => d.engine);
```

What the kernel coupling buys — the things a generic rules library can't:
actions are **cataloged commands only** (`ruleActions(catalog)` is the
authoring vocabulary — agent-exposed commands minus `agent.ruleAction:
false` — and the engine enforces it AGAIN at dispatch); every dispatch
passes the full onion as `actor: {type:'rule', ruleId}` with hop+1 and
causation (audited and loop-capped by construction); rules never react to
rule-caused events (one-directional chains, hop cap as the backstop); a
stored rule that no longer parses is skipped and reported, never a crash.

The typed registry serves rules from EITHER source: hardcoded
policy-as-code gets the compile-time layer shown above (note that a bare
`RuleLike[]` annotation checks nothing — `definition` is deliberately
`unknown`, so always author through `rulesFrom` or a `ConditionOf<typeof
facts>` annotation), while stored/LLM-authored rules are documents gated by
`ruleSchema` at authoring time and parsed defensively at fire time.
`factDescriptors(facts)` renders the same registry for builder dropdowns and
agent prompts. The engine can't tell the sources apart — a RuleStore can
serve a `const` array, a database, or both merged.

**Rule management ships as a packaged domain too.** `rulesModule` (the
second consumer of the audit factory pattern) mints seven messages through
YOUR kit: `rules.list`/`rules.get` (the inventory — an agent reads the
actual rule documents), `rules.create`/`rules.update`/`rules.set_status`
(authoring, gated by `ruleSchema` AND the enforced vocabulary — an unknown
trigger or an out-of-vocabulary action is a named, correctable validation
error), `rules.builder_options` (facts + actions + triggers in one call —
what an agent consults before authoring), and `rules.dry_run` (the pure
evaluator over supplied facts: "would this match?" with the full trail,
nothing saved). Every one is agent-exposed and every one is `ruleAction:
false` — rules never author rules, by construction:

```ts
import { rulesModule } from '@mcorrigan89/kernel/rules';

const rules = rulesModule({
  kit,
  catalog,
  repository: yourRuleRepository, // the writable seam (memoryRuleRepository in tests)
  facts: invoiceFacts, // → builder_options
  triggers: [InvoiceOverdueEvent], // event CLASSES — typo-proof; enforced at create/update
});
composeModules(buses, deps, [...yourModules, rules.module]);
// engine wiring: onFiredOnce dispatches rules.set_status — the fire-once
// tripwire completes as an audited command like every other consequence
```

**Storage stays yours — both directions.** The persisted source of truth
is the atomic rule DOCUMENT (any store that holds text qualifies — jsonb,
a TEXT column, a file), because one schema validating authoring, fire time,
and dry-run is the safety model. When you also want relational
queryability — "which rules read this fact?", "which rules dispatch this
command?" — maintain derived index tables (`rule_fact_refs(rule_id, fact)`,
`rule_action_refs(rule_id, command)`) in the same transaction as the
document write, fed by `ruleRefs(definition)`: the pure extraction walk
every indexing scheme shares. The indexes are disposable derived data;
the document never tears.

The BAG side is typed too: `FactsOf<typeof facts>` makes a hand-written
fact bag (dry-run fixtures, tests) total — every fact present, `null` for
"could not resolve" (never omitted; the evaluator fails closed on it), and
unregistered keys rejected — while `factsFrom(facts, map)` is the adapter
that forces an entity/DTO to conform with the same three guarantees. Slice
registries per source (entity facts vs `event.*` facts), spread-merge them
for the authoring registry: `defineFacts({ ...invoiceFacts, ...eventFacts })`
keeps all the literals.

Evaluator semantics are pinned by `CONFORMANCE_VECTORS` — exported DATA,
not inline test expectations, so a second implementation (a browser preview
build, a database-side evaluator, another language) can be held to exactly
the same list of decisions. Changing a vector's expectation is a breaking
change to rule semantics and deserves wire-format-break ceremony.

The layering matters for the browser: `conditions.ts`/`rule.ts` (the AST,
the evaluator, the rule schemas) import **zod only** — the same evaluator
that fires automations server-side drives live rule-preview in a builder UI.
The evaluator is deterministic and fails closed: a missing fact fails every
operator, including `!=` — a fact with no answer must never waive a check —
and the per-check trail makes every verdict explainable in a dry run.

## Facts as data: `@mcorrigan89/kernel/facts`

The rules layer types the fact vocabulary at compile time. This layer makes
the same vocabulary a stored, validated document — so a tenant adds a fact
as a row, not a release — while both sources stay ONE registry to every
consumer. A fact is a named, typed value about a subject plus the recipe
that produces it; two recipes ship (`code`, `path`), two are reserved
(`formula`, `derived`).

```ts
import {
  codeFacts,
  factCatalog,
  factsModule,
  resolveFacts,
  subject,
  toFacts,
  type FactGraph,
} from '@mcorrigan89/kernel/facts';

// code facts: the typed registry + ONE resolver per key, total
const INVOICE = subject<InvoiceDTO>('invoice');
const invoiceCode = codeFacts(INVOICE, invoiceFacts, {
  'invoice.status': (i) => i.status ?? null,
  'invoice.is_overdue': (i) => i.dueAt < new Date(),
});

// the graph: what a path may name, and how to load/read it — through the
// query bus, so fact resolution inherits tenancy and permissions
const graph: FactGraph = {
  properties: {
    invoice: {
      customer: { kind: 'ref', subject: 'customer', label: 'Customer' },
      total_cents: { kind: 'scalar', type: 'money', label: 'Total' },
    },
    customer: { city: { kind: 'scalar', type: 'string', label: 'City' } },
  },
  root: (ctx, ref) => loadInvoice(ctx, ref.id),
  read: (ctx, node, property) => readProperty(ctx, node, property),
};

// the packaged domain: facts.list / get / paths / define / retire / restore / usage / remove / explain
const facts = factsModule({
  kit,
  repository: prismaFactRepository(prisma), // stored definitions, tenant-scoped
  code: [invoiceCode],
  graph: () => graph,
  context: (payload) => orgContext(payload),
  dependents: (key) => referrersOf(key), // rules, reports, gates — remove() is refused while any exist
});
composeModules(buses, [...modules, facts.module]);

// a stored definition — what facts.define accepts from a UI or an agent:
// { key: 'customer.city', subject: 'invoice', type: 'string', label: 'Customer city',
//   recipe: { kind: 'path', steps: [{ property: 'customer' }, { property: 'city' }] } }
// the path is checked against the catalog and the type against what it yields

// resolution: subjects in, OUTCOMES out — resolved / absent / abstained / error
const { catalog } = await facts.catalogFor(payload);
const [resolution] = await resolveFacts({ graph, catalog }, ctx, [{ subject: 'invoice', id }]);
const verdict = evaluate(rule.conditions, toFacts(resolution.outcomes)); // fails closed as before
// annotateChecks(verdict.checks, resolution.outcomes) says WHY a check failed;
// resolution.versions pins which definition produced each value
```

A **formula** fact is a typed expression over the subject's other facts,
checked at save against the catalog and resolved in dependency order:

```ts
// { key: 'record.days_waiting', type: 'integer', recipe: { kind: 'formula',
//   expression: "days_since(record.submitted_at)" } }
// { key: 'record.failed_inspections', type: 'integer', recipe: { kind: 'formula',
//   expression: "count(inspections where status == 'Failed')" } }
// { key: 'record.tier', type: 'string', recipe: { kind: 'formula',
//   expression: "case when intake.valuation > 100000 then 'major' else 'minor' end" } }
```

Arithmetic, comparison, `and`/`or`/`not`, `days_since`/`days_until`/
`days_between`/`now`, `coalesce`/`if`/`case`, string and list helpers, and
`count`/`sum`/`avg`/`min`/`max` over a collection with an optional `where`.
Null propagates — an absent input makes an absent result, and the rules
evaluator fails closed on it as ever. `facts.preview` checks a draft (type,
references, and a live value against a subject) before `facts.define`.

`definition.ts`/`path.ts`/`catalog.ts`/`expression.ts` import zod only — a browser builder
validates a draft definition with the same schema and path check the server
enforces. `factVersion` hashes a definition's meaning (subject, type,
recipe, enum domain — never labels), so evaluation records and stored values
can name the exact definition they read.

## The conversation loop: an adapter and a prompt, not a loop

The agent iteration protocol (tool_use/tool_result bookkeeping, parallel
blocks, stop reasons, caps) is the SDK's job — Anthropic's tool runner owns
it, vendor-maintained. The kernel ships the two halves only it can provide,
both in `/agent` with zero SDK dependency:

- **`anthropicTools(deps, ctx)`** — `agentTools()` pre-shaped for the SDK
  (`{ name, description, input_schema, run }`): hand them to `betaTool()`
  and the runner, or straight to `messages.create`. `run()` dispatches
  through the bus as the ctx's actor and always returns an envelope string.
- **`TOOL_DISCIPLINE_PROMPT`** — the system-prompt block that teaches a
  model the executeEntry envelope contract (follow `guidance`, relay
  `user_message`, never surface `code`, retry only when `retryable`). It is
  the envelope's other half, versioned WITH it — a spec asserts the prompt
  names every envelope field, so they cannot drift apart.

The whole wiring, from an app that already has a catalog:

```ts
import { anthropicTools, TOOL_DISCIPLINE_PROMPT } from '@mcorrigan89/kernel/agent';
import Anthropic from '@anthropic-ai/sdk';
import { betaTool } from '@anthropic-ai/sdk/helpers/beta/json-schema';

const tools = anthropicTools({ catalog, commandBus, queryBus }, ctx);
const runner = new Anthropic().beta.messages.toolRunner({
  model: 'claude-sonnet-5',
  max_tokens: 1024,
  max_iterations: 8,
  system: `${yourDomainFraming}\n\n${TOOL_DISCIPLINE_PROMPT}`,
  messages: [{ role: 'user', content: userMessage }],
  tools: tools.map((t) =>
    betaTool({
      name: t.name,
      description: t.description,
      inputSchema: t.input_schema as never,
      run: t.run,
    }),
  ),
});
const finalMessage = await runner.runUntilDone();
```

Conversation persistence, streaming, and the domain half of the system
prompt stay yours. See [`examples/agent-chat`](./examples/agent-chat/src/main.ts)
for the complete runnable version (CI-safe without a key; live with one).

## Testing helpers

```ts
import { makeCtx, grantsFor, captureEventBus } from '@mcorrigan89/kernel/testing';

const ctx = makeCtx({
  actor: { type: 'user', userId: 'u1' },
  identity: { orgId },
  grants: grantsFor(catalog),
});
const events = captureEventBus(); // records publishes; deliver() fans out
```

## Reliability: the durable bus + exactly-once processing

The in-memory bus trades durability for zero infrastructure: a crash between
commit and delivery loses reactions, and failures don't retry. When that
matters, swap in the durable pair — same `IEventBus`, publishers unchanged:

```ts
import {
  DurableEventBus,
  OutboxDispatcher,
  pgOutboxStore,
  pgIdempotencyStore,
  IdempotencyMiddleware,
} from '@mcorrigan89/kernel';

const outbox = pgOutboxStore({ client: pool });
const eventBus = new DurableEventBus({
  logWriter,
  outbox,
  rootClient: pool,
  txBuffer: txStorage,
  onError,
});

// subscribers gain a STABLE NAME — the delivery-tracking key. Each
// (event, subscriber) pair retries independently; one failure never blocks
// a sibling. (`m.on(Event, 'receipt-issuer', factory)` in a module passes
// the name through — modules run unchanged on either bus.)
eventBus.subscribe(InvoiceSentEvent, receiptIssuer, { name: 'receipt-issuer' });

// the poller: claims missed/failed deliveries (SKIP LOCKED — run as many
// instances as you like), exponential backoff, dead-letter callback.
const dispatcher = new OutboxDispatcher(
  {
    store: outbox,
    redeliver: (c) => eventBus.redeliver(c),
    onDeadLetter: (c, e) => alertOps(c, e),
  },
  { maxAttempts: 8 },
);
dispatcher.start();

// exactly-once processing for reactions: the idempotency middleware claims
// `${causationEventId}:${commandName}` INSIDE each command's transaction —
// a redelivered event's reaction dedupes with zero consumer code.
commandBus.use(
  logging,
  entitlement,
  transaction,
  new IdempotencyMiddleware(pgIdempotencyStore(), txStorage),
);
```

Delivery is hybrid: the fast path runs subscribers immediately after commit
(in-memory latency), and the poller sweeps only what it missed. The honest
contract: **delivery is at-least-once; transactional work is exactly-once**
(state + commands, via the idempotency key); external side effects (email,
payments) need provider-level idempotency keys — forward the derived key.
Explicit keys work too: set `ctx.idempotencyKey` from a client-supplied
`Idempotency-Key` header and user-facing commands dedupe the same way.

## Event sourcing (optional, per aggregate)

`@mcorrigan89/kernel/event-sourcing` adds true event sourcing where a domain
wants it — without changing anything for domains that don't. The unifying
design: **a stream is the same event log, plus two columns.** Sourced
appends fill `stream_id`/`stream_version`; a partial unique index on the
pair IS the optimistic-concurrency check; state-stored domains keep writing
rows with NULL coordinates. One table, one delivery pipeline — the durable
bus, outbox, idempotency, and causation chain serve both kinds of event
identically.

```ts
import { applies, EventSourcedEntity, EventSourcedRepository, pgEventStore } from '@mcorrigan89/kernel/event-sourcing';

// schema-form events: payloads validated at construction AND on replay, and
// the eventType literal survives into the types
class WithdrewEvent extends defineEvent('accounts.withdrew', z.object({ cents: z.int() })) {}

class Account extends EventSourcedEntity {
  balance = 0;
  static blank(id: string) { return new Account(id); }   // for replay
  withdraw(cents: number) {
    if (cents > this.balance) return err(new InsufficientFunds(...));
    this.raise(new WithdrewEvent({ cents }));            // the event IS the mutation
    return ok(undefined);
  }
  // the ONLY state mutator — shared by raise() and replay, so live and
  // rehydrated state cannot diverge. applies() types each payload from its
  // event class (a typo'd field is a compile error, no casts), parses
  // replayed rows against the event's schema, and throws on any event type
  // with no applier — so an unregistered event can't even be RAISED: the
  // first entity test catches the missing case.
  protected applyEvent = applies((on) => {
    on(WithdrewEvent, ({ cents }) => { this.balance -= cents; });
  });
}

const accounts = new EventSourcedRepository<Account>({
  store: pgEventStore(),                 // or memoryEventStore() in tests
  eventBus, txBuffer: txStorage, rootClient: pool,
  hydrate: (id) => Account.blank(id),
});

// in a handler — note there is no separate publish: THE APPEND IS THE SAVE
const account = await accounts.load(id);              // read stream, replay
const withdrew = account.withdraw(cents);             // raise → apply + record
if (withdrew.isErr()) return err(withdrew.error);
const saved = await accounts.save(account);           // append @ expectedVersion
if (saved.isErr()) return err(saved.error);           // StaleStreamError → 409, retryable
```

Prefer compile-time exhaustiveness instead? The schema form preserves
`eventType` as a string literal, so a discriminated union of your event
instance types narrows in a plain `switch` (with an `assertNever` default)
or a [ts-pattern](https://github.com/gvergnaud/ts-pattern) `.exhaustive()`
match — at the cost of maintaining the union yourself. Either style still
wants the runtime unknown-event throw: deleting a legacy event class
silently removes it from any union, but its rows are still in the stream.

The append rides the command's ambient transaction; delivery stays strictly
after commit (the repository hands persisted entries to the bus via
`publishPersisted` — no second write, so dual-write is structurally
impossible). A concurrent writer loses with `StaleStreamError` — a
`DomainError` of kind `conflict`, so HTTP 409, agent retry guidance, and
rollback all come from machinery you already have. Migration DDL for an
existing `event_log` table is in the `pgEventStore` doc comment.

**Snapshots (opt-in, for long streams).** Loading replays the whole stream —
fine for hundreds of events, slow for the account with years of history.
Opt in per repository and the aggregate implements a serialize/restore pair:

```ts
class Account extends EventSourcedEntity {
  override toSnapshot() { return { balance: this.balance }; }
  override fromSnapshot(state) { this.balance = state['balance'] as number; }
}
const accounts = new EventSourcedRepository<Account>({
  ...,
  snapshots: { store: pgSnapshotStore(), every: 100, schemaVersion: 1 },
});
```

Loads restore from the newest snapshot and replay only the tail; a load that
replays ≥ `every` events writes a fresh one. Snapshots are a CACHE, never
truth: written best-effort (from committed history only, via the root client
— a failed write can never fail a command, and a snapshot can never capture
state that later rolled back), and schema changes are handled by bumping
`schemaVersion` — stale snapshots are ignored and replay rebuilds them, so
events need upcasting forever but snapshots never do. Drop the table any
time; nothing is lost. DDL in the `pgSnapshotStore` doc comment;
`memorySnapshotStore()` for tests.

**Checkpoints (opt-in): migrations and closing the books.** When the domain
remodels — or a period formally closes — seal the past with an ORDINARY
domain event whose payload seeds the new state, and anchor loads on it:

```ts
class MigratedV2Event extends defineEvent('accounts.migrated_v2',
  z.object({ balance: z.int(), currency: z.string() })) {}

// in the fold — the genesis RESETS state instead of incrementing it:
on(MigratedV2Event, ({ balance, currency }) => {
  this.balance = balance;
  this.currency = currency;
});

const accounts = new EventSourcedRepository<Account>({
  ...,
  checkpoint: { eventType: 'accounts.migrated_v2' },   // string | string[]
});
```

Load replays from the newest checkpoint INCLUSIVE (its payload is the seed),
so everything below it is never read again — old event types' appliers can
be deleted rather than kept forever, and archiving pre-checkpoint rows to
cold storage becomes provably safe (that stays a deliberate ops script; the
kernel provides the safety condition, not the delete button). The migration
itself is ordinary code: a script running as the `seed`/`system` actor loads
each stream with the OLD code, computes state, raises the genesis event, and
saves through the normal append path — versions keep counting, so optimistic
concurrency never notices. Snapshots compose: the repository anchors on
whichever is later, checkpoint or valid snapshot.

The evolution ladder, in order of reach: (1) tolerant folds — new fields get
defaults in the applier; (2) keep the old `on(...)` case — a rename means
both event classes fold the same way, and never delete a case for a type
still in replayable history; (3) checkpoint — the domain truly remodeled.
Reach for (3) rarely: it's the annual-remodel tool, and using it for a field
rename shreds the history that justified event sourcing.

And the calibration from the design discussion stands:
most domains don't need this. Source the aggregates where history IS the
domain (ledgers, official records); keep the rest state-stored. The choice
is per-aggregate and invisible above the domain folder.

## Config surfaces: `@mcorrigan89/kernel/blueprints`

Tenant configuration as a desired-state document. A domain declares what
constitutes _its_ configuration beside its commands:

```ts
import { SurfaceRegistry } from '@mcorrigan89/kernel/blueprints';

m.configSurface({
  key: 'reminders',
  scope: 'plan', // 'org' is the root; scopes are yours
  read: RemindersQuery, // cataloged
  write: SaveRemindersCommand, // cataloged
  alsoWrites: [ActivatePlanCommand], // companions
  schema: reminders, // the section's document
  select: (out, scope) => out, // this scope's document from read's output
  keyOf: (item) => item.name, // per-item diffs and $ref targets
  dependsOn: ['settings'],
  hint: 'Reminders sent N days after the due date.',
  evaluator: (doc, facts) => …, // what examples assert against
});

// composition root: name what owns config, compose, and the boot checks it
const surfaces = new SurfaceRegistry({ configNamespaces: ['settings', 'reminders'] });
composeModules({ commandBus, queryBus, eventBus, catalog, surfaces }, modules);
```

From the registry the kernel derives the blueprint schema, the differ, the
planner, the applier, the example runner, the rendered spec and the compile
prompt (docs/blueprints.md — step 1 ships the declaration and the check).
The check is the point: a config-owning command that no surface writes, an
unregistered read/write, a dependency cycle, or a testable surface without
an evaluator stops the boot with the name — the same "forgot to declare"
guarantee registration and entitlements already give.

## Projections: rebuildable read models

`@mcorrigan89/kernel/projections` folds the event log into query-shaped
tables of your own — and works for BOTH kinds of domain, because state-stored
and event-sourced aggregates write the same log. The log ends up with two
kinds of consumer, deliberately split:

- the **(durable) event bus** drives _reactions_ — dispatch a command, send
  an email. External side effects, at-least-once, per-subscriber retries.
- the **projection runner** drives _derived state_ — fold into tables,
  **exactly-once** (each batch's table writes and checkpoint advance commit
  in ONE transaction — a crash rolls back both, so a fold can never
  double-apply or skip), rebuildable, allowed to lag by design.

```ts
import {
  defineProjection,
  ProjectionRunner,
  pgEventLogSource,
  pgProjectionCheckpoints,
} from '@mcorrigan89/kernel/projections';

export const invoiceSummary = defineProjection(
  'invoice-summary',
  (on) => {
    // typed like the applies() fold: payloads flow from the event class,
    // schema-form events are verified; unknown event types are IGNORED —
    // a projection folds the whole app's log and cares about a few types
    on(InvoiceSentEvent, async ({ invoiceId, totalCents }, event, client) => {
      await upsertSummary(client, invoiceId, totalCents); // client = the runner's tx
    });
  },
  { truncate: (client) => clearSummaries(client) },
);

const runner = new ProjectionRunner({
  source: pgEventLogSource(), // reads the log in position order
  checkpoints: pgProjectionCheckpoints(), // one cursor row per projection
  runner: pgTransactions(pool), // the SAME TransactionRunner commands use
  projections: [invoiceSummary],
});
runner.start(); // or tick()/catchUp() from cron

await runner.rebuild('invoice-summary'); // truncate + reset cursor, atomically
await runner.catchUp(); // refold ALL of history — a deploy, not a backfill
```

DDL: the log gains a global cursor (`ALTER TABLE event_log ADD COLUMN
position bigserial;` + an index) and one `projection_checkpoints` table —
both in the adapter doc comments. One honest caveat lives there too:
bigserial positions commit out of order, so the source only reads rows older
than a small safety lag (default 3s) — a command transaction held open
longer than the lag can be skipped, so keep command transactions short or
raise `safetyLagMs`. A handler error parks ITS projection at its checkpoint
(loud via `onError`, retried next tick) and never blocks siblings — each
projection ticks in its own transaction. Queries needing read-your-writes
should keep answering from the write side; projection lag is a feature.

## Roadmap

The roadmap is empty — the durable bus was its last item. Future additions
earn their place by a real consumer needing them.
