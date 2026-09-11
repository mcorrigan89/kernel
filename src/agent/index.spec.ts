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
import {
  agentTools,
  describeWithResultFields,
  executeEntry,
  toolNameFor,
  dispatchableEntries,
  visibleEntries,
  anthropicTools,
  TOOL_DISCIPLINE_PROMPT,
} from './index.js';

const identity = z.object({ orgId: z.uuid() });
const { command, query } = createMessageKit(identity);
const ORG = '00000000-0000-4000-8000-000000000001';

const invoiceDTO = z.object({
  id: z.uuid(),
  balanceDueCents: z.int().describe('Sum of DUE fees in cents; 0 = settled'),
});

class SendCommand extends command({
  name: 'invoices.send',
  module: 'billing',
  description: 'Send an invoice.',
  input: z.object({ invoiceId: z.uuid() }),
  output: invoiceDTO,
  permission: 'invoices:write',
  agent: { expose: true },
}) {}

class ListQuery extends query({
  name: 'invoices.list',
  module: 'billing',
  description: 'List invoices.',
  input: z.object({}),
  output: z.array(invoiceDTO),
  permission: 'invoices:read',
  agent: { expose: true },
}) {}

class HiddenCommand extends command({
  name: 'invoices.void',
  module: 'billing',
  description: 'Void an invoice.',
  input: z.object({ invoiceId: z.uuid() }),
  output: invoiceDTO,
  permission: 'invoices:write',
  agent: { expose: false },
}) {}

class Conflict extends DomainError {
  readonly code = 'invoices.already_sent';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'Already sent.';
  override get agentGuidance() {
    return 'Do not retry. Fetch the invoice and report its status.';
  }
}

function ctxWith(permissions: string[], modules = ['billing']): CallerContext {
  return {
    requestId: 'r1',
    transport: 'agent',
    actor: { type: 'agent', userId: 'u1' }, // the subpath's own augmentation
    grants: { modules: new Set(modules), permissions: new Set(permissions) },
    identity: { orgId: ORG },
    hop: 0,
  };
}

function setup() {
  const catalog = new Catalog();
  const commandBus = new CommandBus(catalog);
  const queryBus = new QueryBus(catalog);
  commandBus.register(SendCommand, () => ({
    async handle(msg: InstanceType<typeof SendCommand>) {
      if (msg.payload.invoiceId.endsWith('ffff')) return err(new Conflict('already sent'));
      if (msg.payload.invoiceId.endsWith('dead')) throw new Error('secret stack trace');
      return ok({ id: msg.payload.invoiceId, balanceDueCents: 0 });
    },
  }));
  commandBus.register(HiddenCommand, () => ({
    async handle() {
      return ok(null as never);
    },
  }));
  queryBus.register(ListQuery, () => ({
    async handle() {
      return ok([]);
    },
  }));
  return { catalog, commandBus, queryBus, deps: { catalog, commandBus, queryBus } };
}

describe('visibleEntries — presentation-layer filtering', () => {
  it('shows only exposed entries within the caller grants', () => {
    const t = setup();
    const names = visibleEntries(t.catalog, ctxWith(['invoices:write', 'invoices:read'])).map(
      (e) => e.name,
    );
    expect(names).toEqual(['invoices.list', 'invoices.send']); // hidden excluded, sorted
  });

  it('a missing permission or module trims the list', () => {
    const t = setup();
    expect(visibleEntries(t.catalog, ctxWith(['invoices:read'])).map((e) => e.name)).toEqual([
      'invoices.list',
    ]);
    expect(visibleEntries(t.catalog, ctxWith(['invoices:write'], []))).toEqual([]);
  });

  it('dispatchableEntries is grants-only: a non-exposed entry the caller may dispatch is included', () => {
    const t = setup();
    const writer = ctxWith(['invoices:write', 'invoices:read']);
    expect(dispatchableEntries(t.catalog, writer).map((e) => e.name)).toEqual([
      'invoices.list',
      'invoices.send',
      'invoices.void', // not an agent tool — but a writer may still press the button
    ]);
    // visibleEntries is the agent-tool subset of the same answer
    expect(visibleEntries(t.catalog, writer).map((e) => e.name)).toEqual([
      'invoices.list',
      'invoices.send',
    ]);
    // and the grants still trim it
    expect(dispatchableEntries(t.catalog, ctxWith(['invoices:read'])).map((e) => e.name)).toEqual([
      'invoices.list',
    ]);
    expect(dispatchableEntries(t.catalog, ctxWith(['invoices:write'], []))).toEqual([]);
  });
});

describe('tool descriptors', () => {
  it('name mapping, glossary from output describes, schemas attached', () => {
    const t = setup();
    const tools = agentTools(t.deps, ctxWith(['invoices:write', 'invoices:read']));
    const send = tools.find((tool) => tool.name === 'invoices_send')!;
    expect(toolNameFor(t.catalog.get('invoices.send')!)).toBe('invoices_send');
    expect(send.description).toBe(
      'Send an invoice.\n\nResult fields: balanceDueCents — Sum of DUE fees in cents; 0 = settled',
    );
    expect(send.inputJsonSchema['type']).toBe('object');
    expect(send.outputJsonSchema?.['type']).toBe('object');
    // array outputs: glossary still works, no object outputSchema
    const list = tools.find((tool) => tool.name === 'invoices_list')!;
    expect(list.outputJsonSchema).toBeUndefined();
    expect(list.description).toContain('Result fields: []'); // items glossary path
  });

  it('an undescribed output leaves the description untouched', () => {
    const t = setup();
    const entry = t.catalog.get('invoices.void')!;
    // void uses the same DTO — craft one without describes to check the negative
    expect(describeWithResultFields({ ...entry, output: z.object({ a: z.string() }) })).toBe(
      'Void an invoice.',
    );
  });
});

describe('executeEntry — the no-throw boundary', () => {
  const INVOICE = '00000000-0000-4000-8000-00000000000a';

  it('success → {status success, data}', async () => {
    const t = setup();
    const out = JSON.parse(
      await executeEntry(
        t.deps,
        t.catalog.get('invoices.send')!,
        { invoiceId: INVOICE },
        ctxWith(['invoices:write']),
      ),
    );
    expect(out).toEqual({ status: 'success', data: { id: INVOICE, balanceDueCents: 0 } });
  });

  it('domain error → three-audience envelope with guidance, no throw', async () => {
    const t = setup();
    const out = JSON.parse(
      await executeEntry(
        t.deps,
        t.catalog.get('invoices.send')!,
        { invoiceId: '00000000-0000-4000-8000-00000000ffff' },
        ctxWith(['invoices:write']),
      ),
    );
    expect(out).toEqual({
      status: 'error',
      code: 'invoices.already_sent',
      kind: 'conflict',
      user_message: 'Already sent.',
      guidance: 'Do not retry. Fetch the invoice and report its status.',
      retryable: false,
    });
  });

  it('the sink hears each call and result — userMessage on known errors only', async () => {
    const calls: unknown[][] = [];
    const results: unknown[][] = [];
    const sink = {
      onToolCall: (...args: unknown[]) => calls.push(args),
      onToolResult: (...args: unknown[]) => results.push(args),
    };
    const t = setup();
    const entry = t.catalog.get('invoices.send')!;
    const input = { invoiceId: '00000000-0000-4000-8000-00000000ffff' };
    await executeEntry(t.deps, entry, input, ctxWith(['invoices:write']), sink);
    expect(calls).toEqual([['invoices_send', input]]);
    // a KNOWN failure carries the human-safe line for streaming UIs…
    expect(results).toEqual([['invoices_send', 'error', 'invoices.already_sent', 'Already sent.']]);

    results.length = 0;
    const crash = { invoiceId: '00000000-0000-4000-8000-00000000dead' };
    await executeEntry(
      { ...t.deps, logger: { error: () => {} } },
      entry,
      crash,
      ctxWith(['invoices:write']),
      sink,
    );
    // …a crash stays sanitized: code only, no message
    expect(results).toEqual([['invoices_send', 'error', 'internal_error']]);
  });

  it('entitlement denial flows through the SAME envelope — filtering was never authorization', async () => {
    const t = setup();
    const out = JSON.parse(
      await executeEntry(
        t.deps,
        t.catalog.get('invoices.send')!,
        { invoiceId: INVOICE },
        ctxWith([]),
      ),
    );
    // no entitlement middleware wired in this minimal setup would mean ok —
    // so wire it for this assertion
    const { EntitlementMiddleware } = await import('../index.js');
    t.commandBus.use(new EntitlementMiddleware(t.catalog));
    const denied = JSON.parse(
      await executeEntry(
        t.deps,
        t.catalog.get('invoices.send')!,
        { invoiceId: INVOICE },
        ctxWith([]),
      ),
    );
    expect(out.status).toBe('success'); // pre-middleware: documents the seam
    expect(denied).toMatchObject({ status: 'error', code: 'kernel.permission_denied' });
  });

  it('an unexpected throw is sanitized — stack goes to the logger, never the model', async () => {
    const t = setup();
    const logged: object[] = [];
    const deps = { ...t.deps, logger: { error: (obj: object) => logged.push(obj) } };
    const out = JSON.parse(
      await executeEntry(
        deps,
        t.catalog.get('invoices.send')!,
        { invoiceId: '00000000-0000-4000-8000-00000000dead' },
        ctxWith(['invoices:write']),
      ),
    );
    expect(out).toMatchObject({ status: 'error', code: 'internal_error' });
    expect(JSON.stringify(out)).not.toContain('secret stack trace');
    expect(logged).toHaveLength(1);
  });

  it('invalid input → the bus validation envelope, still no throw', async () => {
    const t = setup();
    const out = JSON.parse(
      await executeEntry(
        t.deps,
        t.catalog.get('invoices.send')!,
        { invoiceId: 'nope' },
        ctxWith(['invoices:write']),
      ),
    );
    expect(out).toMatchObject({
      status: 'error',
      code: 'kernel.invalid_input',
      kind: 'validation',
    });
  });
});

describe('the conversation-loop pieces', () => {
  it('anthropicTools pre-shapes descriptors for the SDK; run() stays the no-throw envelope', async () => {
    const t = setup();
    const tools = anthropicTools(t.deps, ctxWith(['invoices:read', 'invoices:write']));
    const send = tools.find((tool) => tool.name === 'invoices_send')!;
    expect(send.input_schema).toMatchObject({ type: 'object' }); // raw API field name
    expect(send.description).toContain('Result fields'); // glossary rides along

    const errorEnvelope = JSON.parse(await send.run({ invoiceId: 'not-a-uuid' }));
    expect(errorEnvelope).toMatchObject({ status: 'error', code: 'kernel.invalid_input' });
  });

  it('TOOL_DISCIPLINE_PROMPT names every envelope field it teaches — the pairing tripwire', () => {
    // if the executeEntry envelope's field names change, this prompt must
    // change in the same commit; these assertions are what makes that loud
    for (const field of ['guidance', 'user_message', 'retryable', 'code']) {
      expect(TOOL_DISCIPLINE_PROMPT).toContain(`\`${field}\``);
    }
    expect(TOOL_DISCIPLINE_PROMPT).toContain('"success" or "error"');
    expect(TOOL_DISCIPLINE_PROMPT).toContain('Never invent ids');
  });
});
