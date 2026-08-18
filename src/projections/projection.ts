// ═══ Projections: rebuildable read models folded from the event log ═════════
//
// A projection is DERIVED STATE: a fold of log events into query-shaped
// tables of its own. It is the read-side counterpart of the write-side
// machinery, and it works for BOTH kinds of domain — state-stored and
// event-sourced — because both write the same event log.
//
// Division of labor between the log's two consumer kinds:
//
//   · the (durable) event BUS drives REACTIONS — dispatch a command, send an
//     email, call an API. External side effects, at-least-once, per-
//     subscriber retry/backoff.
//   · the projection RUNNER drives DERIVED STATE — fold into tables,
//     EXACTLY-ONCE (handler writes and the checkpoint advance commit in one
//     transaction), rebuildable, allowed to lag by design.
//
// Handlers are typed the same way as the applies() fold: registered by event
// CLASS so the payload type flows from defineEvent, and schema-form events
// are parsed before the handler sees them (log rows are structural — every
// one gets verified). Unlike applies(), unknown event types are IGNORED:
// a projection folds the whole app's log and cares about a few types; the
// rest are someone else's events, not an error.

import type { z } from 'zod';
import type { DomainEventLike, EventClass } from '../events/event.js';

/** One event-log row as the projection runner reads it: the event plus its
 *  global position (the runner's cursor) and the causal metadata the log
 *  recorded. `actor` is your ActorRegistry's shape, recorded as JSON —
 *  typed unknown here because the log outlives any one vocabulary. */
export interface LoggedEvent {
  /** global, monotonically increasing log position (bigserial in pg) */
  position: number;
  eventLogId: string;
  eventType: string;
  data: Record<string, unknown>;
  occurredAt: Date;
  actor?: unknown;
  hop?: number | undefined;
  causationEventId?: string | undefined;
}

type ProjectionHandler<TEvent extends DomainEventLike> = (
  data: TEvent['data'],
  event: LoggedEvent,
  /** the runner's transaction client — write your projection tables with it
   *  so the fold and the checkpoint advance commit atomically */
  client: unknown,
) => Promise<void> | void;

export type ProjectionRegistrar = <TEvent extends DomainEventLike>(
  eventClass: EventClass<TEvent> & { payloadSchema?: z.ZodType | undefined },
  handle: ProjectionHandler<TEvent>,
) => void;

export interface Projection {
  readonly name: string;
  readonly handlers: Map<
    string,
    { schema: z.ZodType | undefined; handle: ProjectionHandler<DomainEventLike> }
  >;
  /** how to empty this projection's tables — required for rebuild();
   *  receives the runner's tx client so the wipe and the checkpoint reset
   *  commit together */
  readonly truncate?: ((client: unknown) => Promise<void> | void) | undefined;
}

export interface DefineProjectionOptions {
  truncate?: (client: unknown) => Promise<void> | void;
}

/**
 * export const invoiceSummary = defineProjection('invoice-summary', (on) => {
 *   on(InvoiceSentEvent, async ({ invoiceId, totalCents }, event, client) => {
 *     await upsertSummary(client, invoiceId, totalCents);
 *   });
 * }, { truncate: (client) => clearSummaries(client) });
 *
 * The name is the checkpoint key — stable across deploys, never positional.
 */
export function defineProjection(
  name: string,
  build: (on: ProjectionRegistrar) => void,
  options: DefineProjectionOptions = {},
): Projection {
  const handlers: Projection['handlers'] = new Map();
  build((eventClass, handle) => {
    if (handlers.has(eventClass.eventType)) {
      throw new Error(`projection '${name}': duplicate handler for '${eventClass.eventType}'`);
    }
    handlers.set(eventClass.eventType, {
      schema: eventClass.payloadSchema,
      handle: handle as ProjectionHandler<DomainEventLike>,
    });
  });
  return { name, handlers, truncate: options.truncate };
}

/** Where the runner reads the ordered log. `client` is the runner's tx
 *  client, so the read sees a consistent snapshot with its own writes. */
export interface EventLogSource {
  readAfter(position: number, limit: number, client: unknown): Promise<LoggedEvent[]>;
}

/** Per-projection cursor persistence. get() returns 0 for an unknown name. */
export interface ProjectionCheckpointStore {
  get(name: string, client: unknown): Promise<number>;
  set(name: string, position: number, client: unknown): Promise<void>;
}

/** In-memory source for tests/demos — push LoggedEvents into `events`. */
export function memoryEventLogSource(): EventLogSource & { events: LoggedEvent[] } {
  const events: LoggedEvent[] = [];
  return {
    events,
    async readAfter(position, limit) {
      return events
        .filter((event) => event.position > position)
        .sort((a, b) => a.position - b.position)
        .slice(0, limit);
    },
  };
}

/** In-memory checkpoint store for tests/demos. */
export function memoryProjectionCheckpoints(): ProjectionCheckpointStore & {
  positions: Map<string, number>;
} {
  const positions = new Map<string, number>();
  return {
    positions,
    async get(name) {
      return positions.get(name) ?? 0;
    },
    async set(name, position) {
      positions.set(name, position);
    },
  };
}
