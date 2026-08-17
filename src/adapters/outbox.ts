// Raw-SQL outbox store — pairs with pgEventLogWriter (default column names
// align) and pgTransactions. claimDue uses FOR UPDATE SKIP LOCKED, so any
// number of dispatcher instances can poll the same table without
// double-claiming; a claim pushes next_attempt_at forward by the lease, so a
// crashed dispatcher's claims become due again on their own.
//
// Suggested DDL (deliveries; event_log DDL lives in event-log.ts):
//
//   CREATE TABLE event_deliveries (
//     event_log_id    uuid NOT NULL,
//     subscriber      text NOT NULL,
//     status          text NOT NULL DEFAULT 'pending',  -- pending|delivered|failed
//     attempts        int  NOT NULL DEFAULT 0,
//     next_attempt_at timestamptz NOT NULL,
//     last_error      text,
//     delivered_at    timestamptz,
//     PRIMARY KEY (event_log_id, subscriber)
//   );
//   CREATE INDEX ON event_deliveries (status, next_attempt_at);

import type { ClaimedDelivery, OutboxEntry, OutboxStore } from '../events/durable-bus.js';
import type { EventMeta } from '../events/event-bus.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<{ rows?: unknown[] } | unknown>;
}

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`outbox: invalid SQL identifier '${name}'`);
  return name;
}

export interface PgOutboxStoreOptions {
  /** the queryable used OUTSIDE the publish tx (claims + marks) */
  client: QueryableClient;
  /** default 'event_deliveries' */
  deliveriesTable?: string;
  /** default 'event_log' — column names must match pgEventLogWriter defaults */
  eventLogTable?: string;
}

interface EventLogRow {
  id: string;
  event_type: string;
  payload: string | Record<string, unknown>;
  actor: string | Record<string, unknown>;
  hop: number;
  causation_event_id: string | null;
  occurred_at: string | Date;
}

interface DeliveryRow {
  event_log_id: string;
  subscriber: string;
  attempts: number;
}

export function pgOutboxStore(options: PgOutboxStoreOptions): OutboxStore {
  const deliveries = identifier(options.deliveriesTable ?? 'event_deliveries');
  const eventLog = identifier(options.eventLogTable ?? 'event_log');
  const root = options.client;

  return {
    // enqueue runs on the PUBLISH transaction's client — atomic with the log
    async enqueue(entries: OutboxEntry[], client: unknown) {
      if (entries.length === 0) return;
      const values: string[] = [];
      const params: unknown[] = [];
      entries.forEach((entry, i) => {
        values.push(`($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`);
        params.push(entry.eventLogId, entry.subscriber, entry.notBefore);
      });
      await (client as QueryableClient).query(
        `INSERT INTO ${deliveries} (event_log_id, subscriber, next_attempt_at) VALUES ${values.join(', ')}`,
        params,
      );
    },

    async claimDue(limit, now, leaseMs) {
      const lease = new Date(now.getTime() + leaseMs);
      const claimed = (await root.query(
        `WITH picked AS (
           SELECT event_log_id, subscriber FROM ${deliveries}
           WHERE status = 'pending' AND next_attempt_at <= $1
           ORDER BY next_attempt_at
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${deliveries} d SET next_attempt_at = $3
         FROM picked
         WHERE d.event_log_id = picked.event_log_id AND d.subscriber = picked.subscriber
         RETURNING d.event_log_id, d.subscriber, d.attempts`,
        [now, limit, lease],
      )) as { rows?: DeliveryRow[] };
      const rows = claimed.rows ?? [];
      if (rows.length === 0) return [];

      const events = (await root.query(
        `SELECT id, event_type, payload, actor, hop, causation_event_id, occurred_at
         FROM ${eventLog} WHERE id = ANY($1)`,
        [rows.map((r) => r.event_log_id)],
      )) as { rows?: EventLogRow[] };
      const byId = new Map((events.rows ?? []).map((e) => [e.id, e]));

      return rows.flatMap((row): ClaimedDelivery[] => {
        const event = byId.get(row.event_log_id);
        if (!event) return []; // log row vanished — nothing to redeliver
        const meta: EventMeta = {
          actor: parseJson(event.actor) as EventMeta['actor'],
          hop: event.hop,
          causationEventId: event.causation_event_id ?? undefined,
        };
        return [
          {
            eventLogId: row.event_log_id,
            subscriber: row.subscriber,
            attempts: row.attempts,
            eventType: event.event_type,
            data: parseJson(event.payload),
            occurredAt: new Date(event.occurred_at),
            meta,
          },
        ];
      });
    },

    async markDelivered(eventLogId, subscriber) {
      await root.query(
        `UPDATE ${deliveries} SET status = 'delivered', delivered_at = now()
         WHERE event_log_id = $1 AND subscriber = $2`,
        [eventLogId, subscriber],
      );
    },

    async markFailed(eventLogId, subscriber, error, nextAttemptAt) {
      await root.query(
        `UPDATE ${deliveries}
         SET attempts = attempts + 1, last_error = $3,
             status = CASE WHEN $4::timestamptz IS NULL THEN 'failed' ELSE 'pending' END,
             next_attempt_at = COALESCE($4::timestamptz, next_attempt_at)
         WHERE event_log_id = $1 AND subscriber = $2`,
        [eventLogId, subscriber, error, nextAttemptAt],
      );
    },
  };
}

function parseJson(value: string | Record<string, unknown>): Record<string, unknown> {
  return typeof value === 'string' ? (JSON.parse(value) as Record<string, unknown>) : value;
}
