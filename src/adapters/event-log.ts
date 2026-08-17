// ═══ Event-log writer adapter: raw SQL, schema as config ════════════════════
//
// EventLogWriter is the kernel's persistence seam for events — and unlike
// transactions, what it writes is YOUR schema: table name, column names,
// model shapes. Shipping ORM writers would dictate that schema by stealth
// (a prisma adapter must assume a model name and columns), so ORM writers
// stay ~15 lines of app code (recipes in the README). The one adapter that
// CAN ship without opinions is raw SQL, because here the schema is
// explicit configuration.
//
// Works against anything with the pg query(sql, params) shape — the same
// PgClientLike the pgTransactions adapter yields, so the two compose: inside
// a command, `client` is the checked-out transaction connection and the
// INSERT rides the same BEGIN/COMMIT as your state writes.

import type { EventLogWriter, PendingEvent } from '../events/event-bus.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface PgEventLogColumns {
  id?: string;
  eventType?: string;
  payload?: string;
  actor?: string;
  hop?: string;
  causationEventId?: string;
  occurredAt?: string;
}

export interface PgEventLogWriterOptions {
  /** default 'event_log' */
  table?: string;
  /** override any column name; defaults are snake_case of the field */
  columns?: PgEventLogColumns;
  /** row-id factory — default crypto.randomUUID(). Ids are assigned BEFORE
   *  insert so delivery can hand subscribers the row id (the causation link). */
  idFactory?: () => string;
}

// table/column names are interpolated into SQL (they can't be parameters) —
// so they are validated as plain identifiers. Config is developer-supplied,
// but a typo'd "col; DROP TABLE" failing loudly beats it failing weirdly.
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`event-log: invalid SQL identifier '${name}'`);
  return name;
}

/**
 * const logWriter = pgEventLogWriter();                       // event_log, snake_case
 * const logWriter = pgEventLogWriter({ table: 'audit_events' });
 *
 * Suggested DDL (adjust types to taste — jsonb for payload/actor):
 *
 *   CREATE TABLE event_log (
 *     id                 uuid PRIMARY KEY,
 *     event_type         text NOT NULL,
 *     payload            jsonb NOT NULL,
 *     actor              jsonb NOT NULL,
 *     hop                int  NOT NULL DEFAULT 0,
 *     causation_event_id uuid,
 *     occurred_at        timestamptz NOT NULL,
 *     created_at         timestamptz NOT NULL DEFAULT now()
 *   );
 *   CREATE INDEX ON event_log (event_type);
 *   CREATE INDEX ON event_log (causation_event_id);
 */
export function pgEventLogWriter(options: PgEventLogWriterOptions = {}): EventLogWriter {
  const table = identifier(options.table ?? 'event_log');
  const col = {
    id: identifier(options.columns?.id ?? 'id'),
    eventType: identifier(options.columns?.eventType ?? 'event_type'),
    payload: identifier(options.columns?.payload ?? 'payload'),
    actor: identifier(options.columns?.actor ?? 'actor'),
    hop: identifier(options.columns?.hop ?? 'hop'),
    causationEventId: identifier(options.columns?.causationEventId ?? 'causation_event_id'),
    occurredAt: identifier(options.columns?.occurredAt ?? 'occurred_at'),
  };
  const idFactory = options.idFactory ?? (() => crypto.randomUUID());

  const sql =
    `INSERT INTO ${table} ` +
    `(${col.id}, ${col.eventType}, ${col.payload}, ${col.actor}, ${col.hop}, ${col.causationEventId}, ${col.occurredAt}) ` +
    `VALUES ($1, $2, $3, $4, $5, $6, $7)`;

  return {
    async write(entries: PendingEvent[], client: unknown) {
      const queryable = client as QueryableClient;
      for (const entry of entries) {
        entry.eventLogId = idFactory();
        // payload/actor stringified explicitly — portable across drivers
        // whose parameter serialization differs (jsonb accepts string input)
        await queryable.query(sql, [
          entry.eventLogId,
          entry.event.eventType,
          JSON.stringify(entry.event.data),
          JSON.stringify(entry.meta.actor),
          entry.meta.hop,
          entry.meta.causationEventId ?? null,
          entry.event.occurredAt,
        ]);
      }
    },
  };
}
