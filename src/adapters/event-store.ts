// ═══ Event-store adapter: the event_log table, plus stream coordinates ══════
//
// Same table, same philosophy as pgEventLogWriter (schema as explicit
// config, identifiers validated, raw SQL so no ORM is dictated) — extended
// with the two columns that make a log row a stream row. Migration from a
// plain event_log:
//
//   ALTER TABLE event_log
//     ADD COLUMN stream_id      text,
//     ADD COLUMN stream_version int;
//   CREATE UNIQUE INDEX event_log_stream_version_key
//     ON event_log (stream_id, stream_version)
//     WHERE stream_id IS NOT NULL;
//   -- only needed if you use checkpoints (repository `checkpoint` config):
//   CREATE INDEX event_log_stream_type_idx ON event_log (stream_id, event_type);
//
// State-stored domains keep writing rows with NULL coordinates; sourced
// appends fill them, and that partial unique index IS the optimistic-
// concurrency check. The insert uses ON CONFLICT DO NOTHING and inspects
// rowCount — a lost race comes back as Err(StaleStreamError), the value the
// repository and handler Result-flow expect, and never aborts the
// transaction mid-flight the way a raised unique-violation would.

import { err, ok } from 'neverthrow';
import type { PgEventLogWriterOptions } from './event-log.js';
import { StaleStreamError, type EventStore, type StoredEvent } from '../event-sourcing/store.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`event-store: invalid SQL identifier '${name}'`);
  return name;
}

export interface PgEventStoreOptions extends PgEventLogWriterOptions {
  /** override the stream columns; defaults 'stream_id' / 'stream_version' */
  streamColumns?: { streamId?: string; streamVersion?: string };
}

/**
 * const eventStore = pgEventStore();   // event_log + stream_id/stream_version
 *
 * Composes with pgTransactions and pgEventLogWriter on the same table: the
 * append rides the command's BEGIN/COMMIT via the client it is handed.
 */
export function pgEventStore(options: PgEventStoreOptions = {}): EventStore {
  const table = identifier(options.table ?? 'event_log');
  const col = {
    id: identifier(options.columns?.id ?? 'id'),
    eventType: identifier(options.columns?.eventType ?? 'event_type'),
    payload: identifier(options.columns?.payload ?? 'payload'),
    actor: identifier(options.columns?.actor ?? 'actor'),
    hop: identifier(options.columns?.hop ?? 'hop'),
    causationEventId: identifier(options.columns?.causationEventId ?? 'causation_event_id'),
    occurredAt: identifier(options.columns?.occurredAt ?? 'occurred_at'),
    streamId: identifier(options.streamColumns?.streamId ?? 'stream_id'),
    streamVersion: identifier(options.streamColumns?.streamVersion ?? 'stream_version'),
  };
  const idFactory = options.idFactory ?? (() => crypto.randomUUID());

  const insertSql =
    `INSERT INTO ${table} ` +
    `(${col.id}, ${col.eventType}, ${col.payload}, ${col.actor}, ${col.hop}, ${col.causationEventId}, ${col.occurredAt}, ${col.streamId}, ${col.streamVersion}) ` +
    `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ` +
    `ON CONFLICT (${col.streamId}, ${col.streamVersion}) WHERE ${col.streamId} IS NOT NULL DO NOTHING`;

  const latestSql =
    `SELECT max(${col.streamVersion}) AS v FROM ${table} ` +
    `WHERE ${col.streamId} = $1 AND ${col.eventType} = ANY($2)`;

  const readSql =
    `SELECT ${col.id} AS id, ${col.eventType} AS event_type, ${col.payload} AS payload, ` +
    `${col.occurredAt} AS occurred_at, ${col.streamId} AS stream_id, ${col.streamVersion} AS stream_version ` +
    `FROM ${table} WHERE ${col.streamId} = $1 AND ${col.streamVersion} > $2 ` +
    `ORDER BY ${col.streamVersion}`;

  return {
    async append({ streamId, expectedVersion, entries, client }) {
      const queryable = client as QueryableClient;
      for (const [i, entry] of entries.entries()) {
        entry.eventLogId = idFactory();
        const result = (await queryable.query(insertSql, [
          entry.eventLogId,
          entry.event.eventType,
          JSON.stringify(entry.event.data),
          JSON.stringify(entry.meta.actor),
          entry.meta.hop,
          entry.meta.causationEventId ?? null,
          entry.event.occurredAt,
          streamId,
          expectedVersion + i + 1,
        ])) as { rowCount?: number | null };
        if (result.rowCount === 0) {
          // lost the optimistic race — the caller's tx will roll back the
          // earlier inserts of this batch along with everything else
          return err(
            new StaleStreamError(
              `stream ${streamId}: version ${expectedVersion + i + 1} already exists`,
            ),
          );
        }
      }
      return ok(undefined);
    },

    async latestVersionOf(streamId, eventTypes, client) {
      const result = (await (client as QueryableClient).query(latestSql, [
        streamId,
        eventTypes,
      ])) as {
        rows: { v: number | string | null }[];
      };
      const version = result.rows[0]?.v;
      return version == null ? undefined : Number(version);
    },

    async readStream(streamId, client, fromVersion = 0) {
      const queryable = client as QueryableClient;
      const result = (await queryable.query(readSql, [streamId, fromVersion])) as {
        rows: {
          id: string;
          event_type: string;
          payload: Record<string, unknown> | string;
          occurred_at: Date | string;
          stream_id: string;
          stream_version: number;
        }[];
      };
      return result.rows.map((row): StoredEvent => ({
        streamId: row.stream_id,
        streamVersion: row.stream_version,
        eventType: row.event_type,
        data:
          typeof row.payload === 'string'
            ? (JSON.parse(row.payload) as Record<string, unknown>)
            : row.payload,
        occurredAt: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
        eventLogId: row.id,
      }));
    },
  };
}
