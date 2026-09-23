// ═══ The blueprint document — derived from the surfaces ═════════════════════
//
// A blueprint is one JSON document per scope: a section per config surface
// of that scope, each validated by the surface's own schema, plus three
// generic sections — examples (what the configuration should do, as
// assertions), assumptions (what the author of the document guessed) and
// questions (guesses that change behaviour, put to the person who wrote the
// spec — each with choices, so answering is a click).
//
// A section entry is either the DOCUMENT the blueprint owns, or a REFERENCE
// to something live it merely uses:
//
//   { "$ref": "feeSchedule", "from": { "recordType": "Building Permit" }, "item": "Plan check" }
//   { "$copy": "form", "from": { "recordType": "Building Permit" } }
//
// References name things by STABLE KEY (a surface key, a scope ref, an item
// key) — never by id — so a blueprint reads in a diff and travels between
// environments. `$copy` inlines the referenced document at plan or patch
// time, after which the copy is owned.
//
// The schema is DERIVED — blueprintSchema(registry, scopeName) — so a new
// surface declaration appears in it with nothing else touched. Pure: zod
// and the registry only; a browser validates a draft with the same schema.

import { z } from 'zod';
import { canonical, fnv1a64 } from '../facts/definition.js';
import type { ConfigSurface, ScopeRef, SurfaceRegistry } from './surface.js';

export const scopeRef = z.record(z.string(), z.string());

export const reference = z.object({
  $ref: z.string().min(1).describe('The surface key of the referenced configuration'),
  from: scopeRef
    .optional()
    .describe("The scope it lives in, by stable key — { recordType: 'Building Permit' }"),
  item: z.string().optional().describe("One item of a list surface, by its key — 'Plan check'"),
});
export type Reference = z.output<typeof reference>;

export const copy = z.object({
  $copy: z.string().min(1).describe('The surface key to copy from'),
  from: scopeRef.describe('The scope to copy from, by stable key'),
});
export type Copy = z.output<typeof copy>;

export const example = z.object({
  name: z.string().min(1).max(200),
  /** a fact bag the evaluators run over… */
  facts: z.record(z.string(), z.json()).optional(),
  /** …or a live subject whose facts are resolved through the app's seam */
  subject: z.object({ subject: z.string(), id: z.string() }).optional(),
  /** per-surface expectation, compared by the surface (structural by default) */
  expect: z.record(z.string(), z.json()),
  /** proposed by the compiler — a case the spec implies but doesn't state
   *  (a threshold, zero, the largest case) — for a person to confirm or
   *  correct; confirming one drops the flag */
  suggested: z.boolean().optional(),
});
export type Example = z.output<typeof example>;

export const question = z.object({
  question: z
    .string()
    .min(1)
    .max(300)
    .describe('One question, in the words of the spec — no field keys'),
  choices: z
    .array(z.string().min(1).max(200))
    .min(2)
    .max(5)
    .describe('The plausible answers, each a sentence that could be added to the spec as is'),
  about: z.string().optional().describe('The section it is about (a surface key)'),
});
export type Question = z.output<typeof question>;

export const isRef = (v: unknown): v is Reference =>
  typeof v === 'object' && v !== null && '$ref' in v && typeof (v as Reference).$ref === 'string';
export const isCopy = (v: unknown): v is Copy =>
  typeof v === 'object' && v !== null && '$copy' in v && typeof (v as Copy).$copy === 'string';

/** the section a surface admits: its document, a $copy, and — for list
 *  surfaces — $ref entries among the items */
export function sectionSchema(surface: ConfigSurface): z.ZodType {
  const schema = surface.schema as z.ZodType;
  if (schema instanceof z.ZodArray && surface.keyOf) {
    const element = schema.element as z.ZodType;
    return z.union([copy, z.array(z.union([reference, element]))]);
  }
  return z.union([copy, reference, schema]);
}

export interface BlueprintEnvelope {
  scope: ScopeRef;
  specVersion?: number | undefined;
  examples: Example[];
  assumptions: string[];
  questions?: Question[] | undefined;
}

/** the derived blueprint schema for one scope name ('org', 'recordType'…) */
export function blueprintSchema(registry: SurfaceRegistry, scopeName: string) {
  const sections: Record<string, z.ZodType> = {};
  for (const surface of registry.forScope(scopeName)) {
    sections[surface.key] = sectionSchema(surface).optional();
  }
  // strict: a section that is not one of this scope's surfaces is a mistake
  // worth refusing (a compiler emitting an org section into a type document)
  return z.strictObject({
    scope: scopeRef.describe('Which thing this blueprint configures, by stable key'),
    specVersion: z.int().optional().describe('The spec revision this was compiled from'),
    ...sections,
    examples: z.array(example).max(100).default([]),
    assumptions: z
      .array(z.string().max(500))
      .max(50)
      .default([])
      .describe('What the author guessed where the source was ambiguous — one sentence each'),
    questions: z
      .array(question)
      .max(10)
      .default([])
      .describe('Guesses that change behaviour, as questions with choices for the spec’s author'),
  });
}

export type Blueprint = BlueprintEnvelope & Record<string, unknown>;

/** the surface keys present in a document, in the registry's dependency order */
export function sectionsOf(registry: SurfaceRegistry, doc: Blueprint): ConfigSurface[] {
  return registry.ordered().filter((s) => doc[s.key] !== undefined);
}

/** Content hash over the SECTIONS — not the envelope, examples or
 *  assumptions — so two blueprints that configure the same thing the same
 *  way share a version whatever was said about them. */
export function blueprintVersion(registry: SurfaceRegistry, doc: Blueprint): string {
  const sections: Record<string, unknown> = {};
  for (const s of registry.ordered()) if (doc[s.key] !== undefined) sections[s.key] = doc[s.key];
  return fnv1a64(canonical(sections));
}

/** every reference in a document, with the path it sits at */
export function referencesOf(doc: Blueprint): { path: string; ref: Reference | Copy }[] {
  const out: { path: string; ref: Reference | Copy }[] = [];
  for (const [key, section] of Object.entries(doc)) {
    if (key === 'scope' || key === 'examples' || key === 'assumptions' || key === 'questions')
      continue;
    if (isCopy(section) || isRef(section)) out.push({ path: key, ref: section });
    else if (Array.isArray(section)) {
      section.forEach((item, i) => {
        if (isRef(item) || isCopy(item)) out.push({ path: `${key}[${i}]`, ref: item });
      });
    }
  }
  return out;
}
