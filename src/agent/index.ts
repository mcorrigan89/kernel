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

/** Observe tool traffic (UI streaming, telemetry). All hooks optional. */
export interface ToolEventSink {
  onToolCall?(name: string, input: unknown): void;
  onToolResult?(name: string, status: 'success' | 'error', code?: string): void;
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

/** Catalog entries this caller may see: agent-exposed AND within the
 *  caller's module/permission grants. Presentation-layer trimming — the
 *  entitlement middleware independently enforces on every dispatch. */
export function visibleEntries(catalog: Catalog, ctx: CallerContext): CatalogEntry[] {
  return catalog.list().filter((entry) => {
    if (!entry.agent?.expose) return false;
    if (entry.module && !ctx.grants.modules.has(entry.module)) return false;
    if (entry.permission && !ctx.grants.permissions.has(entry.permission)) return false;
    return true;
  });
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
      sink.onToolResult?.(toolName, 'error', known ? e.code : 'internal_error');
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
