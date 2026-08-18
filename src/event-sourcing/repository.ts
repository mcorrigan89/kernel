// ═══ EventSourcedRepository: load = replay, save = append ═══════════════════
//
// The whole persistence story for a sourced aggregate, generic over the
// entity. A handler using it reads almost like the state-stored kind — the
// difference is that save() returns a Result (the optimistic-concurrency
// conflict is a modeled failure) and there is no separate publish step,
// because THE APPEND IS THE SAVE:
//
//   const account = await accounts.load(msg.payload.accountId);
//   if (!account) return err(new AccountNotFound(...));
//   const withdrew = account.withdraw(msg.payload.cents);
//   if (withdrew.isErr()) return err(withdrew.error);
//   const saved = await accounts.save(account);
//   if (saved.isErr()) return err(saved.error);   // StaleStreamError → 409, retryable
//   return ok(toDTO(account));
//
// save() appends within the command's ambient transaction, then hands the
// already-persisted entries to the bus (publishPersisted) — so delivery
// stays strictly after commit, causation metadata rides along, and a
// handler Err unwinds append and state alike. Dual-write is structurally
// impossible: there is only one write.

import { err, ok, type Result } from 'neverthrow';
import type { EventMeta, IEventBus, PendingEvent } from '../events/event-bus.js';
import type { EventSourcedEntity } from './entity.js';
import type { SnapshotStore, StreamSnapshot } from './snapshot.js';
import type { EventStore, StaleStreamError } from './store.js';

interface TxBufferAccess {
  getStore(): { tx: unknown; pending: PendingEvent[]; meta: EventMeta } | undefined;
}

export interface EventSourcedRepositoryDeps<T extends EventSourcedEntity> {
  store: EventStore;
  eventBus: IEventBus;
  /** the app's txStorage — how the repository joins the ambient transaction */
  txBuffer: TxBufferAccess;
  /** your non-transactional client, for loads/saves outside a command */
  rootClient: unknown;
  /** construct an EMPTY instance for replay — expose a static like
   *  `Account.blank(id)` if your constructor is private */
  hydrate: (id: string) => T;
  /** OPT-IN checkpoint anchoring: replay starts AT the newest event whose
   *  type matches (inclusive — its payload is the seed state your fold
   *  applies), so everything before it is never read again. This is the
   *  tier-3 migration / close-the-books boundary: the checkpoint is an
   *  ORDINARY domain event a migration script appends through the normal
   *  save path; the kernel only anchors loads on it. Rows below the newest
   *  checkpoint become provably dead to replay — archiving them is your
   *  (deliberate, human) ops decision. */
  checkpoint?: {
    /** the seeding event type(s) — e.g. 'accounts.migrated_v2', or several
     *  when a stream has more than one kind of boundary */
    eventType: string | string[];
  };
  /** OPT-IN snapshotting — the entity must implement toSnapshot/fromSnapshot.
   *  Snapshots are a cache (see snapshot.ts): written best-effort during
   *  load, from committed history only, and invalidated (not migrated) by
   *  bumping schemaVersion. */
  snapshots?: {
    store: SnapshotStore;
    /** write a fresh snapshot when a load replays at least this many events
     *  past the last one (default 100) */
    every?: number;
    /** bump after refactoring the entity's snapshot shape (default 1) */
    schemaVersion?: number;
    /** best-effort failures land here (default: silently ignored — a lost
     *  snapshot costs one longer replay, nothing else) */
    onError?: (error: unknown, streamId: string) => void;
  };
}

export class EventSourcedRepository<T extends EventSourcedEntity> {
  constructor(private readonly deps: EventSourcedRepositoryDeps<T>) {}

  /** Read the stream and fold it into a fresh instance; undefined when the
   *  stream doesn't exist (no events = the aggregate was never created).
   *
   *  With snapshots configured: restore from the newest valid snapshot and
   *  replay only the tail; when the tail was long, write a fresh snapshot —
   *  best-effort, via the ROOT client, and only of already-committed history,
   *  so a snapshot can never capture state that later rolls back and a
   *  failed write can never fail a command. */
  async load(id: string): Promise<T | undefined> {
    const txStore = this.deps.txBuffer.getStore();
    const client = txStore ? txStore.tx : this.deps.rootClient;
    const config = this.deps.snapshots;

    // replay anchors on whichever is LATER: the newest checkpoint event
    // (replayed inclusively — it seeds state) or a valid snapshot (which
    // already folds everything up to its version)
    const checkpointVersion = await this.latestCheckpoint(id, client);
    let entity: T | undefined;
    let fromVersion = checkpointVersion !== undefined ? checkpointVersion - 1 : 0;
    if (config) {
      const snapshot = await this.loadSnapshot(id, client, config);
      if (snapshot && snapshot.version >= (checkpointVersion ?? 0)) {
        entity = this.deps.hydrate(id);
        entity.restoreFromSnapshot(snapshot.state, snapshot.version);
        fromVersion = snapshot.version;
      }
    }

    const stored = await this.deps.store.readStream(id, client, fromVersion);
    if (!entity && stored.length === 0) return undefined;
    entity ??= this.deps.hydrate(id);
    entity.loadFromHistory(stored);

    // the replay itself is the trigger: a long tail means the cache is stale
    if (config && stored.length >= (config.every ?? 100)) {
      await this.writeSnapshot(id, entity, config);
    }
    return entity;
  }

  private async latestCheckpoint(id: string, client: unknown): Promise<number | undefined> {
    const config = this.deps.checkpoint;
    if (!config) return undefined;
    if (!this.deps.store.latestVersionOf) {
      throw new Error(
        'event-sourcing: checkpoint configured but the EventStore does not implement latestVersionOf()',
      );
    }
    const types = Array.isArray(config.eventType) ? config.eventType : [config.eventType];
    return this.deps.store.latestVersionOf(id, types, client);
  }

  private async loadSnapshot(
    id: string,
    client: unknown,
    config: NonNullable<EventSourcedRepositoryDeps<T>['snapshots']>,
  ): Promise<StreamSnapshot | undefined> {
    try {
      const snapshot = await config.store.load(id, client);
      // schema mismatch = invalidation, not migration: ignore and full-replay
      if (!snapshot || snapshot.schemaVersion !== (config.schemaVersion ?? 1)) return undefined;
      return snapshot;
    } catch (error) {
      config.onError?.(error, id); // cache miss semantics — replay covers it
      return undefined;
    }
  }

  private async writeSnapshot(
    id: string,
    entity: T,
    config: NonNullable<EventSourcedRepositoryDeps<T>['snapshots']>,
  ): Promise<void> {
    if (!entity.toSnapshot) {
      throw new Error(
        `event-sourcing: snapshots configured but ${entity.constructor.name} has no toSnapshot() — implement the pair or remove the config`,
      );
    }
    try {
      // ROOT client on purpose: this state is committed history (we just
      // read it), and the write must never ride — or fail — the command's tx
      await config.store.save(
        id,
        {
          version: entity.persistedVersion,
          schemaVersion: config.schemaVersion ?? 1,
          state: entity.toSnapshot(),
        },
        this.deps.rootClient,
      );
    } catch (error) {
      config.onError?.(error, id);
    }
  }

  /** Append the entity's raised events at its persistedVersion, then hand
   *  the persisted entries to the bus for after-commit delivery. On
   *  Err(StaleStreamError) nothing advances — return the Err from your
   *  handler and the transaction unwinds. */
  async save(entity: T, meta?: EventMeta): Promise<Result<void, StaleStreamError>> {
    const events = entity.publishEvents();
    if (events.length === 0) return ok(undefined);

    const txStore = this.deps.txBuffer.getStore();
    const effectiveMeta = meta ?? txStore?.meta;
    if (!effectiveMeta) {
      throw new Error('event-sourcing: save outside a transaction requires explicit meta');
    }

    const entries: PendingEvent[] = events.map((event) => ({ event, meta: effectiveMeta }));
    const appended = await this.deps.store.append({
      streamId: entity.id,
      expectedVersion: entity.persistedVersion,
      entries,
      client: txStore ? txStore.tx : this.deps.rootClient,
    });
    if (appended.isErr()) return err(appended.error);

    entity.confirmPersisted(events.length);
    await this.deps.eventBus.publishPersisted(entries);
    return ok(undefined);
  }
}
