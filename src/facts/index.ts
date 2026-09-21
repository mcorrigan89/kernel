// ═══ @mcorrigan89/kernel/facts ══════════════════════════════════════════════
//
// Facts as DATA: the rules layer's typed vocabulary, extended so a fact can
// also be a stored, validated document — a named, typed value about a
// subject plus the recipe that produces it. One merged catalog serves every
// consumer (rules, gates, forms, reports, agents); resolution yields
// OUTCOMES (resolved / absent / abstained / error) under the flat bag the
// evaluator reads.
//
//   · definition.ts / path.ts / catalog.ts — PURE: zod + types, browser-safe.
//     A builder validates a draft definition with the same schema and path
//     check the server enforces.
//   · resolve.ts — kernel-coupled: resolves through the app's FactGraph with
//     the caller's context, so facts inherit tenancy and permissions.
//   · module.ts — the packaged management domain: list/get/paths/define/
//     remove/explain, minted through the app's kit.
//
// The app contributes the graph (how subjects load, what properties mean),
// its code facts, and a repository. The kernel contributes the schema, the
// validation, the outcomes, and the versioning.

export {
  canonical,
  codeRecipe,
  fnv1a64,
  factDefinition,
  factKey,
  factRecipe,
  factType,
  factVersion,
  formulaRecipe,
  inScope,
  pathRecipe,
  pathStep,
  type FactDefinition,
  type FactDefinitionInput,
  type FactRecipe,
  type FactType,
  type FormulaRecipe,
  type PathRecipe,
} from './definition.js';
export {
  checkPath,
  MAX_PATH_DEPTH,
  reachablePaths,
  type PathCheck,
  type PropertyCatalog,
  type PropertyDef,
} from './path.js';
export {
  codeFacts,
  factCatalog,
  inferDefinitionType,
  subject,
  typeScopeFor,
  validateDefinition,
  type CatalogedFact,
  type CodeFactSet,
  type CodeFactsOptions,
  type CodeResolver,
  type FactCatalog,
  type FactCatalogArgs,
  type FactResolvers,
  type FactSource,
  type Subject,
} from './catalog.js';
export {
  evaluateExpression,
  ExpressionError,
  expressionRefs,
  inferType,
  MAX_EXPRESSION_LENGTH,
  parseExpression,
  type AggregateFn,
  type BinaryOp,
  type EvalEnv,
  type Expr,
  type ExpressionRefs,
  type TypeScope,
} from './expression.js';
export {
  annotateChecks,
  conforms,
  resolveFacts,
  resolveLoaded,
  toFacts,
  type AnnotatedCheck,
  type FactGraph,
  type FactResolverDeps,
  type Node,
  type Outcome,
  type ResolveOptions,
  type Resolution,
  type SubjectRef,
} from './resolve.js';
export {
  FactInUse,
  FactNotFound,
  FactValidationFailed,
  factDefinitionDTO,
  factsExplainOutput,
  factsModule,
  memoryFactRepository,
  type FactDefinitionRecord,
  type FactDefinitionRepository,
  type FactsModuleOptions,
} from './module.js';
