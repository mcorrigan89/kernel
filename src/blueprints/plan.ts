// ═══ The plan — what applying a blueprint would do ══════════════════════════
//
// planBlueprint reads the live configuration of the document's scope,
// resolves the document's references against live config, diffs each
// surface, orders the changes by the surfaces' dependencies, runs every
// surface's feasibility `check` over the resolved document, and returns a
// Plan: the ordered changes, what blocks (unresolved references, failed
// checks, unreadable surfaces), what was linked or copied, the document's
// assumptions, its version, and the resolution record apply pins.
//
// Nothing is dispatched. A plan is a value a person reads before apply, and
// what the editor and the assistant show after every edit.

import type { QueryBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import { readCurrent } from './current.js';
import { blueprintSchema, blueprintVersion, type Blueprint } from './document.js';
import { diffSurface, type Change } from './diff.js';
import { resolveRefs, type Resolution } from './resolve.js';
import type { BlockerFix, ScopeRef, SurfaceRegistry } from './surface.js';
import type { Question } from './document.js';
import type { DescribedChange } from './changes.js';

export interface Blocker {
  /** where in the document (a section, an item path) or which surface */
  path: string;
  reason: string;
  /** edits that would resolve it, when the surface's check offers them */
  fixes?: BlockerFix[] | undefined;
}

export interface Plan {
  scopeName: string;
  scope: ScopeRef;
  /** ordered by surface dependencies, then document order */
  changes: Change[];
  blocked: Blocker[];
  /** items resolved from `$ref`, with their sources */
  linked: Resolution['linked'];
  copied: Resolution['copied'];
  assumptions: string[];
  /** guesses put to the spec's author, with choices */
  questions: Question[];
  /** the changes in the surfaces' own words — filled in by whoever holds
   *  the app's labels (the module does; planBlueprint alone does not) */
  described?: DescribedChange[] | undefined;
  /** the RESOLVED document — what apply writes */
  document: Blueprint;
  /** the live document the plan was computed against, and its raw reads */
  current: Blueprint;
  raw: Record<string, unknown>;
  version: string;
  /** a one-line tally */
  summary: { create: number; update: number; remove: number; none: number };
}

export interface PlanOptions {
  /** app data handed to every surface's `check` (a fact vocabulary, say) */
  app?: unknown;
}

export async function planBlueprint(
  registry: SurfaceRegistry,
  queryBus: QueryBus,
  ctx: CallerContext,
  scopeName: string,
  desired: Blueprint,
  options: PlanOptions = {},
): Promise<Plan> {
  const blocked: Blocker[] = [];

  // (1) the document must be one this scope's schema admits
  const parsed = blueprintSchema(registry, scopeName).safeParse(desired);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      blocked.push({ path: issue.path.join('.') || '(document)', reason: issue.message });
    }
    return empty(scopeName, desired, blocked, registry);
  }
  const doc = parsed.data as Blueprint;

  // (2) live config, and the references resolved against it
  const [current, resolution] = await Promise.all([
    readCurrent(registry, queryBus, ctx, scopeName, doc.scope),
    resolveRefs(registry, queryBus, ctx, doc),
  ]);
  for (const f of current.failures)
    blocked.push({ path: f.surface, reason: `could not read live configuration: ${f.error}` });
  for (const u of resolution.unresolved) blocked.push({ path: u.path, reason: u.reason });

  // (3) diff per surface, in dependency order
  const changes: Change[] = [];
  const linkedByKey = new Map<string, Set<string>>();
  for (const link of resolution.linked) {
    const surface = link.path.replace(/\[\d+\]$/, '');
    const s = registry.get(surface);
    if (!s?.keyOf) continue;
    const set = linkedByKey.get(surface) ?? new Set<string>();
    set.add(s.keyOf(link.document));
    linkedByKey.set(surface, set);
  }
  const sections: Record<string, unknown> = {};
  for (const surface of registry.forScope(scopeName)) {
    const wanted = resolution.document[surface.key];
    if (wanted === undefined) continue;
    sections[surface.key] = wanted;
    changes.push(
      ...diffSurface(surface, current.document[surface.key], wanted, {
        linkedKeys: linkedByKey.get(surface.key),
      }),
    );
  }

  // (4) feasibility — the app's checks over the resolved document
  for (const surface of registry.forScope(scopeName)) {
    const wanted = resolution.document[surface.key];
    if (wanted === undefined || !surface.check) continue;
    try {
      for (const finding of surface.check(wanted, {
        scope: doc.scope,
        sections,
        app: options.app,
        raws: current.raw,
      })) {
        blocked.push(
          typeof finding === 'string'
            ? { path: surface.key, reason: finding }
            : {
                path: surface.key,
                reason: finding.message,
                ...(finding.fixes?.length ? { fixes: finding.fixes } : {}),
              },
        );
      }
    } catch (error) {
      blocked.push({
        path: surface.key,
        reason: `check crashed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const summary = { create: 0, update: 0, remove: 0, none: 0 };
  for (const c of changes) summary[c.kind] += 1;
  return {
    scopeName,
    scope: doc.scope,
    changes,
    blocked,
    linked: resolution.linked,
    copied: resolution.copied,
    assumptions: doc.assumptions,
    questions: doc.questions ?? [],
    document: resolution.document,
    current: current.document,
    raw: current.raw,
    version: blueprintVersion(registry, resolution.document),
    summary,
  };
}

function empty(
  scopeName: string,
  desired: Blueprint,
  blocked: Blocker[],
  registry: SurfaceRegistry,
): Plan {
  const doc: Blueprint = { scope: desired.scope ?? {}, examples: [], assumptions: [] };
  return {
    scopeName,
    scope: doc.scope,
    changes: [],
    blocked,
    linked: [],
    copied: [],
    assumptions: [],
    questions: [],
    document: doc,
    current: doc,
    raw: {},
    version: blueprintVersion(registry, doc),
    summary: { create: 0, update: 0, remove: 0, none: 0 },
  };
}
