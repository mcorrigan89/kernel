// ═══ @mcorrigan89/kernel/rules ══════════════════════════════════════════════
//
// Declarative automations: the fourth derived surface (web API, agent, MCP,
// and THIS) running off the same catalog. Two layers with different reach:
//
//   · conditions.ts / rule.ts — the PURE layer: zod-only, browser-safe. The
//     same evaluator that fires automations server-side drives live
//     rule-preview in a builder UI.
//   · engine.ts — the kernel-coupled harness: cataloged-commands-only
//     actions, full-onion dispatches as actor {type:'rule'}, hop caps,
//     causation. This is what a generic rules library cannot give you.
//
// The app contributes the vocabulary: a RuleStore (persistence + scoping), a
// FactResolver (what events can be judged by), and authority() (what rules
// act with). The kernel contributes the discipline.

export {
  condition,
  conditionOp,
  conditions,
  evaluate,
  type Condition,
  type ConditionCheck,
  type Conditions,
  type Evaluation,
  type Facts,
} from './conditions.js';
export { CONFORMANCE_VECTORS, type ConformanceVector } from './conformance.js';
export {
  ruleAction,
  ruleDefinition,
  ruleRefs,
  ruleSchema,
  type FactDescriptor,
  type RuleAction,
  type RuleDefinition,
  type RuleLike,
} from './rule.js';
export {
  asConditions,
  defineFacts,
  factDescriptors,
  factsFrom,
  rulesFrom,
  type ConditionOf,
  type ConditionsOf,
  type FactDef,
  type FactRegistry,
  type FactsOf,
  type FactValueFor,
  type FactValueType,
  type TypedRule,
} from './facts.js';
export {
  memoryRuleRepository,
  RuleNotFound,
  ruleRecordDTO,
  rulesModule,
  RuleValidationFailed,
  type RuleRecord,
  type RuleRepository,
  type RulesModuleOptions,
  type TriggerRef,
} from './rules-module.js';
export {
  AutomationEngine,
  ruleActions,
  type ActionOutcome,
  type AutomationEngineDeps,
  type AutomationEngineOptions,
  type EvaluationRecord,
  type FactResolver,
  type RuleStore,
} from './engine.js';
