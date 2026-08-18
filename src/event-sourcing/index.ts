// ═══ @mcorrigan89/kernel/event-sourcing ═════════════════════════════════════
//
// Opt-in, per-aggregate event sourcing on top of the kernel's shared event
// log. Nothing here changes the state-stored path — the choice is made
// inside a domain folder (EventSourcedEntity + EventSourcedRepository
// instead of BaseEntity + a row repository) and is invisible above it: same
// message kit, same modules, same buses, same delivery machinery.
//
// Rebuildable read models live in the sibling subpath
// '@mcorrigan89/kernel/projections' — they fold the same log and work for
// state-stored domains too, so they are not an event-sourcing concern.

export { EventSourcedEntity } from './entity.js';
export { applies, type AppliesOptions, type ApplierRegistrar } from './applies.js';
export {
  memoryEventStore,
  StaleStreamError,
  type AppendArgs,
  type EventStore,
  type StoredEvent,
} from './store.js';
export {
  EventSourcedRepository,
  type EventSourcedRepositoryDeps,
} from './repository.js';
export {
  memorySnapshotStore,
  type SnapshotStore,
  type StreamSnapshot,
} from './snapshot.js';
export { pgEventStore, type PgEventStoreOptions } from '../adapters/event-store.js';
export { pgSnapshotStore, type PgSnapshotStoreOptions } from '../adapters/snapshot-store.js';
