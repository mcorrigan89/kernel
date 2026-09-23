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
    '- When an ambiguity changes what happens — how a fee is worked out, whether a step or question is',
    '  required, who is notified, when something applies — ALSO add it to `questions`: the question in the',
    '  words of the specification (never field keys or fact names), and 2–4 `choices`, each a complete',
    '  sentence that could be added to the specification as is ("The seating fee is $60 per seat."). Put',
    '  your chosen reading first. Set `about` to the section. Keep the document complete: configure your',
    '  chosen reading while the question is open. At most five questions; skip ones that do not matter.',
    '- Drop a question once the specification answers it (look for a "Clarifications" section).',
    '- Reference live configuration rather than duplicating it: `{ "$ref": "<section>", "from": { …scope by',
    '  name… }, "item": "<key>" }` uses one item as is; `{ "$copy": "<section>", "from": { … } }` starts from',
    '  another scope’s section. Names, never ids.',
    '- Anything the specification gives as an example ("a $60k job owes $570") becomes an entry in',
    '  `examples`: the facts it states and, per section, what it expects, in the shape that section’s',
    '  description asks for.',
    '- Then add up to three `suggested: true` examples of cases the specification implies but does not',
    '  state — a threshold exactly, zero, the largest case — each with the result the specification implies.',
    '  Name each in plain words ("A café with no seats"). Keep an existing suggested example unless the',
    '  specification now states it (then drop the flag), and never suggest one the specification states.',
    '',
    'Schema:',
    JSON.stringify(schema),
  ];
  return lines.join('\n');
}
