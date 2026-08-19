// ═══ The durable event bus: outbox + per-subscriber delivery tracking ═══════
//
// Same IEventBus interface, upgraded guarantees. What changes vs the
// in-memory bus:
//
//   · SUBSCRIBERS ARE NAMED — subscribe(Event, handler, { name }) is
//     required. The name is the delivery-tracking key: each (event,
//     subscriber) pair gets its own pending/delivered/failed row, so one
//     failing subscriber never blocks its siblings, and a redelivered event
//     skips subscribers that already completed.
//   · PUBLISH ENQUEUES — alongside the event-log row, one delivery row per
//     matching subscriber is written IN THE SAME TRANSACTION. Crash anywhere
//     after commit and the work survives as pending rows.
//   · HYBRID DELIVERY — after commit, the fast path runs subscribers
//     immediately (same latency as the in-memory bus) and marks rows
//     delivered. Rows are enqueued due slightly in the future (graceMs), so
//     the OutboxDispatcher's poller only ever picks up what the fast path
//     missed: crashes, failures awaiting retry, or other instances' work.
//
// THE SEMANTIC PRICE — at-least-once: a crash after a subscriber runs but
// before its mark commits means redelivery. Subscribers must be idempotent.
// The kernel closes this for the dominant reaction shape (subscriber
// dispatches a command) via the IdempotencyMiddleware's causation-derived
// keys; external side effects need provider-level idempotency keys.
//
// Rehydration needs no class registry: DomainEventLike is structural, and
// the event-log row carries eventType/data/occurredAt plus the full meta
// (actor, hop, causationEventId) — the log schema was designed for replay.

import type { DomainEventLike, EventClass } from './event.js';
import type {
  EventLogWriter,
  EventMeta,
  IEventBus,
  IEventHandler,
  PendingEvent,
  SubscribeOptions,
} from './event-bus.js';

export type { SubscribeOptions };

/** One (event, subscriber) delivery to enqueue — written in the publish tx. */
export interface OutboxEntry {
  eventLogId: string;
  subscriber: string;
  /** don't claim before this — gives the fast path its grace window */
  notBefore: Date;
}

/** A claimed delivery, rehydrated: everything needed to run one subscriber. */
export interface ClaimedDelivery {
  eventLogId: string;
  subscriber: string;
  /** completed failure count BEFORE this attempt */
  attempts: number;
  eventType: string;
  data: Record<string, unknown>;
  occurredAt: Date;
  meta: EventMeta;
}

/** YOUR adapter (or the shipped pgOutboxStore): delivery-state persistence.
 *  claimDue must be safe under concurrent dispatchers (SKIP LOCKED or
 *  equivalent) and must push claimed rows' next-attempt forward by leaseMs
 *  so a crashed dispatcher's claims become due again. */
export interface OutboxStore {
  enqueue(entries: OutboxEntry[], client: unknown): Promise<void>;
  claimDue(limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]>;
  markDelivered(eventLogId: string, subscriber: string): Promise<void>;
  /** nextAttemptAt null = attempts exhausted → dead-letter (status 'failed') */
  markFailed(
    eventLogId: string,
    subscriber: string,
    error: string,
    nextAttemptAt: Date | null,
  ): Promise<void>;
}

interface TxBufferAccess {
  getStore(): { tx: unknown; pending: PendingEvent[]; meta: EventMeta } | undefined;
}

interface Subscription {
  name: string;
  handler: IEventHandler;
}

export interface DurableEventBusDeps {
  logWriter: EventLogWriter;
  outbox: OutboxStore;
  rootClient: unknown;
  txBuffer: TxBufferAccess;
  onError: (error: unknown, eventType: string, subscriber?: string) => void;
  /** fast-path head start before the poller may claim (default 30s) */
  graceMs?: number;
}

export class DurableEventBus implements IEventBus {
  private subscriptions = new Map<string, Subscription[]>();
  private wildcardSubscriptions: Subscription[] = [];
  private readonly graceMs: number;

  constructor(private readonly deps: DurableEventBusDeps) {
    this.graceMs = deps.graceMs ?? 30_000;
  }

  subscribe<TEvent extends DomainEventLike>(
    event: EventClass<TEvent>,
    handler: IEventHandler<TEvent>,
    options?: SubscribeOptions,
  ): void {
    if (!options?.name) {
      throw new Error(
        `durable-bus: subscriber for '${event.eventType}' needs a stable { name } — it is the delivery-tracking key`,
      );
    }
    const list = this.subscriptions.get(event.eventType) ?? [];
    if (list.some((s) => s.name === options.name)) {
      throw new Error(
        `durable-bus: duplicate subscriber '${options.name}' for '${event.eventType}'`,
      );
    }
    list.push({ name: options.name, handler: handler as IEventHandler });
    this.subscriptions.set(event.eventType, list);
  }

  subscribeAll(handler: IEventHandler, options?: SubscribeOptions): void {
    if (!options?.name) {
      throw new Error('durable-bus: wildcard subscriber needs a stable { name }');
    }
    if (this.wildcardSubscriptions.some((s) => s.name === options.name)) {
      throw new Error(`durable-bus: duplicate wildcard subscriber '${options.name}'`);
    }
    this.wildcardSubscriptions.push({ name: options.name, handler });
  }

  private subscribersFor(eventType: string): Subscription[] {
    return [...(this.subscriptions.get(eventType) ?? []), ...this.wildcardSubscriptions];
  }

  async publish(events: DomainEventLike[], meta?: EventMeta): Promise<void> {
    if (events.length === 0) return;
    const store = this.deps.txBuffer.getStore();

    if (store) {
      const entries = events.map((event) => ({ event, meta: meta ?? store.meta }));
      await this.deps.logWriter.write(entries, store.tx);
      await this.deps.outbox.enqueue(this.outboxRowsFor(entries), store.tx);
      store.pending.push(...entries);
      return;
    }

    if (!meta) throw new Error('event-bus: publish outside a transaction requires explicit meta');
    const entries = events.map((event) => ({ event, meta }));
    await this.deps.logWriter.write(entries, this.deps.rootClient);
    await this.deps.outbox.enqueue(this.outboxRowsFor(entries), this.deps.rootClient);
    await this.deliver(entries);
  }

  async publishPersisted(entries: PendingEvent[]): Promise<void> {
    if (entries.length === 0) return;
    const store = this.deps.txBuffer.getStore();
    // rows are already written (with their eventLogIds) — the durable bus
    // still owes each subscriber a delivery row in the same transaction
    await this.deps.outbox.enqueue(
      this.outboxRowsFor(entries),
      store ? store.tx : this.deps.rootClient,
    );
    if (store) {
      store.pending.push(...entries);
      return;
    }
    await this.deliver(entries);
  }

  async publishImmediate(events: DomainEventLike[], meta: EventMeta): Promise<void> {
    if (events.length === 0) return;
    const entries = events.map((event) => ({ event, meta }));
    // root client throughout — log row AND delivery rows must survive the
    // surrounding rollback, or the carve-out only half-works
    await this.deps.logWriter.write(entries, this.deps.rootClient);
    await this.deps.outbox.enqueue(this.outboxRowsFor(entries), this.deps.rootClient);
    await this.deliver(entries);
  }

  private outboxRowsFor(entries: PendingEvent[]): OutboxEntry[] {
    const notBefore = new Date(Date.now() + this.graceMs);
    return entries.flatMap((entry) =>
      this.subscribersFor(entry.event.eventType).map((sub) => ({
        // the log writer assigned ids before we got here
        eventLogId: entry.eventLogId ?? missingId(entry.event.eventType),
        subscriber: sub.name,
        notBefore,
      })),
    );
  }

  /** The fast path (called after commit by the TransactionMiddleware): run
   *  each subscriber now, mark its row; a failure marks the row due
   *  immediately so the dispatcher owns retries and their backoff. */
  async deliver(entries: PendingEvent[]): Promise<void> {
    for (const { event, meta, eventLogId } of entries) {
      for (const sub of this.subscribersFor(event.eventType)) {
        try {
          await sub.handler.handle(event, { ...meta, eventLogId });
          if (eventLogId) await this.deps.outbox.markDelivered(eventLogId, sub.name);
        } catch (error) {
          this.deps.onError(error, event.eventType, sub.name);
          if (eventLogId) {
            await this.deps.outbox.markFailed(
              eventLogId,
              sub.name,
              describeError(error),
              new Date(),
            );
          }
        }
      }
    }
  }

  /** Redeliver one claimed row (called by the OutboxDispatcher). Throws on
   *  failure — the dispatcher owns backoff and dead-lettering. */
  async redeliver(claimed: ClaimedDelivery): Promise<void> {
    const sub = this.subscribersFor(claimed.eventType).find((s) => s.name === claimed.subscriber);
    if (!sub) {
      // a renamed/removed subscriber: permanent — let attempts exhaust
      throw new Error(
        `durable-bus: no subscriber '${claimed.subscriber}' for '${claimed.eventType}' (renamed or removed?)`,
      );
    }
    const event: DomainEventLike = {
      eventType: claimed.eventType,
      occurredAt: claimed.occurredAt,
      data: claimed.data,
    };
    await sub.handler.handle(event, { ...claimed.meta, eventLogId: claimed.eventLogId });
  }
}

function missingId(eventType: string): never {
  throw new Error(
    `durable-bus: EventLogWriter did not assign eventLogId for '${eventType}' — the outbox requires ids at write time`,
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

// ── The dispatcher: the poller that makes delivery durable ──────────────────

export interface OutboxDispatcherOptions {
  batchSize?: number;
  pollIntervalMs?: number;
  /** total attempts (fast path + retries) before dead-lettering (default 8) */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** how long a claim holds before other dispatchers may retake it */
  leaseMs?: number;
}

export interface OutboxDispatcherDeps {
  store: OutboxStore;
  /** typically DurableEventBus.redeliver, bound */
  redeliver: (claimed: ClaimedDelivery) => Promise<void>;
  onError?: (error: unknown, claimed: ClaimedDelivery) => void;
  /** a delivery exhausted its attempts — alert; requeue is your operational call */
  onDeadLetter?: (claimed: ClaimedDelivery, error: unknown) => void;
}

export class OutboxDispatcher {
  private readonly options: Required<OutboxDispatcherOptions>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(
    private readonly deps: OutboxDispatcherDeps,
    options: OutboxDispatcherOptions = {},
  ) {
    this.options = {
      batchSize: options.batchSize ?? 25,
      pollIntervalMs: options.pollIntervalMs ?? 1_000,
      maxAttempts: options.maxAttempts ?? 8,
      baseDelayMs: options.baseDelayMs ?? 1_000,
      maxDelayMs: options.maxDelayMs ?? 5 * 60_000,
      leaseMs: options.leaseMs ?? 60_000,
    };
  }

  /** One sweep: claim due deliveries, run each, mark the outcome. Public so
   *  tests and cron-style deployments can drive it without start(). */
  async tick(now = new Date()): Promise<number> {
    const claimed = await this.deps.store.claimDue(
      this.options.batchSize,
      now,
      this.options.leaseMs,
    );
    for (const delivery of claimed) {
      try {
        await this.deps.redeliver(delivery);
        await this.deps.store.markDelivered(delivery.eventLogId, delivery.subscriber);
      } catch (error) {
        this.deps.onError?.(error, delivery);
        const attemptNumber = delivery.attempts + 1;
        if (attemptNumber >= this.options.maxAttempts) {
          await this.deps.store.markFailed(
            delivery.eventLogId,
            delivery.subscriber,
            describeError(error),
            null, // dead-letter
          );
          this.deps.onDeadLetter?.(delivery, error);
        } else {
          // exponential backoff: base * 2^attempts, capped
          const delay = Math.min(
            this.options.maxDelayMs,
            this.options.baseDelayMs * 2 ** delivery.attempts,
          );
          await this.deps.store.markFailed(
            delivery.eventLogId,
            delivery.subscriber,
            describeError(error),
            new Date(now.getTime() + delay),
          );
        }
      }
    }
    return claimed.length;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tick();
      } catch {
        // a store outage must not kill the loop — next tick retries
      }
      if (this.running) this.timer = setTimeout(loop, this.options.pollIntervalMs);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}
