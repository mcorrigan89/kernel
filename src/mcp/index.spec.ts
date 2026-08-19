import '../actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  createMessageKit,
  DomainError,
  QueryBus,
  type CallerContext,
} from '../index.js';
import { handleMcpToolCall, mcpTools } from './index.js';

const { command, query } = createMessageKit(z.object({ orgId: z.uuid() }));
const ORG = '00000000-0000-4000-8000-000000000001';
const INVOICE = '00000000-0000-4000-8000-00000000000a';

const invoiceDTO = z.object({ id: z.uuid(), sent: z.boolean().describe('true once dispatched') });

class SendCommand extends command({
  name: 'invoices.send',
  module: 'billing',
  description: 'Send an invoice.',
  input: z.object({ invoiceId: z.uuid() }),
  output: invoiceDTO,
  permission: 'invoices:write',
  agent: { expose: true },
}) {}

class NotFound extends DomainError {
  readonly code = 'invoices.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'Missing.';
}

class ListQuery extends query({
  name: 'invoices.list',
  module: 'billing',
  description: 'List invoices.',
  input: z.object({}),
  output: z.array(invoiceDTO), // array output: no outputSchema per spec
  permission: 'invoices:read',
  agent: { expose: true },
}) {}

function setup() {
  const catalog = new Catalog();
  const commandBus = new CommandBus(catalog);
  const queryBus = new QueryBus(catalog);
  commandBus.register(SendCommand, () => ({
    async handle(msg: InstanceType<typeof SendCommand>) {
      if (msg.payload.invoiceId.endsWith('ffff')) return err(new NotFound('missing'));
      return ok({ id: msg.payload.invoiceId, sent: true });
    },
  }));
  queryBus.register(ListQuery, () => ({
    async handle() {
      return ok([]);
    },
  }));
  const ctx: CallerContext = {
    requestId: 'r1',
    transport: 'agent',
    actor: { type: 'agent', userId: 'u1' },
    grants: {
      modules: new Set(['billing']),
      permissions: new Set(['invoices:write', 'invoices:read']),
    },
    identity: { orgId: ORG },
    hop: 0,
  };
  return { deps: { catalog, commandBus, queryBus }, ctx };
}

describe('mcpTools', () => {
  it('MCP-shaped definitions: outputSchema only for object outputs, glossaried descriptions', () => {
    const t = setup();
    const tools = mcpTools(t.deps, t.ctx);
    const send = tools.find((tool) => tool.name === 'invoices_send')!;
    expect(send.inputSchema.type).toBe('object');
    expect(send.outputSchema?.type).toBe('object');
    expect(send.description).toContain('Result fields: sent — true once dispatched');
    const list = tools.find((tool) => tool.name === 'invoices_list')!;
    expect(list.outputSchema).toBeUndefined();
  });
});

describe('handleMcpToolCall', () => {
  it('success: text envelope for old clients + structuredContent per spec', async () => {
    const t = setup();
    const result = await handleMcpToolCall(t.deps, t.ctx, 'invoices_send', { invoiceId: INVOICE });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ id: INVOICE, sent: true });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ status: 'success' });
  });

  it('domain error: isError, envelope in text, NO structuredContent', async () => {
    const t = setup();
    const result = await handleMcpToolCall(t.deps, t.ctx, 'invoices_send', {
      invoiceId: '00000000-0000-4000-8000-00000000ffff',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: 'invoices.not_found' });
  });

  it('array-output success: no structuredContent (spec: objects only)', async () => {
    const t = setup();
    const result = await handleMcpToolCall(t.deps, t.ctx, 'invoices_list', {});
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toBeUndefined();
  });

  it('unknown or grants-invisible tool: parseable error, not a throw', async () => {
    const t = setup();
    const unknown = await handleMcpToolCall(t.deps, t.ctx, 'nope', {});
    expect(unknown.isError).toBe(true);
    // a tool outside the caller's grants is unknown BY DESIGN — same path
    const trimmed = {
      ...t.ctx,
      grants: { modules: new Set<string>(), permissions: new Set<string>() },
    };
    const hidden = await handleMcpToolCall(t.deps, trimmed, 'invoices_send', {
      invoiceId: INVOICE,
    });
    expect(hidden.isError).toBe(true);
    expect(hidden.content[0]!.text).toContain('Unknown tool');
  });
});
