// ═══ The property catalog + path validation — the PURE layer ════════════════
//
// A path fact walks the app's object graph, and the graph is described as
// DATA too: a PropertyCatalog names, per subject, every property a path may
// step through — scalars (terminal, with a fact type), refs (one related
// subject — the walk continues) and collections (many related subjects —
// terminal only through an aggregate, which is phase 2's formula recipe).
//
// Validation runs at SAVE and again at resolve; the catalog is the app's
// (built from its DTOs, loaders, or config — form fields become properties
// of 'intake', GIS layers of 'location'). Because the catalog is a value,
// the same check runs in a browser builder, and a CI step can diff two
// catalogs and name the stored paths a rename would break.
//
// IMPORT HYGIENE — types from the pure layer only.

import type { FactType, PathRecipe } from './definition.js';

export type PropertyDef =
  | { kind: 'scalar'; type: FactType; label: string; description?: string; enumValues?: string[] }
  | { kind: 'ref'; subject: string; label: string; description?: string }
  | { kind: 'collection'; subject: string; label: string; description?: string };

/** subject → property → what stepping through it yields */
export type PropertyCatalog = Record<string, Record<string, PropertyDef>>;

export const MAX_PATH_DEPTH = 6;

export type PathCheck =
  | { ok: true; type: FactType; enumValues?: string[] | undefined; subjects: string[] }
  | { ok: false; reason: string };

/** Walk a path through the catalog WITHOUT any data: every step must name a
 *  property of the current subject; refs continue the walk; the last step
 *  must land on a scalar. Returns the terminal type (what the definition
 *  must declare) and the subjects visited (what a reference index records). */
export function checkPath(
  subject: string,
  recipe: PathRecipe,
  catalog: PropertyCatalog,
): PathCheck {
  if (recipe.steps.length > MAX_PATH_DEPTH) {
    return { ok: false, reason: `path deeper than ${MAX_PATH_DEPTH} steps` };
  }
  let current = subject;
  const subjects = [subject];
  for (const [index, step] of recipe.steps.entries()) {
    const properties = catalog[current];
    if (!properties) return { ok: false, reason: `unknown subject '${current}'` };
    const property = properties[step.property];
    if (!property) {
      return { ok: false, reason: `'${current}' has no property '${step.property}'` };
    }
    const last = index === recipe.steps.length - 1;
    switch (property.kind) {
      case 'scalar':
        if (!last) {
          return {
            ok: false,
            reason: `'${current}.${step.property}' is a value — nothing to step into`,
          };
        }
        return { ok: true, type: property.type, enumValues: property.enumValues, subjects };
      case 'ref':
        current = property.subject;
        subjects.push(current);
        break;
      case 'collection':
        // one row out of many is a CHOICE a path cannot express honestly —
        // "the inspection" of a record with three; aggregates belong to the
        // formula recipe, which says which and how
        return {
          ok: false,
          reason: `'${current}.${step.property}' is a collection — a path cannot pick one; aggregate it with a formula`,
        };
    }
  }
  return { ok: false, reason: `path ends on subject '${current}', not a value` };
}

/** Describe the catalog for builders and agents: every reachable scalar as
 *  a suggested path with its type, breadth-first to the depth cap. What an
 *  authoring UI lists under "add a field from…". */
export function reachablePaths(
  subject: string,
  catalog: PropertyCatalog,
  maxDepth = 3,
): { steps: string[]; type: FactType; label: string; enumValues?: string[] | undefined }[] {
  const out: ReturnType<typeof reachablePaths> = [];
  // breadth-first: a subject's own values before anything reached through a
  // ref, so the list reads near-to-far however the catalog is ordered
  let frontier: { current: string; steps: string[]; labels: string[]; seen: Set<string> }[] = [
    { current: subject, steps: [], labels: [], seen: new Set([subject]) },
  ];
  while (frontier.length > 0 && frontier[0]!.steps.length < maxDepth) {
    const next: typeof frontier = [];
    for (const { current, steps, labels, seen } of frontier) {
      for (const [name, property] of Object.entries(catalog[current] ?? {})) {
        const path = [...steps, name];
        const label = [...labels, property.label];
        if (property.kind === 'scalar') {
          out.push({
            steps: path,
            type: property.type,
            label: label.join(' › '),
            enumValues: property.enumValues,
          });
        } else if (property.kind === 'ref' && !seen.has(property.subject)) {
          next.push({
            current: property.subject,
            steps: path,
            labels: label,
            seen: new Set([...seen, property.subject]),
          });
        }
      }
    }
    frontier = next;
  }
  return out;
}
