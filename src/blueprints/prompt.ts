// ═══ The compile prompt — assembled from the surfaces ═══════════════════════
//
// What a model needs to turn prose into a blueprint: the document's JSON
// schema, one hint per surface (the app's words), the reference forms, and
// the rules of the road (own only what the spec says; assumptions are
// listed, not silent). Assembled the way the agent prompt is assembled from
// tool descriptions — declare a surface and the compiler learns it. The app
// prepends its domain framing and appends the live inventory.
//
// Pure.

import { z } from 'zod';
import { blueprintSchema } from './document.js';
import type { SurfaceRegistry } from './surface.js';

export function compilePrompt(registry: SurfaceRegistry, scopeName: string): string {
  const surfaces = registry.forScope(scopeName);
  const schema = z.toJSONSchema(blueprintSchema(registry, scopeName), { unrepresentable: 'any' });
  const lines = [
    'You compile a specification written in plain language into a BLUEPRINT: one JSON document that',
    `configures a ${scopeName}. Output only the document, valid against the schema below.`,
    '',
    'Sections, in dependency order:',
    ...surfaces.map((s) => `- ${s.key}${s.title ? ` (${s.title})` : ''}: ${s.hint}`),
    '',
    'Rules:',
    '- Include only what the specification says. Do not invent configuration.',
    '- Copy names, labels, option values and free text VERBATIM, character for character — including',
    '  typographic quotes (’ “ ”), dashes and casing. Never normalise or paraphrase them.',
    '- Keep items in the order the specification lists them.',
    '- Where the specification is ambiguous, choose the plainest reading and add one sentence to',
    '  `assumptions` saying what you chose.',
    '- Reference live configuration rather than duplicating it: `{ "$ref": "<section>", "from": { …scope by',
    '  name… }, "item": "<key>" }` uses one item as is; `{ "$copy": "<section>", "from": { … } }` starts from',
    '  another scope’s section. Names, never ids.',
    '- Anything the specification gives as an example ("a $60k job owes $570") becomes an entry in',
    '  `examples`: the facts it states and, per section, what it expects.',
    '',
    'Schema:',
    JSON.stringify(schema),
  ];
  return lines.join('\n');
}
