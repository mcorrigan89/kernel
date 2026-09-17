// ═══ Rule shapes — the PURE layer, continued ════════════════════════════════
//
// A rule = trigger (an event type) + conditions (the AST from conditions.ts)
// + actions (cataloged command names with inputs). Note what a rule can
// NAME and what it cannot: it names an event type it reacts to, facts it
// reads, and commands it dispatches — all three are vocabularies the SYSTEM
// defines. A rule cannot name a table, a function, or a URL. That is the
// entire security model, expressed as a schema.
//
// Same import hygiene as conditions.ts: zod only, runs anywhere.

import { z } from 'zod';
import { conditions } from './conditions.js';
import type { FactValueType } from './facts.js';

/** One action: a command the rule dispatches when it matches.
 *
 *  The `input` here is the AUTHORED PART ONLY — at fire time the engine
 *  assembles the real payload in three layers (each overriding the last):
 *
 *    1. inputFromEvent(event)   — defaults derived from the trigger, e.g.
 *                                 { invoiceId: event.data.invoiceId }
 *    2. action.input            — what the rule author wrote (THIS field)
 *    3. ctx.identity            — injected by the bus, never authorable
 *
 *  So a rule author writes only what is genuinely a choice ('note': 'auto'),
 *  the subject comes from the event, and tenancy can't be forged — a rule
 *  can never act across organizations no matter what its document says. */
export const ruleAction = z.object({
  command: z.string().min(1).describe("A cataloged command name, e.g. 'invoices.send_reminder'"),
  // z.json(), not z.unknown(): a rule document is STORED JSON, and typing
  // it wider makes every derived DTO unprovably serializable downstream
  input: z
    .record(z.string(), z.json())
    .describe(
      'Command input. Trigger-event defaults (see the engine’s inputFromEvent) and identity are injected automatically.',
    ),
});

/** conditions + actions — the part of a rule that is pure logic. Kept
 *  separate from the authoring wrapper below because it is also the part
 *  the engine re-parses defensively at fire time. The .max(5) on actions is
 *  a design position, not a technical limit: a rule wanting six actions is
 *  a workflow, and workflows deserve to be modeled as commands with their
 *  own handlers — not smuggled in as rule sprawl. */
export const ruleDefinition = z.object({
  conditions,
  actions: z.array(ruleAction).min(1).max(5),
});

/** The authoring shape — what a builder UI or agent submits when creating a
 *  rule. `trigger` is a domain event type; the engine never sees this
 *  wrapper (your RuleStore uses trigger/status/scope to decide which rules
 *  are eligible per delivery — that query is the app's, see engine.ts). */
export const ruleSchema = z.object({
  name: z.string().min(3).max(120),
  trigger: z.string().min(1).describe("A domain event type, e.g. 'invoices.overdue'"),
  definition: ruleDefinition,
});

export type RuleAction = z.output<typeof ruleAction>;
export type RuleDefinition = z.output<typeof ruleDefinition>;

/** What the engine needs of a STORED rule — your persistence shape maps to
 *  this (a Prisma row, a JSON document, a fixture in a test).
 *
 *  `definition` stays `unknown` ON PURPOSE, and the engine safeParses it at
 *  every firing. This looks redundant — it was validated at authoring! —
 *  but authoring-time validity is a statement about the PAST: schemas
 *  evolve, rows are edited by migrations and hands, and a rule saved under
 *  last year's schema may not parse under this year's. Defensive parsing
 *  turns that from a crash inside an event-delivery chain (where it would
 *  take unrelated subscribers down with it) into a skipped rule and a log
 *  line naming which one. */
export interface RuleLike {
  id: string;
  name: string;
  definition: unknown;
  /** fire-once rules: after a matched firing the engine calls onFiredOnce —
   *  dispatch your own disable command there, so the completion lands in
   *  the event log with rule actor + causation like any other consequence */
  once?: boolean | undefined;
}

/** What a rule REFERENCES — the extraction primitive every storage scheme
 *  builds on. The execution source of truth stays the atomic document (one
 *  schema validates authoring, fire time, and dry-run — see RuleLike), but
 *  relational questions ("which rules read fact X?", "which rules dispatch
 *  command Y?") want indexes. This function is the one AST walk they all
 *  need: a repository maintains ref tables from it in the same transaction
 *  as the document write; a search index feeds from it; hardcoded-rule
 *  tooling maps over it. Deduplicated, order-preserving. */
export function ruleRefs(definition: RuleDefinition): { facts: string[]; commands: string[] } {
  const facts = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    if ('fact' in node) facts.add((node as { fact: string }).fact);
    if ('not' in node) walk((node as { not: unknown }).not);
    if ('all' in node) for (const child of (node as { all: unknown[] }).all ?? []) walk(child);
    if ('any' in node) for (const child of (node as { any: unknown[] }).any ?? []) walk(child);
  };
  walk(definition.conditions);
  const commands = new Set<string>();
  for (const action of definition.actions) commands.add(action.command);
  return { facts: [...facts], commands: [...commands] };
}

/** Fact vocabulary metadata for builder UIs and agent authoring — the names
 *  rules may reference, described for humans and models. The kernel carries
 *  the SHAPE only; the vocabulary itself is app domain knowledge (which
 *  facts exist, what they mean, when they resolve to null). Serve it next
 *  to ruleActions(catalog) and an authoring surface has everything it
 *  needs: what can trigger, what can be read, what can be done. */
export interface FactDescriptor {
  name: string;
  label: string;
  type: FactValueType;
  description: string;
  /** the finite value domain, when known — dropdowns instead of free text */
  enumValues?: string[] | undefined;
  /** what the fact is about ('record', 'invoice') — set by the facts layer */
  subject?: string | undefined;
  /** retired facts still resolve but should not be offered for new authoring */
  retired?: boolean | undefined;
}
