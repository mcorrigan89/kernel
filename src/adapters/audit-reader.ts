// ═══ Audit-reader adapter: the event_log table, read-side ═══════════════════
//
// Same posture as every pg adapter: raw SQL, schema as explicit config,
// identifiers validated — the same column vocabulary pgEventLogWriter
// writes. One addition unique to the read side: TENANCY SCOPING.
//
// The kernel's core log schema has no tenant column — apps that need one
// extend the table (and typically their EventLogWriter). The reader mirrors
// that through `scopes`: each entry maps a payload key (an identity field
// the bus injected — the caller can't forge it) onto a column:
//
//   pgAuditReader({ client: pool, scopes: [{ column: 'organization_id', payloadKey: 'organizationId' }] })
//   // every query gains: AND organization_id = $n  (from payload.organizationId)
//
// Unscoped (no `scopes`) is legitimate for single-tenant apps — but it is a
// choice you make explicitly, not a default you forgot.

import type { AuditListArgs, AuditLogReader, AuditRow } from '../audit/reader.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`audit-reader: invalid SQL identifier '${name}'`);
  return name;
}

export interface PgAuditReaderOptions {
  /** your non-transactional client/pool (queries are reads) */
  client: QueryableClient;
  /** default 'event_log' */
  table?: string;
  columns?: {
    id?: string;
    eventType?: string;
    payload?: string;
    actor?: string;
    hop?: string;
    causationEventId?: string;
    occurredAt?: string;
  };
  /** tenancy: identity fields (from the dispatched payload) → columns */
  scopes?: { column: string; payloadKey: string }[];
}

interface RawRow {
  id: string;
  event_type: string;
  payload: Record<string, unknown> | string;
  actor: Record<string, unknown> | string;
  hop: number;
  causation_event_id: string | null;
  occurred_at: Date | string;
}

export function pgAuditReader(options: PgAuditReaderOptions): AuditLogReader {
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
  const scopes = (options.scopes ?? []).map((scope) => ({
    column: identifier(scope.column),
    payloadKey: scope.payloadKey,
  }));
  const selectList =
    `${col.id} AS id, ${col.eventType} AS event_type, ${col.payload} AS payload, ` +
    `${col.actor} AS actor, ${col.hop} AS hop, ${col.causationEventId} AS causation_event_id, ` +
    `${col.occurredAt} AS occurred_at`;

  function scoped(payload: Record<string, unknown>, params: unknown[]): string {
    let where = '';
    for (const scope of scopes) {
      params.push(payload[scope.payloadKey] ?? null);
      where += ` AND ${scope.column} = $${params.length}`;
    }
    return where;
  }

  function toRow(raw: RawRow): AuditRow {
    const parse = (value: Record<string, unknown> | string) =>
      typeof value === 'string' ? (JSON.parse(value) as Record<string, unknown>) : value;
    return {
      id: raw.id,
      eventType: raw.event_type,
      occurredAt: raw.occurred_at instanceof Date ? raw.occurred_at : new Date(raw.occurred_at),
      actor: parse(raw.actor) as AuditRow['actor'],
      hop: raw.hop,
      causationEventId: raw.causation_event_id,
      data: parse(raw.payload),
    };
  }

  return {
    async list(args: AuditListArgs, payload) {
      const params: unknown[] = [];
      let where = 'WHERE true';
      where += scoped(payload, params);
      if (args.eventType) {
        params.push(args.eventType);
        where += ` AND ${col.eventType} = $${params.length}`;
      }
      if (args.actorType) {
        // actor is jsonb: {"type": "user", ...}
        params.push(args.actorType);
        where += ` AND ${col.actor}->>'type' = $${params.length}`;
      }
      if (args.from) {
        params.push(args.from);
        where += ` AND ${col.occurredAt} >= $${params.length}`;
      }
      if (args.to) {
        params.push(args.to);
        where += ` AND ${col.occurredAt} < $${params.length}`; // module hands an exclusive bound
      }
      if (args.before) {
        params.push(args.before.occurredAt, args.before.id);
        where += ` AND (${col.occurredAt}, ${col.id}) < ($${params.length - 1}, $${params.length})`;
      }
      params.push(args.limit);
      const sql =
        `SELECT ${selectList} FROM ${table} ${where} ` +
        `ORDER BY ${col.occurredAt} DESC, ${col.id} DESC LIMIT $${params.length}`;
      const result = (await options.client.query(sql, params)) as { rows: RawRow[] };
      return result.rows.map(toRow);
    },

    async byId(id, payload) {
      const params: unknown[] = [id];
      const sql =
        `SELECT ${selectList} FROM ${table} WHERE ${col.id} = $1` + scoped(payload, params);
      const result = (await options.client.query(sql, params)) as { rows: RawRow[] };
      return result.rows[0] ? toRow(result.rows[0]) : undefined;
    },

    async causedBy(id, payload) {
      const params: unknown[] = [id];
      const sql =
        `SELECT ${selectList} FROM ${table} WHERE ${col.causationEventId} = $1` +
        scoped(payload, params) +
        ` ORDER BY ${col.occurredAt} ASC, ${col.id} ASC`;
      const result = (await options.client.query(sql, params)) as { rows: RawRow[] };
      return result.rows.map(toRow);
    },

    async count(args, payload) {
      const params: unknown[] = [];
      let where = 'WHERE true';
      where += scoped(payload, params);
      if (args.eventType) {
        params.push(args.eventType);
        where += ` AND ${col.eventType} = $${params.length}`;
      }
      if (args.actorType) {
        params.push(args.actorType);
        where += ` AND ${col.actor}->>'type' = $${params.length}`;
      }
      if (args.from) {
        params.push(args.from);
        where += ` AND ${col.occurredAt} >= $${params.length}`;
      }
      if (args.to) {
        params.push(args.to);
        where += ` AND ${col.occurredAt} < $${params.length}`;
      }
      const sql = `SELECT count(*)::int AS n FROM ${table} ${where}`;
      const result = (await options.client.query(sql, params)) as { rows: { n: number }[] };
      return result.rows[0]?.n ?? 0;
    },

    async eventTypes(payload) {
      const params: unknown[] = [];
      const where = 'WHERE true' + scoped(payload, params);
      const sql = `SELECT DISTINCT ${col.eventType} AS event_type FROM ${table} ${where} ORDER BY event_type`;
      const result = (await options.client.query(sql, params)) as {
        rows: { event_type: string }[];
      };
      return result.rows.map((row) => row.event_type);
    },
  };
}
