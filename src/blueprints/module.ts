// ═══ blueprintsModule: blueprints as a PACKAGED DOMAIN ══════════════════════
//
// The management surface for tenant configuration as a document, minted
// through the app's kit like audit, rules and facts:
//
//   blueprints.render      live config of a scope → the rendered spec
//   blueprints.plan        a desired document → the plan (nothing dispatched)
//   blueprints.revisions   the scope's revisions: drafts, applied, superseded
//   blueprints.draft       start (or replace) the scope's draft: from live
//                          config, blank, or another scope's document
//   blueprints.patch       change ONE section of the draft — replace it, set
//                          or remove one item — validated by that section's
//                          schema; the draft is re-planned
//   blueprints.test        run a document's examples (and any given inline)
//                          through the surface evaluators — no dispatch
//   blueprints.compile     (when the app supplies a compile seam) prose →
//                          the scope's draft: the model gets the assembled
//                          prompt, the live inventory and the previous
//                          revision; its document is validated, stored as
//                          the draft with its assumptions, and planned
//   blueprints.apply       apply a revision (the draft by default) or an
//                          inline document; confirm-first; stops on the first
//                          failure; records the applied revision; publishes
//                          blueprints.applied
//
// Every message is agent-exposed and ruleAction: false. `apply` describes
// itself as confirm-first, so the assistant shows the plan and asks.
//
// What the app supplies: its kit, the surface registry, the buses, a spec
// store, how a payload becomes a caller context, which scope NAME a scope
// ref is ('recordType' | 'org'), the app data feasibility checks read, and
// the words (title, intro, labels) the renderer uses.

import { err, ok } from 'neverthrow';
import { z } from 'zod';
import type { CommandBus, QueryBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import { DomainError } from '../domain/error.js';
import { defineEvent } from '../events/event.js';
import type { IEventBus } from '../events/event-bus.js';
import { defineModule, type KernelModule } from '../module.js';
import type { MessageKit } from '../messages.js';
import { applyPlan, stepsFor } from './apply.js';
import { readCurrent } from './current.js';
import {
  blueprintSchema,
  blueprintVersion,
  example,
  question,
  scopeRef,
  sectionSchema,
  type Blueprint,
} from './document.js';
import { describeChanges } from './changes.js';
import { runExamples, summarize } from './examples.js';
import { planBlueprint, type Plan } from './plan.js';
import { compilePrompt } from './prompt.js';
import { renderBlueprint } from './render.js';
import type { SpecRevision, SpecStore } from './store.js';
import type { DescribeContext, ScopeRef, SurfaceRegistry } from './surface.js';

export class BlueprintScopeUnknown extends DomainError {
  readonly code = 'blueprints.unknown_scope';
  readonly kind = 'validation' as const;
  readonly userMessage = 'That scope is not one blueprints configure.';
}
export class BlueprintRevisionNotFound extends DomainError {
  readonly code = 'blueprints.revision_not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That blueprint revision could not be found.';
}
export class BlueprintInvalidPatch extends DomainError {
  readonly code = 'blueprints.invalid_patch';
  readonly kind = 'validation' as const;
  readonly userMessage = 'That change does not fit the section.';
  override get agentGuidance(): string {
    return 'The section, key, or document does not match the scope’s surfaces. Call blueprints.plan or render to see the sections and their shapes, then correct the patch.';
  }
}
export class BlueprintCompileFailed extends DomainError {
  readonly code = 'blueprints.compile_failed';
  readonly kind = 'validation' as const;
  readonly userMessage: string;
  constructor(reason: string) {
    super(reason);
    this.userMessage = `The spec could not be compiled: ${reason}`;
  }
  override get agentGuidance(): string {
    return 'The compiled document did not fit the scope’s sections. Reword the ambiguous part of the spec, or build the draft with blueprints.patch section by section.';
  }
}

export class BlueprintNotApplied extends DomainError {
  readonly code = 'blueprints.not_applied';
  readonly kind = 'conflict' as const;
  readonly userMessage: string;
  constructor(reason: string) {
    super(reason);
    this.userMessage = reason;
  }
  override get agentGuidance(): string {
    return 'Show the user the plan and its blockers; fix the document (a patch, or the source spec) and plan again. Apply only with confirm: true after the user agrees.';
  }
}

export const BlueprintAppliedEvent = defineEvent(
  'blueprints.applied',
  z
    .object({
      scopeName: z.string(),
      scope: scopeRef,
      revisionId: z.string().nullable(),
      version: z.string(),
      steps: z.int(),
    })
    .passthrough(),
);

const json = z.json();

export const blueprintChangeDTO = z.object({
  surface: z.string(),
  kind: z.enum(['create', 'update', 'remove', 'none']),
  key: z.string().optional(),
  before: json.optional(),
  after: json.optional(),
  onRemoved: z.enum(['keep', 'retire', 'delete']).optional(),
  linked: z.boolean().optional(),
});

export const blockerFixDTO = z.object({
  label: z.string(),
  patch: z.object({
    section: z.string(),
    op: z.enum(['replace', 'set', 'remove']),
    document: json.optional(),
    key: z.string().optional(),
  }),
});

export const blockerDTO = z.object({
  path: z.string(),
  reason: z.string(),
  fixes: z
    .array(blockerFixDTO)
    .optional()
    .describe('Edits that would resolve it — blueprints.patch inputs'),
});

export const describedChangeDTO = z.object({
  surface: z.string(),
  title: z.string(),
  key: z.string().optional(),
  kind: z.enum(['create', 'update', 'remove', 'none']),
  removed: z.array(z.string()),
  added: z.array(z.string()),
});

export const blueprintPlanDTO = z.object({
  scopeName: z.string(),
  scope: scopeRef,
  changes: z.array(blueprintChangeDTO).describe('Ordered by surface dependencies'),
  /** the changes in the surfaces' own words — lines removed and added */
  described: z.array(describedChangeDTO).default([]),
  blocked: z.array(blockerDTO),
  linked: z.array(z.object({ path: z.string(), ref: json, document: json })),
  copied: z.array(z.object({ surface: z.string(), from: scopeRef })),
  assumptions: z.array(z.string()),
  questions: z
    .array(question)
    .default([])
    .describe('Guesses put to the spec’s author, with choices'),
  document: z.record(z.string(), json).describe('The resolved document — what apply writes'),
  version: z.string(),
  summary: z.object({ create: z.int(), update: z.int(), remove: z.int(), none: z.int() }),
  /** the dispatches apply would make, deduplicated, in order */
  steps: z.array(z.object({ surface: z.string(), label: z.string(), command: z.string() })),
});
export type BlueprintPlanDTO = z.output<typeof blueprintPlanDTO>;

export const revisionDTO = z.object({
  id: z.string(),
  scopeName: z.string(),
  scope: scopeRef,
  revision: z.int(),
  status: z.enum(['draft', 'applied', 'superseded']),
  markdown: z.string().optional(),
  blueprint: z.record(z.string(), json),
  version: z.string(),
  plan: blueprintPlanDTO.optional(),
  createdBy: json,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  appliedAt: z.iso.datetime().optional(),
});
export type RevisionDTO = z.output<typeof revisionDTO>;

export const exampleResultDTO = z.object({
  example: z.string(),
  /** the compiler proposed this example; a person has not confirmed it */
  suggested: z.boolean().optional(),
  surface: z.string(),
  passed: z.boolean(),
  expected: json,
  actual: json.optional(),
  mismatches: z.array(z.string()),
});

export const testResultDTO = z.object({
  results: z.array(exampleResultDTO),
  passed: z.int(),
  failed: z.int(),
  /** the plan's blockers — examples run regardless, but apply would refuse */
  blocked: z.array(z.object({ path: z.string(), reason: z.string() })),
});

export const applyResultDTO = z.object({
  applied: z.array(z.object({ surface: z.string(), label: z.string(), command: z.string() })),
  failed: z
    .object({ surface: z.string(), label: z.string(), command: z.string(), error: z.string() })
    .optional(),
  remaining: z.array(z.object({ surface: z.string(), label: z.string(), command: z.string() })),
  revision: revisionDTO.optional(),
});

export interface BlueprintWords {
  title?: (
    scopeName: string,
    scope: ScopeRef,
    payload: Record<string, unknown>,
  ) => string | Promise<string>;
  intro?: (
    scopeName: string,
    scope: ScopeRef,
    payload: Record<string, unknown>,
  ) => string | Promise<string>;
  label?: (
    payload: Record<string, unknown>,
  ) => DescribeContext['label'] | Promise<DescribeContext['label']>;
  scopeLabel?: (scope: ScopeRef) => string;
}

export interface BlueprintsModuleOptions {
  kit: Pick<MessageKit<Record<string, unknown>>, 'command' | 'query'>;
  registry: SurfaceRegistry;
  queryBus: QueryBus;
  commandBus: CommandBus;
  eventBus?: IEventBus | undefined;
  store: SpecStore;
  /** the caller context reads and dispatches run with — rebuilt from the
   *  payload's identity, as the other packaged domains do */
  context: (payload: Record<string, unknown>) => Promise<CallerContext> | CallerContext;
  /** which scope NAME a scope ref is — { recordType: 'x' } → 'recordType', {} → 'org' */
  scopeNameOf: (scope: ScopeRef) => string | undefined;
  /** app data handed to surfaces' feasibility checks (a fact vocabulary) */
  app?: (payload: Record<string, unknown>, scope: ScopeRef) => Promise<unknown> | unknown;
  words?: BlueprintWords;
  /** resolve a pinned subject's facts for examples — the app's fact seam */
  resolveFacts?: (
    payload: Record<string, unknown>,
    subject: { subject: string; id: string },
  ) => Promise<Record<string, unknown>>;
  /** the model call — prose in, a document (or its JSON text) out. Given,
   *  blueprints.compile exists; the kernel assembles the prompt from the
   *  surfaces, appends the inventory and the previous revision, validates
   *  what comes back, and stores the draft. Absent, there is no compile. */
  compile?:
    | ((args: {
        prompt: string;
        markdown: string;
        payload: Record<string, unknown>;
        /** set on the one retry after a reply that wasn't a valid document:
         *  the reply and what was wrong with it — show the model both (its
         *  reply as the assistant turn, the error as the next user turn) and
         *  ask for the corrected document. A seam that ignores it simply
         *  compiles afresh. */
        repair?: { reply: string; error: string } | undefined;
      }) => Promise<unknown>)
    | undefined;
  /** the live inventory the compiler may reference — names of types, facts,
   *  statuses, layers — as text appended to the prompt */
  inventory?: (
    payload: Record<string, unknown>,
    scopeName: string,
    scope: ScopeRef,
  ) => Promise<string> | string;
  /** extra fields on blueprints.applied (the app's tenancy keys, for live UIs) */
  eventData?: (payload: Record<string, unknown>) => Record<string, unknown>;
  module?: string;
  permissions?: { read?: string; write?: string; apply?: string };
  names?: Partial<
    Record<
      'render' | 'plan' | 'revisions' | 'draft' | 'patch' | 'test' | 'apply' | 'compile',
      string
    >
  >;
}

export function blueprintsModule(options: BlueprintsModuleOptions) {
  const { kit, registry, queryBus, commandBus, store } = options;
  const moduleKey = options.module ?? 'blueprints';
  const readPermission = options.permissions?.read ?? 'blueprints:read';
  const writePermission = options.permissions?.write ?? 'blueprints:write';
  const applyPermission = options.permissions?.apply ?? 'blueprints:apply';
  const names = options.names ?? {};

  const scopeNameFor = (scope: ScopeRef): string | undefined => options.scopeNameOf(scope);

  async function toPlanDTO(plan: Plan): Promise<BlueprintPlanDTO> {
    const { steps } = stepsFor(registry, plan);
    return {
      scopeName: plan.scopeName,
      scope: plan.scope,
      changes: plan.changes as BlueprintPlanDTO['changes'],
      described: plan.described ?? [],
      blocked: plan.blocked as BlueprintPlanDTO['blocked'],
      linked: plan.linked as BlueprintPlanDTO['linked'],
      copied: plan.copied,
      assumptions: plan.assumptions,
      questions: plan.questions,
      document: plan.document as BlueprintPlanDTO['document'],
      version: plan.version,
      summary: plan.summary,
      steps: steps.map((s) => ({
        surface: s.surface,
        label: s.label,
        command: s.command.messageName,
      })),
    };
  }

  const toRevisionDTO = (r: SpecRevision): RevisionDTO => ({
    id: r.id,
    scopeName: r.scopeName,
    scope: r.scope,
    revision: r.revision,
    status: r.status,
    ...(r.markdown !== undefined ? { markdown: r.markdown } : {}),
    blueprint: r.blueprint as RevisionDTO['blueprint'],
    version: r.version,
    ...(r.plan ? { plan: r.plan as BlueprintPlanDTO } : {}),
    createdBy: r.createdBy as RevisionDTO['createdBy'],
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    ...(r.appliedAt ? { appliedAt: r.appliedAt.toISOString() } : {}),
  });

  async function plan(
    payload: Record<string, unknown>,
    scopeName: string,
    doc: Blueprint,
  ): Promise<Plan> {
    const ctx = await options.context(payload);
    const app = options.app ? await options.app(payload, doc.scope) : undefined;
    const planned = await planBlueprint(registry, queryBus, ctx, scopeName, doc, { app });
    // the changes in the app's words, for a person reviewing an edit
    const label = (await options.words?.label?.(payload)) ?? ((_s: string, key: string) => key);
    planned.described = describeChanges(registry, planned.changes, { scope: planned.scope, label });
    return planned;
  }

  async function nextRevision(
    scopeName: string,
    scope: ScopeRef,
    payload: Record<string, unknown>,
  ): Promise<number> {
    const all = await store.list(scopeName, scope, payload);
    return all.reduce((max, r) => Math.max(max, r.revision), 0) + 1;
  }

  // ── messages ──────────────────────────────────────────────────────────────

  class RenderBlueprintQuery extends kit.query({
    name: names.render ?? 'blueprints.render',
    module: moduleKey,
    permission: readPermission,
    description:
      'The live configuration of a scope rendered as a readable spec (markdown): every configured section, ' +
      'in dependency order. Use to explain how something is set up or to compare two scopes.',
    input: z.object({
      scope: scopeRef.describe(
        "{ recordType: 'Building Permit' } for a type; {} for the organization",
      ),
    }),
    output: z.object({
      scopeName: z.string(),
      scope: scopeRef,
      markdown: z.string(),
      version: z.string(),
      failures: z.array(z.object({ surface: z.string(), error: z.string() })),
    }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class PlanBlueprintQuery extends kit.query({
    name: names.plan ?? 'blueprints.plan',
    module: moduleKey,
    permission: readPermission,
    description:
      'What applying a blueprint would change against live configuration: ordered creates, updates and ' +
      'removals per section, what is blocked and why, the resolved document, and the commands apply would ' +
      'dispatch. Nothing is applied. References: { "$ref": "<section>", "from": { …scope by name… }, ' +
      '"item": "<key>" } uses live config as is; { "$copy": "<section>", "from": { … } } starts from it.',
    input: z.object({
      document: z.record(z.string(), json).describe('A blueprint document with a `scope`'),
    }),
    output: blueprintPlanDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class RevisionsQuery extends kit.query({
    name: names.revisions ?? 'blueprints.revisions',
    module: moduleKey,
    permission: readPermission,
    description:
      'The revisions of a scope’s blueprint: the draft, what is applied, and what was superseded.',
    input: z.object({ scope: scopeRef }),
    output: z.object({ revisions: z.array(revisionDTO) }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class DraftBlueprintCommand extends kit.command({
    name: names.draft ?? 'blueprints.draft',
    module: moduleKey,
    permission: writePermission,
    description:
      'Start (or replace) the scope’s DRAFT blueprint: from its live configuration (default), blank, or from ' +
      'another scope’s configuration as a starting point. Then edit it with blueprints.patch.',
    input: z.object({
      scope: scopeRef,
      from: z
        .union([z.literal('live'), z.literal('blank'), z.object({ scope: scopeRef })])
        .default('live')
        .describe("'live', 'blank', or { scope } to copy another scope’s sections"),
      markdown: z.string().max(200_000).optional().describe('The source spec, if there is one'),
    }),
    output: revisionDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class PatchBlueprintCommand extends kit.command({
    name: names.patch ?? 'blueprints.patch',
    module: moduleKey,
    permission: writePermission,
    description:
      'Change ONE section of the scope’s draft (created from live config if there is none): replace the ' +
      'section, or set/remove one item by key in a list section. Validated by that section’s schema; the ' +
      'draft is re-planned and the plan returned. Edit one section per call.',
    input: z.object({
      scope: scopeRef,
      section: z.string().describe("A section of the scope: 'feeSchedule', 'form', 'rules', …"),
      op: z.enum(['replace', 'set', 'remove']),
      document: json.optional().describe('replace: the whole section; set: the item'),
      key: z.string().optional().describe('remove: the item’s key (set: taken from the item)'),
    }),
    output: z.object({ revision: revisionDTO, plan: blueprintPlanDTO }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class TestBlueprintQuery extends kit.query({
    name: names.test ?? 'blueprints.test',
    module: moduleKey,
    permission: readPermission,
    description:
      'Run a blueprint’s examples — "given these facts, the fees should be X, the gate should hold, this rule ' +
      'should fire" — through the same evaluators the system uses live, without deploying anything. Tests ' +
      'the scope’s draft by default, or a revision, or an inline document; extra examples may be given inline. ' +
      'Each result names the example, the section, and the mismatch.',
    input: z.object({
      scope: scopeRef,
      revisionId: z.string().optional(),
      document: z.record(z.string(), json).optional(),
      examples: z
        .array(example)
        .max(100)
        .optional()
        .describe('Extra examples to run alongside the document’s'),
    }),
    output: testResultDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class CompileBlueprintCommand extends kit.command({
    name: names.compile ?? 'blueprints.compile',
    module: moduleKey,
    permission: writePermission,
    description:
      'Compile a specification written in plain language into the scope’s DRAFT blueprint. The result is ' +
      'validated, stored with the assumptions the compiler made, and planned — nothing is applied. Read the ' +
      'plan and assumptions back to the user; test with blueprints.test; apply only after they agree.',
    input: z.object({
      scope: scopeRef,
      markdown: z.string().min(1).max(200_000).describe('The specification'),
    }),
    output: z.object({ revision: revisionDTO, plan: blueprintPlanDTO }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class ApplyBlueprintCommand extends kit.command({
    name: names.apply ?? 'blueprints.apply',
    module: moduleKey,
    permission: applyPermission,
    description:
      'Apply a blueprint: the scope’s draft (default), a revision by id, or an inline document. CONFIRM ' +
      'FIRST: plan it, show the user the changes and the commands, and call with confirm: true only after ' +
      'they agree. Refused while the plan has blockers. Stops at the first failed step and names what remains.',
    input: z.object({
      scope: scopeRef,
      revisionId: z.string().optional(),
      document: z.record(z.string(), json).optional(),
      confirm: z.boolean().default(false),
    }),
    output: applyResultDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  const module: KernelModule = defineModule(moduleKey, (m) => {
    m.entitlements((registry) =>
      registry
        .declareModule(moduleKey)
        .declarePermissions(readPermission, writePermission, applyPermission),
    );

    m.query(RenderBlueprintQuery, () => ({
      async handle(msg: InstanceType<typeof RenderBlueprintQuery>) {
        const { scope } = msg.payload;
        const scopeName = scopeNameFor(scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
        const ctx = await options.context(msg.payload);
        const current = await readCurrent(registry, queryBus, ctx, scopeName, scope);
        const markdown = renderBlueprint(registry, current.document, {
          scopeName,
          title:
            (await options.words?.title?.(scopeName, scope, msg.payload)) ??
            (Object.values(scope).join(' / ') || scopeName),
          intro: await options.words?.intro?.(scopeName, scope, msg.payload),
          label: await options.words?.label?.(msg.payload),
          scopeLabel: options.words?.scopeLabel,
        });
        return ok({
          scopeName,
          scope,
          markdown,
          version: blueprintVersion(registry, current.document),
          failures: current.failures,
        });
      },
    }));

    m.query(PlanBlueprintQuery, () => ({
      async handle(msg: InstanceType<typeof PlanBlueprintQuery>) {
        const doc = withEnvelope(msg.payload.document);
        const scopeName = scopeNameFor(doc.scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(doc.scope)}`));
        return ok(await toPlanDTO(await plan(msg.payload, scopeName, doc)));
      },
    }));

    m.query(RevisionsQuery, () => ({
      async handle(msg: InstanceType<typeof RevisionsQuery>) {
        const { scope } = msg.payload;
        const scopeName = scopeNameFor(scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
        const revisions = await store.list(scopeName, scope, msg.payload);
        return ok({ revisions: revisions.map(toRevisionDTO) });
      },
    }));

    m.command(DraftBlueprintCommand, () => ({
      async handle(msg: InstanceType<typeof DraftBlueprintCommand>) {
        const { scope, from, markdown } = msg.payload;
        const scopeName = scopeNameFor(scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
        const ctx = await options.context(msg.payload);
        let blueprint: Blueprint = { scope, examples: [], assumptions: [] };
        if (from === 'live') {
          blueprint = (await readCurrent(registry, queryBus, ctx, scopeName, scope)).document;
        } else if (typeof from === 'object') {
          const sourceName = scopeNameFor(from.scope);
          if (sourceName !== scopeName) {
            return err(
              new BlueprintScopeUnknown(
                `cannot start a ${scopeName} draft from a ${sourceName ?? 'unknown'} scope`,
              ),
            );
          }
          const source = (await readCurrent(registry, queryBus, ctx, scopeName, from.scope))
            .document;
          blueprint = { ...source, scope };
        }
        const existing = await store.draft(scopeName, scope, msg.payload);
        const now = new Date();
        const revision: SpecRevision = {
          id: existing?.id ?? crypto.randomUUID(),
          scopeName,
          scope,
          revision: existing?.revision ?? (await nextRevision(scopeName, scope, msg.payload)),
          status: 'draft',
          markdown,
          blueprint,
          version: blueprintVersion(registry, blueprint),
          plan: await toPlanDTO(await plan(msg.payload, scopeName, blueprint)),
          createdBy: ctx.actor,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        await store.save(revision, msg.payload);
        return ok(toRevisionDTO(revision));
      },
    }));

    m.command(PatchBlueprintCommand, () => ({
      async handle(msg: InstanceType<typeof PatchBlueprintCommand>) {
        const { scope, section, op, document, key } = msg.payload;
        const scopeName = scopeNameFor(scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
        const surface = registry.forScope(scopeName).find((s) => s.key === section);
        if (!surface)
          return err(
            new BlueprintInvalidPatch(`'${section}' is not a section of a ${scopeName} blueprint`),
          );
        const ctx = await options.context(msg.payload);
        let draft = await store.draft(scopeName, scope, msg.payload);
        const now = new Date();
        if (!draft) {
          const live = (await readCurrent(registry, queryBus, ctx, scopeName, scope)).document;
          draft = {
            id: crypto.randomUUID(),
            scopeName,
            scope,
            revision: await nextRevision(scopeName, scope, msg.payload),
            status: 'draft',
            blueprint: live,
            version: blueprintVersion(registry, live),
            createdBy: ctx.actor,
            createdAt: now,
            updatedAt: now,
          };
        }
        const next: Blueprint = { ...draft.blueprint };
        if (op === 'replace') {
          const parsed = sectionSchema(surface).safeParse(document);
          if (!parsed.success)
            return err(
              new BlueprintInvalidPatch(parsed.error.issues[0]?.message ?? 'invalid section'),
            );
          next[section] = parsed.data;
        } else {
          if (!surface.keyOf)
            return err(new BlueprintInvalidPatch(`'${section}' is not a list — use replace`));
          const list = Array.isArray(next[section]) ? [...(next[section] as unknown[])] : [];
          if (op === 'set') {
            const element = (surface.schema as z.ZodArray<z.ZodType>).element;
            const parsed = z
              .union([element, z.object({ $ref: z.string() }).passthrough()])
              .safeParse(document);
            if (!parsed.success)
              return err(
                new BlueprintInvalidPatch(parsed.error.issues[0]?.message ?? 'invalid item'),
              );
            const item = parsed.data;
            const itemKey = '$ref' in (item as object) ? undefined : surface.keyOf(item);
            const at =
              itemKey === undefined
                ? -1
                : list.findIndex(
                    (x) => !('$ref' in (x as object)) && surface.keyOf!(x) === itemKey,
                  );
            if (at >= 0) list[at] = item;
            else list.push(item);
          } else {
            if (!key) return err(new BlueprintInvalidPatch('remove needs the item’s key'));
            const before = list.length;
            const kept = list.filter((x) => '$ref' in (x as object) || surface.keyOf!(x) !== key);
            if (kept.length === before)
              return err(new BlueprintInvalidPatch(`'${section}' has no item '${key}'`));
            list.length = 0;
            list.push(...kept);
          }
          next[section] = list;
        }
        const planned = await toPlanDTO(await plan(msg.payload, scopeName, next));
        const revision: SpecRevision = {
          ...draft,
          blueprint: next,
          version: blueprintVersion(registry, next),
          plan: planned,
          updatedAt: now,
        };
        await store.save(revision, msg.payload);
        return ok({ revision: toRevisionDTO(revision), plan: planned });
      },
    }));

    m.query(TestBlueprintQuery, () => ({
      async handle(msg: InstanceType<typeof TestBlueprintQuery>) {
        const { scope, revisionId, document, examples } = msg.payload;
        const scopeName = scopeNameFor(scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
        let doc: Blueprint;
        if (revisionId) {
          const revision = await store.byId(revisionId, msg.payload);
          if (!revision)
            return err(new BlueprintRevisionNotFound(`revision ${revisionId} not found`));
          doc = revision.blueprint;
        } else if (document) {
          doc = withEnvelope(document);
        } else {
          const draft = await store.draft(scopeName, scope, msg.payload);
          if (!draft)
            return err(new BlueprintNotApplied('nothing to test: no draft and no document'));
          doc = draft.blueprint;
        }
        // sections the document leaves out are whatever is live — so a
        // document of examples alone tests the live configuration, and a
        // partial draft tests live config with its changes on top; examples
        // then run over the RESOLVED document (refs inlined, copies expanded)
        const ctx = await options.context(msg.payload);
        const live = (await readCurrent(registry, queryBus, ctx, scopeName, scope)).document;
        const merged: Blueprint = {
          ...live,
          ...doc,
          scope,
          examples: doc.examples,
          assumptions: doc.assumptions,
        };
        const planned = await plan(msg.payload, scopeName, merged);
        const all = [...doc.examples, ...(examples ?? [])];
        const results = await runExamples(registry, scopeName, planned.document, all, {
          resolveFacts: options.resolveFacts
            ? (subject) => options.resolveFacts!(msg.payload, subject)
            : undefined,
        });
        // evaluator outputs are in-process values (undefined fields, Dates);
        // the wire is JSON
        return ok({
          results: JSON.parse(JSON.stringify(results)) as z.output<typeof exampleResultDTO>[],
          ...summarize(results),
          blocked: planned.blocked,
        });
      },
    }));

    if (options.compile) {
      const compileSeam = options.compile;
      m.command(CompileBlueprintCommand, () => ({
        async handle(msg: InstanceType<typeof CompileBlueprintCommand>) {
          const { scope, markdown } = msg.payload;
          const scopeName = scopeNameFor(scope);
          if (!scopeName)
            return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
          const ctx = await options.context(msg.payload);
          // the prompt: the surfaces' own words, the inventory, and — for an
          // incremental compile — what was compiled before, so a one-line
          // edit changes one section
          const parts = [compilePrompt(registry, scopeName)];
          const inventory = await options.inventory?.(msg.payload, scopeName, scope);
          if (inventory) parts.push('', 'Live configuration you may reference by name:', inventory);
          const previous =
            (await store.draft(scopeName, scope, msg.payload)) ??
            (await store.applied(scopeName, scope, msg.payload));
          if (previous?.markdown) {
            parts.push(
              '',
              'The previous specification and the document it compiled to follow. Change only what the new',
              'specification changes; keep everything else identical.',
              '--- previous specification ---',
              previous.markdown,
              '--- previous document ---',
              JSON.stringify(previous.blueprint),
            );
          }
          parts.push('', `The document’s scope is ${JSON.stringify(scope)}.`);
          // a reply is read as JSON, given back the spec's exact typography,
          // and validated strictly against the scope's schema; the reason it
          // fails is kept for the one repair attempt
          const read = (raw: unknown): { blueprint: Blueprint } | { error: string } => {
            let candidate: unknown = raw;
            if (typeof raw === 'string') {
              const text = raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
              try {
                candidate = JSON.parse(text);
              } catch {
                return { error: 'the reply was not a JSON document' };
              }
            }
            if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
              return { error: 'the reply was not a document (a JSON object)' };
            }
            // models straighten typography however they are asked; restore
            // the spec's exact characters for any string that only differs by it
            const doc = withEnvelope({
              ...(restoreVerbatim(candidate, markdown) as Record<string, unknown>),
              scope,
            });
            const parsed = blueprintSchema(registry, scopeName).safeParse(doc);
            if (!parsed.success) {
              return {
                error: parsed.error.issues
                  .slice(0, 5)
                  .map((i) => `${i.path.join('.') || '(document)'}: ${i.message}`)
                  .join('; '),
              };
            }
            return { blueprint: parsed.data as Blueprint };
          };
          // one model call; if its reply isn't a valid document, one more
          // with the reply and the reason (a misspelled key, a stray field)
          const prompt = parts.join('\n');
          let outcome: { blueprint: Blueprint } | { error: string } = { error: '' };
          let repair: { reply: string; error: string } | undefined;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            let raw: unknown;
            try {
              raw = await compileSeam({ prompt, markdown, payload: msg.payload, repair });
            } catch (error) {
              return err(
                new BlueprintCompileFailed(error instanceof Error ? error.message : String(error)),
              );
            }
            outcome = read(raw);
            if ('blueprint' in outcome) break;
            repair = {
              reply: typeof raw === 'string' ? raw : JSON.stringify(raw),
              error: outcome.error,
            };
          }
          if ('error' in outcome) return err(new BlueprintCompileFailed(outcome.error));
          const blueprint = outcome.blueprint;
          const planned = await toPlanDTO(await plan(msg.payload, scopeName, blueprint));
          const now = new Date();
          const existing = await store.draft(scopeName, scope, msg.payload);
          const revision: SpecRevision = {
            id: existing?.id ?? crypto.randomUUID(),
            scopeName,
            scope,
            revision: existing?.revision ?? (await nextRevision(scopeName, scope, msg.payload)),
            status: 'draft',
            markdown,
            blueprint,
            version: blueprintVersion(registry, blueprint),
            plan: planned,
            createdBy: ctx.actor,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
          await store.save(revision, msg.payload);
          return ok({ revision: toRevisionDTO(revision), plan: planned });
        },
      }));
    }

    m.command(ApplyBlueprintCommand, () => ({
      async handle(msg: InstanceType<typeof ApplyBlueprintCommand>) {
        const { scope, revisionId, document, confirm } = msg.payload;
        const scopeName = scopeNameFor(scope);
        if (!scopeName)
          return err(new BlueprintScopeUnknown(`no scope for ${JSON.stringify(scope)}`));
        let revision: SpecRevision | undefined;
        let doc: Blueprint;
        if (revisionId) {
          revision = await store.byId(revisionId, msg.payload);
          if (!revision)
            return err(new BlueprintRevisionNotFound(`revision ${revisionId} not found`));
          doc = revision.blueprint;
        } else if (document) {
          doc = withEnvelope(document);
        } else {
          revision = await store.draft(scopeName, scope, msg.payload);
          if (!revision)
            return err(new BlueprintNotApplied('nothing to apply: no draft and no document'));
          doc = revision.blueprint;
        }
        const planned = await plan(msg.payload, scopeName, { ...doc, scope });
        const dto = await toPlanDTO(planned);
        if (planned.blocked.length > 0) {
          return err(
            new BlueprintNotApplied(
              `blocked: ${planned.blocked.map((b) => `${b.path} — ${b.reason}`).join('; ')}`,
            ),
          );
        }
        if (!confirm) {
          return err(
            new BlueprintNotApplied(
              `confirm required — ${dto.steps.length} step(s) would run: ${dto.steps.map((s) => s.label).join('; ')}`,
            ),
          );
        }
        const ctx = await options.context(msg.payload);
        const result = await applyPlan(registry, commandBus, ctx, planned, { queryBus });
        if (result.refused) return err(new BlueprintNotApplied(result.refused));

        const now = new Date();
        let applied: SpecRevision | undefined;
        if (!result.failed) {
          const previous = await store.applied(scopeName, scope, msg.payload);
          if (previous && previous.id !== revision?.id)
            await store.save({ ...previous, status: 'superseded', updatedAt: now }, msg.payload);
          applied = {
            id: revision?.id ?? crypto.randomUUID(),
            scopeName,
            scope,
            revision: revision?.revision ?? (await nextRevision(scopeName, scope, msg.payload)),
            status: 'applied',
            markdown: revision?.markdown,
            blueprint: planned.document,
            version: planned.version,
            plan: dto,
            createdBy: revision?.createdBy ?? ctx.actor,
            createdAt: revision?.createdAt ?? now,
            updatedAt: now,
            appliedAt: now,
          };
          await store.save(applied, msg.payload);
          if (options.eventBus) {
            await options.eventBus.publish([
              new BlueprintAppliedEvent({
                scopeName,
                scope,
                revisionId: applied.id,
                version: applied.version,
                steps: result.applied.length,
                ...options.eventData?.(msg.payload),
              }),
            ]);
          }
        }
        const strip = (s: { surface: string; label: string; command: string }) => ({
          surface: s.surface,
          label: s.label,
          command: s.command,
        });
        return ok({
          applied: result.applied.map(strip),
          ...(result.failed
            ? { failed: { ...strip(result.failed), error: result.failed.error } }
            : {}),
          remaining: result.remaining.map(strip),
          ...(applied ? { revision: toRevisionDTO(applied) } : {}),
        });
      },
    }));
  });

  return {
    module,
    messages: {
      RenderBlueprintQuery,
      PlanBlueprintQuery,
      RevisionsQuery,
      DraftBlueprintCommand,
      PatchBlueprintCommand,
      TestBlueprintQuery,
      ApplyBlueprintCommand,
      /** present only when a compile seam was given */
      CompileBlueprintCommand: options.compile ? CompileBlueprintCommand : undefined,
    },
  };
}

// ── verbatim restoration ────────────────────────────────────────────────────
// Char-for-char normalisation (curly quotes → straight), so an index in the
// normalised text is the same index in the original.
const TYPOGRAPHY: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u201F': '"',
};
const straighten = (text: string) => text.replace(/[\u2018-\u201F]/g, (c) => TYPOGRAPHY[c] ?? c);

/** Every string in `value` that is not verbatim in `source` but is once
 *  typography is straightened gets the source's exact characters back. Pure;
 *  strings with no match are left as the compiler wrote them. */
export function restoreVerbatim(value: unknown, source: string): unknown {
  const flat = straighten(source);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (v.length === 0 || source.includes(v)) return v;
      const at = flat.indexOf(straighten(v));
      return at >= 0 ? source.slice(at, at + v.length) : v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'object' && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(value);
}

/** a wire document is a plain record; give it the envelope defaults */
function withEnvelope(document: Record<string, unknown>): Blueprint {
  return {
    examples: [],
    assumptions: [],
    ...document,
    scope: (document.scope ?? {}) as ScopeRef,
  } as Blueprint;
}
