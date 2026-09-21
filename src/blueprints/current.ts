// ═══ Live configuration as a blueprint ═════════════════════════════════════
//
// Read every surface of a scope through its cataloged `read` — as the
// caller, through the query bus, so tenancy and permissions are inherited —
// and select this scope's document out of each. The result is a blueprint
// of what is live right now: what the renderer turns into a spec, and what
// the differ compares a desired blueprint against.

import type { QueryBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import type { Blueprint } from './document.js';
import type { ScopeRef, SurfaceRegistry } from './surface.js';

export interface CurrentBlueprint {
  document: Blueprint;
  /** each surface's raw read output — what toWrite recovers ids from */
  raw: Record<string, unknown>;
  /** surfaces whose read failed or whose output did not parse — the
   *  section is absent, and the caller decides whether that blocks */
  failures: { surface: string; error: string }[];
}

export async function readCurrent(
  registry: SurfaceRegistry,
  queryBus: QueryBus,
  ctx: CallerContext,
  scopeName: string,
  scope: ScopeRef,
): Promise<CurrentBlueprint> {
  const document: Blueprint = { scope, examples: [], assumptions: [] };
  const raw: Record<string, unknown> = {};
  const failures: CurrentBlueprint['failures'] = [];
  // one read per distinct message — several surfaces often share a read
  // (a record type's settings, fees and gates all come from one config query)
  const reads = new Map<string, Promise<unknown>>();
  for (const surface of registry.forScope(scopeName)) {
    const input = surface.readInput ? surface.readInput(scope) : {};
    const cacheKey = `${surface.read.messageName}:${JSON.stringify(input)}`;
    let pending = reads.get(cacheKey);
    if (!pending) {
      const Ctor = surface.read as unknown as new (
        input: unknown,
      ) => Parameters<QueryBus['send']>[0];
      pending = queryBus.send(new Ctor(input), ctx).then((result) => {
        const r = result as { isErr(): boolean; value?: unknown; error?: { message?: string } };
        if (r.isErr()) throw new Error(r.error?.message ?? 'read failed');
        return r.value;
      });
      reads.set(cacheKey, pending);
    }
    try {
      const output = await pending;
      raw[surface.key] = output;
      const selected = surface.select(output, scope);
      if (selected !== undefined) {
        const parsed = (
          surface.schema as {
            safeParse(v: unknown): {
              success: boolean;
              data?: unknown;
              error?: { message: string };
            };
          }
        ).safeParse(selected);
        if (!parsed.success) {
          failures.push({
            surface: surface.key,
            error: `selected document does not match the surface schema: ${parsed.error?.message ?? ''}`,
          });
          continue;
        }
        document[surface.key] = parsed.data;
      }
    } catch (error) {
      failures.push({
        surface: surface.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { document, raw, failures };
}
