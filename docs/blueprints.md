# `@mcorrigan89/kernel/blueprints` — work plan

_Status: all steps built. 0.23.0: compile repairs a malformed reply once — a reply that isn't JSON or doesn't validate (a misspelled key, a stray field) goes back to the seam as `repair: { reply, error }` for one corrected attempt before compile fails; validation stays strict. 0.22.0 (for the app's guided builder): blueprints carry `questions` — ambiguities that change behaviour, each with 2–5 choices written as sentences for the spec, carried on the plan; examples may be `suggested` (proposed by the compiler for a person to confirm), and test results say so; a surface's `check` may return `{ message, fixes }` where each fix is a `blueprints.patch` input, carried on the plan's blockers; `describeChanges` (and the plan's `described`) says each change in the surface's own words as lines removed and added. All additive — a 0.21 app keeps working. 0.21.0: `applyPlan` goes section by section with a query bus — re-reading and re-diffing between sections so later sections see ids earlier ones created. 0.20.0: `surfacePatchTools` — one typed assistant tool per surface over `blueprints.patch`; (0.19.0) `blueprints.compile` through an app-supplied model seam, with the prompt assembled from surface hints, the live inventory and the previous revision; steps 1–5 built — `examples.ts` (`runExamples` over surface evaluators with per-surface `compare`, pinned subjects through a `resolveFacts` seam) and `blueprints.test`; before that, `apply.ts` (steps from each surface's `toWrite`, deduplicated, dispatched as the caller, stop-on-fail), `store.ts` (`SpecStore` + memory), `module.ts` (`blueprintsModule`: render/plan/revisions/draft/patch/apply, confirm-first apply, `blueprints.applied`); before that, `resolve.ts` (refs/copies against live config, linked and acknowledged), `diff.ts` (per-item and whole-document changes with `onRemoved` policy), `plan.ts` (`planBlueprint`: schema → live read → resolve → diff → dependency order → app `check`s → Plan with blockers and a tally); before that, `surface.ts` + the `configSurface` wiring and cross-check; `document.ts` (derived strict schema, `$ref`/`$copy`, version), `current.ts` (live config → document through the bus), `render.ts` (spec markdown with a generic fallback), `prompt.ts`. Steps 3–6 are the plan. The app-side design this serves is GovWell's `blueprints.md`. Nothing here knows what a permit is._

## 0. The property being built

The agent transport derives itself from the catalog: one self-describing message, every surface follows. Blueprints extend that to **tenant configuration as a desired-state document**. A domain that follows the kernel's existing habits — a zod document, a pure evaluator, cataloged read and write messages — adds **one declaration** and its configuration appears in blueprints, plans, tests, rendered specs and the assistant's editing tools. A domain that forgets the declaration fails at boot.

Everything below is generic: surfaces, references, diffs, plans, applies, examples. The words (how a fee reads as prose, what the compile prompt says about permits) stay in the app.

## 1. Modules and files

```
src/blueprints/
  surface.ts       the ConfigSurface declaration + SurfaceRegistry          (pure)
  document.ts      blueprint schema derived from surfaces; $ref/$copy       (pure, zod)
  resolve.ts       reference resolution against live config                (bus)
  diff.ts          document diff per surface → Change[]                    (pure)
  plan.ts          ordering by dependsOn across scopes; blocks; Plan        (pure)
  apply.ts         Plan → ordered dispatches as the caller; stop-on-fail    (bus)
  examples.ts      Example schema + runner over registered evaluators       (pure)
  render.ts        document → markdown assembled from surface describes    (pure)
  prompt.ts        compile-prompt assembly from surface hints + schemas     (pure)
  store.ts         SpecStore interface + memorySpecStore                    (pure)
  module.ts        blueprintsModule: draft/patch/plan/test/apply/render      (kit)
  index.ts
```

`pure` = zod and types only, browser-safe (the editor validates a draft and renders a section locally); `bus` = takes a CallerContext and dispatches; `kit` = minted through the app's message kit like `factsModule`.

Also touched: `module.ts` (a `configSurface` wiring method, a `surfaces` bus option, a compose-time cross-check), `agent/` (per-surface patch tools), `AGENTS.md`, `README.md`, `package.json` exports.

## 2. The surface declaration (`surface.ts`, `module.ts`)

```ts
m.configSurface({
  key: 'feeSchedule',
  scope: 'recordType',                 // a scope NAME the app defines; 'org' is the root
  read: RecordTypesConfigQuery,        // cataloged; its output must contain the document
  write: SaveRecordTypeCommand,        // cataloged; its input must accept the document
  schema: feeScheduleItems,            // z.ZodType — the section's document
  select: (readOutput, scope) => …,    // the document for THIS scope out of read's output
  keyOf: (item) => item.name,          // stable key of one item, for $ref and per-item diffs
  dependsOn: ['form', 'facts'],
  describe: (document, ctx) => string, // markdown, app prose
  hint: 'one paragraph for the compiler',
  evaluator?: (document, facts) => unknown, // registered with the example runner
  testable?: boolean,                  // default true when evaluator present
  patch?: 'replace' | 'items',         // how the assistant edits it (default: items when keyOf given)
});
```

The wiring records it into a `SurfaceRegistry` composed like `entitlements` today (`buses.surfaces`). Silently dropped without one — a packaged domain must not force an app to adopt blueprints.

**Compose-time cross-check** (when `surfaces` and `catalog` are both present):

- every surface's `read` and `write` are registered messages, and `read` is a query, `write` a command
- `dependsOn` names declared surfaces, no cycles
- every command the registry `ownsConfig` — by entitlement module (`configModules`) or catalog namespace (`configNamespaces`), minus named `exempt` casework — belongs to some surface's `write` or `alsoWrites` (activate/deactivate/set_status companions)
- an evaluator or `testable: false`

Throws with the surface and message named, like the entitlement check.

## 3. The document (`document.ts`)

The blueprint schema is **derived**: `blueprintSchema(registry, scope)` builds `z.object({ [surface.key]: sectionSchema })` for the surfaces of that scope, where each section admits the surface's document, `$ref` entries and `$copy` markers:

```ts
type Ref = { $ref: string /* surface key */; from?: ScopeRef; item?: string /* keyOf */ };
type Copy = { $copy: string; from: ScopeRef };
type ScopeRef = Record<string, string>; // { recordType: 'Building Permit' } — by stable key, never id
```

Plus the two generic sections: `examples` (§6) and `assumptions: string[]`. `specVersion` and `scope` are envelope fields. `blueprintVersion(doc)` is a content hash over sections (not assumptions), the same FNV as `factVersion`.

## 4. Resolution, diff, plan (`resolve.ts`, `diff.ts`, `plan.ts`)

**Resolve.** `resolveRefs(registry, buses, ctx, doc)` walks every `$ref`/`$copy`: reads the referenced surface through its `read` (as the caller — tenancy inherited), selects by `keyOf`, and returns `{ resolved: Map<ref, { id?, document }>, unresolved: [{ path, ref, reason }] }`. `$copy` is expanded into an owned document at this point and the expansion recorded so the renderer can say "based on X".

**Diff.** `diffSurface(surface, current, desired)` → `Change[]`, where a change is `{ surface, kind: 'create' | 'update' | 'retire' | 'none', key?, before, after }`. With `keyOf`, per-item diffs (a fee schedule of six items yields six changes); without, one whole-document change. `retire` is emitted for an owned item present in `current` and absent in `desired`; whether that becomes a delete, a retire or a leave is the surface's `onRemoved: 'delete' | 'retire' | 'keep'` (default `keep`, and the plan says so).

**Plan.** `plan(registry, changes, resolution)` orders by `dependsOn` with a topological sort (a cycle at declaration time is impossible — the cross-check refused it) and produces:

```ts
interface Plan {
  changes: Change[]; // ordered
  blocked: { change?: Change; reason: string; path: string }[]; // unresolved refs, feasibility
  shared: Change[]; // changes to a surface owned by another scope → needs confirmation
  assumptions: string[]; // carried from the document
  resolution: ResolutionRecord; // key → id pins, stored with the applied revision
  version: string;
}
```

Feasibility hooks: a surface may declare `check?: (document, vocabulary) => string[]` — the app's place to say "condition names a fact the org does not have". The kernel calls it with the resolved documents; it does not know what a fact is.

## 5. Apply (`apply.ts`)

`applyPlan(buses, ctx, plan, { onStep })`: for each change in order, build the `write` message from the desired document via the surface's `toWrite(document, scope, resolution)` and `commandBus.send` it **as the caller** — full onion, audited, `causationEventId` set to the apply's own event so every consequence traces to the blueprint. No cross-command transaction; instead:

- **idempotent from the document**: applying the same plan twice is a no-op diff
- **stop on first failure**, returning `{ applied: Change[], failed: { change, error }, remaining: Change[] }`
- **rollback** is the app's `apply(previousRevision)` — the store keeps every applied blueprint

The event `blueprints.applied { scope, revision, version, changes: n }` is published by the module for audit and live UI.

## 6. Examples (`examples.ts`)

```ts
const example = z.object({
  name: z.string(),
  facts: z.record(z.string(), z.json()).optional(), // a fact bag…
  subject: z.object({ subject: z.string(), id: z.string() }).optional(), // …or a pinned live subject
  expect: z.record(z.string() /* surface key */, z.json()), // per-surface expectation
});
```

`runExamples(registry, doc, examples, { resolveFacts? })`: for each example, for each surface in `expect`, call the surface's `evaluator(document, facts)` and compare with the surface's `compare?: (actual, expected) => Mismatch[]` (default: structural equality). Pinned subjects resolve their bag through a `resolveFacts` seam the app hands in (GovWell: the fact service). Results are `{ example, surface, passed, mismatches }[]` — no dispatch, no I/O beyond the fact seam.

## 7. Render and prompt (`render.ts`, `prompt.ts`)

`renderBlueprint(registry, doc, ctx)` assembles markdown: an envelope heading the app supplies, then one `## <surface.title>` per surface in `dependsOn` order, each body from `surface.describe(document, ctx)`, then `## Examples` and `## Assumptions`. `$ref`s render as "uses _X_ (from Y)"; expanded `$copy`s as "based on X" while identical. Deterministic by construction: no timestamps, stable ordering by `keyOf`.

`compilePrompt(registry, scope)` assembles the compiler's system text: the blueprint JSON schema (`z.toJSONSchema` of §3), each surface's `hint`, the reference forms, and the rule that assumptions must be listed. The app prepends its domain framing and appends the live inventory. Same shape as `TOOL_DISCIPLINE_PROMPT` + `agentTools`.

## 8. Store (`store.ts`)

```ts
interface SpecStore {
  list(scope, payload): Promise<SpecRevision[]>;
  latest(scope, payload): Promise<SpecRevision | undefined>;
  draft(scope, payload): Promise<SpecRevision | undefined>;
  save(revision: SpecRevision, payload): Promise<void>; // draft or applied
}
interface SpecRevision {
  id;
  scope;
  revision: number;
  status: 'draft' | 'applied' | 'superseded';
  markdown?: string;
  blueprint: unknown;
  plan?: Plan;
  tests?: ExampleResult[];
  version: string;
  resolution?: ResolutionRecord;
  appliedAt?;
  createdBy;
}
```

Same tenancy contract as the fact and rule repositories: every method receives the dispatched payload. `memorySpecStore()` for tests and demos.

## 9. The packaged module (`module.ts`)

`blueprintsModule({ kit, store, registry, buses, context, resolveFacts?, compile?, inventory? })` mints, module key `blueprints`, permissions `blueprints:read` / `blueprints:write` / `blueprints:apply`:

| Message                | Kind    | Does                                                                                                                                         |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `blueprints.render`    | query   | current live config (through every surface's `read`) → markdown; or a given document                                                         |
| `blueprints.draft`     | command | start a draft: blank, from live config, or `$copy` of another scope                                                                          |
| `blueprints.patch`     | command | a validated partial change to one surface of the draft (`replace` or per-item `set`/`remove`), re-planned                                    |
| `blueprints.plan`      | query   | resolve + diff + order for a draft or a document                                                                                             |
| `blueprints.test`      | query   | run the examples                                                                                                                             |
| `blueprints.apply`     | command | apply a draft's plan; `confirm: true` required; publishes `blueprints.applied`                                                               |
| `blueprints.compile`   | command | prose → document through the app's `compile` seam (the model call is the app's); stores assumptions; **only present when the seam is given** |
| `blueprints.revisions` | query   | history for a scope                                                                                                                          |

All agent-exposed, `ruleAction: false`. `apply` is described as confirm-first, like `records.issue`.

**Per-surface patch tools.** `agent/` gains `surfacePatchTools(registry)`: one tool per surface (`blueprint_patch_feeSchedule`) whose input is that surface's document (or `{ set: item } | { remove: key }` for item surfaces). They wrap `blueprints.patch`, so a model edits one section at a time under that section's schema. Derived from the registry the way tools are derived from the catalog.

## 10. Build order and tests

Each step is a release GovWell can consume; the app-side step it unlocks is in brackets.

1. **surface.ts + module.ts wiring + cross-check.** Spec: declaring, cross-check failures (unregistered read, missing evaluator, config command outside any surface, dependsOn cycle). [GovWell declares its eight surfaces; boot passes.]
2. **document.ts + render.ts + prompt.ts.** Spec: derived schema accepts documents/refs/copies and rejects unknown sections; render is deterministic and ordered; prompt lists every hint. [`Read as spec` on every type; bootstrap the corpus.]
3. **resolve.ts + diff.ts + plan.ts.** Spec: refs resolve by key through the bus; unresolved block with path; per-item vs whole diffs; `onRemoved` policies; ordering across two scopes; shared changes flagged. [Plan view; JSON blueprints planned against live config.]
4. **apply.ts + store.ts + module.ts (render/draft/patch/plan/apply/revisions).** Spec: apply dispatches in order as the caller with causation; stops on failure with remaining listed; idempotent second apply; rollback by previous revision; patch validates per surface. [Config as code without AI; the editor's plan/apply.]
5. **examples.ts + `blueprints.test`.** Spec: fact-bag and pinned-subject examples; per-surface compare; mismatches named. [Example runner; render-generated examples as the conformance corpus.]
6. **compile seam + `blueprints.compile` + surfacePatchTools.** Spec: compile stores assumptions and re-plans; patch tools derive per surface and reject cross-section edits. [The natural-language door; chat-driven drafts.]

Cross-cutting from step 1: `AGENTS.md` rules ("a command that writes tenant config belongs to a `configSurface`; never apply a blueprint by hand-dispatching its writes"), README section, `./blueprints` export, and the examples app gaining a two-surface demo (invoices + reminder rules) so the kernel's own tests exercise the whole loop without GovWell.

## 11. Decisions to take now

- **`surfaces` composed like `entitlements`**: optional on `ModuleBuses`; the cross-check runs only when both `surfaces` and `catalog` are present. Apps that never adopt blueprints pay nothing.
- **Scopes are app-named strings** with `'org'` as the root; the kernel only orders across them and resolves `ScopeRef`s by stable key through the referenced surface's `read`.
- **The model call is a seam** (`compile`), never a kernel dependency — same as `agent/` taking the SDK adapter rather than importing it.
- **`onRemoved` defaults to `keep`**: a spec that stops mentioning something never deletes it silently; the plan says "left in place".
