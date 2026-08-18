// ═══ @mcorrigan89/kernel/projections ════════════════════════════════════════
//
// Rebuildable read models folded from the event log — for BOTH state-stored
// and event-sourced domains (they write the same log). The runner folds
// each batch and advances the projection's checkpoint in ONE transaction:
// exactly-once, and rebuild = truncate + reset checkpoint + refold.

export {
  defineProjection,
  memoryEventLogSource,
  memoryProjectionCheckpoints,
  type DefineProjectionOptions,
  type EventLogSource,
  type LoggedEvent,
  type Projection,
  type ProjectionCheckpointStore,
  type ProjectionRegistrar,
} from './projection.js';
export {
  ProjectionRunner,
  type ProjectionRunnerDeps,
  type ProjectionRunnerOptions,
} from './runner.js';
export {
  pgEventLogSource,
  pgProjectionCheckpoints,
  type PgEventLogSourceOptions,
  type PgProjectionCheckpointsOptions,
} from '../adapters/projections.js';
