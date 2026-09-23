// ═══ @mcorrigan89/kernel/blueprints ═════════════════════════════════════════
//
// Tenant configuration as a desired-state DOCUMENT. Domains declare config
// surfaces beside their commands (m.configSurface); from the registry the
// kernel derives the blueprint schema, the rendered spec, the compile
// prompt, and (docs/blueprints.md, steps 3–6) the differ, the planner, the
// applier, the example runner and the packaged module.
//
//   · surface.ts, document.ts, render.ts, prompt.ts — PURE: zod + the
//     registry, browser-safe. A draft validates and renders locally.
//   · current.ts, resolve.ts, plan.ts — bus: live config read through each
//     surface's query as the caller; references resolved the same way; a
//     plan built from the diff. diff.ts is pure.

export {
  SurfaceRegistry,
  surfaceProblems,
  type BlockerFix,
  type CheckContext,
  type CheckFinding,
  type ConfigSurface,
  type DescribeContext,
  type ScopeRef,
  type SurfaceCrossCheck,
  type SurfaceRegistryOptions,
  type WriteContext,
  type WriteStep,
} from './surface.js';
export {
  blueprintSchema,
  blueprintVersion,
  copy,
  example,
  isCopy,
  isRef,
  question,
  reference,
  referencesOf,
  scopeRef,
  sectionSchema,
  sectionsOf,
  type Blueprint,
  type BlueprintEnvelope,
  type Copy,
  type Example,
  type Question,
  type Reference,
} from './document.js';
export { describeChanges, type DescribedChange } from './changes.js';
export { readCurrent, type CurrentBlueprint } from './current.js';
export { resolveRefs, type Resolution, type ResolvedRef, type UnresolvedRef } from './resolve.js';
export { applyPolicy, diffSurface, type Change, type ChangeKind } from './diff.js';
export { planBlueprint, type Blocker, type Plan, type PlanOptions } from './plan.js';
export {
  applyPlan,
  stepsFor,
  type AppliedStep,
  type ApplyOptions,
  type ApplyResult,
} from './apply.js';
export {
  runExamples,
  structural,
  subsetOf,
  summarize,
  type ExampleResult,
  type ExampleRunnerDeps,
} from './examples.js';
export {
  memorySpecStore,
  type RevisionStatus,
  type SpecRevision,
  type SpecStore,
} from './store.js';
export {
  applyResultDTO,
  blockerDTO,
  blockerFixDTO,
  describedChangeDTO,
  BlueprintAppliedEvent,
  BlueprintCompileFailed,
  exampleResultDTO,
  testResultDTO,
  blueprintChangeDTO,
  BlueprintInvalidPatch,
  BlueprintNotApplied,
  blueprintPlanDTO,
  BlueprintRevisionNotFound,
  BlueprintScopeUnknown,
  blueprintsModule,
  restoreVerbatim,
  revisionDTO,
  type BlueprintPlanDTO,
  type BlueprintsModuleOptions,
  type BlueprintWords,
  type RevisionDTO,
} from './module.js';
export { genericDescribe, renderBlueprint, type RenderOptions } from './render.js';
export { compilePrompt } from './prompt.js';
export { surfacePatchTools, type SurfacePatchToolsOptions } from './tools.js';
