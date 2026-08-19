// ═══ The MCP surface: the same catalog, a second protocol ═══════════════════
//
// One registry, two agent surfaces: whatever the in-app agent can do (the
// ./agent subpath), external MCP clients can do through the same executor,
// the same grants, the same middleware. This module produces MCP-wire-shaped
// values; wiring them into the official SDK is ~12 lines of YOUR code, so
// the kernel takes no SDK dependency:
//
//   import { Server } from '@modelcontextprotocol/sdk/server/index.js';
//   import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
//   import { mcpTools, handleMcpToolCall } from '@mcorrigan89/kernel/mcp';
//
//   const server = new Server({ name: 'my-app', version: '1.0.0' }, { capabilities: { tools: {} } });
//   server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpTools(deps, ctx) }));
//   server.setRequestHandler(CallToolRequestSchema, async (request) =>
//     handleMcpToolCall(deps, ctx, request.params.name, request.params.arguments ?? {}));
//
// Identity comes from however YOUR transport authenticates the MCP request
// (a header, a session) — build the CallerContext there, like any transport.

import { z } from 'zod';
import type { CallerContext } from '../context.js';
import {
  describeWithResultFields,
  executeEntry,
  toolNameFor,
  visibleEntries,
  type ToolDeps,
  type ToolEventSink,
} from '../agent/index.js';

/** An MCP tool definition (2025-06 spec shape). outputSchema is attached
 *  only for object-typed outputs — the spec requires structuredContent to be
 *  an object; array-result tools still carry the description glossary. */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object' } & Record<string, unknown>;
  outputSchema?: ({ type: 'object' } & Record<string, unknown>) | undefined;
}

export interface McpToolCallResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
  structuredContent?: Record<string, unknown> | undefined;
}

export function mcpTools(deps: ToolDeps, ctx: CallerContext): McpToolDefinition[] {
  return visibleEntries(deps.catalog, ctx).map((entry) => {
    const outputJson = z.toJSONSchema(entry.output) as { type?: string } & Record<string, unknown>;
    return {
      name: toolNameFor(entry),
      description: describeWithResultFields(entry),
      inputSchema: z.toJSONSchema(entry.input) as McpToolDefinition['inputSchema'],
      outputSchema:
        outputJson.type === 'object'
          ? (outputJson as McpToolDefinition['outputSchema'])
          : undefined,
    };
  });
}

/** Execute one MCP tool call. Text content always carries the full envelope
 *  (older clients); structuredContent mirrors the success data when the tool
 *  declared an object outputSchema, per spec. Unknown/invisible tools return
 *  an error result, not a throw — a client working from a stale tool list
 *  gets something it can parse. */
export async function handleMcpToolCall(
  deps: ToolDeps,
  ctx: CallerContext,
  name: string,
  args: unknown,
  sink: ToolEventSink = {},
): Promise<McpToolCallResult> {
  const entry = visibleEntries(deps.catalog, ctx).find((e) => toolNameFor(e) === name);
  if (!entry) {
    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }

  const envelope = await executeEntry(deps, entry, args, ctx, sink);
  const parsed = JSON.parse(envelope) as { status: string; data?: unknown };
  const outputJson = z.toJSONSchema(entry.output) as { type?: string };
  const structured =
    parsed.status === 'success' && outputJson.type === 'object' && parsed.data
      ? { structuredContent: parsed.data as Record<string, unknown> }
      : {};

  return {
    content: [{ type: 'text', text: envelope }],
    isError: parsed.status === 'error',
    ...structured,
  };
}
