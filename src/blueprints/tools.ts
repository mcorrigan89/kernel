// ═══ Per-surface patch tools — the assistant edits one section at a time ════
//
// `blueprints.patch` takes `{ scope, section, op, document | key }` with the
// document typed as JSON — correct, but a model filling it has to guess each
// section's shape. These tools are the same message, ONE PER SURFACE, with
// the section's own schema as the input: a fee-schedule tool whose `item` is
// a fee, a form tool whose `document` is a form. The model sees the real
// shape in the tool definition, and an edit can only ever touch the section
// the tool names.
//
// Derived from the registry the way agent tools are derived from the
// catalog: declare a surface and the assistant gains a tool for it. Each
// tool dispatches `blueprints.patch` through executeEntry — as the caller,
// through the full onion, with the same envelope every other tool returns —
// and is offered only when the caller may dispatch patch at all.

import { z } from 'zod';
import type { CallerContext } from '../context.js';
import {
  dispatchableEntries,
  executeEntry,
  type ToolDeps,
  type ToolDescriptor,
  type ToolEventSink,
} from '../agent/index.js';
import { reference, scopeRef } from './document.js';
import type { SurfaceRegistry } from './surface.js';

export interface SurfacePatchToolsOptions {
  /** the catalog name of the patch command (default 'blueprints.patch') */
  patchName?: string;
  /** per scope name, how the model should fill `scope` — e.g.
   *  { recordType: "{ recordType: '<type name>' }", org: '{}' } */
  scopeHint?: Record<string, string>;
}

/** One tool per surface over `blueprints.patch`. Tool names are
 *  `blueprint_<surface key>`; list surfaces take `op: 'set' | 'remove'`,
 *  whole-document surfaces take the document. */
export function surfacePatchTools(
  registry: SurfaceRegistry,
  deps: ToolDeps,
  ctx: CallerContext,
  sink: ToolEventSink = {},
  options: SurfacePatchToolsOptions = {},
): ToolDescriptor[] {
  const patchName = options.patchName ?? 'blueprints.patch';
  const patch = dispatchableEntries(deps.catalog, ctx).find((e) => e.name === patchName);
  if (!patch) return [];

  return registry.list().map((surface) => {
    const scopeText = options.scopeHint?.[surface.scope] ?? `the ${surface.scope} scope, by name`;
    const isList = surface.schema instanceof z.ZodArray && surface.keyOf !== undefined;
    const input = isList
      ? z.object({
          scope: scopeRef.describe(`Which ${surface.scope} to edit: ${scopeText}`),
          op: z
            .enum(['set', 'remove'])
            .describe(
              'set: add or replace one item (matched by its key); remove: delete one by key',
            ),
          item: z
            .union([(surface.schema as z.ZodArray<z.ZodType>).element, reference])
            .optional()
            .describe('For set: the whole item — or a $ref to use a live item as is'),
          key: z.string().optional().describe('For remove: the item’s key'),
        })
      : z.object({
          scope: scopeRef.describe(`Which ${surface.scope} to edit: ${scopeText}`),
          document: (surface.schema as z.ZodType).describe('The whole section, as it should be'),
        });
    // executeEntry names the tool from the entry; a renamed view keeps the
    // dispatch (ctor, schemas) and gives the sink this tool's name
    const entry = { ...patch, name: `blueprint.${surface.key}` };
    return {
      name: `blueprint_${surface.key}`,
      description:
        `Edit the "${surface.title ?? surface.key}" section of a ${surface.scope} blueprint DRAFT — nothing is applied. ` +
        `${surface.hint} Scope: ${scopeText}. ` +
        (isList
          ? 'Set one item (the whole item, matched by its key) or remove one by key. '
          : 'Pass the whole section as it should be. ') +
        'Returns the re-planned draft: read the changes and blockers back to the user; apply only with blueprints.apply after they agree.',
      inputSchema: input,
      inputJsonSchema: z.toJSONSchema(input, { unrepresentable: 'any' }) as Record<string, unknown>,
      run: (raw: unknown) => {
        const parsed = input.safeParse(raw);
        const args = (parsed.success ? parsed.data : raw) as Record<string, unknown>;
        const mapped = isList
          ? args.op === 'remove'
            ? { scope: args.scope, section: surface.key, op: 'remove', key: args.key }
            : { scope: args.scope, section: surface.key, op: 'set', document: args.item }
          : { scope: args.scope, section: surface.key, op: 'replace', document: args.document };
        return executeEntry(deps, entry, mapped, ctx, sink);
      },
    };
  });
}
