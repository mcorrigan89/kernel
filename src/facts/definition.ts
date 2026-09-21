// ═══ Fact definitions — facts as DATA ═══════════════════════════════════════
//
// A fact is a named, typed value about a SUBJECT, plus a RECIPE for producing
// it. The rules layer (rules/facts.ts) types the vocabulary at compile time
// for policy-as-code; this layer makes the same vocabulary a stored, zod-
// validated document — so adding a fact is a row, not a release — while the
// two stay one registry to every consumer (rules, gates, forms, reports,
// agents all read `factDescriptors` of the MERGED catalog).
//
// Two recipes ship here; two more are reserved by the discriminator so a
// stored document from a later grammar parses as "unknown recipe", never as
// something else:
//
//   code     — a resolver function the app registered under this key. What
//              every fact was before this file; product-owned, reviewed in
//              PRs, typed by defineFacts. NOT authorable over the wire (the
//              document names a resolver; the resolver must exist).
//   path     — a walk over the app's PROPERTY CATALOG from the subject:
//              record → applicant → mailing_city. Validated at save against
//              the catalog (unknown property, wrong terminal type, selecting
//              one row from a collection) so an invalid path cannot exist.
//   formula  — an EXPRESSION over other facts of the subject (expression.ts):
//              arithmetic, comparison, dates, case, aggregates over the
//              subject's collections. Parsed and TYPED at save against the
//              catalog, so a formula naming a missing fact cannot exist.
//   derived  — (phase 5) declared inputs + a prompt, through the app's Deriver
//
// VERSIONING — `factVersion(def)` is a content hash of what changes MEANING
// (subject, type, recipe, enum domain), never of labels. Evaluation records
// and stored values carry it, so "which definition produced this?" is
// answerable after the definition changed.
//
// IMPORT HYGIENE — zod only, like conditions.ts: a builder UI validates a
// draft definition in the browser with this exact schema.

import { z } from 'zod';
import type { FactValueType } from '../rules/facts.js';

/** every value type a fact may declare — the rules layer's FactValueType,
 *  which the evaluator's operator table keys off */
export const factType = z.enum([
  'string',
  'number',
  'integer',
  'money',
  'boolean',
  'datetime',
  'date',
  'string[]',
  'number[]',
]);
export type FactType = z.output<typeof factType>;
// the two unions are ONE vocabulary — a compile error here means someone
// widened one side without the other
const _sameVocabulary: FactType extends FactValueType
  ? FactValueType extends FactType
    ? true
    : never
  : never = true;
void _sameVocabulary;

/** a fact's key: dotted and stable — 'record.status', 'intake.valuation'.
 *  The first segment is a lowercase namespace; later segments are the app's
 *  own identifiers (a form field's key may be camelCase). */
export const factKey = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]*(\.[A-Za-z0-9_]+)+$/,
    'dotted key, e.g. record.status or intake.usesPropane',
  )
  .max(120);

export const pathStep = z.object({
  property: z.string().min(1).max(80).describe("A property from the catalog, e.g. 'applicant'"),
});

export const codeRecipe = z.object({ kind: z.literal('code') });

export const pathRecipe = z.object({
  kind: z.literal('path'),
  steps: z.array(pathStep).min(1).max(6).describe('Walked from the subject, in order'),
});

export const formulaRecipe = z.object({
  kind: z.literal('formula'),
  expression: z
    .string()
    .min(1)
    .max(2000)
    .describe("An expression over the subject's facts, e.g. days_since(record.submitted_at) > 30"),
});

/** the recipe union — a discriminator with a reserved arm: a later grammar's
 *  document is a parse failure naming the kind, never a silent misread */
export const factRecipe = z.discriminatedUnion('kind', [codeRecipe, pathRecipe, formulaRecipe]);
export type FactRecipe = z.output<typeof factRecipe>;
export type PathRecipe = z.output<typeof pathRecipe>;
export type FormulaRecipe = z.output<typeof formulaRecipe>;

export const factDefinition = z.object({
  key: factKey,
  subject: z.string().min(1).max(60).describe("What the fact is about: 'record', 'invoice'"),
  type: factType,
  label: z.string().min(1).max(120),
  description: z.string().max(1000).default(''),
  /** the finite value domain, when there is one — builder dropdowns, report
   *  schemas, and the agent's guesses all improve from it */
  enumValues: z.array(z.string()).max(500).optional(),
  recipe: factRecipe,
  /** on_read: resolved from the subject every time (phase 1 — the only
   *  maintenance shipped); stored: materialized by a projection (phase 4) */
  maintenance: z.enum(['on_read', 'stored']).default('on_read'),
  /** retired: still in the catalog and still RESOLVES — a rule or report
   *  that reads it keeps working — but no longer offered for new authoring.
   *  Retirement is how a fact leaves the vocabulary without going inert;
   *  deletion is refused while anything references it. */
  status: z.enum(['active', 'retired']).default('active'),
  /** narrows WHERE the definition applies — { recordTypeId: '…' } for a
   *  form's fields. Every key must match the resolution scope for the fact to
   *  be in play; an empty scope applies everywhere. Tenancy is NOT here: the
   *  repository scopes by identity like every other packaged domain. */
  scope: z.record(z.string(), z.string()).default({}),
});

/** the authored document — what a builder or an agent submits */
export type FactDefinitionInput = z.input<typeof factDefinition>;
export type FactDefinition = z.output<typeof factDefinition>;

/** What changes MEANING, canonicalised — labels and descriptions are
 *  presentation and deliberately excluded. */
function meaning(def: FactDefinition): string {
  return canonical({
    subject: def.subject,
    type: def.type,
    recipe: def.recipe,
    enumValues: def.enumValues ?? null,
    scope: def.scope,
  });
}

/** Content hash of a definition's meaning: 16 hex chars, FNV-1a 64 over the
 *  canonical JSON. Not cryptographic — a version tag, computed identically in
 *  a browser, a worker, and a migration script. */
export function factVersion(def: FactDefinition): string {
  return fnv1a64(meaning(def));
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** FNV-1a 64 as 16 hex chars — the kernel's content-hash for versions */
export function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** true when every key the definition scopes on matches the resolution scope */
export function inScope(
  def: Pick<FactDefinition, 'scope'>,
  scope: Record<string, string>,
): boolean {
  return Object.entries(def.scope).every(([key, value]) => scope[key] === value);
}
