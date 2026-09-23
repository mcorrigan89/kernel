// ═══ Reference resolution against live configuration ═══════════════════════
//
// A blueprint may USE what is live without owning it: `$ref` names one item
// (or a whole section) of a surface in some scope; `$copy` starts a section
// from another scope's. Both are resolved here, at plan time, by STABLE KEY
// through the referenced surface's cataloged `read` — as the caller, so a
// reference the caller may not see fails to resolve like one that does not
// exist.
//
// What resolution produces is the document the differ compares: every
// `$copy` expanded into an owned section, every same-surface `$ref` replaced
// by the referenced item (marked linked, so the plan says "from X" and a
// later apply re-resolves rather than freezing a copy), and every cross-
// surface `$ref` — "this org-wide rule applies here" — checked and dropped
// (it changes nothing; it must merely exist). Unresolved references are
// returned with their paths; the planner blocks on them.

import type { QueryBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import { isCopy, isRef, type Blueprint, type Copy, type Reference } from './document.js';
import type { ScopeRef, SurfaceRegistry } from './surface.js';

export interface ResolvedRef {
  path: string;
  ref: Reference | Copy;
  /** the referenced document (an item, or a whole section) */
  document: unknown;
}

export interface UnresolvedRef {
  path: string;
  ref: Reference | Copy;
  reason: string;
}

export interface Resolution {
  /** the document with copies expanded and same-surface refs inlined */
  document: Blueprint;
  /** items that came from a reference: path in the resolved document → source */
  linked: { path: string; ref: Reference; document: unknown }[];
  /** sections that were copied: surface key → source */
  copied: { surface: string; from: ScopeRef }[];
  /** cross-surface acknowledgements that resolved */
  acknowledged: ResolvedRef[];
  unresolved: UnresolvedRef[];
}

/** Read one surface's document for a scope, through the bus as the caller. */
async function readSection(
  registry: SurfaceRegistry,
  queryBus: QueryBus,
  ctx: CallerContext,
  surfaceKey: string,
  scope: ScopeRef,
  cache: Map<string, Promise<unknown>>,
): Promise<{ ok: true; document: unknown } | { ok: false; reason: string }> {
  const surface = registry.get(surfaceKey);
  if (!surface) return { ok: false, reason: `no config surface '${surfaceKey}'` };
  const input = surface.readInput ? surface.readInput(scope) : {};
  const cacheKey = `${surface.read.messageName}:${JSON.stringify(input)}`;
  let pending = cache.get(cacheKey);
  if (!pending) {
    const Ctor = surface.read as unknown as new (input: unknown) => Parameters<QueryBus['send']>[0];
    pending = queryBus.send(new Ctor(input), ctx).then((result) => {
      const r = result as { isErr(): boolean; value?: unknown; error?: { message?: string } };
      if (r.isErr()) throw new Error(r.error?.message ?? 'read failed');
      return r.value;
    });
    cache.set(cacheKey, pending);
  }
  try {
    const document = surface.select(await pending, scope);
    if (document === undefined) {
      return { ok: false, reason: `${surfaceKey} is not configured for ${describeScope(scope)}` };
    }
    return { ok: true, document };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

const describeScope = (scope: ScopeRef) =>
  Object.entries(scope)
    .map(([k, v]) => `${k} '${v}'`)
    .join(', ') || 'the organization';

export async function resolveRefs(
  registry: SurfaceRegistry,
  queryBus: QueryBus,
  ctx: CallerContext,
  doc: Blueprint,
): Promise<Resolution> {
  const cache = new Map<string, Promise<unknown>>();
  const resolution: Resolution = {
    document: { ...doc },
    linked: [],
    copied: [],
    acknowledged: [],
    unresolved: [],
  };
  const read = (key: string, scope: ScopeRef) =>
    readSection(registry, queryBus, ctx, key, scope, cache);

  for (const [key, section] of Object.entries(doc)) {
    if (
      key === 'scope' ||
      key === 'examples' ||
      key === 'assumptions' ||
      key === 'questions' ||
      key === 'specVersion'
    )
      continue;
    const surface = registry.get(key);
    if (!surface) continue; // the schema already refused unknown sections; belt to that suspender

    if (isCopy(section)) {
      const source = await read(section.$copy, section.from);
      if (!source.ok) {
        resolution.unresolved.push({ path: key, ref: section, reason: source.reason });
        delete resolution.document[key];
        continue;
      }
      resolution.document[key] = source.document;
      resolution.copied.push({ surface: key, from: section.from });
      continue;
    }

    if (isRef(section)) {
      const target = await resolveOne(section, doc.scope, read, surface.keyOf);
      if (!target.ok) {
        resolution.unresolved.push({ path: key, ref: section, reason: target.reason });
        delete resolution.document[key];
        continue;
      }
      if (section.$ref === key) {
        resolution.document[key] = target.document;
        resolution.linked.push({ path: key, ref: section, document: target.document });
      } else {
        resolution.acknowledged.push({ path: key, ref: section, document: target.document });
        delete resolution.document[key];
      }
      continue;
    }

    if (Array.isArray(section)) {
      const items: unknown[] = [];
      for (const [i, item] of section.entries()) {
        const path = `${key}[${i}]`;
        if (isCopy(item)) {
          resolution.unresolved.push({
            path,
            ref: item,
            reason: '$copy applies to a whole section, not an item',
          });
          continue;
        }
        if (!isRef(item)) {
          items.push(item);
          continue;
        }
        const target = await resolveOne(item, doc.scope, read, surface.keyOf);
        if (!target.ok) {
          resolution.unresolved.push({ path, ref: item, reason: target.reason });
          continue;
        }
        if (item.$ref === key) {
          items.push(target.document);
          resolution.linked.push({
            path: `${key}[${items.length - 1}]`,
            ref: item,
            document: target.document,
          });
        } else {
          resolution.acknowledged.push({ path, ref: item, document: target.document });
        }
      }
      resolution.document[key] = items;
    }
  }
  return resolution;
}

/** one `$ref`: the section of the named surface in the named scope (this
 *  document's scope when `from` is omitted), narrowed to one item by key */
async function resolveOne(
  ref: Reference,
  ownScope: ScopeRef,
  read: (
    key: string,
    scope: ScopeRef,
  ) => Promise<{ ok: true; document: unknown } | { ok: false; reason: string }>,
  keyOf: ((item: unknown) => string) | undefined,
): Promise<{ ok: true; document: unknown } | { ok: false; reason: string }> {
  const source = await read(ref.$ref, ref.from ?? ownScope);
  if (!source.ok) return source;
  if (ref.item === undefined) return source;
  if (!Array.isArray(source.document)) {
    return { ok: false, reason: `${ref.$ref} is not a list — omit 'item'` };
  }
  const found = source.document.find(
    (entry) => (keyOf ? keyOf(entry) : String(entry)) === ref.item,
  );
  if (found === undefined) {
    return {
      ok: false,
      reason: `${ref.$ref} of ${describeScope(ref.from ?? ownScope)} has no item '${ref.item}'`,
    };
  }
  return { ok: true, document: found };
}
