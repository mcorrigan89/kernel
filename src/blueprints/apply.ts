// ═══ Apply: a plan as ordered dispatches ════════════════════════════════════
//
// Every change in a plan becomes zero or more WRITE STEPS — a cataloged
// command and its input — produced by the surface's `toWrite`. Steps are
// dispatched in the plan's order, AS THE CALLER, through the full onion:
// entitlements, transaction, logging, idempotency. An apply is therefore
// audited like anything else, and a caller who may not save a record type
// cannot apply a blueprint that does.
//
// There is no cross-command transaction. Instead: apply is idempotent from
// the document (a second apply of the same plan diffs to all-none and
// dispatches nothing), it stops at the first failed step naming it and the
// steps that remain, and rolling back is applying the previous revision.
//
// Several surfaces often produce the SAME step — a record type's settings,
// fee schedule and gates all save one record type — and a step whose
// message and input are identical to one already taken is dispatched once.

import type { CommandBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import { canonical } from '../facts/definition.js';
import type { Change } from './diff.js';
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

export async function applyPlan(
  registry: SurfaceRegistry,
  commandBus: CommandBus,
  ctx: CallerContext,
  plan: Plan,
): Promise<ApplyResult> {
  if (plan.blocked.length > 0) {
    return { applied: [], remaining: [], refused: `plan has ${plan.blocked.length} blocker(s)` };
  }
  const { steps, refused } = stepsFor(registry, plan);
  if (refused) return { applied: [], remaining: [], refused };

  const applied: AppliedStep[] = [];
  for (const [i, step] of steps.entries()) {
    const record: AppliedStep = {
      surface: step.surface,
      label: step.label,
      command: step.command.messageName,
      input: step.input,
    };
    try {
      const Ctor = step.command as unknown as new (
        input: unknown,
      ) => Parameters<CommandBus['send']>[0];
      const result = (await commandBus.send(new Ctor(step.input), ctx)) as {
        isErr(): boolean;
        error?: { message?: string; code?: string };
      };
      if (result.isErr()) {
        return {
          applied,
          failed: { ...record, error: result.error?.message ?? result.error?.code ?? 'failed' },
          remaining: steps.slice(i + 1).map((s) => ({
            surface: s.surface,
            label: s.label,
            command: s.command.messageName,
            input: s.input,
          })),
        };
      }
      applied.push(record);
    } catch (error) {
      return {
        applied,
        failed: { ...record, error: error instanceof Error ? error.message : String(error) },
        remaining: steps.slice(i + 1).map((s) => ({
          surface: s.surface,
          label: s.label,
          command: s.command.messageName,
          input: s.input,
        })),
      };
    }
  }
  return { applied, remaining: [] };
}
