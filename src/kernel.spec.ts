// The kernel, end to end: a mini "invoices" domain wired exactly the way a
// consuming app would do it — message kit, both buses, the full onion, the
// event bus with a fake transactional store. Every architectural guarantee
// gets one assertion here.
import './actors.js'; // the five-actor preset, as a consumer opts in
import { describe, expect, expectTypeOf, it } from 'vitest';
import { err, ok, type Result } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  createMessageKit,
  createTxStorage,
  DomainError,
  EntitlementMiddleware,
  InMemoryEventBus,
  LoggingMiddleware,
  QueryBus,
  TransactionMiddleware,
  defineEvent,
  prismaTransactions,
  reactionContext,
  type CallerContext,
  type EventMeta,
  type PendingEvent,
} from './index.js';

// ── a fake transactional database: writes stage inside a tx, commit applies ─

class FakeTx {
  staged: (() => void)[] = [];
  stage(apply: () => void) {
    this.staged.push(apply);
  }
  commit() {
    for (const apply of this.staged) apply();
  }
}

class FakeDb {
  invoices = new Map<string, { id: string; sent: boolean }>();
  eventLog: { id: string; type: string; actor: string; hop: number; causation?: string }[] = [];
  txCount = 0;

  async $transaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> {
    this.txCount += 1;
    const tx = new FakeTx();
    const result = await fn(tx); // a throw discards everything staged
    tx.commit();
    return result;
  }
}

// ── the mini domain ─────────────────────────────────────────────────────────

const identity = z.object({ organizationId: z.uuid(), byUserId: z.uuid() });
const { command, query } = createMessageKit(identity);

const invoiceDTO = z.object({ id: z.uuid(), sent: z.boolean() });
const sendInput = z.object({ invoiceId: z.uuid() });

class InvoiceSentEvent extends defineEvent<{ invoiceId: string; byUserId: string }>(
  'invoices.sent',
) {}

class InvoiceNotFound extends DomainError {
  readonly code = 'invoices.not_found';
  readonly kind = 'not_found' as const;
  readonly userMessage = 'That invoice could not be found.';
}

class SendInvoiceCommand extends command({
  name: 'invoices.send',
  module: 'billing',
  description: 'Send a draft invoice.',
  input: sendInput,
  output: invoiceDTO,
  permission: 'invoices:write',
  agent: { expose: true },
}) {}

class GetInvoiceQuery extends query({
  name: 'invoices.get',
  module: 'billing',
  description: 'Fetch one invoice.',
  input: sendInput,
  output: invoiceDTO,
  permission: 'invoices:read',
}) {}

// ── harness ─────────────────────────────────────────────────────────────────

const ORG = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000002';
const INVOICE = '00000000-0000-4000-8000-00000000000a';

function makeCtx(over: Partial<CallerContext<{ organizationId: string; byUserId: string }>> = {}) {
  return {
    requestId: 'req-1',
    transport: 'http',
    actor: { type: 'user' as const, userId: USER },
    grants: {
      modules: new Set(['billing']),
      permissions: new Set(['invoices:write', 'invoices:read']),
    },
    identity: { organizationId: ORG, byUserId: USER },
    hop: 0,
    ...over,
  };
}

function setup() {
  const db = new FakeDb();
  db.invoices.set(INVOICE, { id: INVOICE, sent: false });

  const txStorage = createTxStorage<FakeTx>();
  let logSeq = 0;
  const eventBus = new InMemoryEventBus({
    // the app's one adapter: stage log rows on the tx client, apply on commit
    logWriter: {
      async write(entries: PendingEvent[], client: unknown) {
        for (const entry of entries) {
          const id = `evt-${++logSeq}`;
          entry.eventLogId = id; // ids assigned at write time, pre-commit
          const row = {
            id,
            type: entry.event.eventType,
            actor: entry.meta.actor.type,
            hop: entry.meta.hop,
            ...(entry.meta.causationEventId ? { causation: entry.meta.causationEventId } : {}),
          };
          if (client instanceof FakeTx) client.stage(() => db.eventLog.push(row));
          else db.eventLog.push(row);
        }
      },
    },
    rootClient: db,
    txBuffer: txStorage,
    onError: () => {},
  });

  const catalog = new Catalog();
  const commandBus = new CommandBus(catalog);
  const queryBus = new QueryBus(catalog);
  const logs: string[] = [];
  const logger = {
    info: (_: object, msg: string) => logs.push(`info:${msg}`),
    warn: (_: object, msg: string) => logs.push(`warn:${msg}`),
  };
  commandBus.use(
    new LoggingMiddleware(logger),
    new EntitlementMiddleware(catalog),
    new TransactionMiddleware(prismaTransactions(db), txStorage, eventBus),
  );
  queryBus.use(new LoggingMiddleware(logger), new EntitlementMiddleware(catalog));

  const seen: { payload: unknown }[] = [];
  commandBus.register(SendInvoiceCommand, () => ({
    async handle(msg: InstanceType<typeof SendInvoiceCommand>) {
      seen.push({ payload: msg.payload });
      const { invoiceId, byUserId } = msg.payload;
      const invoice = db.invoices.get(invoiceId);
      if (!invoice) return err(new InvoiceNotFound(`invoice ${invoiceId} not found`));
      const client = txStorage.getClient(db);
      const updated = { ...invoice, sent: true };
      if (client instanceof FakeTx) client.stage(() => db.invoices.set(invoiceId, updated));
      await eventBus.publish([new InvoiceSentEvent({ invoiceId, byUserId })]);
      return ok(updated);
    },
  }));
  queryBus.register(GetInvoiceQuery, () => ({
    async handle(msg: InstanceType<typeof GetInvoiceQuery>) {
      const invoice = db.invoices.get(msg.payload.invoiceId);
      return invoice ? ok(invoice) : err(new InvoiceNotFound('missing'));
    },
  }));

  const delivered: { type: string; meta: EventMeta }[] = [];
  eventBus.subscribe(InvoiceSentEvent, {
    handle: (event, meta) => {
      delivered.push({ type: event.eventType, meta });
      // delivery must be strictly post-commit: the write is already visible
      expect(db.invoices.get(INVOICE)?.sent).toBe(true);
    },
  });

  return { db, commandBus, queryBus, catalog, eventBus, seen, delivered, logs };
}

// ── the guarantees ──────────────────────────────────────────────────────────

describe('the kernel, end to end', () => {
  it('happy path: validates, merges identity, runs the tx, logs + delivers after commit', async () => {
    const t = setup();
    const result = await t.commandBus.send(
      new SendInvoiceCommand({ invoiceId: INVOICE }),
      makeCtx(),
    );

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual({ id: INVOICE, sent: true });
    // the handler saw wire input AND ctx identity as one payload
    expect(t.seen[0]!.payload).toEqual({ invoiceId: INVOICE, organizationId: ORG, byUserId: USER });
    // state + event-log row committed together; delivery carried the row id
    expect(t.db.eventLog).toEqual([{ id: 'evt-1', type: 'invoices.sent', actor: 'user', hop: 0 }]);
    expect(t.delivered[0]!.meta.eventLogId).toBe('evt-1');
    expect(t.logs).toContain('info:invoices.send ok');
    // derived result typing: Result<z.output<invoiceDTO>, DomainError>
    expectTypeOf(result).toEqualTypeOf<Result<{ id: string; sent: boolean }, DomainError>>();
  });

  it('identity is never caller-supplied: input fields are stripped, ctx wins', async () => {
    const t = setup();
    await t.commandBus.send(
      new SendInvoiceCommand({
        invoiceId: INVOICE,
        organizationId: 'spoofed-org', // not in the wire schema → stripped by parse
      } as never),
      makeCtx(),
    );
    expect(t.seen[0]!.payload).toMatchObject({ organizationId: ORG });
  });

  it('identity: [...] — declared-required keys must ARRIVE, or the dispatch fails typed', async () => {
    // an app whose identity fields are optional (some messages run before
    // identity exists) declares per-message requirements instead
    const kit = createMessageKit(
      z.object({ organizationId: z.uuid().optional(), byUserId: z.uuid().optional() }),
    );
    class ScopedCommand extends kit.command({
      name: 'invoices.scoped',
      module: 'billing',
      description: 'x',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      identity: ['organizationId'],
    }) {}

    const catalog = new Catalog();
    const bus = new CommandBus(catalog);
    bus.register(ScopedCommand, () => ({
      async handle(msg: InstanceType<typeof ScopedCommand>) {
        // TYPE-LEVEL: the declared key is non-optional in the payload…
        const org: string = msg.payload.organizationId;
        // …the undeclared one stays optional
        const by: string | undefined = msg.payload.byUserId;
        return ok({ ok: org.length > 0 && by !== '' });
      },
    }));

    // scopeless ctx → loud, typed failure naming the missing key
    const missing = await bus.send(new ScopedCommand({}), { ...makeCtx(), identity: {} });
    const error = missing._unsafeUnwrapErr();
    expect(error.code).toBe('kernel.missing_identity');
    expect(error.agentGuidance).toContain('organizationId');

    // scoped ctx → fine, and byUserId was never required
    const scoped = await bus.send(new ScopedCommand({}), {
      ...makeCtx(),
      identity: { organizationId: ORG },
    });
    expect(scoped.isOk()).toBe(true);

    // TYPE-LEVEL, negative: the key list is checked against the kit's
    // identity schema — a typo'd key cannot compile, so a requirement can
    // never silently guard nothing
    kit.command({
      name: 'invoices.typo',
      module: 'billing',
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      // @ts-expect-error — 'organizatonId' is not an identity key
      identity: ['organizatonId'],
    });
  });

  it('malformed input → Err(kernel.invalid_input) before any middleware or handler', async () => {
    const t = setup();
    const result = await t.commandBus.send(
      new SendInvoiceCommand({ invoiceId: 'not-a-uuid' }),
      makeCtx(),
    );
    expect(result._unsafeUnwrapErr().code).toBe('kernel.invalid_input');
    expect(t.seen).toHaveLength(0);
    expect(t.db.txCount).toBe(0);
  });

  it('a handler Err rolls back state AND event-log rows, delivers nothing', async () => {
    const t = setup();
    const missing = '00000000-0000-4000-8000-0000000000ff';
    const result = await t.commandBus.send(
      new SendInvoiceCommand({ invoiceId: missing }),
      makeCtx(),
    );

    expect(result._unsafeUnwrapErr().code).toBe('invoices.not_found');
    expect(t.db.eventLog).toHaveLength(0); // the log row was staged, never applied
    expect(t.delivered).toHaveLength(0);
    expect(t.logs).toContain('warn:invoices.send failed');
  });

  it('entitlement: a missing module denies BEFORE a transaction ever opens', async () => {
    const t = setup();
    const ctx = makeCtx({
      grants: { modules: new Set(), permissions: new Set(['invoices:write']) },
    });
    const result = await t.commandBus.send(new SendInvoiceCommand({ invoiceId: INVOICE }), ctx);
    expect(result._unsafeUnwrapErr().code).toBe('kernel.module_not_enabled');
    expect(t.db.txCount).toBe(0);
    // outermost logging still observed the denial
    expect(t.logs).toContain('warn:invoices.send failed');
  });

  it('entitlement: a missing permission denies with the permission named', async () => {
    const t = setup();
    const ctx = makeCtx({ grants: { modules: new Set(['billing']), permissions: new Set() } });
    const result = await t.commandBus.send(new SendInvoiceCommand({ invoiceId: INVOICE }), ctx);
    const error = result._unsafeUnwrapErr();
    expect(error.code).toBe('kernel.permission_denied');
    expect(error.message).toContain('invoices:write');
  });

  it('queries skip the transaction layer entirely', async () => {
    const t = setup();
    const result = await t.queryBus.send(new GetInvoiceQuery({ invoiceId: INVOICE }), makeCtx());
    expect(result._unsafeUnwrap()).toEqual({ id: INVOICE, sent: false });
    expect(t.db.txCount).toBe(0);
  });

  it('registration is safe by construction: duplicates and unknowns throw at the seams', async () => {
    const t = setup();
    expect(() =>
      t.commandBus.register(SendInvoiceCommand, () => ({ handle: async () => ok(1) })),
    ).toThrow(/already registered/);
    class UnregisteredCommand extends command({
      name: 'invoices.void',
      module: 'billing',
      description: 'x',
      input: sendInput,
      output: invoiceDTO,
    }) {}
    await expect(
      t.commandBus.send(new UnregisteredCommand({ invoiceId: INVOICE }), makeCtx()),
    ).rejects.toThrow(/No handler registered/);
  });

  it('a reactive dispatch continues the causal chain: hop+1, causation = the triggering row', async () => {
    const t = setup();
    // a subscriber that reacts to invoices.sent by dispatching a follow-up
    // command THROUGH the bus, exactly as an automation engine would
    class FollowUpCommand extends command({
      name: 'invoices.follow_up',
      module: 'billing',
      description: 'React to a sent invoice.',
      input: z.object({ invoiceId: z.uuid() }),
      output: z.object({ done: z.boolean() }),
    }) {}
    class FollowedUpEvent extends defineEvent<{ invoiceId: string }>('invoices.followed_up') {}
    t.commandBus.register(FollowUpCommand, () => ({
      async handle(msg: InstanceType<typeof FollowUpCommand>) {
        await t.eventBus.publish([new FollowedUpEvent({ invoiceId: msg.payload.invoiceId })]);
        return ok({ done: true });
      },
    }));
    t.eventBus.subscribe(InvoiceSentEvent, {
      handle: async (event, meta) => {
        await t.commandBus.send(
          new FollowUpCommand({ invoiceId: event.data['invoiceId'] as string }),
          reactionContext({
            meta,
            actor: { type: 'system', name: 'follow-upper' },
            grants: { modules: new Set(['billing']), permissions: new Set() },
            identity: { organizationId: ORG, byUserId: USER },
          }),
        );
      },
    });

    await t.commandBus.send(new SendInvoiceCommand({ invoiceId: INVOICE }), makeCtx());

    // two log rows: the original (hop 0, no causation) and the reaction
    // (hop 1, causation → the row that triggered it). This pair of columns
    // is what lets "why did this happen?" reconstruct as a causal tree.
    expect(t.db.eventLog).toEqual([
      { id: 'evt-1', type: 'invoices.sent', actor: 'user', hop: 0 },
      { id: 'evt-2', type: 'invoices.followed_up', actor: 'system', hop: 1, causation: 'evt-1' },
    ]);
    // and the reaction ran in its OWN transaction, after the first committed
    expect(t.db.txCount).toBe(2);
  });

  it('a handler THROW (not Err) propagates as a crash — and nothing was committed', async () => {
    const t = setup();
    class CrashCommand extends command({
      name: 'invoices.crash',
      module: 'billing',
      description: 'x',
      input: z.object({}),
      output: invoiceDTO,
      permission: 'invoices:write',
    }) {}
    t.commandBus.register(CrashCommand, () => ({
      async handle(): Promise<Result<{ id: string; sent: boolean }, DomainError>> {
        throw new Error('programmer error');
      },
    }));
    await expect(t.commandBus.send(new CrashCommand({}), makeCtx())).rejects.toThrow(
      'programmer error',
    );
    expect(t.db.eventLog).toHaveLength(0); // the tx rolled back with the throw
    expect(t.delivered).toHaveLength(0);
  });

  it('two buses sharing a catalog cannot register the same message name', () => {
    const t = setup();
    class Clash extends query({
      name: 'invoices.get', // already registered on the query bus
      module: 'billing',
      description: 'x',
      input: sendInput,
      output: invoiceDTO,
    }) {}
    expect(() =>
      t.commandBus.register(Clash as never, () => ({ handle: async () => ok(1) })),
    ).toThrow(/duplicate message name/);
  });

  it('the catalog carries the full self-description, sorted', () => {
    const t = setup();
    const names = t.catalog.list().map((e) => e.name);
    expect(names).toEqual(['invoices.get', 'invoices.send']);
    const entry = t.catalog.get('invoices.send')!;
    expect(entry).toMatchObject({
      kind: 'command',
      module: 'billing',
      permission: 'invoices:write',
      agent: { expose: true },
    });
    expect(entry.input).toBe(sendInput);
    expect(entry.output).toBe(invoiceDTO);
  });
});
