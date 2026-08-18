// ═══ EventSourcedEntity: state is a fold over the stream ════════════════════
//
// The inversion vs BaseEntity: a state-stored aggregate mutates fields
// imperatively and RECORDS events on the side; an event-sourced aggregate's
// events ARE the mutation. applyEvent() is the only thing allowed to touch
// state, and it runs in exactly two situations:
//
//   · raise()        — a domain method claims something happened NOW:
//                      apply it, and queue it for the append
//   · loadFromHistory — the repository replays the stream on load:
//                      apply everything that already happened
//
// Because both paths share applyEvent, replayed state and live state cannot
// diverge — the discipline the pattern depends on. Domain methods therefore
// never assign fields; they validate, then raise:
//
//   withdraw(cents: number) {
//     if (cents > this.balance) return err(new InsufficientFunds(...));
//     this.raise(new WithdrewEvent({ cents }));
//     return ok(undefined);
//   }
//   protected applyEvent(event: DomainEventLike) {
//     switch (event.eventType) {
//       case 'accounts.withdrew': this.balance -= (event.data['cents'] as number); break;
//       ...
//     }
//   }
//
// Replay is structural (eventType + data), the same choice the durable bus
// makes for redelivery — no class registry, and events written years ago
// rehydrate without their classes surviving refactors.

import type { DomainEventLike } from '../events/event.js';
import type { StoredEvent } from './store.js';

export abstract class EventSourcedEntity {
  public readonly id: string;
  private pending: DomainEventLike[] = [];
  private version = 0;

  protected constructor(id?: string) {
    this.id = id ?? crypto.randomUUID();
  }

  /** The ONLY state mutator. Must be a pure fold: same events in, same
   *  state out — no clocks, no randomness, no I/O. */
  protected abstract applyEvent(event: DomainEventLike): void;

  /** A domain method's way of claiming something happened: apply + queue.
   *  PROTECTED — only the entity's own methods may claim events. */
  protected raise(event: DomainEventLike): void {
    this.applyEvent(event);
    this.pending.push(event);
  }

  /** version of the last PERSISTED event — the repository's expectedVersion
   *  for optimistic concurrency (0 = new stream, nothing appended yet) */
  get persistedVersion(): number {
    return this.version;
  }

  /** Drains the raised-but-unpersisted events (same contract as
   *  BaseEntity.publishEvents — draining makes double-publishing
   *  structurally impossible). Called by the repository's save(). */
  public publishEvents(): DomainEventLike[] {
    const drained = this.pending;
    this.pending = [];
    return drained;
  }

  // ── snapshot support (OPTIONAL — implement BOTH to enable snapshots) ──────
  //
  // A snapshot is a CACHE of the fold, never truth: hand-write the pair as
  // an explicit contract (never a reflection dump), and when you refactor
  // the state shape, bump the repository's snapshots.schemaVersion instead
  // of migrating — stale snapshots are simply ignored and replay rebuilds.

  /** serialize the folded state — everything fromSnapshot needs to restore */
  toSnapshot?(): Record<string, unknown>;
  /** restore the folded state — the inverse of toSnapshot */
  fromSnapshot?(state: Record<string, unknown>): void;

  // ── repository-only methods below: public because the repository lives in
  //    another module, but no handler or domain method should ever call them.

  /** Replay the stream through applyEvent. Repository-only. */
  public loadFromHistory(events: StoredEvent[]): void {
    for (const stored of events) {
      this.applyEvent({
        eventType: stored.eventType,
        data: stored.data,
        occurredAt: stored.occurredAt,
      });
    }
    const last = events[events.length - 1];
    if (last) this.version = last.streamVersion;
  }

  /** Restore from a snapshot instead of replaying from zero — the tail of
   *  the stream still replays on top. Repository-only. */
  public restoreFromSnapshot(state: Record<string, unknown>, version: number): void {
    if (!this.fromSnapshot) {
      throw new Error(
        `event-sourcing: ${this.constructor.name} has no fromSnapshot() — implement the toSnapshot/fromSnapshot pair or remove the repository's snapshots config`,
      );
    }
    this.fromSnapshot(state);
    this.version = version;
  }

  /** Advance the persisted version after a successful append. Repository-only
   *  — never called on a conflict, so a failed save leaves the entity
   *  consistent for a reload-and-retry. */
  public confirmPersisted(count: number): void {
    this.version += count;
  }
}
