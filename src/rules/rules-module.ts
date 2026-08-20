// ═══ rulesModule: rule management as a PACKAGED DOMAIN ══════════════════════
//
// The second consumer of the factory pattern auditModule established (see
// audit/module.ts for why packaged domains are factories). This one ships
// the rule MANAGEMENT surface — the engine judges and acts; these messages
// let humans, UIs, and agents see, author, and govern the rules themselves:
//
//   rules.list / rules.get           the inventory — agents read the actual
//                                    rule documents and can narrate them
//   rules.create / rules.update      authoring, gated by ruleSchema AND (when
//                                    a catalog is provided) by the enforced
//                                    action vocabulary + trigger list
//   rules.set_status                 disable/enable — also what onFiredOnce
//                                    dispatches for fire-once rules, so the
//                                    tripwire completion is itself audited
//   rules.builder_options            the authoring vocabulary in one call:
//                                    facts (from your registry), actions
//                                    (from the catalog), triggers
//   rules.dry_run                    the pure evaluator over supplied facts —
//                                    "would this match?" with the full trail,
//                                    no store touched
//
// Every one is agent-exposed and every one is ruleAction: false — rules must
// never author rules (the meta-loop is excluded by construction).
//
// V1 seam risk, accepted knowingly: RuleRepository is the minimal writable
// contract. Apps with richer scoping (per-target rule ladders etc.) extend
// their repository and RuleRecord — if the seam pinches, it moves.

import { err, ok } from 'neverthrow';
import { z } from 'zod';
import type { Catalog } from '../catalog.js';
import { DomainError } from '../domain/error.js';
import { defineModule, type KernelModule } from '../module.js';
import type { MessageKit } from '../messages.js';
import { evaluate } from './conditions.js';
import { ruleActions } from './engine.js';
import { factDescriptors, type FactRegistry } from './facts.js';
import { ruleDefinition } from './rule.js';

export class RuleNotFound extends DomainError {
  readonly code = 'rules.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That rule could not be found.';
}

export class RuleValidationFailed extends DomainError {
  readonly code = 'rules.invalid_rule';
  readonly kind = 'validation' as const;
  readonly userMessage = 'That rule is not valid.';
  override get agentGuidance(): string {
    return 'The rule references something outside the allowed vocabulary. Call the builder-options query for the legal facts, actions, and triggers, then correct the rule.';
  }
}

export const ruleRecordDTO = z.object({
  id: z.string(),
  name: z.string(),
  trigger: z.string().describe('The domain event type this rule reacts to'),
  status: z.enum(['active', 'disabled']).describe('Only active rules are evaluated'),
  once: z.boolean().describe('Fire-once rules disable themselves after a matched firing'),
  definition: ruleDefinition.describe('The conditions and actions, as authored'),
});

export type RuleRecord = z.output<typeof ruleRecordDTO>;

/** YOUR persistence (or memoryRuleRepository in tests/demos). Same tenancy
 *  contract as the audit reader: every method receives the dispatched
 *  message's full payload — wire input plus the bus-injected identity —
 *  and your implementation interprets the scoping keys. */
export interface RuleRepository {
  list(payload: Record<string, unknown>): Promise<RuleRecord[]>;
  byId(id: string, payload: Record<string, unknown>): Promise<RuleRecord | undefined>;
  create(rule: RuleRecord, payload: Record<string, unknown>): Promise<void>;
  update(rule: RuleRecord, payload: Record<string, unknown>): Promise<void>;
}

/** A trigger reference: an event CLASS (preferred — a typo is a compile
 *  error and renames propagate) or a raw event-type string. Anything with a
 *  static eventType qualifies, so every defineEvent class just works. */
export type TriggerRef = string | { readonly eventType: string };

export interface RulesModuleOptions {
  /** the APP's message kit — the factory mints its messages through it */
  kit: Pick<MessageKit<Record<string, unknown>>, 'command' | 'query'>;
  repository: RuleRepository;
  /** enables authoring-time enforcement of the action vocabulary (create/
   *  update reject commands outside ruleActions(catalog)) and feeds
   *  builder_options. Omit only if you have no catalog yet. */
  catalog?: Catalog;
  /** your fact registry — feeds builder_options and agent authoring */
  facts?: FactRegistry;
  /** the event types rules may trigger on — pass the event CLASSES
   *  (`triggers: [InvoiceOverdueEvent]`) so the list is refactor-safe; raw
   *  strings also work. When provided, create/update ENFORCE membership;
   *  always fed to builder_options. */
  triggers?: TriggerRef[];
  /** entitlement key (default 'automations') */
  module?: string;
  permissions?: { read?: string; write?: string };
  names?: Partial<
    Record<'list' | 'get' | 'create' | 'update' | 'setStatus' | 'builderOptions' | 'dryRun', string>
  >;
}

const ruleAuthoringFields = {
  name: z.string().min(3).max(120),
  trigger: z.string().min(1).describe("A domain event type, e.g. 'invoices.overdue'"),
  definition: ruleDefinition,
  once: z.boolean().default(false).describe('Disable automatically after the first matched firing'),
};

/** dry_run's wire output — the verdict plus the per-check working. Wire
 *  values are JSON by definition, hence z.json() (the pure evaluator's trail
 *  stays unknown-typed: in-process fact bags can hold Dates; the wire cannot). */
export const dryRunOutput = z.object({
  matched: z.boolean(),
  checks: z.array(
    z.object({
      fact: z.string(),
      op: z.string(),
      expected: z.json(),
      actual: z.json(),
      passed: z.boolean(),
    }),
  ),
});
export type DryRunOutput = z.output<typeof dryRunOutput>;

export function rulesModule(options: RulesModuleOptions) {
  const { kit, repository, catalog } = options;
  const moduleKey = options.module ?? 'automations';
  const triggers = options.triggers?.map((ref) => (typeof ref === 'string' ? ref : ref.eventType));
  const readPermission = options.permissions?.read ?? 'rules:read';
  const writePermission = options.permissions?.write ?? 'rules:write';
  const names = options.names ?? {};

  /** authoring-time vocabulary enforcement — the same predicate the engine
   *  applies at dispatch, moved earlier so an agent gets a correctable
   *  validation error instead of a rule that can never act */
  function validate(rule: {
    trigger: string;
    definition: z.output<typeof ruleDefinition>;
  }): RuleValidationFailed | null {
    if (triggers && !triggers.includes(rule.trigger)) {
      return new RuleValidationFailed(`unknown trigger '${rule.trigger}'`);
    }
    if (catalog) {
      const legal = new Set(ruleActions(catalog).map((entry) => entry.name));
      const illegal = rule.definition.actions.filter((action) => !legal.has(action.command));
      if (illegal.length > 0) {
        return new RuleValidationFailed(
          `actions outside the vocabulary: ${illegal.map((action) => action.command).join(', ')}`,
        );
      }
    }
    return null;
  }

  class ListRulesQuery extends kit.query({
    name: names.list ?? 'rules.list',
    module: moduleKey,
    permission: readPermission,
    description:
      'List automation rules — each is a readable document: trigger, conditions, actions, status.',
    input: z.object({
      status: z.enum(['active', 'disabled']).optional().describe('Filter by status'),
      trigger: z.string().optional().describe('Filter to one trigger event type'),
    }),
    output: z.object({ rules: z.array(ruleRecordDTO) }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class GetRuleQuery extends kit.query({
    name: names.get ?? 'rules.get',
    module: moduleKey,
    permission: readPermission,
    description: 'Fetch one automation rule by id.',
    input: z.object({ ruleId: z.string() }),
    output: ruleRecordDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class CreateRuleCommand extends kit.command({
    name: names.create ?? 'rules.create',
    module: moduleKey,
    permission: writePermission,
    description:
      'Create an automation rule. Author ONLY from the builder-options vocabulary (facts, actions, ' +
      'triggers); dry-run a draft first when the user wants confidence it matches the right events.',
    input: z.object(ruleAuthoringFields),
    output: ruleRecordDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class UpdateRuleCommand extends kit.command({
    name: names.update ?? 'rules.update',
    module: moduleKey,
    permission: writePermission,
    description: 'Update an automation rule (name, trigger, conditions, actions, or fire-once).',
    input: z.object({ ruleId: z.string(), ...ruleAuthoringFields }),
    output: ruleRecordDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class SetRuleStatusCommand extends kit.command({
    name: names.setStatus ?? 'rules.set_status',
    module: moduleKey,
    permission: writePermission,
    description: 'Enable or disable an automation rule.',
    input: z.object({ ruleId: z.string(), status: z.enum(['active', 'disabled']) }),
    output: ruleRecordDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class BuilderOptionsQuery extends kit.query({
    name: names.builderOptions ?? 'rules.builder_options',
    module: moduleKey,
    permission: readPermission,
    description:
      'The rule-authoring vocabulary: every fact rules may read (with types), every command they may ' +
      'dispatch, every event type they may trigger on. Always consult this before creating a rule.',
    input: z.object({}),
    output: z.object({
      facts: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
          type: z.string(),
          description: z.string(),
        }),
      ),
      actions: z.array(z.object({ name: z.string(), description: z.string() })),
      triggers: z.array(z.string()),
    }),
    agent: { expose: true, ruleAction: false },
  }) {}

  class DryRunRuleQuery extends kit.query({
    name: names.dryRun ?? 'rules.dry_run',
    module: moduleKey,
    permission: readPermission,
    description:
      'Evaluate a draft rule definition against a bag of facts WITHOUT saving or acting — returns the ' +
      'verdict and the per-check working. Use to show a user what a proposed rule would do.',
    input: z.object({
      definition: ruleDefinition,
      // wire values are JSON by definition — z.json() keeps the DTO provably
      // serializable (the PURE evaluator's Facts stay unknown-typed: an
      // in-process fact bag can hold Dates; the wire cannot)
      facts: z.record(z.string(), z.json()).describe('Fact values to judge against'),
    }),
    output: dryRunOutput,
    agent: { expose: true, ruleAction: false },
  }) {}

  const module: KernelModule = defineModule(moduleKey, (m) => {
    // module + permissions declared by the package; role grants stay yours
    m.entitlements((registry) =>
      registry.declareModule(moduleKey).declarePermissions(readPermission, writePermission),
    );
    m.query(ListRulesQuery, () => ({
      async handle(msg: InstanceType<typeof ListRulesQuery>) {
        const { status, trigger } = msg.payload;
        const rules = (await repository.list(msg.payload))
          .filter((rule) => (status ? rule.status === status : true))
          .filter((rule) => (trigger ? rule.trigger === trigger : true));
        return ok({ rules });
      },
    }));

    m.query(GetRuleQuery, () => ({
      async handle(msg: InstanceType<typeof GetRuleQuery>) {
        const rule = await repository.byId(msg.payload.ruleId, msg.payload);
        return rule ? ok(rule) : err(new RuleNotFound(`rule ${msg.payload.ruleId} not found`));
      },
    }));

    m.command(CreateRuleCommand, () => ({
      async handle(msg: InstanceType<typeof CreateRuleCommand>) {
        const { name, trigger, definition, once } = msg.payload;
        const invalid = validate({ trigger, definition });
        if (invalid) return err(invalid);
        const rule: RuleRecord = {
          id: crypto.randomUUID(),
          name,
          trigger,
          status: 'active',
          once,
          definition,
        };
        await repository.create(rule, msg.payload);
        return ok(rule);
      },
    }));

    m.command(UpdateRuleCommand, () => ({
      async handle(msg: InstanceType<typeof UpdateRuleCommand>) {
        const { ruleId, name, trigger, definition, once } = msg.payload;
        const existing = await repository.byId(ruleId, msg.payload);
        if (!existing) return err(new RuleNotFound(`rule ${ruleId} not found`));
        const invalid = validate({ trigger, definition });
        if (invalid) return err(invalid);
        const rule: RuleRecord = { ...existing, name, trigger, definition, once };
        await repository.update(rule, msg.payload);
        return ok(rule);
      },
    }));

    m.command(SetRuleStatusCommand, () => ({
      async handle(msg: InstanceType<typeof SetRuleStatusCommand>) {
        const existing = await repository.byId(msg.payload.ruleId, msg.payload);
        if (!existing) return err(new RuleNotFound(`rule ${msg.payload.ruleId} not found`));
        const rule: RuleRecord = { ...existing, status: msg.payload.status };
        await repository.update(rule, msg.payload);
        return ok(rule);
      },
    }));

    m.query(BuilderOptionsQuery, () => ({
      async handle() {
        return ok({
          facts: options.facts ? factDescriptors(options.facts) : [],
          actions: catalog
            ? ruleActions(catalog).map((entry) => ({
                name: entry.name,
                description: entry.description,
              }))
            : [],
          triggers: triggers ?? [],
        });
      },
    }));

    m.query(DryRunRuleQuery, () => ({
      async handle(msg: InstanceType<typeof DryRunRuleQuery>) {
        const { matched, checks } = evaluate(msg.payload.definition.conditions, msg.payload.facts);
        // the pure trail types expected/actual `unknown` (in-process fact
        // bags may hold Dates); HERE both came in as wire JSON, so the
        // narrowing is true by construction
        return ok({ matched, checks: checks as DryRunOutput['checks'] });
      },
    }));
  });

  return {
    module,
    messages: {
      ListRulesQuery,
      GetRuleQuery,
      CreateRuleCommand,
      UpdateRuleCommand,
      SetRuleStatusCommand,
      BuilderOptionsQuery,
      DryRunRuleQuery,
    },
  };
}

/** In-memory repository for tests/demos — and a working RuleStore for the
 *  engine (`rulesFor` serves active rules matching the trigger), so one
 *  object closes the loop: the engine fires what these messages manage. */
export function memoryRuleRepository() {
  const rules = new Map<string, RuleRecord>();
  return {
    rules,
    async list() {
      return [...rules.values()];
    },
    async byId(id: string) {
      return rules.get(id);
    },
    async create(rule: RuleRecord) {
      rules.set(rule.id, rule);
    },
    async update(rule: RuleRecord) {
      rules.set(rule.id, rule);
    },
    /** the engine's RuleStore seam, closing the manage→fire loop */
    async rulesFor(event: { eventType: string }) {
      return [...rules.values()].filter(
        (rule) => rule.status === 'active' && rule.trigger === event.eventType,
      );
    },
  };
}
