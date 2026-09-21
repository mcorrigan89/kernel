// ═══ The differ — a desired document against the current one, per surface ═══
//
// A change is a value: which surface, which item (for keyed lists), what it
// was, what it becomes. Keyed lists diff per item, so a schedule of six fees
// with one edit yields one update and five `none`s; whole-document surfaces
// yield one change. An item the desired document no longer mentions is a
// `remove` carrying the surface's `onRemoved` policy — keep (the default;
// the plan says "left in place"), retire, or delete — so a spec that stops
// mentioning something never silently destroys it.
//
// Pure: documents in, changes out. Equality is canonical-JSON.

import { canonical } from '../facts/definition.js';
import type { ConfigSurface } from './surface.js';

export type ChangeKind = 'create' | 'update' | 'remove' | 'none';

export interface Change {
  surface: string;
  kind: ChangeKind;
  /** the item's key for keyed lists; absent for whole-document surfaces */
  key?: string | undefined;
  before?: unknown;
  after?: unknown;
  /** for `remove`: what apply does with it */
  onRemoved?: 'keep' | 'retire' | 'delete' | undefined;
  /** the item came from a `$ref` — the plan says "from X" */
  linked?: boolean | undefined;
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

export function diffSurface(
  surface: ConfigSurface,
  current: unknown,
  desired: unknown,
  options: { linkedKeys?: Set<string> | undefined } = {},
): Change[] {
  const { keyOf } = surface;
  if (!keyOf || !Array.isArray(desired) || (current !== undefined && !Array.isArray(current))) {
    // whole document
    if (desired === undefined) return [];
    if (current === undefined) return [{ surface: surface.key, kind: 'create', after: desired }];
    return [
      same(current, desired)
        ? { surface: surface.key, kind: 'none', before: current, after: desired }
        : { surface: surface.key, kind: 'update', before: current, after: desired },
    ];
  }
  const changes: Change[] = [];
  const currentByKey = new Map<string, unknown>();
  for (const item of (current as unknown[]) ?? []) currentByKey.set(keyOf(item), item);
  const seen = new Set<string>();
  for (const item of desired) {
    const key = keyOf(item);
    seen.add(key);
    const linked = options.linkedKeys?.has(key) ? true : undefined;
    const before = currentByKey.get(key);
    if (before === undefined)
      changes.push({ surface: surface.key, kind: 'create', key, after: item, linked });
    else if (same(before, item))
      changes.push({ surface: surface.key, kind: 'none', key, before, after: item, linked });
    else changes.push({ surface: surface.key, kind: 'update', key, before, after: item, linked });
  }
  for (const [key, before] of currentByKey) {
    if (seen.has(key)) continue;
    changes.push({
      surface: surface.key,
      kind: 'remove',
      key,
      before,
      onRemoved: surface.onRemoved ?? 'keep',
    });
  }
  return changes;
}

/** the desired document for a surface after a diff: what `write` receives
 *  — the desired list, plus removed items the policy keeps */
export function applyPolicy(changes: Change[], desired: unknown): unknown {
  if (!Array.isArray(desired)) return desired;
  const kept = changes
    .filter((c) => c.kind === 'remove' && c.onRemoved === 'keep')
    .map((c) => c.before);
  return [...desired, ...kept];
}
