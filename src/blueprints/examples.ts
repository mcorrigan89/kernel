// ═══ Examples as tests ══════════════════════════════════════════════════════
//
// A spec's examples — "a $60k roof job in the tsunami zone owes $570 and
// needs a plan review" — are ASSERTIONS. Each names a fact bag (or a live
// subject whose facts the app resolves) and, per surface, what the
// configuration should do with it. The runner evaluates the blueprint's
// section for that surface over the facts with the surface's `evaluator`
// and compares — structurally by default, or by the surface's `compare`,
// which can accept a friendlier expectation ("total: 57000") than the
// evaluator's raw output.
//
// Nothing is deployed and nothing is dispatched: the same pure evaluators
// that run at submission (fees), at task completion (gates), at render
// (form visibility) and at event delivery (rules) run here over a document
// that is not live yet. Failures name the example, the surface, and the
// mismatch.

import { canonical } from '../facts/definition.js';
import type { Blueprint, Example } from './document.js';
import type { SurfaceRegistry } from './surface.js';

export interface ExampleResult {
  example: string;
  surface: string;
  passed: boolean;
  expected: unknown;
  actual?: unknown;
  /** why it failed — one line each; empty when passed */
  mismatches: string[];
  /** the example was proposed by the compiler, not yet confirmed by a person */
  suggested?: boolean | undefined;
}

export interface ExampleRunnerDeps {
  /** resolve a pinned subject's facts — the app's fact seam; without it,
   *  subject examples fail with a named reason rather than a crash */
  resolveFacts?:
    | ((subject: { subject: string; id: string }) => Promise<Record<string, unknown>>)
    | undefined;
}

export async function runExamples(
  registry: SurfaceRegistry,
  scopeName: string,
  doc: Blueprint,
  examples: Example[],
  deps: ExampleRunnerDeps = {},
): Promise<ExampleResult[]> {
  const results: ExampleResult[] = [];
  const surfaces = new Map(registry.forScope(scopeName).map((s) => [s.key, s]));
  for (const example of examples) {
    let facts: Record<string, unknown>;
    try {
      facts = await factsOf(example, deps);
    } catch (error) {
      for (const [surface, expected] of Object.entries(example.expect)) {
        results.push({
          example: example.name,
          surface,
          passed: false,
          expected,
          mismatches: [error instanceof Error ? error.message : String(error)],
        });
      }
      continue;
    }
    for (const [key, expected] of Object.entries(example.expect)) {
      const surface = surfaces.get(key);
      if (!surface) {
        results.push({
          example: example.name,
          surface: key,
          passed: false,
          expected,
          mismatches: [`no section '${key}' in a ${scopeName} blueprint`],
        });
        continue;
      }
      if (!surface.evaluator) {
        results.push({
          example: example.name,
          surface: key,
          passed: false,
          expected,
          mismatches: [`'${key}' is not testable by example`],
        });
        continue;
      }
      const document = doc[key];
      if (document === undefined) {
        results.push({
          example: example.name,
          surface: key,
          passed: false,
          expected,
          mismatches: [`the blueprint has no '${key}' section`],
        });
        continue;
      }
      let actual: unknown;
      try {
        actual = surface.evaluator(document, facts);
      } catch (error) {
        results.push({
          example: example.name,
          surface: key,
          passed: false,
          expected,
          mismatches: [
            `evaluator crashed: ${error instanceof Error ? error.message : String(error)}`,
          ],
        });
        continue;
      }
      const mismatches = surface.compare
        ? surface.compare(actual, expected)
        : structural(actual, expected);
      results.push({
        example: example.name,
        surface: key,
        passed: mismatches.length === 0,
        expected,
        actual,
        mismatches,
      });
    }
  }
  // a proposed example's result says so — a failure there may mean the
  // proposal is wrong, not the configuration
  const suggested = new Set(examples.filter((e) => e.suggested).map((e) => e.name));
  return suggested.size === 0
    ? results
    : results.map((r) => (suggested.has(r.example) ? { ...r, suggested: true } : r));
}

async function factsOf(
  example: Example,
  deps: ExampleRunnerDeps,
): Promise<Record<string, unknown>> {
  if (example.subject) {
    if (!deps.resolveFacts) throw new Error('examples pinned to a subject need a fact resolver');
    const resolved = await deps.resolveFacts(example.subject);
    // inline facts override the subject's — "this record, but with valuation X"
    return { ...resolved, ...example.facts };
  }
  return { ...example.facts };
}

/** the default comparison: canonical-JSON equality, with a readable diff */
export function structural(actual: unknown, expected: unknown): string[] {
  if (canonical(actual) === canonical(expected)) return [];
  return [`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

/** a comparison helper for surfaces whose expectation is a record of
 *  key → value that must appear in the actual record (extra keys allowed) */
export function subsetOf(actual: unknown, expected: unknown): string[] {
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected))
    return structural(actual, expected);
  if (typeof actual !== 'object' || actual === null)
    return [`expected an object, got ${JSON.stringify(actual)}`];
  const out: string[] = [];
  for (const [k, v] of Object.entries(expected)) {
    const got = (actual as Record<string, unknown>)[k];
    if (canonical(got) !== canonical(v))
      out.push(`${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(got)}`);
  }
  return out;
}

export function summarize(results: ExampleResult[]): { passed: number; failed: number } {
  let passed = 0;
  let failed = 0;
  for (const r of results) {
    if (r.passed) passed += 1;
    else failed += 1;
  }
  return { passed, failed };
}
