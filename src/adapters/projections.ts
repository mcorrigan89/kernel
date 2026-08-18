// ═══ Projection adapters: the ordered log read + the checkpoint table ═══════
//
// Same posture as every pg adapter here: raw SQL, schema as explicit config,
// identifiers validated. Two pieces:
//
// pgEventLogSource — reads the log in POSITION order. The event_log table
// gains a global cursor (safe on a live table; existing rows get numbered):
//
//   ALTER TABLE event_log ADD COLUMN position bigserial;
//   CREATE INDEX event_log_position_idx ON event_log (position);
//
// THE COMMIT-ORDER CAVEAT, honestly: bigserial values are assigned at
// insert, but transactions COMMIT out of order — position 1042 can become
// visible before 1041. A reader that races right up to the newest row can
// advance past a hole that fills in later, silently skipping the event. The
// standard mitigation is a safety lag: only read rows older than a small
// window (default 3s, via created_at). The trade: a command transaction
// that stays open LONGER than the lag can still be skipped — keep command
// transactions short (they should be anyway) or raise safetyLagMs. This is
// the known cost of polling a bigserial log; it buys exactly-once folding
// with nothing but Postgres.
//
// pgProjectionCheckpoints — one row per projection:
//
//   CREATE TABLE projection_checkpoints (
//     name       text PRIMARY KEY,
//     position   bigint NOT NULL,
//     updated_at timestamptz NOT NULL DEFAULT now()
//   );

import type {
  EventLogSource,
  LoggedEvent,
  ProjectionCheckpointStore,
} from '../projections/projection.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`projections: invalid SQL identifier '${name}'`);
  return name;
}

export interface PgEventLogSourceOptions {
  /** default 'event_log' */
  table?: string;
  columns?: {
    position?: string;
    id?: string;
    eventType?: string;
    payload?: string;
    actor?: string;
    hop?: string;
    causationEventId?: string;
    occurredAt?: string;
    createdAt?: string;
  };
  /** only read rows at least this old — the commit-order safety window
   *  (default 3000). See the header comment before lowering it. */
  safetyLagMs?: number;
}

export function pgEventLogSource(options: PgEventLogSourceOptions = {}): EventLogSource {
  const table = identifier(options.table ?? 'event_log');
  const col = {
    position: identifier(options.columns?.position ?? 'position'),
    id: identifier(options.columns?.id ?? 'id'),
    eventType: identifier(options.columns?.eventType ?? 'event_type'),
    payload: identifier(options.columns?.payload ?? 'payload'),
    actor: identifier(options.columns?.actor ?? 'actor'),
    hop: identifier(options.columns?.hop ?? 'hop'),
    causationEventId: identifier(options.columns?.causationEventId ?? 'causation_event_id'),
    occurredAt: identifier(options.columns?.occurredAt ?? 'occurred_at'),
    createdAt: identifier(options.columns?.createdAt ?? 'created_at'),
  };
  const lagMs = Math.max(0, Math.floor(options.safetyLagMs ?? 3_000));

  const sql =
    `SELECT ${col.position} AS position, ${col.id} AS id, ${col.eventType} AS event_type, ` +
    `${col.payload} AS payload, ${col.actor} AS actor, ${col.hop} AS hop, ` +
    `${col.causationEventId} AS causation_event_id, ${col.occurredAt} AS occurred_at ` +
    `FROM ${table} ` +
    `WHERE ${col.position} > $1 AND ${col.createdAt} < now() - interval '${lagMs} milliseconds' ` +
    `ORDER BY ${col.position} LIMIT $2`;

  return {
    async readAfter(position, limit, client) {
      const result = (await (client as QueryableClient).query(sql, [position, limit])) as {
        rows: {
          position: number | string;
          id: string;
          event_type: string;
          payload: Record<string, unknown> | string;
          actor: unknown;
          hop: number | null;
          causation_event_id: string | null;
          occurred_at: Date | string;
        }[];
      };
      return result.rows.map(
        (row): LoggedEvent => ({
          position: Number(row.position),
          eventLogId: row.id,
          eventType: row.event_type,
          data:
            typeof row.payload === 'string'
              ? (JSON.parse(row.payload) as Record<string, unknown>)
              : row.payload,
          occurredAt: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
          actor: typeof row.actor === 'string' ? JSON.parse(row.actor) : row.actor,
          hop: row.hop ?? undefined,
          causationEventId: row.causation_event_id ?? undefined,
        }),
      );
    },
  };
}

export interface PgProjectionCheckpointsOptions {
  /** default 'projection_checkpoints' */
  table?: string;
  columns?: { name?: string; position?: string; updatedAt?: string };
}

export function pgProjectionCheckpoints(
  options: PgProjectionCheckpointsOptions = {},
): ProjectionCheckpointStore {
  const table = identifier(options.table ?? 'projection_checkpoints');
  const col = {
    name: identifier(options.columns?.name ?? 'name'),
    position: identifier(options.columns?.position ?? 'position'),
    updatedAt: identifier(options.columns?.updatedAt ?? 'updated_at'),
  };

  const getSql = `SELECT ${col.position} AS position FROM ${table} WHERE ${col.name} = $1`;
  const setSql =
    `INSERT INTO ${table} (${col.name}, ${col.position}, ${col.updatedAt}) VALUES ($1, $2, now()) ` +
    `ON CONFLICT (${col.name}) DO UPDATE SET ${col.position} = EXCLUDED.${col.position}, ${col.updatedAt} = now()`;

  return {
    async get(name, client) {
      const result = (await (client as QueryableClient).query(getSql, [name])) as {
        rows: { position: number | string }[];
      };
      const row = result.rows[0];
      return row ? Number(row.position) : 0;
    },
    async set(name, position, client) {
      await (client as QueryableClient).query(setSql, [name, position]);
    },
  };
}
