// ═══ Render: a blueprint as a spec ══════════════════════════════════════════
//
// Deterministic markdown from a document: one section per surface in
// dependency order, each body from the surface's `describe` — the app's
// prose — or, without one, a generic listing so no section is ever missing
// from a spec. References render as "uses …", copies as "based on …",
// then Examples and Assumptions. No timestamps, stable ordering by key: the
// same document always renders the same text, so two rendered specs diff as
// text and `compile(render(b)) ≡ b` is a test.
//
// Pure: the registry and the document only.

import { isCopy, isRef, type Blueprint, type Copy, type Reference } from './document.js';
import type { ConfigSurface, DescribeContext, ScopeRef, SurfaceRegistry } from './surface.js';

export interface RenderOptions {
  /** the document's scope name ('recordType', 'org') — which surfaces to render */
  scopeName: string;
  /** the H1 */
  title: string;
  /** a paragraph under the title — the app's framing */
  intro?: string | undefined;
  /** label a referenced thing the way the UI would; default: the key itself */
  label?: DescribeContext['label'] | undefined;
  /** how to name a scope in prose: { recordType: 'Building Permit' } → 'Building Permit' */
  scopeLabel?: ((scope: ScopeRef) => string) | undefined;
}

export function renderBlueprint(
  registry: SurfaceRegistry,
  doc: Blueprint,
  options: RenderOptions,
): string {
  const label = options.label ?? ((_surface: string, key: string) => key);
  const scopeLabel = options.scopeLabel ?? ((scope: ScopeRef) => Object.values(scope).join(' / '));
  const ctx: DescribeContext = { scope: doc.scope, label };
  const out: string[] = [`# ${options.title}`, ''];
  if (options.intro) out.push(options.intro, '');

  for (const surface of registry.forScope(options.scopeName)) {
    out.push(`## ${surface.title ?? surface.key}`, '');
    const section = doc[surface.key];
    if (section === undefined) {
      out.push('_Not configured._', '');
      continue;
    }
    if (isCopy(section)) {
      out.push(`Based on ${describeSource(section, scopeLabel)}.`, '');
      continue;
    }
    if (isRef(section)) {
      out.push(`Uses ${describeRef(section, surface, label, scopeLabel)}.`, '');
      continue;
    }
    const { owned, refs } = splitRefs(section);
    if (refs.length > 0) {
      for (const r of refs) out.push(`- Uses ${describeRef(r, surface, label, scopeLabel)}.`);
      out.push('');
    }
    if (owned !== undefined) {
      const body = surface.describe
        ? surface.describe(owned, ctx)
        : genericDescribe(owned, surface);
      out.push(body.trimEnd(), '');
    }
  }

  if (doc.examples.length > 0) {
    out.push('## Examples', '');
    for (const ex of doc.examples) {
      const given = ex.subject
        ? `${ex.subject.subject} ${ex.subject.id}`
        : Object.entries(ex.facts ?? {})
            .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
            .join(', ');
      const expects = Object.entries(ex.expect)
        .map(([surface, v]) => `${surface}: ${JSON.stringify(v)}`)
        .join('; ');
      out.push(`- **${ex.name}** — given ${given || 'nothing'}; expect ${expects}.`);
    }
    out.push('');
  }
  if (doc.assumptions.length > 0) {
    out.push('## Assumptions', '');
    for (const a of doc.assumptions) out.push(`- ${a}`);
    out.push('');
  }
  return (
    out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

/** a list section may mix owned items and references; a whole-document
 *  section is owned or a single ref (handled by the caller) */
function splitRefs(section: unknown): { owned: unknown; refs: Reference[] } {
  if (!Array.isArray(section)) return { owned: section, refs: [] };
  const refs = section.filter(isRef);
  const owned = section.filter((i) => !isRef(i) && !isCopy(i));
  return { owned: owned.length > 0 || refs.length === 0 ? owned : undefined, refs };
}

function describeSource(c: Copy, scopeLabel: (s: ScopeRef) => string): string {
  return `${scopeLabel(c.from)}’s ${c.$copy}`;
}

function describeRef(
  r: Reference,
  surface: ConfigSurface,
  label: DescribeContext['label'],
  scopeLabel: (s: ScopeRef) => string,
): string {
  const what = r.item
    ? `“${label(r.$ref, r.item)}”`
    : surface.key === r.$ref
      ? 'the configuration'
      : r.$ref;
  return r.from ? `${what} from ${scopeLabel(r.from)}` : `${what} (${r.$ref})`;
}

/** the fallback body: a bullet per item (keyed by keyOf) or per field —
 *  readable, complete, and deterministic; an app's describe replaces it */
export function genericDescribe(document: unknown, surface: ConfigSurface): string {
  if (Array.isArray(document)) {
    if (document.length === 0) return '_None._';
    return document
      .map((item) => {
        const key = surface.keyOf ? surface.keyOf(item) : undefined;
        const fields = fieldsOf(item, key === undefined ? [] : keyFieldNames(item, key));
        return key === undefined ? `- ${fields}` : `- **${key}**${fields ? ` — ${fields}` : ''}`;
      })
      .join('\n');
  }
  if (typeof document === 'object' && document !== null) {
    return Object.entries(document)
      .map(([k, v]) => `- ${k}: ${scalar(v)}`)
      .join('\n');
  }
  return String(document);
}

function keyFieldNames(item: unknown, key: string): string[] {
  if (typeof item !== 'object' || item === null) return [];
  return Object.entries(item)
    .filter(([, v]) => v === key)
    .map(([k]) => k);
}

function fieldsOf(item: unknown, skip: string[]): string {
  if (typeof item !== 'object' || item === null) return scalar(item);
  return Object.entries(item)
    .filter(([k, v]) => !skip.includes(k) && v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${scalar(v)}`)
    .join(', ');
}

function scalar(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v === null || v === undefined) return '—';
  return JSON.stringify(v);
}
