// ═══ @mcorrigan89/kernel/blueprints ═════════════════════════════════════════
//
// Tenant configuration as a desired-state DOCUMENT. Domains declare config
// surfaces beside their commands (m.configSurface); from the registry the
// kernel derives the blueprint schema, the differ, the planner, the applier,
// the example runner, the rendered spec and the compile prompt. Step 1 ships
// the declaration, the registry and the boot cross-check; the rest follows
// docs/blueprints.md.

export {
  SurfaceRegistry,
  surfaceProblems,
  type CheckContext,
  type ConfigSurface,
  type DescribeContext,
  type ScopeRef,
  type SurfaceCrossCheck,
  type SurfaceRegistryOptions,
} from './surface.js';
