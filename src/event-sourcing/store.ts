// ═══ EventStore: the event log, with stream coordinates ═════════════════════
//
// The unifying design decision: an event-sourced stream is not a second
// storage system — it is the SAME event log the rest of the kernel writes,
// plus two columns (stream_id, stream_version) and one unique index. So:
//
//   · state-stored domains keep writing log rows with no stream coordinates
//   · event-sourced aggregates append rows WITH them, and the unique index
//     on (stream_id, stream_version) IS the optimistic-concurrency check —
//     two concurrent commands against one aggregate serialize on it, with
//     the loser getting StaleStreamError as a VALUE (kind 'conflict'), never
//     a crash
//   · every event, from either kind of domain, flows through the same
//     delivery machinery (in-memory or durable bus, outbox, idempotency),
//     because a committed log row is a committed log row
//
// append() assigns each entry's eventLogId before writing — same contract as
// EventLogWriter — so causation chains and durable delivery tracking work
// identically for sourced events.

import { err, ok, type Result } from 'neverthrow';
import { DomainError } from '../domain/error.js';
import type { PendingEvent } from '../events/event-bus.js';

/** The optimistic-concurrency loser: someone else appended to this stream
 *  between your load and your save. Reload and retry — the transaction has
 *  rolled back, so nothing partial persists. */
export class StaleStreamError extends DomainError {
  readonly code = 'kernel.stale_stream';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'This item was changed by someone else. Reload and try again.';
  override get agentGuidance(): string {
    return 'Concurrent modification: re-read the current state, re-apply your intent to it, and retry the operation once.';
  }
}

/** One stream row, rehydration-ready — structural, like durable-bus replay. */
export interface StoredEvent {
  streamId: string;
  /** 1-based position within the stream */
  streamVersion: number;
  eventType: string;
  data: Record<string, unknown>;
  occurredAt: Date;
  eventLogId: string;
}

export interface AppendArgs {
  streamId: string;
  /** the stream version the caller loaded at — append fails if it moved */
  expectedVersion: number;
  entries: PendingEvent[];
  /** the ambient tx client inside a command; your root client outside one */
  client: unknown;
}

export interface EventStore {
  /** Append entries at expectedVersion+1..+n, assigning each entry's
   *  eventLogId. A version collision returns Err(StaleStreamError) — as a
   *  value, so the handler's Result flow (and the tx rollback) handle it. */
  append(args: AppendArgs): Promise<Result<void, StaleStreamError>>;
  /** Read a stream in version order (for rehydration). Pass the ambient tx
   *  client inside a command so loads see the transaction's own view. */
  readStream(streamId: string, client: unknown, fromVersion?: number): Promise<StoredEvent[]>;
  /** OPTIONAL — required only when the repository configures a checkpoint:
   *  the highest stream version carrying any of the given event types
   *  (undefined when none exists). One indexed query in the pg adapter. */
  latestVersionOf?(
    streamId: string,
    eventTypes: string[],
    client: unknown,
  ): Promise<number | undefined>;
}

/** In-memory store for tests and demos. Appends are immediate (NOT staged
 *  into any transaction — a rolled-back command still leaves its rows here),
 *  which is fine for specs and the scaffold demo and nothing else. */
export function memoryEventStore(): EventStore & { rows: StoredEvent[] } {
  const rows: StoredEvent[] = [];
  let seq = 0;
  return {
    rows,
    async append({ streamId, expectedVersion, entries }) {
      const current = rows.filter((row) => row.streamId === streamId).length;
      if (current !== expectedVersion)
        return err(
          new StaleStreamError(
            `stream ${streamId} is at v${current}, expected v${expectedVersion}`,
          ),
        );
      entries.forEach((entry, i) => {
        entry.eventLogId = `evt-${++seq}`;
        rows.push({
          streamId,
          streamVersion: expectedVersion + i + 1,
          eventType: entry.event.eventType,
          data: entry.event.data,
          occurredAt: entry.event.occurredAt,
          eventLogId: entry.eventLogId,
        });
      });
      return ok(undefined);
    },
    async readStream(streamId, _client, fromVersion = 0) {
      return rows
        .filter((row) => row.streamId === streamId && row.streamVersion > fromVersion)
        .sort((a, b) => a.streamVersion - b.streamVersion);
    },
    async latestVersionOf(streamId, eventTypes) {
      const versions = rows
        .filter((row) => row.streamId === streamId && eventTypes.includes(row.eventType))
        .map((row) => row.streamVersion);
      return versions.length > 0 ? Math.max(...versions) : undefined;
    },
  };
}
