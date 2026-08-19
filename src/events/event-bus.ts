// ═══ The event side: buffer → atomic log write → after-commit delivery ═══════
//
// The lifecycle that makes events trustworthy, in order:
//
//   1. a handler (inside a command's transaction) calls publish()
//   2. the bus sees the ambient TxStore → writes one event-log row per event
//      WITH the transaction client, and buffers the entries in the store —
//      state change and audit rows now commit or roll back as one unit
//   3. the TransactionMiddleware commits, then calls deliver(buffered)
//   4. each subscriber runs with EventMeta carrying actor/hop/causation AND
//      this event's own log row id — the causation link a reactive dispatch
//      passes forward
//
// Consequences worth internalizing: a subscriber can never observe state
// that later rolled back (delivery is strictly post-commit); an Err from the
// handler erases the events as if they never happened; and your event-log
// table IS the audit log — there is no second table to drift.
//
// The one deliberate limitation: delivery happens after commit, so a crash
// between commit and deliver leaves events durably logged but subscribers
// unrun. That is the known trade of the in-memory bus — a durable upgrade
// (outbox polling, redelivery) slots in behind IEventBus without touching a
// single publisher or subscriber.

import type { Actor } from '../context.js';
import type { DomainEventLike, EventClass } from './event.js';

export interface EventMeta {
  actor: Actor;
  hop: number;
  /** log id of the event that caused the dispatch which raised this one */
  causationEventId?: string | undefined;
  /** THIS event's own log row id — assigned by your EventLogWriter, present
   *  on delivery so subscribers can chain causation when they dispatch */
  eventLogId?: string | undefined;
}

export interface IEventHandler<TEvent extends DomainEventLike = DomainEventLike> {
  handle(event: TEvent, meta: EventMeta): Promise<void> | void;
}

export interface SubscribeOptions {
  /** stable delivery-tracking key — REQUIRED by the durable bus, ignored by
   *  the in-memory one. Survives deploys, so never positional. */
  name?: string;
}

export interface PendingEvent {
  event: DomainEventLike;
  meta: EventMeta;
  /** assigned by the log writer at write time */
  eventLogId?: string | undefined;
}

/** YOUR adapter (the one required integration): persist events to your
 *  event-log table with the given client — the ambient tx client on the
 *  transactional path, your root client otherwise. Assign each entry's
 *  `eventLogId` so delivery can hand subscribers the row id. ~20 lines
 *  against any ORM. */
export interface EventLogWriter {
  write(entries: PendingEvent[], client: unknown): Promise<void>;
}

export interface IEventBus {
  subscribe<TEvent extends DomainEventLike>(
    event: EventClass<TEvent>,
    handler: IEventHandler<TEvent>,
    options?: SubscribeOptions,
  ): void;
  /** Wildcard — for engines that listen to everything and filter themselves
   *  (e.g. an automation engine matching rule triggers). */
  subscribeAll(handler: IEventHandler, options?: SubscribeOptions): void;
  /**
   * Inside a transaction (ambient TxStore present): buffers the events and
   * writes their log rows within the transaction — subscribers run only
   * after commit; meta defaults to the dispatch's (handlers never see ctx).
   * Outside one: persists and delivers immediately — meta is required.
   */
  publish(events: DomainEventLike[], meta?: EventMeta): Promise<void>;
  /**
   * Hand the bus events ALREADY persisted by something else (an EventStore
   * append, an import job) — buffers/delivers/enqueues exactly like publish,
   * but never writes log rows. Entries must carry meta and their assigned
   * eventLogId. This is the seam event-sourced repositories publish through:
   * for them the append IS the save, so a second write would be a bug.
   */
  publishPersisted(entries: PendingEvent[]): Promise<void>;
  /**
   * THE AUDIT CARVE-OUT: persist and deliver NOW, with the ROOT client,
   * deliberately ESCAPING any ambient transaction — so the event survives
   * the surrounding rollback. The motivating case: a failed login returns
   * err() (rolling the command back), but failed logins are precisely what
   * a security audit needs recorded. meta is always explicit — a caller
   * stepping outside the transaction must also state attribution.
   *
   * Use ONLY for events that must outlive a rollback. For domain events,
   * publish() — an event escaping the transaction while its state change
   * rolls back is a lie in the audit trail. Do not "fix" a carve-out into
   * publish(), and do not "fix" publish() into this.
   */
  publishImmediate(events: DomainEventLike[], meta: EventMeta): Promise<void>;
  /** Deliver already-committed events (called by the transaction middleware). */
  deliver(entries: PendingEvent[]): Promise<void>;
}

interface TxBufferAccess {
  getStore(): { tx: unknown; pending: PendingEvent[]; meta: EventMeta } | undefined;
}

export class InMemoryEventBus implements IEventBus {
  private handlers = new Map<string, IEventHandler[]>();
  private wildcardHandlers: IEventHandler[] = [];

  constructor(
    private readonly deps: {
      logWriter: EventLogWriter;
      /** your non-transactional DB client, for publishes outside a command */
      rootClient: unknown;
      txBuffer: TxBufferAccess;
      onError: (error: unknown, eventType: string) => void;
    },
  ) {}

  subscribe<TEvent extends DomainEventLike>(
    event: EventClass<TEvent>,
    handler: IEventHandler<TEvent>,
  ): void {
    const list = this.handlers.get(event.eventType) ?? [];
    list.push(handler as IEventHandler);
    this.handlers.set(event.eventType, list);
  }

  subscribeAll(handler: IEventHandler): void {
    this.wildcardHandlers.push(handler);
  }

  async publish(events: DomainEventLike[], meta?: EventMeta): Promise<void> {
    if (events.length === 0) return;

    const store = this.deps.txBuffer.getStore();
    if (store) {
      // transactional path: log rows commit atomically with the state change;
      // delivery waits for the middleware's after-commit deliver()
      const entries = events.map((event) => ({ event, meta: meta ?? store.meta }));
      await this.deps.logWriter.write(entries, store.tx);
      store.pending.push(...entries);
      return;
    }

    if (!meta) throw new Error('event-bus: publish outside a transaction requires explicit meta');
    const entries = events.map((event) => ({ event, meta }));
    await this.deps.logWriter.write(entries, this.deps.rootClient);
    await this.deliver(entries);
  }

  async publishPersisted(entries: PendingEvent[]): Promise<void> {
    if (entries.length === 0) return;
    const store = this.deps.txBuffer.getStore();
    if (store) {
      // transactional path: rows are already written with the tx client —
      // just join the after-commit delivery buffer
      store.pending.push(...entries);
      return;
    }
    await this.deliver(entries);
  }

  async publishImmediate(events: DomainEventLike[], meta: EventMeta): Promise<void> {
    if (events.length === 0) return;
    const entries = events.map((event) => ({ event, meta }));
    // ROOT client on purpose — the write must not join (or die with) any
    // ambient transaction; that is the entire point of the carve-out
    await this.deps.logWriter.write(entries, this.deps.rootClient);
    await this.deliver(entries);
  }

  // Sequential and best-effort by design: subscribers run one at a time (a
  // reaction chain stays readable in the log) and a throwing subscriber is
  // reported and skipped — it can never break the publisher or its siblings.
  async deliver(entries: PendingEvent[]): Promise<void> {
    for (const { event, meta, eventLogId } of entries) {
      const handlers = [...(this.handlers.get(event.eventType) ?? []), ...this.wildcardHandlers];
      for (const handler of handlers) {
        try {
          await handler.handle(event, { ...meta, eventLogId });
        } catch (error) {
          this.deps.onError(error, event.eventType);
        }
      }
    }
  }
}
