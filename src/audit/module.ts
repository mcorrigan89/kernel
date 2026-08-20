// ═══ auditModule: the first PACKAGED DOMAIN ═════════════════════════════════
//
// A package cannot ship ready-made messages — messages are minted by the
// APP's kit (createMessageKit bakes in the identity schema, and with it the
// injection the whole security model rides on). A package shipping its own
// kit would fork that invariant. So a packaged domain ships as a FACTORY:
// the app hands its kit in, the package mints the messages through it at
// composition time, and everything comes out native — identity injection,
// entitlements, catalog registration.
//
// The payoff is what happens automatically: because these queries land in
// the app's catalog, an installed audit domain appears in EVERY derived
// surface — agent tools (with the .describe() glossaries below), MCP,
// entitlement-gated routes — with zero integration beyond the factory call.
//
//   const audit = auditModule({ kit, reader: pgAuditReader(pool) });
//   composeModules(buses, [...yourModules, audit.module]);
//   // transports dispatch audit.messages.AuditListQuery like any message
//
// Call it ONCE per app: a second call mints duplicate catalog names and the
// startup duplicate-registration throw catches it.

import { err, ok } from 'neverthrow';
import { z } from 'zod';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { defineModule, type KernelModule } from '../module.js';
import type { MessageKit } from '../messages.js';
import {
  AuditEventNotFound,
  auditEntryDTO,
  type AuditEntry,
  type AuditLogReader,
  type AuditRow,
} from './reader.js';

/** what auditModule needs of a summarizer — EventSummarizerRegistry
 *  satisfies it; so does anything with the same describe() */
export interface SummaryProvider {
  describe(eventType: string, payload: Record<string, unknown>): string;
}

export const auditListInput = z.object({
  eventType: z.string().optional().describe("Filter to one event type, e.g. 'invoices.sent'"),
  actorType: z
    .string()
    .optional()
    .describe("Filter to one actor kind: 'user', 'rule', 'agent', 'system', …"),
  cursor: z.string().optional().describe('Opaque cursor from the previous page'),
  limit: z.int().min(1).max(200).default(50).describe('Page size (newest first)'),
});

export const auditPageDTO = z.object({
  entries: z.array(auditEntryDTO).describe('Log entries, newest first'),
  nextCursor: z
    .string()
    .nullable()
    .describe('Pass back as `cursor` for the next page; null = no more'),
});

export const auditExplainInput = z.object({
  eventId: z.string().describe('The event-log row id to explain'),
});

export const auditExplainOutput = z.object({
  target: auditEntryDTO.describe('The event being explained'),
  causes: z
    .array(auditEntryDTO)
    .describe('The causal chain UP from the target, nearest cause first, ending at the root'),
  consequences: z
    .array(auditEntryDTO.extend({ depth: z.int().describe('Steps below the target (1 = direct)') }))
    .describe('Everything the target caused, breadth-first — follow causationEventId for the tree'),
});

export interface AuditModuleOptions {
  /** the APP's message kit — the factory mints its queries through it */
  kit: Pick<MessageKit<Record<string, unknown>>, 'query'>;
  reader: AuditLogReader;
  /** entitlement key (default 'audit') */
  module?: string;
  /** role permission required (default 'audit:read') */
  permission?: string;
  /** catalog names, overridable for collision avoidance */
  names?: { list?: string; explain?: string };
  /** one-line event descriptions (typically the app's
   *  EventSummarizerRegistry, filled by modules via m.summaries). Without
   *  it, `summary` falls back to the event type. */
  summarizer?: SummaryProvider;
  /** extra list filters merged into audit.list's input — e.g. an app's
   *  `subjectId: z.uuid().optional()`. Same contract as identity: values
   *  reach your reader through the `payload` argument and the package never
   *  interprets them — your adapter knows which columns they scope. Without
   *  this, an app-specific filter would be STRIPPED at parse time and
   *  silently return the unfiltered page. */
  extendListInput?: z.ZodRawShape;
  /** explain() traversal caps — ancestors is also the cycle backstop */
  maxAncestors?: number;
  maxConsequenceDepth?: number;
  maxConsequences?: number;
}

function makeToDTO(summarizer: SummaryProvider | undefined) {
  // AuditRow keeps its fields `unknown`-typed (readers hand over raw rows);
  // the DTO narrows them to JSON — true by construction, the values came out
  // of a json column — so every surface downstream can prove serializability
  return (row: AuditRow): AuditEntry => ({
    id: row.id,
    eventType: row.eventType,
    occurredAt: row.occurredAt.toISOString(),
    actor: row.actor as AuditEntry['actor'],
    hop: row.hop,
    causationEventId: row.causationEventId,
    data: row.data as AuditEntry['data'],
    // summarizers see `data` only — never `transient` — so a description can
    // never resurface what the audit trail deliberately did not keep
    summary: summarizer ? summarizer.describe(row.eventType, row.data) : row.eventType,
  });
}

export function auditModule(options: AuditModuleOptions) {
  const { kit, reader } = options;
  const moduleKey = options.module ?? 'audit';
  const permission = options.permission ?? 'audit:read';
  const toDTO = makeToDTO(options.summarizer);
  const maxAncestors = options.maxAncestors ?? 25;
  const maxDepth = options.maxConsequenceDepth ?? 5;
  const maxConsequences = options.maxConsequences ?? 100;
  // extension only ADDS fields, so the base type stays honest for the
  // handler; the extras exist at runtime and reach the reader via payload
  const listInput = (
    options.extendListInput ? auditListInput.extend(options.extendListInput) : auditListInput
  ) as typeof auditListInput;

  // messages minted HERE, through the app's kit — identity injection and
  // catalog registration come out exactly as if the app had defined these
  class AuditListQuery extends kit.query({
    name: options.names?.list ?? 'audit.list',
    module: moduleKey,
    permission,
    description:
      'Page through the event log, newest first: every state change with who did it (actor), how deep in a ' +
      'reaction chain (hop), and what caused it (causationEventId). Use for "what happened recently", "what ' +
      'did this user/rule/agent do", or any activity review.',
    input: listInput,
    output: auditPageDTO,
    agent: { expose: true, ruleAction: false },
  }) {}

  class AuditExplainQuery extends kit.query({
    name: options.names?.explain ?? 'audit.explain',
    module: moduleKey,
    permission,
    description:
      'Explain one event: the causal chain that led to it (up to the root action) and everything it caused ' +
      '(the consequence tree). Use for "why did this happen" or "what did this trigger".',
    input: auditExplainInput,
    output: auditExplainOutput,
    agent: { expose: true, ruleAction: false },
  }) {}

  const module: KernelModule = defineModule(moduleKey, (m) => {
    // the packaged domain declares its module + permissions; ROLE grants are
    // the app's (a package never knows your role vocabulary)
    m.entitlements((registry) => registry.declareModule(moduleKey).declarePermissions(permission));
    m.query(AuditListQuery, () => ({
      async handle(msg: InstanceType<typeof AuditListQuery>) {
        const { eventType, actorType, cursor, limit } = msg.payload;
        const decoded = decodeCursor(cursor); // malformed → null → first page
        const rows = await reader.list(
          {
            eventType,
            actorType,
            before: decoded ? { occurredAt: decoded.createdAt, id: decoded.id } : undefined,
            limit: limit + 1, // one extra row = "there is a next page"
          },
          msg.payload,
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        return ok({
          entries: page.map(toDTO),
          nextCursor: rows.length > limit && last ? encodeCursor(last.occurredAt, last.id) : null,
        });
      },
    }));

    m.query(AuditExplainQuery, () => ({
      async handle(msg: InstanceType<typeof AuditExplainQuery>) {
        const target = await reader.byId(msg.payload.eventId, msg.payload);
        if (!target) return err(new AuditEventNotFound(`event ${msg.payload.eventId} not found`));

        // UP: follow causation to the root — the seen-set is the cycle
        // guard (a corrupted log must never hang the explainer)
        const causes: AuditEntry[] = [];
        const seen = new Set([target.id]);
        let cursor = target.causationEventId;
        while (cursor && !seen.has(cursor) && causes.length < maxAncestors) {
          seen.add(cursor);
          const cause = await reader.byId(cursor, msg.payload);
          if (!cause) break; // archived/pruned ancestor — chain ends honestly
          causes.push(toDTO(cause));
          cursor = cause.causationEventId;
        }

        // DOWN: breadth-first over causedBy, capped in depth and total —
        // an event that caused a storm explains as "the first N of it"
        const consequences: (AuditEntry & { depth: number })[] = [];
        let frontier = [{ id: target.id, depth: 0 }];
        while (frontier.length > 0 && consequences.length < maxConsequences) {
          const next: typeof frontier = [];
          for (const node of frontier) {
            if (node.depth >= maxDepth) continue;
            for (const child of await reader.causedBy(node.id, msg.payload)) {
              if (seen.has(child.id) || consequences.length >= maxConsequences) continue;
              seen.add(child.id);
              consequences.push({ ...toDTO(child), depth: node.depth + 1 });
              next.push({ id: child.id, depth: node.depth + 1 });
            }
          }
          frontier = next;
        }

        return ok({ target: toDTO(target), causes, consequences });
      },
    }));
  });

  return {
    module,
    /** transports dispatch these like any app message */
    messages: { AuditListQuery, AuditExplainQuery },
  };
}
