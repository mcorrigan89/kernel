// ═══ Changes in words — what an edit does, as the spec would say it ═════════
//
// A Change is structural: `update feeSchedule 'Seat fee'` with before and
// after documents. A person reviewing an edit wants "Seat fee: $60.00 per
// seat → $75.00 per seat". Each surface already knows how to say its
// configuration (`describe`, the same words the rendered spec uses), so a
// change is described by describing both sides and keeping the lines that
// differ: an item of a list surface is described alone; a whole-document
// surface (a form) is described whole and diffed line by line, so a form
// edit reads as the one field that changed.
//
// Pure: the registry, the changes and the app's labels.

import type { Change } from './diff.js';
import { genericDescribe } from './render.js';
import type { ConfigSurface, DescribeContext, SurfaceRegistry } from './surface.js';

export interface DescribedChange {
  surface: string;
  /** the surface's title, for grouping */
  title: string;
  key?: string | undefined;
  kind: Change['kind'];
  /** lines that go away (before) and lines that appear (after), in the
   *  surface's own words — markdown, one statement per line */
  removed: string[];
  added: string[];
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/^\s*-\s+/, '').trim())
    .filter((l) => l.length > 0 && l !== '_None._');

function say(surface: ConfigSurface, document: unknown, ctx: DescribeContext): string[] {
  if (document === undefined) return [];
  try {
    return lines(
      surface.describe
        ? surface.describe(document as never, ctx)
        : genericDescribe(document, surface),
    );
  } catch {
    return lines(genericDescribe(document, surface));
  }
}

export function describeChanges(
  registry: SurfaceRegistry,
  changes: Change[],
  ctx: DescribeContext,
): DescribedChange[] {
  const out: DescribedChange[] = [];
  for (const change of changes) {
    if (change.kind === 'none') continue;
    const surface = registry.get(change.surface);
    if (!surface) continue;
    // one item of a list surface is described as a list of one
    const wrap = (doc: unknown) => (change.key !== undefined && doc !== undefined ? [doc] : doc);
    const before = say(surface, wrap(change.before), ctx);
    const after = say(surface, wrap(change.after), ctx);
    const kept = new Set(before.filter((l) => after.includes(l)));
    out.push({
      surface: change.surface,
      title: surface.title ?? surface.key,
      ...(change.key !== undefined ? { key: change.key } : {}),
      kind: change.kind,
      removed: before.filter((l) => !kept.has(l)),
      added: after.filter((l) => !kept.has(l)),
    });
  }
  return out;
}
