// ═══ The audit reader seam + the package-owned DTOs ═════════════════════════
//
// The audit surface READS what everything else writes: the event log. Its
// entry shape is therefore the one DTO a package can legitimately own — an
// audit entry IS the kernel's log schema (actor, hop, causation), not an
// app invention. Apps that extended their log table surface the extras
// through the reader; the core shape stays the package's.
//
// TENANCY without knowing identity fields: the reader methods receive the
// dispatching message's full PAYLOAD (wire input + the bus-injected
// identity, opaque to this package). Your reader implementation knows which
// keys scope it ('organizationId'? 'tenantId'?) — the package orchestrates,
// the app interprets. Same identity-blindness as the rules engine.

import { z } from 'zod';
import { DomainError } from '../domain/error.js';

export class AuditEventNotFound extends DomainError {
  readonly code = 'audit.event_not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That event could not be found.';
}

/** One event-log row, audit-shaped. occurredAt travels as an ISO string so
 *  the DTO renders cleanly through every surface (JSON schemas for agent/MCP
 *  tools can't represent Date). */
export const auditEntryDTO = z.object({
  id: z.string().describe('The event-log row id — the causation key other entries point at'),
  eventType: z.string().describe("The domain event type, e.g. 'invoices.sent'"),
  occurredAt: z.iso.datetime().describe('When the event occurred (ISO 8601)'),
  actor: z
    .looseObject({ type: z.string() })
    .describe("Who caused it: { type: 'user' | 'rule' | 'agent' | …, …ids }"),
  hop: z.int().describe('Reaction-chain depth: 0 = a direct action, 1+ = a consequence'),
  causationEventId: z
    .string()
    .nullable()
    .describe('The event that caused this one (null = a root cause)'),
  data: z.record(z.string(), z.unknown()).describe('The event payload as logged'),
  summary: z
    .string()
    .describe('One-line human description — from the app’s summarizer registry, or the event type'),
});

export type AuditEntry = z.output<typeof auditEntryDTO>;

/** the raw row shape readers return — Dates stay Dates here; handlers
 *  convert at the DTO boundary */
export interface AuditRow {
  id: string;
  eventType: string;
  occurredAt: Date;
  actor: Record<string, unknown> & { type: string };
  hop: number;
  causationEventId: string | null;
  data: Record<string, unknown>;
}

export interface AuditListArgs {
  /** newest-first keyset position from the previous page's cursor */
  before?: { occurredAt: Date; id: string } | undefined;
  limit: number;
  eventType?: string | undefined;
  actorType?: string | undefined;
}

/** YOUR adapter (or the shipped pgAuditReader / memoryAuditReader): how the
 *  audit queries reach the log. Every method receives `payload` — the full
 *  dispatched payload including the app's identity fields — for scoping. */
export interface AuditLogReader {
  /** newest-first page; return up to `limit` rows matching the filters */
  list(args: AuditListArgs, payload: Record<string, unknown>): Promise<AuditRow[]>;
  byId(id: string, payload: Record<string, unknown>): Promise<AuditRow | undefined>;
  /** direct consequences: rows whose causationEventId = id, oldest first */
  causedBy(id: string, payload: Record<string, unknown>): Promise<AuditRow[]>;
}

/** In-memory reader for tests and demos — push AuditRows into `rows`.
 *  Unscoped on purpose (tests own their data); real adapters scope. */
export function memoryAuditReader(): AuditLogReader & { rows: AuditRow[] } {
  const rows: AuditRow[] = [];
  const newestFirst = (a: AuditRow, b: AuditRow) =>
    b.occurredAt.getTime() - a.occurredAt.getTime() || b.id.localeCompare(a.id);
  return {
    rows,
    async list(args) {
      return rows
        .filter((row) => (args.eventType ? row.eventType === args.eventType : true))
        .filter((row) => (args.actorType ? row.actor.type === args.actorType : true))
        .filter((row) =>
          args.before
            ? row.occurredAt.getTime() < args.before.occurredAt.getTime() ||
              (row.occurredAt.getTime() === args.before.occurredAt.getTime() &&
                row.id < args.before.id)
            : true,
        )
        .sort(newestFirst)
        .slice(0, args.limit);
    },
    async byId(id) {
      return rows.find((row) => row.id === id);
    },
    async causedBy(id) {
      return rows
        .filter((row) => row.causationEventId === id)
        .sort(
          (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id),
        );
    },
  };
}
