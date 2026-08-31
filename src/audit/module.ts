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
  from: z.iso.date().optional().describe('Only events on or after this date (YYYY-MM-DD, UTC)'),
  to: z.iso
    .date()
    .optional()
    .describe('Only events on or before this date (YYYY-MM-DD, UTC, inclusive)'),
  cursor: z.string().optional().describe('Opaque cursor from the previous page'),
  limit: z.int().min(1).max(200).default(50).describe('Page size (newest first)'),
});

export const auditPageDTO = z.object({
  entries: z.array(auditEntryDTO).describe('Log entries, newest first'),
  nextCursor: z
    .string()
    .nullable()
    .describe('Pass back as `cursor` for the next page; null = no more'),
  total: z
    .int()
    .nullable()
    .describe('Total entries matching the filters — null when the reader does not count'),
});

export const auditEventTypesOutput = z
  .array(z.string())
  .describe('Every distinct event type this scope has logged, sorted');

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
  names?: { list?: string; explain?: string; eventTypes?: string };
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
  /** extra per-entry fields merged into the entry DTO (list AND explain) —
   *  the output-side twin of extendListInput. Values come from `enrich`;
   *  declaring them here is what keeps them from being STRIPPED by output
   *  schemas and what documents them to agent/MCP surfaces. */
  extendEntryDTO?: z.ZodRawShape;
  /** ONE batch call per response with every row about to be returned —
   *  resolve display data the log rows can't carry (actor display names,
   *  subject identifiers, lookup-dependent summaries) and return extras per
   *  row id. Extras merge OVER the base entry, so returning `summary`
   *  overrides the summarizer's line. Rows absent from the map pass through
   *  unchanged. This seam is why an app with a rich audit UI can still use
   *  the packaged module: the package orchestrates, the app decorates. */
  enrich?: (
    rows: AuditRow[],
    payload: Record<string, unknown>,
  ) => Promise<Map<string, Record<string, unknown>>>;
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
  // extension only ADDS fields here too — handlers keep the base type; the
  // extras exist at runtime (via enrich) and in the derived schemas
  const entryDTO = options.extendEntryDTO
    ? auditEntryDTO.extend(options.extendEntryDTO)
    : auditEntryDTO;
  const pageDTO = auditPageDTO.extend({ entries: z.array(entryDTO) }) as typeof auditPageDTO;
  const explainOutput = auditExplainOutput.extend({
    target: entryDTO,
    causes: z.array(entryDTO),
    consequences: z.array(entryDTO.extend({ depth: z.int() })),
  }) as typeof auditExplainOutput;

  /** apply the app's batch decoration to every entry leaving a handler */
  async function enriched(
    rows: AuditRow[],
    entries: AuditEntry[],
    payload: Record<string, unknown>,
  ): Promise<AuditEntry[]> {
    if (!options.enrich || rows.length === 0) return entries;
    const extras = await options.enrich(rows, payload);
    return entries.map((entry) => {
      const extra = extras.get(entry.id);
      return extra ? { ...entry, ...extra } : entry;
    });
  }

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
    output: pageDTO,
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
    output: explainOutput,
    agent: { expose: true, ruleAction: false },
  }) {}

  // minted only when the reader can answer it — a message that always
  // errored would be a lie in every derived surface
  const AuditEventTypesQuery = reader.eventTypes
    ? class AuditEventTypesQuery extends kit.query({
        name: options.names?.eventTypes ?? 'audit.event_types',
        module: moduleKey,
        permission,
        description:
          'The distinct event types this scope has ever logged. Use to discover valid eventType filter values for the audit list query.',
        input: z.object({}),
        output: auditEventTypesOutput,
        agent: { expose: true, ruleAction: false },
      }) {}
    : undefined;

  const module: KernelModule = defineModule(moduleKey, (m) => {
    // the packaged domain declares its module + permissions; ROLE grants are
    // the app's (a package never knows your role vocabulary)
    m.entitlements((registry) => registry.declareModule(moduleKey).declarePermissions(permission));
    m.query(AuditListQuery, () => ({
      async handle(msg: InstanceType<typeof AuditListQuery>) {
        const { eventType, actorType, from, to, cursor, limit } = msg.payload;
        const decoded = decodeCursor(cursor); // malformed → null → first page
        const bounds = {
          from: from ? new Date(`${from}T00:00:00.000Z`) : undefined,
          // inclusive date → exclusive next-day-start, so readers compare `<`
          to: to ? new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 86_400_000) : undefined,
        };
        const args = { eventType, actorType, ...bounds };
        const rows = await reader.list(
          {
            ...args,
            before: decoded ? { occurredAt: decoded.createdAt, id: decoded.id } : undefined,
            limit: limit + 1, // one extra row = "there is a next page"
          },
          msg.payload,
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        return ok({
          entries: await enriched(page, page.map(toDTO), msg.payload),
          nextCursor: rows.length > limit && last ? encodeCursor(last.occurredAt, last.id) : null,
          total: reader.count ? await reader.count({ ...args, limit }, msg.payload) : null,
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
        const explainRows: AuditRow[] = [target];
        const seen = new Set([target.id]);
        let cursor = target.causationEventId;
        while (cursor && !seen.has(cursor) && causes.length < maxAncestors) {
          seen.add(cursor);
          const cause = await reader.byId(cursor, msg.payload);
          if (!cause) break; // archived/pruned ancestor — chain ends honestly
          explainRows.push(cause);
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
              explainRows.push(child);
              consequences.push({ ...toDTO(child), depth: node.depth + 1 });
              next.push({ id: child.id, depth: node.depth + 1 });
            }
          }
          frontier = next;
        }

        // one batch decoration across the whole answer — target, chain, tree
        const rowById = new Map(explainRows.map((r) => [r.id, r]));
        const [decoratedTarget, decoratedCauses, decoratedConsequences] = await Promise.all([
          enriched([target], [toDTO(target)], msg.payload),
          enriched(
            causes.map((c) => rowById.get(c.id)!),
            causes,
            msg.payload,
          ),
          enriched(
            consequences.map((c) => rowById.get(c.id)!),
            consequences,
            msg.payload,
          ),
        ]);
        return ok({
          target: decoratedTarget[0]!,
          causes: decoratedCauses,
          consequences: decoratedConsequences.map((entry, i) => ({
            ...entry,
            depth: consequences[i]!.depth,
          })),
        });
      },
    }));

    if (reader.eventTypes && AuditEventTypesQuery) {
      m.query(AuditEventTypesQuery, () => ({
        async handle(msg: InstanceType<NonNullable<typeof AuditEventTypesQuery>>) {
          return ok(await reader.eventTypes!(msg.payload));
        },
      }));
    }
  });

  return {
    module,
    /** transports dispatch these like any app message. AuditEventTypesQuery
     *  exists iff the reader implements eventTypes(). */
    messages: { AuditListQuery, AuditExplainQuery, AuditEventTypesQuery },
  };
}
