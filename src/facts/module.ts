// ═══ factsModule: fact definitions as a PACKAGED DOMAIN ═════════════════════
//
// The third packaged domain (audit, rules, this). It ships the MANAGEMENT
// surface for facts-as-data — the messages that let a tenant admin, a UI,
// or an agent see the vocabulary and extend it without a release:
//
//   facts.list / facts.get     the merged registry: code facts, config-derived
//                              and stored definitions, each with its source
//                              and version
//   facts.paths                what a path may name from a subject — the
//                              "add a field from…" list, typed
//   facts.define               create or replace a stored definition; a path
//                              is checked against the property catalog, a
//                              formula parsed and typed against the other
//                              facts, and the declared type against what the
//                              recipe yields — so an invalid fact cannot exist
//   facts.preview              check a DRAFT: what it yields, what it reads,
//                              and (given a subject id) its value right now
//   facts.retire / restore     take a stored definition out of the authoring
//                              vocabulary WITHOUT breaking what reads it —
//                              retired facts still resolve
//   facts.usage                what references a fact — the "used by" view
//   facts.remove               delete a stored definition — REFUSED while
//                              anything references it (the app answers what
//                              does, from its rule/report/gate indexes)
//   facts.explain              resolve one subject's facts to OUTCOMES —
//                              "what does the system believe about this
//                              record, and why is X absent?"
//
// Every message is agent-exposed and ruleAction: false — rules must never
// redefine the vocabulary they are judged by.
//
// What the app supplies: its kit, a repository for stored definitions, its
// code fact sets, and a FactGraph PER PAYLOAD (the property catalog is often
// tenant-shaped — a form's fields are properties of that tenant's intake).

import { err, ok } from 'neverthrow';
import { z } from 'zod';
import type { CallerContext } from '../context.js';
import { DomainError } from '../domain/error.js';
import { defineModule, type KernelModule } from '../module.js';
import type { MessageKit } from '../messages.js';
import {
  factCatalog,
  inferDefinitionType,
  typeScopeFor,
  validateDefinition,
  type CodeFactSet,
  type FactCatalog,
} from './catalog.js';
import {
  factDefinition,
  factRecipe,
  factType,
  factVersion,
  formulaRecipe,
  pathRecipe,
  type FactDefinition,
} from './definition.js';
import { expressionRefs, parseExpression } from './expression.js';
import type { WriteStep } from '../blueprints/surface.js';
import { reachablePaths } from './path.js';
import { resolveFacts, type FactGraph } from './resolve.js';

export class FactNotFound extends DomainError {
  readonly code = 'facts.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That fact could not be found.';
}

export class FactValidationFailed extends DomainError {
  readonly code = 'facts.invalid_definition';
  readonly kind = 'validation' as const;
  readonly userMessage = 'That fact definition is not valid.';
  override get agentGuidance(): string {
    return 'The definition names something outside the property catalog or declares the wrong type. Call the paths query for what a path may name from this subject, then correct the definition.';
  }
}

export class FactInUse extends DomainError {
  readonly code = 'facts.in_use';
  readonly kind = 'conflict' as const;
  readonly userMessage: string;
  constructor(
    key: string,
    public readonly dependents: string[],
  ) {
    super(`fact '${key}' is referenced by ${dependents.length} dependent(s)`);
    this.userMessage = `That fact is still used by: ${dependents.join(', ')}. Remove those references first.`;
  }
}

export const factDefinitionDTO = factDefinition.extend({
  version: z.string().describe('Content hash of the definition’s meaning'),
  source: z
    .enum(['code', 'config', 'stored'])
    .describe('Registered in code, derived from configuration, or defined as data'),
});
export type FactDefinitionRecord = z.output<typeof factDefinitionDTO>;

/** YOUR persistence for stored definitions (or memoryFactRepository). Same
 *  tenancy contract as the other packaged domains: every method receives
 *  the dispatched message's full payload — wire input plus the bus-injected
 *  identity — and your implementation interprets the scoping keys. */
export interface FactDefinitionRepository {
  list(payload: Record<string, unknown>): Promise<FactDefinition[]>;
  byKey(key: string, payload: Record<string, unknown>): Promise<FactDefinition | undefined>;
  save(definition: FactDefinition, payload: Record<string, unknown>): Promise<void>;
  remove(key: string, payload: Record<string, unknown>): Promise<void>;
}

export interface FactsModuleOptions {
  kit: Pick<MessageKit<Record<string, unknown>>, 'command' | 'query'>;
  repository: FactDefinitionRepository;
  /** the product's facts — one set per subject */
  code?: CodeFactSet[];
  /** definitions the app derives from THIS payload's tenant configuration
   *  (a form's fields as intake facts, GIS layers as location facts): in the
   *  catalog as source 'config', listed and resolved like any other, but
   *  neither authored nor removed here — change the configuration instead */
  config?: (payload: Record<string, unknown>) => Promise<FactDefinition[]> | FactDefinition[];
  /** the app's graph for THIS payload's tenant: property catalog + loaders */
  graph: (payload: Record<string, unknown>) => Promise<FactGraph> | FactGraph;
  /** the caller context facts.explain resolves WITH — handlers receive the
   *  payload (input + identity), not the ctx; the app rebuilds one from its
   *  identity keys the way its other handlers do, so the graph's loads run
   *  through the query bus as that caller */
  context: (payload: Record<string, unknown>) => Promise<CallerContext> | CallerContext;
  /** what references a fact key — rule ids, report names, gate names. When
   *  given, remove() is refused while the list is non-empty. */
  dependents?: (key: string, payload: Record<string, unknown>) => Promise<string[]>;
  /** entitlement key (default 'facts') */
  module?: string;
  permissions?: { read?: string; write?: string };
  names?: Partial<
    Record<
      | 'list'
      | 'get'
      | 'paths'
      | 'define'
      | 'preview'
      | 'remove'
      | 'retire'
      | 'restore'
      | 'usage'
      | 'explain',
      string
    >
  >;
}

const outcomeDTO = z.discriminatedUnion('status', [
  z.object({ status: z.literal('resolved'), value: z.json() }),
  z.object({ status: z.literal('absent') }),
  z.object({ status: z.literal('abstained'), reason: z.string() }),
  z.object({ status: z.literal('error'), error: z.string() }),
]);

export const factsExplainOutput = z.object({
  subject: z.string(),
  id: z.string(),
  outcomes: z.record(z.string(), outcomeDTO),
  versions: z.record(z.string(), z.string()),
  /** the flat bag the evaluator would see — resolved values only */
  facts: z.record(z.string(), z.json()),
});

export function factsModule(options: FactsModuleOptions) {
  const { kit, repository } = options;
  const moduleKey = options.module ?? 'facts';
  const readPermission = options.permissions?.read ?? 'facts:read';
  const writePermission = options.permissions?.write ?? 'facts:write';
  const names = options.names ?? {};

  /** the merged catalog for one payload's tenant — code facts + the stored
   *  definitions the repository returns, checked against the graph */
  async function catalogFor(
    payload: Record<string, unknown>,
    graph?: FactGraph,
  ): Promise<{ catalog: FactCatalog; graph: FactGraph }> {
    const g = graph ?? (await options.graph(payload));
    const [config, definitions] = await Promise.all([
      options.config?.(payload) ?? [],
      repository.list(payload),
    ]);
    return {
      catalog: factCatalog({ code: options.code, config, definitions, properties: g.properties }),
      graph: g,
    };
  }

  const toRecord = (catalog: FactCatalog): FactDefinitionRecord[] =>
    catalog.facts.map((f) => ({ ...f.definition, version: f.version, source: f.source }));

  class ListFactsQuery extends kit.query({
    name: names.list ?? 'facts.list',
    module: moduleKey,
    permission: readPermission,
    description:
      'List every fact rules, reports, and forms may read — code facts and stored definitions, with ' +
      'type, subject, and version. Consult before defining a fact or authoring a rule.',
    input: z.object({
      subject: z.string().optional().describe("Only facts about this subject, e.g. 'record'"),
    }),
    output: z.object({
      facts: z.array(factDefinitionDTO),
      problems: z
        .array(z.object({ key: z.string(), reason: z.string() }))
        .describe('Stored definitions that no longer validate, excluded from the registry'),
    }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class GetFactQuery extends kit.query({
    name: names.get ?? 'facts.get',
    module: moduleKey,
    permission: readPermission,
    description: 'Fetch one fact definition by key.',
    input: z.object({ key: z.string() }),
    output: factDefinitionDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class FactPathsQuery extends kit.query({
    name: names.paths ?? 'facts.paths',
    module: moduleKey,
    permission: readPermission,
    description:
      'Every value a path fact may name from a subject, with the type it yields — the menu for ' +
      'facts.define. Steps are walked from the subject in order.',
    input: z.object({
      subject: z.string().describe("The subject to start from, e.g. 'record'"),
      depth: z.int().min(1).max(6).default(3),
    }),
    output: z.object({
      paths: z.array(
        z.object({
          steps: z.array(z.string()),
          type: factType,
          label: z.string(),
          enumValues: z.array(z.string()).optional(),
        }),
      ),
    }),
    agent: { expose: true, ruleAction: false },
  }) {}

  /** what a builder or an agent may author: paths and formulas (code
   *  recipes are registered in code) */
  const authorableRecipe = z.discriminatedUnion('kind', [pathRecipe, formulaRecipe]);

  class DefineFactCommand extends kit.command({
    name: names.define ?? 'facts.define',
    module: moduleKey,
    permission: writePermission,
    description:
      'Create or replace a stored fact definition. A PATH reads one value reachable from the subject ' +
      '(facts.paths lists them); a FORMULA is an expression over the subject’s other facts — arithmetic, ' +
      'comparison, and/or/not, days_since()/days_between(), coalesce(), case when … then … else … end, ' +
      "and count/sum/avg/min/max over the subject’s collections, e.g. count(inspections where status == 'Failed'). " +
      'Use facts.preview to check a draft first. The declared type must match what the recipe yields. ' +
      'Keys of code and configuration facts cannot be redefined.',
    input: factDefinition.omit({ recipe: true }).extend({ recipe: authorableRecipe }),
    output: factDefinitionDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class PreviewFactQuery extends kit.query({
    name: names.preview ?? 'facts.preview',
    module: moduleKey,
    permission: readPermission,
    description:
      'Check a draft recipe without saving: the type it yields, the facts it reads, and — given a ' +
      'subject id — the value it produces right now. Call before facts.define.',
    input: z.object({
      subject: z.string(),
      recipe: authorableRecipe,
      /** resolve the draft against this subject to show a value */
      id: z.string().optional(),
      scope: z.record(z.string(), z.string()).optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      /** why the draft is invalid — absent when ok */
      error: z.string().optional(),
      type: factType.optional(),
      reads: z.array(z.string()),
      outcome: outcomeDTO.optional(),
    }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class RemoveFactCommand extends kit.command({
    name: names.remove ?? 'facts.remove',
    module: moduleKey,
    permission: writePermission,
    description:
      'Delete a stored fact definition. Refused while any rule, report, or gate still references it.',
    input: z.object({ key: z.string() }),
    output: z.object({ key: z.string(), removed: z.boolean() }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class RetireFactCommand extends kit.command({
    name: names.retire ?? 'facts.retire',
    module: moduleKey,
    permission: writePermission,
    description:
      'Retire a stored fact: it stays in the catalog and keeps resolving for the rules and reports that ' +
      'read it, but is no longer offered when authoring. Use instead of remove when anything references it.',
    input: z.object({ key: z.string() }),
    output: factDefinitionDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class RestoreFactCommand extends kit.command({
    name: names.restore ?? 'facts.restore',
    module: moduleKey,
    permission: writePermission,
    description: 'Restore a retired stored fact to the authoring vocabulary.',
    input: z.object({ key: z.string() }),
    output: factDefinitionDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class FactUsageQuery extends kit.query({
    name: names.usage ?? 'facts.usage',
    module: moduleKey,
    permission: readPermission,
    description:
      'What references a fact — rules, reports, gates, and so on, by name. Consult before editing or ' +
      'removing one.',
    input: z.object({ key: z.string() }),
    output: z.object({ key: z.string(), dependents: z.array(z.string()) }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class ExplainFactsQuery extends kit.query({
    name: names.explain ?? 'facts.explain',
    module: moduleKey,
    permission: readPermission,
    description:
      'Resolve one subject’s facts to outcomes — resolved, absent, abstained, or error, with the ' +
      'definition version each came from. Use to answer "what does the system believe about this ' +
      'record" or "why did a rule not fire".',
    input: z.object({
      subject: z.string(),
      id: z.string(),
      keys: z.array(z.string()).optional().describe('Narrow to these facts'),
      scope: z
        .record(z.string(), z.string())
        .optional()
        .describe('Resolution scope definitions are matched against, e.g. { recordTypeId }'),
    }),
    output: factsExplainOutput,
    agent: { expose: true, ruleAction: false },
  }) {}

  const module: KernelModule = defineModule(moduleKey, (m) => {
    m.entitlements((registry) =>
      registry.declareModule(moduleKey).declarePermissions(readPermission, writePermission),
    );

    // the vocabulary as a config surface: STORED definitions are the
    // document (code and config-derived facts are referenced, never owned);
    // define/retire/restore/remove are its writes. What a blueprint's
    // `facts` section is (docs/blueprints.md).
    m.configSurface({
      key: 'facts',
      scope: 'org',
      title: 'Facts',
      read: ListFactsQuery,
      write: DefineFactCommand,
      alsoWrites: [RemoveFactCommand, RetireFactCommand, RestoreFactCommand],
      schema: z.array(factDefinition),
      select: (out) =>
        (out as { facts: (FactDefinition & { source: string })[] }).facts
          .filter((f) => f.source === 'stored')
          .map(({ source: _source, ...rest }) => {
            const { version: _version, ...definition } = rest as FactDefinition & {
              version?: string;
            };
            return definition;
          }),
      keyOf: (item) => (item as FactDefinition).key,
      onRemoved: 'retire',
      hint:
        'Stored facts the organization defined: a key, a type, a label, and a recipe — a path over the ' +
        'subject graph, or a formula over other facts. Code facts and configuration-derived facts ' +
        '(intake fields, GIS layers) already exist and are referenced by key, never redefined.',
      describe: (definitions) =>
        definitions
          .map(
            (d) =>
              `- **${d.label}** (\`${d.key}\`, ${d.type}${d.status === 'retired' ? ', retired' : ''}): ` +
              (d.recipe.kind === 'formula'
                ? `formula \`${d.recipe.expression}\``
                : d.recipe.kind === 'path'
                  ? `path ${d.recipe.steps.map((s) => s.property).join(' › ')}`
                  : 'code') +
              (d.description ? ` — ${d.description}` : ''),
          )
          .join('\n'),
      // a definition "evaluates" by resolving — examples assert through
      // facts.preview instead, so the example runner skips this surface
      testable: false,
      // one dispatch per changed definition; removals by the retire policy
      toWrite: ({ changes }): WriteStep[] =>
        changes.flatMap((c): WriteStep[] => {
          if (c.kind === 'create' || c.kind === 'update') {
            return [{ command: DefineFactCommand, input: c.after, label: `define fact ${c.key}` }];
          }
          if (c.kind === 'remove' && c.onRemoved === 'retire') {
            return [
              { command: RetireFactCommand, input: { key: c.key }, label: `retire fact ${c.key}` },
            ];
          }
          if (c.kind === 'remove' && c.onRemoved === 'delete') {
            return [
              { command: RemoveFactCommand, input: { key: c.key }, label: `remove fact ${c.key}` },
            ];
          }
          return [];
        }),
    });

    m.query(ListFactsQuery, () => ({
      async handle(msg: InstanceType<typeof ListFactsQuery>) {
        const { catalog } = await catalogFor(msg.payload);
        const { subject } = msg.payload;
        return ok({
          facts: toRecord(catalog).filter((f) => (subject ? f.subject === subject : true)),
          problems: catalog.problems,
        });
      },
    }));

    m.query(GetFactQuery, () => ({
      async handle(msg: InstanceType<typeof GetFactQuery>) {
        const { catalog } = await catalogFor(msg.payload);
        const fact = catalog.get(msg.payload.key);
        return fact
          ? ok({ ...fact.definition, version: fact.version, source: fact.source })
          : err(new FactNotFound(`fact '${msg.payload.key}' not found`));
      },
    }));

    m.query(FactPathsQuery, () => ({
      async handle(msg: InstanceType<typeof FactPathsQuery>) {
        const graph = await options.graph(msg.payload);
        const { subject, depth } = msg.payload;
        return ok({
          paths: reachablePaths(subject, graph.properties, depth).map((p) => ({
            steps: p.steps,
            type: p.type,
            label: p.label,
            ...(p.enumValues ? { enumValues: p.enumValues } : {}),
          })),
        });
      },
    }));

    m.command(DefineFactCommand, () => ({
      async handle(msg: InstanceType<typeof DefineFactCommand>) {
        const graph = await options.graph(msg.payload);
        const parsed = factDefinition.safeParse({
          ...msg.payload,
          recipe: factRecipe.parse(msg.payload.recipe),
        });
        if (!parsed.success) {
          return err(new FactValidationFailed(parsed.error.issues[0]?.message ?? 'invalid'));
        }
        const definition = parsed.data;
        // a code fact's key is the product's and a config-derived one is the
        // configuration's — a stored definition can shadow neither
        if (options.code?.some((set) => definition.key in set.resolvers)) {
          return err(new FactValidationFailed(`'${definition.key}' is a code fact`));
        }
        const config = await (options.config?.(msg.payload) ?? []);
        if (config.some((c) => c.key === definition.key)) {
          return err(new FactValidationFailed(`'${definition.key}' is defined by configuration`));
        }
        const { catalog } = await catalogFor(msg.payload, graph);
        const scope = typeScopeFor(
          definition.subject,
          (key) => {
            const f = catalog.get(key);
            // a formula may read any settled fact of its subject but itself
            return f && f.definition.subject === definition.subject && key !== definition.key
              ? f.definition.type
              : undefined;
          },
          graph.properties,
        );
        const invalid = validateDefinition(definition, graph.properties, scope);
        if (invalid) return err(new FactValidationFailed(invalid));
        await repository.save(definition, msg.payload);
        return ok({ ...definition, version: factVersion(definition), source: 'stored' as const });
      },
    }));

    /** everything that reads a fact: the formulas in the catalog itself, then
     *  whatever the app indexes (rules, reports, gates…) */
    async function dependentsOf(key: string, payload: Record<string, unknown>): Promise<string[]> {
      const { catalog } = await catalogFor(payload);
      const formulas = catalog.facts
        .filter((f) => f.reads.includes(key))
        .map((f) => `fact: ${f.definition.key}`);
      const app = (await options.dependents?.(key, payload)) ?? [];
      return [...formulas, ...app];
    }

    m.command(RemoveFactCommand, () => ({
      async handle(msg: InstanceType<typeof RemoveFactCommand>) {
        const { key } = msg.payload;
        const existing = await repository.byKey(key, msg.payload);
        if (!existing) return err(new FactNotFound(`fact '${key}' not found`));
        const dependents = await dependentsOf(key, msg.payload);
        if (dependents.length > 0) return err(new FactInUse(key, dependents));
        await repository.remove(key, msg.payload);
        return ok({ key, removed: true });
      },
    }));

    const setStatus = async (
      msg: { payload: Record<string, unknown> & { key: string } },
      status: FactDefinition['status'],
    ) => {
      const existing = await repository.byKey(msg.payload.key, msg.payload);
      if (!existing) return err(new FactNotFound(`fact '${msg.payload.key}' not found`));
      const definition = { ...existing, status };
      await repository.save(definition, msg.payload);
      return ok({ ...definition, version: factVersion(definition), source: 'stored' as const });
    };
    m.command(RetireFactCommand, () => ({
      handle: (msg: InstanceType<typeof RetireFactCommand>) => setStatus(msg, 'retired'),
    }));
    m.command(RestoreFactCommand, () => ({
      handle: (msg: InstanceType<typeof RestoreFactCommand>) => setStatus(msg, 'active'),
    }));

    m.query(FactUsageQuery, () => ({
      async handle(msg: InstanceType<typeof FactUsageQuery>) {
        const { key } = msg.payload;
        return ok({ key, dependents: await dependentsOf(key, msg.payload) });
      },
    }));

    m.query(PreviewFactQuery, () => ({
      async handle(msg: InstanceType<typeof PreviewFactQuery>) {
        const { subject, recipe, id, scope: resolutionScope } = msg.payload;
        const { catalog, graph } = await catalogFor(msg.payload);
        const typeScope = typeScopeFor(
          subject,
          (key) => {
            const f = catalog.get(key);
            return f && f.definition.subject === subject ? f.definition.type : undefined;
          },
          graph.properties,
        );
        let type: FactDefinition['type'] | undefined;
        try {
          type = inferDefinitionType({ subject, recipe }, graph.properties, typeScope);
        } catch (error) {
          return ok({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            reads: [],
          });
        }
        const reads =
          recipe.kind === 'formula' ? expressionRefs(parseExpression(recipe.expression)).facts : [];
        if (!id || !type) return ok({ ok: true, type, reads });
        // resolve the draft as a one-off definition layered on the catalog
        const draft = factDefinition.parse({
          key: `preview.draft`,
          subject,
          type,
          label: 'preview',
          recipe,
          scope: {},
        });
        const withDraft = factCatalog({
          code: options.code,
          config: [...(await (options.config?.(msg.payload) ?? []))],
          definitions: [...(await repository.list(msg.payload)), draft],
          properties: graph.properties,
        });
        const ctx = await options.context(msg.payload);
        const [resolution] = await resolveFacts(
          { graph, catalog: withDraft },
          ctx,
          [{ subject, id }],
          {
            keys: ['preview.draft'],
            scope: resolutionScope,
          },
        );
        const outcome = resolution?.outcomes['preview.draft'];
        return ok({
          ok: true,
          type,
          reads,
          ...(outcome
            ? {
                outcome:
                  outcome.status === 'resolved'
                    ? {
                        ...outcome,
                        value: wireValue(outcome.value) as z.output<ReturnType<typeof z.json>>,
                      }
                    : outcome,
              }
            : {}),
        });
      },
    }));

    m.query(ExplainFactsQuery, () => ({
      async handle(msg: InstanceType<typeof ExplainFactsQuery>) {
        const { catalog, graph } = await catalogFor(msg.payload);
        const ctx = await options.context(msg.payload);
        const { subject, id, keys, scope } = msg.payload;
        const [resolution] = await resolveFacts({ graph, catalog }, ctx, [{ subject, id }], {
          keys,
          scope,
        });
        if (!resolution) return err(new FactNotFound(`${subject} ${id} not found`));
        type Json = z.output<ReturnType<typeof z.json>>;
        const facts: Record<string, Json> = {};
        for (const [key, outcome] of Object.entries(resolution.outcomes)) {
          if (outcome.status === 'resolved') facts[key] = wireValue(outcome.value) as Json;
        }
        return ok({
          subject,
          id,
          outcomes: Object.fromEntries(
            Object.entries(resolution.outcomes).map(([key, outcome]) => [
              key,
              outcome.status === 'resolved'
                ? { ...outcome, value: wireValue(outcome.value) }
                : outcome,
            ]),
          ) as z.output<typeof factsExplainOutput>['outcomes'],
          versions: resolution.versions,
          facts,
        });
      },
    }));
  });

  return {
    module,
    /** the catalog + graph for a payload — what an app's FactResolver, report
     *  engine, or gate evaluator asks for before calling resolveFacts */
    catalogFor,
    messages: {
      ListFactsQuery,
      GetFactQuery,
      FactPathsQuery,
      DefineFactCommand,
      PreviewFactQuery,
      RemoveFactCommand,
      RetireFactCommand,
      RestoreFactCommand,
      FactUsageQuery,
      ExplainFactsQuery,
    },
  };
}

/** in-process values may hold Dates; the wire cannot */
function wireValue(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

/** In-memory repository for tests and demos — keyed by fact key. */
export function memoryFactRepository() {
  const definitions = new Map<string, FactDefinition>();
  return {
    definitions,
    async list() {
      return [...definitions.values()];
    },
    async byKey(key: string) {
      return definitions.get(key);
    },
    async save(definition: FactDefinition) {
      definitions.set(definition.key, definition);
    },
    async remove(key: string) {
      definitions.delete(key);
    },
  };
}
