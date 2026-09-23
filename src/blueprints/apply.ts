// ═══ Apply: a plan as ordered dispatches ════════════════════════════════════
//
// Every change in a plan becomes zero or more WRITE STEPS — a cataloged
// command and its input — produced by the surface's `toWrite`. Steps are
// dispatched in the plan's order, AS THE CALLER, through the full onion:
// entitlements, transaction, logging, idempotency. An apply is therefore
// audited like anything else, and a caller who may not save a record type
// cannot apply a blueprint that does.
//
// With a query bus, apply goes SECTION BY SECTION and re-reads live config
// between sections, so a section can use ids an earlier one created (a new
// application type, then its form and its rules — one apply).
//
// There is no cross-command transaction. Instead: apply is idempotent from
// the document (a second apply of the same plan diffs to all-none and
// dispatches nothing), it stops at the first failed step naming it and the
// steps that remain, and rolling back is applying the previous revision.
//
// Several surfaces often produce the SAME step — a record type's settings,
// fee schedule and gates all save one record type — and a step whose
// message and input are identical to one already taken is dispatched once.

import type { CommandBus, QueryBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import { canonical } from '../facts/definition.js';
import { readCurrent } from './current.js';
import { diffSurface, type Change } from './diff.js';
import type { Plan } from './plan.js';
import type { SurfaceRegistry, WriteStep } from './surface.js';

export interface AppliedStep {
  surface: string;
  label: string;
  command: string;
  input: unknown;
}

export interface ApplyResult {
  applied: AppliedStep[];
  failed?: (AppliedStep & { error: string }) | undefined;
  remaining: AppliedStep[];
  /** plans with blockers, or surfaces that cannot write, never dispatch */
  refused?: string | undefined;
}

/** the steps a plan would dispatch, in order, deduplicated — what `apply`
 *  runs, and what a preview shows */
export function stepsFor(
  registry: SurfaceRegistry,
  plan: Plan,
): { steps: (WriteStep & { surface: string })[]; refused?: string } {
  const bySurface = new Map<string, Change[]>();
  for (const c of plan.changes) bySurface.set(c.surface, [...(bySurface.get(c.surface) ?? []), c]);
  const steps: (WriteStep & { surface: string })[] = [];
  const seen = new Set<string>();
  for (const surface of registry.forScope(plan.scopeName)) {
    const changes = bySurface.get(surface.key) ?? [];
    if (changes.every((c) => c.kind === 'none') && changes.length > 0) continue;
    if (changes.length === 0) continue;
    if (!surface.toWrite)
      return { steps: [], refused: `surface '${surface.key}' cannot be applied (no toWrite)` };
    const produced = surface.toWrite({
      scope: plan.scope,
      desired: plan.document[surface.key],
      current: plan.current[surface.key],
      raw: plan.raw[surface.key],
      raws: plan.raw,
      sections: plan.document,
      currentSections: plan.current,
      changes,
    });
    for (const step of produced) {
      const id = `${step.command.messageName}:${canonical(step.input)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      steps.push({ ...step, surface: surface.key });
    }
  }
  return { steps };
}

export interface ApplyOptions {
  /** with a query bus the applier works SECTION BY SECTION: after a
   *  section's steps land it re-reads live config and re-diffs the rest, so
   *  a later section sees ids an earlier one created (a new type's id for
   *  its form and rules) and a section an earlier save already satisfied is
   *  skipped. Without one, the plan's precomputed steps run as they are. */
  queryBus?: QueryBus | undefined;
}

export async function applyPlan(
  registry: SurfaceRegistry,
  commandBus: CommandBus,
  ctx: CallerContext,
  plan: Plan,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  if (plan.blocked.length > 0) {
    return { applied: [], remaining: [], refused: `plan has ${plan.blocked.length} blocker(s)` };
  }
  const preview = stepsFor(registry, plan);
  if (preview.refused) return { applied: [], remaining: [], refused: preview.refused };

  const record = (s: WriteStep & { surface: string }): AppliedStep => ({
    surface: s.surface,
    label: s.label,
    command: s.command.messageName,
    input: s.input,
  });
  const dispatch = async (step: WriteStep & { surface: string }): Promise<string | undefined> => {
    try {
      const Ctor = step.command as unknown as new (
        input: unknown,
      ) => Parameters<CommandBus['send']>[0];
      const result = (await commandBus.send(new Ctor(step.input), ctx)) as {
        isErr(): boolean;
        error?: { message?: string; code?: string };
      };
      return result.isErr() ? (result.error?.message ?? result.error?.code ?? 'failed') : undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  const applied: AppliedStep[] = [];

  // no query bus: the precomputed steps, in order
  if (!options.queryBus) {
    for (const [i, step] of preview.steps.entries()) {
      const error = await dispatch(step);
      if (error) {
        return {
          applied,
          failed: { ...record(step), error },
          remaining: preview.steps.slice(i + 1).map(record),
        };
      }
      applied.push(record(step));
    }
    return { applied, remaining: [] };
  }

  // section by section, re-reading and re-diffing after every section that
  // dispatched anything — the document is the goal, live config the state
  let current = plan.current;
  let raw = plan.raw;
  const seen = new Set<string>();
  const surfaces = registry.forScope(plan.scopeName);
  for (const [index, surface] of surfaces.entries()) {
    const desired = plan.document[surface.key];
    if (desired === undefined) continue;
    const changes = diffSurface(surface, current[surface.key], desired);
    if (changes.every((c) => c.kind === 'none')) continue;
    if (!surface.toWrite) {
      return {
        applied,
        remaining: [],
        refused: `surface '${surface.key}' cannot be applied (no toWrite)`,
      };
    }
    const steps = surface
      .toWrite({
        scope: plan.scope,
        desired,
        current: current[surface.key],
        raw: raw[surface.key],
        raws: raw,
        sections: plan.document,
        currentSections: current,
        changes,
      })
      .map((s) => ({ ...s, surface: surface.key }))
      .filter((s) => {
        const id = `${s.command.messageName}:${canonical(s.input)}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    for (const [i, step] of steps.entries()) {
      const error = await dispatch(step);
      if (error) {
        // what remains: the rest of this section, then the later sections as previewed
        const later = preview.steps.filter((p) =>
          surfaces.slice(index + 1).some((s) => s.key === p.surface),
        );
        return {
          applied,
          failed: { ...record(step), error },
          remaining: [...steps.slice(i + 1), ...later].map(record),
        };
      }
      applied.push(record(step));
    }
    if (steps.length > 0) {
      const refreshed = await readCurrent(
        registry,
        options.queryBus,
        ctx,
        plan.scopeName,
        plan.scope,
      );
      current = refreshed.document;
      raw = refreshed.raw;
    }
  }
  return { applied, remaining: [] };
}
