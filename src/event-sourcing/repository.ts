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
}

export class EventSourcedRepository<T extends EventSourcedEntity> {
  constructor(private readonly deps: EventSourcedRepositoryDeps<T>) {}

  /** Read the stream and fold it into a fresh instance; undefined when the
   *  stream doesn't exist (no events = the aggregate was never created). */
  async load(id: string): Promise<T | undefined> {
    const txStore = this.deps.txBuffer.getStore();
    const client = txStore ? txStore.tx : this.deps.rootClient;
    const stored = await this.deps.store.readStream(id, client);
    if (stored.length === 0) return undefined;
    const entity = this.deps.hydrate(id);
    entity.loadFromHistory(stored);
    return entity;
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
