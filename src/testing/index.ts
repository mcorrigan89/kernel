// ═══ Test helpers for consumers' specs ══════════════════════════════════════
//
// Handler and subscriber specs need three things over and over: a caller
// context, permissive grants, and an event bus that records instead of
// persisting. Each is a few lines — these save consumers hand-rolling them
// in every spec file. Nothing here is used by the kernel itself.

import type { Catalog } from '../catalog.js';
import type { Actor, CallerContext, Grants } from '../context.js';
import type { DomainEventLike, EventClass } from '../events/event.js';
import type { EventMeta, IEventBus, IEventHandler, PendingEvent } from '../events/event-bus.js';

/** A caller context with test defaults. Actor and identity stay required —
 *  the actor vocabulary and scoping shape are the app's, not ours. */
export function makeCtx<TIdentity>(args: {
  actor: Actor;
  identity: TIdentity;
  grants?: Grants;
  requestId?: string;
  transport?: string;
  hop?: number;
  causationEventId?: string;
}): CallerContext<TIdentity> {
  return {
    requestId: args.requestId ?? 'req-test',
    transport: args.transport ?? 'test',
    actor: args.actor,
    grants: args.grants ?? { modules: new Set(), permissions: new Set() },
    identity: args.identity,
    hop: args.hop ?? 0,
    causationEventId: args.causationEventId,
  };
}

/** The fully-granted caller for THIS app: every module and permission that
 *  appears in the catalog. Honest permissiveness — grants that exist, not a
 *  wildcard the entitlement middleware couldn't check. */
export function grantsFor(catalog: Catalog): Grants {
  const modules = new Set<string>();
  const permissions = new Set<string>();
  for (const entry of catalog.list()) {
    if (entry.module) modules.add(entry.module);
    if (entry.permission) permissions.add(entry.permission);
  }
  return { modules, permissions };
}

export interface CapturedEventBus extends IEventBus {
  /** every publish() call, flattened, in order */
  published: { event: DomainEventLike; meta: EventMeta | undefined }[];
  /** every deliver() batch */
  delivered: PendingEvent[][];
}

/** An IEventBus that records instead of persisting — for handler specs that
 *  assert WHICH events were published without wiring a log writer or a
 *  transaction. subscribe() works: deliver() (or deliverPublished in your
 *  test) fans out to handlers like the real bus, minus the log. */
export function captureEventBus(): CapturedEventBus {
  const handlers = new Map<string, IEventHandler[]>();
  const wildcard: IEventHandler[] = [];
  const bus: CapturedEventBus = {
    published: [],
    delivered: [],
    subscribe<TEvent extends DomainEventLike>(
      event: EventClass<TEvent>,
      handler: IEventHandler<TEvent>,
    ) {
      const list = handlers.get(event.eventType) ?? [];
      list.push(handler as IEventHandler);
      handlers.set(event.eventType, list);
    },
    subscribeAll(handler: IEventHandler) {
      wildcard.push(handler);
    },
    async publish(events: DomainEventLike[], meta?: EventMeta) {
      for (const event of events) bus.published.push({ event, meta });
    },
    async publishPersisted(entries: PendingEvent[]) {
      for (const { event, meta } of entries) bus.published.push({ event, meta });
      await bus.deliver(entries);
    },
    async publishImmediate(events: DomainEventLike[], meta: EventMeta) {
      const entries = events.map((event) => ({ event, meta }));
      for (const entry of entries) bus.published.push({ event: entry.event, meta });
      await bus.deliver(entries);
    },
    async deliver(entries: PendingEvent[]) {
      bus.delivered.push(entries);
      for (const { event, meta, eventLogId } of entries) {
        for (const handler of [...(handlers.get(event.eventType) ?? []), ...wildcard]) {
          await handler.handle(event, { ...meta, eventLogId });
        }
      }
    },
  };
  return bus;
}
