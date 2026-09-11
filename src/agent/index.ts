// ═══ The agent surface: the catalog IS the tool inventory ═══════════════════
//
// Every agent-exposed catalog entry becomes a tool descriptor: name, a
// description enriched with a result-field glossary, the wire input schema,
// and a no-throw executor that returns envelopes a model can always parse.
// Nothing here is hand-authored per operation — add a `defineCommand` with
// `agent: { expose: true }` and the tool exists.
//
// SDK-AGNOSTIC by design: descriptors are plain data + a run() function, so
// they map onto any LLM SDK in a couple of lines. For Anthropic's tool
// runner:
//
//   import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
//   const tools = agentTools(deps, ctx).map((t) =>
//     betaZodTool({ name: t.name, description: t.description,
//                   inputSchema: t.inputSchema as z.ZodObject, run: t.run }));
//
// Importing this subpath augments the ActorRegistry with the 'agent' actor —
// the vocabulary arrives exactly when the code that needs it does.
//
// Two principles worth internalizing:
//   · FILTERING IS PRESENTATION, NOT AUTHORIZATION — visibleEntries() trims
//     the list to what this caller may do, but the entitlement middleware
//     re-checks every dispatch. A model that somehow calls a hidden tool is
//     denied by the same guard as everyone else.
//   · THE ERROR IS THE UI — failures return {code, kind, user_message,
//     guidance, retryable}: guidance is an imperative next step (from
//     DomainError.agentGuidance), and unexpected crashes are sanitized —
//     full detail to your logger, never into model context.

import { z } from 'zod';
import type { Catalog, CatalogEntry } from '../catalog.js';
import type { CommandBus, QueryBus } from '../bus.js';
import type { CallerContext } from '../context.js';
import { DomainError } from '../domain/error.js';
import type { ICommand, IQuery } from '../messages.js';

declare module '../context.js' {
  interface ActorRegistry {
    /** a conversational agent acting for a user */
    agent: { userId: string };
  }
}

export interface ToolDeps {
  catalog: Catalog;
  commandBus: CommandBus;
  queryBus: QueryBus;
  logger?: { error(obj: object, msg: string): void };
}

/** Observe tool traffic (UI streaming, telemetry). All hooks optional.
 *  `userMessage` is the human-safe failure line (DomainError.userMessage) —
 *  present on known domain errors so a streaming UI can show it without
 *  parsing the envelope; absent on crashes, which stay sanitized. */
export interface ToolEventSink {
  onToolCall?(name: string, input: unknown): void;
  onToolResult?(
    name: string,
    status: 'success' | 'error',
    code?: string,
    userMessage?: string,
  ): void;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  /** the wire input schema (identity-free — the kit guarantees it) */
  inputSchema: z.ZodType;
  /** JSON Schema of the input, for SDKs that want it raw */
  inputJsonSchema: Record<string, unknown>;
  /** JSON Schema of the success value, when the entry declares an output */
  outputJsonSchema?: Record<string, unknown> | undefined;
  /** no-throw executor: always returns a JSON envelope string */
  run(input: unknown): Promise<string>;
}

/** Catalog entries this caller may DISPATCH: within the caller's module and
 *  permission grants, regardless of transport. The question a UI asks before
 *  showing a button, or an HTTP/MCP layer asks before listing a route — an
 *  entry that is not an agent tool (a file upload, say) is still dispatchable
 *  by anyone the grants allow. Presentation-layer trimming — the entitlement
 *  middleware independently enforces on every dispatch. */
export function dispatchableEntries(catalog: Catalog, ctx: CallerContext): CatalogEntry[] {
  return catalog.list().filter((entry) => {
    if (entry.module && !ctx.grants.modules.has(entry.module)) return false;
    if (entry.permission && !ctx.grants.permissions.has(entry.permission)) return false;
    return true;
  });
}

/** The subset of dispatchable entries that are also agent tools: what the
 *  model may be offered. */
export function visibleEntries(catalog: Catalog, ctx: CallerContext): CatalogEntry[] {
  return dispatchableEntries(catalog, ctx).filter((entry) => entry.agent?.expose);
}

/** 'invoices.send' → 'invoices_send' (most SDKs reject dots in tool names). */
export function toolNameFor(entry: CatalogEntry): string {
  return entry.name.replaceAll('.', '_');
}

// Tool RESULTS are raw JSON — the model never sees an output schema per
// call. Result-field semantics travel in the tool DESCRIPTION instead: the
// fields the output DTO bothered to .describe() (the non-obvious ones —
// units, vocabularies, provenance) become a compact glossary appended once
// per tool. Self-limiting: undescribed fields cost zero tokens, and the
// glossary derives from the same schema as your API docs, so it can't drift.
const GLOSSARY_MAX_LINES = 12;

export function describeWithResultFields(entry: CatalogEntry): string {
  const lines: string[] = [];
  collectDescribed(z.toJSONSchema(entry.output) as JsonSchemaNode, '', lines, 0);
  if (lines.length === 0) return entry.description;
  return `${entry.description}\n\nResult fields: ${lines.slice(0, GLOSSARY_MAX_LINES).join('; ')}`;
}

type JsonSchemaNode = {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
};

function collectDescribed(node: JsonSchemaNode, path: string, out: string[], depth: number): void {
  if (depth > 3 || out.length > GLOSSARY_MAX_LINES) return;
  if (node.anyOf) for (const variant of node.anyOf) collectDescribed(variant, path, out, depth);
  if (node.items) collectDescribed(node.items, path ? `${path}[]` : '[]', out, depth + 1);
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const childPath = path ? `${path}.${key}` : key;
    if (child.description) out.push(`${childPath} — ${child.description}`);
    collectDescribed(child, childPath, out, depth + 1);
  }
}

/** The no-throw boundary: dispatch one entry, return a JSON envelope.
 *  Success → {status:'success', data}. Domain error → the three-audience
 *  envelope with guidance. Unexpected throw → sanitized internal_error
 *  (full detail to your logger, never to the model). */
export async function executeEntry(
  deps: ToolDeps,
  entry: CatalogEntry,
  input: unknown,
  ctx: CallerContext,
  sink: ToolEventSink = {},
): Promise<string> {
  const toolName = toolNameFor(entry);
  sink.onToolCall?.(toolName, input);
  try {
    const Ctor = entry.ctor as unknown as new (p: unknown) => ICommand<unknown> & IQuery<unknown>;
    const message = new Ctor(input);
    const result =
      entry.kind === 'command'
        ? await deps.commandBus.send(message, ctx)
        : await deps.queryBus.send(message, ctx);

    const r = result as { isErr(): boolean; error?: unknown; value?: unknown };
    if (r.isErr()) {
      const e = r.error;
      const known = e instanceof DomainError;
      sink.onToolResult?.(
        toolName,
        'error',
        known ? e.code : 'internal_error',
        known ? e.userMessage : undefined,
      );
      return JSON.stringify({
        status: 'error',
        code: known ? e.code : 'internal_error',
        kind: known ? e.kind : 'internal',
        user_message: known ? e.userMessage : 'Something went wrong on our end.',
        guidance: known
          ? e.agentGuidance
          : 'An unexpected internal error. Do not retry, do not speculate about the cause.',
        retryable: known ? e.kind === 'transient' : false,
      });
    }
    sink.onToolResult?.(toolName, 'success');
    return JSON.stringify({ status: 'success', data: r.value });
  } catch (unexpected) {
    deps.logger?.error({ err: unexpected, tool: toolName }, 'agent tool crashed');
    sink.onToolResult?.(toolName, 'error', 'internal_error');
    return JSON.stringify({
      status: 'error',
      code: 'internal_error',
      kind: 'internal',
      user_message: 'Something went wrong on our end.',
      guidance: 'An unexpected internal error. Do not retry, do not speculate about the cause.',
      retryable: false,
    });
  }
}

/** The tool inventory for one caller: build once per session/request. */
export function agentTools(
  deps: ToolDeps,
  ctx: CallerContext,
  sink: ToolEventSink = {},
): ToolDescriptor[] {
  return visibleEntries(deps.catalog, ctx).map((entry) => {
    const outputJson = z.toJSONSchema(entry.output) as { type?: string } & Record<string, unknown>;
    return {
      name: toolNameFor(entry),
      description: describeWithResultFields(entry),
      inputSchema: entry.input,
      inputJsonSchema: z.toJSONSchema(entry.input) as Record<string, unknown>,
      outputJsonSchema: outputJson.type === 'object' ? outputJson : undefined,
      run: (input: unknown) => executeEntry(deps, entry, input, ctx, sink),
    };
  });
}

// ── the conversation-loop pieces: an adapter and a prompt, NOT a loop ────────
//
// The iteration protocol itself (tool_use → tool_result bookkeeping,
// parallel blocks, stop reasons) is the SDK's job now — Anthropic's tool
// runner (client.beta.messages.toolRunner) owns it, vendor-maintained. What
// the kernel owns is the glue only it can provide: the catalog→tool mapping
// and the prompt text that teaches a model the executeEntry envelope. The
// two exports below are those halves; the README shows the ~15-line wiring.

/** The tool-discipline system-prompt block — the OTHER HALF of the
 *  executeEntry envelope contract, versioned with it (if the envelope's
 *  fields change, this text changes in the same commit; the spec pins the
 *  pairing). Compose it into your system prompt AFTER your domain framing:
 *
 *    const system = `You are the billing assistant for ${org}. …` +
 *                   '\n\n' + TOOL_DISCIPLINE_PROMPT;
 */
export const TOOL_DISCIPLINE_PROMPT = `## Using tools
- Tools are the ONLY way to read or change data. Never invent ids, values, or records a tool did not return.
- When the user names something by a human identifier (a name, a reference number), resolve it with a search/list/get tool first, then act on the id the tool returned.
- Every tool returns JSON with status "success" or "error".
- On "error": follow \`guidance\` exactly. You may relay \`user_message\` to the user verbatim. Never surface \`code\`, stack traces, or internal identifiers. Retry only when \`retryable\` is true, and never more than once unless guidance says otherwise.
- Before a destructive or hard-to-reverse action, confirm with the user — unless their last message asked for exactly that action.`;

/** A tool in the raw Anthropic API shape ({ name, description,
 *  input_schema }) plus the runner's \`run\` — structurally compatible with
 *  \`betaTool(...)\` and the messages API's \`tools\` param, with NO SDK
 *  import (the kernel stays dependency-free; you bring the client). */
export interface AnthropicShapedTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  run(input: unknown): Promise<string>;
}

/** agentTools(), pre-shaped for Anthropic's SDK — hand these to betaTool()
 *  and the tool runner, or pass name/description/input_schema straight to
 *  messages.create. run() executes through the bus as the ctx's actor and
 *  always returns an envelope string (never throws). */
export function anthropicTools(
  deps: ToolDeps,
  ctx: CallerContext,
  sink: ToolEventSink = {},
): AnthropicShapedTool[] {
  return agentTools(deps, ctx, sink).map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputJsonSchema,
    run: tool.run,
  }));
}
