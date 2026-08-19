// The agent conversation loop — WITHOUT a loop in this codebase. The
// iteration protocol (tool_use → tool_result bookkeeping, parallel blocks,
// stop reasons, caps) belongs to Anthropic's SDK tool runner; the kernel
// contributes the two halves only it can: tools derived from the catalog
// (anthropicTools) and the prompt that teaches the model the error-envelope
// contract (TOOL_DISCIPLINE_PROMPT). The wiring is the ~15 lines in
// section 4 — everything above it is an ordinary kernel app.
//
// Run it:        pnpm --filter example-agent-chat start
// Live mode:     ANTHROPIC_API_KEY=sk-... pnpm --filter example-agent-chat start
// (without a key it prints the wired surface and exits — CI-safe)

import { z } from 'zod';
import { err, ok } from 'neverthrow';
import {
  callerContext,
  Catalog,
  CommandBus,
  createMessageKit,
  DomainError,
  EntitlementMiddleware,
  QueryBus,
} from '@mcorrigan89/kernel';
import {
  anthropicTools,
  TOOL_DISCIPLINE_PROMPT,
  type ToolEventSink,
} from '@mcorrigan89/kernel/agent';

// ── 1. A tiny domain: notes, in memory ──────────────────────────────────────
const kit = createMessageKit(z.object({ byUserId: z.string() }));

class NoteNotFound extends DomainError {
  readonly code = 'notes.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That note could not be found.';
}

const noteDTO = z.object({
  id: z.int().describe('Sequential note id'),
  text: z.string().describe('The note body'),
});

class AddNoteCommand extends kit.command({
  name: 'notes.add',
  module: 'notes',
  permission: 'notes:write',
  description: 'Add a note.',
  input: z.object({ text: z.string().min(1).describe('The note body') }),
  output: noteDTO,
  agent: { expose: true },
}) {}

class ListNotesQuery extends kit.query({
  name: 'notes.list',
  module: 'notes',
  permission: 'notes:read',
  description: 'List all notes, oldest first.',
  input: z.object({}),
  output: z.object({ notes: z.array(noteDTO) }),
  agent: { expose: true },
}) {}

class GetNoteQuery extends kit.query({
  name: 'notes.get',
  module: 'notes',
  permission: 'notes:read',
  description: 'Fetch one note by its id.',
  input: z.object({ noteId: z.int() }),
  output: noteDTO,
  agent: { expose: true },
}) {}

const notes: { id: number; text: string }[] = [];
const catalog = new Catalog();
const commandBus = new CommandBus(catalog);
const queryBus = new QueryBus(catalog);
commandBus.use(new EntitlementMiddleware(catalog));
queryBus.use(new EntitlementMiddleware(catalog));

commandBus.register(AddNoteCommand, () => ({
  async handle(msg: InstanceType<typeof AddNoteCommand>) {
    const note = { id: notes.length + 1, text: msg.payload.text };
    notes.push(note);
    return ok(note);
  },
}));
queryBus.register(ListNotesQuery, () => ({
  async handle() {
    return ok({ notes });
  },
}));
queryBus.register(GetNoteQuery, () => ({
  async handle(msg: InstanceType<typeof GetNoteQuery>) {
    const note = notes.find((n) => n.id === msg.payload.noteId);
    return note ? ok(note) : err(new NoteNotFound(`note ${msg.payload.noteId} not found`));
  },
}));

// ── 2. The agent's caller context — the AGENT actor, acting for a user ──────
const ctx = callerContext({
  transport: 'agent',
  actor: { type: 'agent', userId: 'alice' }, // recorded in every audit row it causes
  grants: { modules: new Set(['notes']), permissions: new Set(['notes:read', 'notes:write']) },
  identity: { byUserId: 'alice' },
});

// ── 3. The kernel's two contributions ───────────────────────────────────────
const sink: ToolEventSink = {
  onToolCall: (name, input) => console.log(`  ⚙ ${name}(${JSON.stringify(input)})`),
  onToolResult: (name, status, code) =>
    console.log(`  → ${name}: ${status}${code ? ` (${code})` : ''}`),
};
const tools = anthropicTools({ catalog, commandBus, queryBus }, ctx, sink);

const system =
  `You are the notes assistant for user alice. Be brief and factual.\n\n` + TOOL_DISCIPLINE_PROMPT;

console.log('tools (from the catalog, grants-filtered):');
for (const tool of tools) console.log(`  ${tool.name} — ${tool.description.split('\n')[0]}`);
console.log(
  `\nsystem prompt tail:\n${TOOL_DISCIPLINE_PROMPT.split('\n').slice(0, 3).join('\n')} …`,
);

// ── 4. The loop — the SDK's, not ours ───────────────────────────────────────
if (!process.env['ANTHROPIC_API_KEY']) {
  console.log('\n(no ANTHROPIC_API_KEY — set one to run the live conversation)');
  process.exit(0);
}

const { default: Anthropic } = await import('@anthropic-ai/sdk');
const { betaTool } = await import('@anthropic-ai/sdk/helpers/beta/json-schema');
const client = new Anthropic();

const runner = client.beta.messages.toolRunner({
  model: 'claude-sonnet-5',
  max_tokens: 1024,
  max_iterations: 8,
  system,
  messages: [
    {
      role: 'user',
      content: 'Add a note that says "ship the kernel", then show me everything I have noted.',
    },
  ],
  tools: tools.map((tool) =>
    betaTool({
      name: tool.name,
      description: tool.description,
      // the raw API is snake_case; the SDK helper is camelCase — same schema
      inputSchema: tool.input_schema as Parameters<typeof betaTool>[0]['inputSchema'],
      run: (input) => tool.run(input),
    }),
  ),
});

console.log('\nconversation:');
const finalMessage = await runner.runUntilDone();
const text = finalMessage.content
  .filter((block): block is { type: 'text'; text: string } & typeof block => block.type === 'text')
  .map((block) => block.text)
  .join('\n');
console.log(`\nagent: ${text}`);
console.log(`\nnotes table now: ${JSON.stringify(notes)}`);
