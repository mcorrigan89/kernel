// ═══ Snapshots: a cache of the fold, never truth ════════════════════════════
//
// Loading an aggregate replays its whole stream — fine for hundreds of
// events, painful for the long-lived aggregate with tens of thousands. A
// snapshot stores the folded state at some version so load() replays only
// the tail. The invariant everything follows from: snapshots are DERIVED
// AND DISPOSABLE. Delete every row at any time and nothing is lost.
//
// Consequences of that invariant, deliberately built in:
//
//   · snapshots are written BEST-EFFORT on load (see the repository) — from
//     already-committed history only, so a snapshot can never capture state
//     that later rolled back, and a failed write costs one longer replay,
//     never a failed command
//   · schema evolution is INVALIDATION, not migration: bump
//     snapshots.schemaVersion after refactoring the entity's state shape;
//     mismatched snapshots are ignored, replay rebuilds, the next load
//     writes a fresh one. Events need upcasting forever; snapshots never do.
//   · the bus never sees them — a snapshot is not an event and produces no
//     deliveries

export interface StreamSnapshot {
  /** stream version this snapshot folds up to */
  version: number;
  /** the repository config's schemaVersion at write time — mismatch = ignore */
  schemaVersion: number;
  state: Record<string, unknown>;
}

export interface SnapshotStore {
  load(streamId: string, client: unknown): Promise<StreamSnapshot | undefined>;
  /** Upsert; MUST keep the stored version monotonic (ignore writes older
   *  than what's stored) so racing loaders can't regress the cache — EXCEPT
   *  when schemaVersion changes, which always wins (an invalidated snapshot
   *  is worthless at any version, so the schema-bumped rewrite replaces it). */
  save(streamId: string, snapshot: StreamSnapshot, client: unknown): Promise<void>;
}

/** In-memory store for tests and demos. */
export function memorySnapshotStore(): SnapshotStore & { snapshots: Map<string, StreamSnapshot> } {
  const snapshots = new Map<string, StreamSnapshot>();
  return {
    snapshots,
    async load(streamId) {
      return snapshots.get(streamId);
    },
    async save(streamId, snapshot) {
      const existing = snapshots.get(streamId);
      const sameSchema = existing?.schemaVersion === snapshot.schemaVersion;
      if (existing && sameSchema && existing.version >= snapshot.version) return;
      snapshots.set(streamId, snapshot);
    },
  };
}
