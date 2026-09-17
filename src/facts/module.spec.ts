import '../actors.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  EntitlementMiddleware,
  QueryBus,
  type CallerContext,
} from '../index.js';
import { captureEventBus } from '../testing/index.js';
import type { IEventBus } from '../events/event-bus.js';
import { defineFacts } from '../rules/facts.js';
import { codeFacts, subject } from './catalog.js';
import {
  FactInUse,
  FactNotFound,
  factsModule,
  FactValidationFailed,
  memoryFactRepository,
} from './module.js';
import type { FactGraph } from './resolve.js';

const ORG = '00000000-0000-4000-8000-000000000001';

interface Order {
  id: string;
  total: number;
  buyer: { email: string; vip: boolean } | null;
}
const orders: Record<string, Order> = {
  'o-1': { id: 'o-1', total: 90_00, buyer: { email: 'a@x.io', vip: true } },
  'o-2': { id: 'o-2', total: 10_00, buyer: null },
};

const graph: FactGraph = {
  properties: {
    order: {
      total: { kind: 'scalar', type: 'money', label: 'Total' },
      buyer: { kind: 'ref', subject: 'buyer', label: 'Buyer' },
    },
    buyer: {
      email: { kind: 'scalar', type: 'string', label: 'Email' },
      vip: { kind: 'scalar', type: 'boolean', label: 'VIP' },
    },
  },
  async root(_ctx, ref) {
    return orders[ref.id] ?? null;
  },
  async read(_ctx, node, property) {
    return (node.value as Record<string, unknown>)[property];
  },
};

function setup(overrides: Partial<Parameters<typeof factsModule>[0]> = {}) {
  const kit = createMessageKit(z.object({ orgId: z.uuid() }));
  const repository = memoryFactRepository();
  const catalog = new Catalog();
  const buses = {
    commandBus: new CommandBus(catalog),
    queryBus: new QueryBus(catalog),
    eventBus: captureEventBus() as IEventBus,
  };
  buses.commandBus.use(new EntitlementMiddleware(catalog));
  buses.queryBus.use(new EntitlementMiddleware(catalog));

  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u1' },
    grants: { modules: new Set(['facts']), permissions: new Set(['facts:read', 'facts:write']) },
    identity: { orgId: ORG },
    hop: 0,
  };
  const facts = factsModule({
    kit,
    repository,
    code: [
      codeFacts(
        subject<Order>('order'),
        defineFacts({ 'order.is_big': { type: 'boolean', label: 'Big order', description: '' } }),
        { 'order.is_big': (o) => o.total > 50_00 },
      ),
    ],
    graph: () => graph,
    context: () => ctx,
    ...overrides,
  });
  composeModules(buses, [facts.module]);
  return { ...buses, ctx, facts, repository, catalog };
}

describe('factsModule — facts as data, managed', () => {
  it('lists code facts and stored definitions as one registry with source + version', async () => {
    const { queryBus, commandBus, ctx, facts } = setup();
    const M = facts.messages;
    const defined = await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.buyer_email',
        subject: 'order',
        type: 'string',
        label: 'Buyer email',
        recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'email' }] },
      }),
      ctx,
    );
    expect(defined.isOk()).toBe(true);
    const listed = await queryBus.send(new M.ListFactsQuery({}), ctx);
    expect(listed._unsafeUnwrap().facts.map((f) => `${f.source}:${f.key}`)).toEqual([
      'code:order.is_big',
      'stored:order.buyer_email',
    ]);
    const one = await queryBus.send(new M.GetFactQuery({ key: 'order.buyer_email' }), ctx);
    expect(one._unsafeUnwrap()).toMatchObject({ source: 'stored', version: expect.any(String) });
    const missing = await queryBus.send(new M.GetFactQuery({ key: 'order.nope' }), ctx);
    expect(missing._unsafeUnwrapErr()).toBeInstanceOf(FactNotFound);
  });

  it('define validates the path and the declared type, and protects code keys', async () => {
    const { commandBus, ctx, facts } = setup();
    const M = facts.messages;
    const badPath = await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.buyer_phone',
        subject: 'order',
        type: 'string',
        label: 'x',
        recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'phone' }] },
      }),
      ctx,
    );
    expect(badPath._unsafeUnwrapErr()).toBeInstanceOf(FactValidationFailed);
    expect(badPath._unsafeUnwrapErr().message).toBe("'buyer' has no property 'phone'");

    const badType = await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.buyer_vip',
        subject: 'order',
        type: 'string',
        label: 'x',
        recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'vip' }] },
      }),
      ctx,
    );
    expect(badType._unsafeUnwrapErr().message).toBe(
      "path yields 'boolean', definition declares 'string'",
    );

    const shadow = await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.is_big',
        subject: 'order',
        type: 'money',
        label: 'x',
        recipe: { kind: 'path', steps: [{ property: 'total' }] },
      }),
      ctx,
    );
    expect(shadow._unsafeUnwrapErr().message).toBe("'order.is_big' is a code fact");
  });

  it('config-derived definitions are listed as config, resolve, and cannot be defined over or removed', async () => {
    const vip = {
      key: 'order.buyer_vip',
      subject: 'order',
      type: 'boolean' as const,
      label: 'VIP buyer',
      description: '',
      recipe: { kind: 'path' as const, steps: [{ property: 'buyer' }, { property: 'vip' }] },
      maintenance: 'on_read' as const,
      status: 'active' as const,
      scope: {},
    };
    const { queryBus, commandBus, ctx, facts } = setup({ config: () => [vip] });
    const M = facts.messages;
    const listed = await queryBus.send(new M.ListFactsQuery({}), ctx);
    expect(listed._unsafeUnwrap().facts.map((f) => `${f.source}:${f.key}`)).toEqual([
      'code:order.is_big',
      'config:order.buyer_vip',
    ]);
    const explained = await queryBus.send(
      new M.ExplainFactsQuery({ subject: 'order', id: 'o-1' }),
      ctx,
    );
    expect(explained._unsafeUnwrap().outcomes['order.buyer_vip']).toEqual({
      status: 'resolved',
      value: true,
    });
    const shadow = await commandBus.send(new M.DefineFactCommand({ ...vip, label: 'mine' }), ctx);
    expect(shadow._unsafeUnwrapErr().message).toBe("'order.buyer_vip' is defined by configuration");
    const removed = await commandBus.send(new M.RemoveFactCommand({ key: 'order.buyer_vip' }), ctx);
    expect(removed._unsafeUnwrapErr()).toBeInstanceOf(FactNotFound);
  });

  it('define accepts a formula, preview checks a draft with a live value, usage names the formulas that read a fact', async () => {
    const { commandBus, queryBus, ctx, facts } = setup();
    const M = facts.messages;
    const preview = await queryBus.send(
      new M.PreviewFactQuery({
        subject: 'order',
        recipe: { kind: 'formula', expression: "if(order.is_big, 'big', 'small')" },
        id: 'o-1',
      }),
      ctx,
    );
    expect(preview._unsafeUnwrap()).toEqual({
      ok: true,
      type: 'string',
      reads: ['order.is_big'],
      outcome: { status: 'resolved', value: 'big' },
    });
    const bad = await queryBus.send(
      new M.PreviewFactQuery({
        subject: 'order',
        recipe: { kind: 'formula', expression: 'order.nope + 1' },
      }),
      ctx,
    );
    expect(bad._unsafeUnwrap()).toEqual({
      ok: false,
      error: "unknown fact 'order.nope'",
      reads: [],
    });

    const defined = await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.size',
        subject: 'order',
        type: 'string',
        label: 'Size',
        recipe: { kind: 'formula', expression: "if(order.is_big, 'big', 'small')" },
      }),
      ctx,
    );
    expect(defined._unsafeUnwrap()).toMatchObject({ key: 'order.size', source: 'stored' });
    const mistyped = await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.size2',
        subject: 'order',
        type: 'number',
        label: 'x',
        recipe: { kind: 'formula', expression: "if(order.is_big, 'big', 'small')" },
      }),
      ctx,
    );
    expect(mistyped._unsafeUnwrapErr().message).toBe(
      "formula yields 'string', definition declares 'number'",
    );

    const explained = await queryBus.send(
      new M.ExplainFactsQuery({ subject: 'order', id: 'o-2' }),
      ctx,
    );
    expect(explained._unsafeUnwrap().outcomes['order.size']).toEqual({
      status: 'resolved',
      value: 'small',
    });
    const usage = await queryBus.send(new M.FactUsageQuery({ key: 'order.is_big' }), ctx);
    expect(usage._unsafeUnwrap().dependents).toEqual(['fact: order.size']);
    // a stored input of a formula cannot be removed while the formula reads it
    await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.size_len',
        subject: 'order',
        type: 'integer',
        label: 'Size length',
        recipe: { kind: 'formula', expression: 'len(order.size)' },
      }),
      ctx,
    );
    const refused = await commandBus.send(new M.RemoveFactCommand({ key: 'order.size' }), ctx);
    expect((refused._unsafeUnwrapErr() as FactInUse).dependents).toEqual(['fact: order.size_len']);
  });

  it('paths lists what a builder may offer from a subject', async () => {
    const { queryBus, ctx, facts } = setup();
    const r = await queryBus.send(new facts.messages.FactPathsQuery({ subject: 'order' }), ctx);
    expect(r._unsafeUnwrap().paths.map((p) => `${p.steps.join('.')}:${p.type}`)).toEqual([
      'total:money',
      'buyer.email:string',
      'buyer.vip:boolean',
    ]);
  });

  it('remove is refused while dependents exist, and works once they are gone', async () => {
    let deps = ['rule:flag-vips'];
    const { commandBus, ctx, facts, repository } = setup({ dependents: async () => deps });
    const M = facts.messages;
    await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.buyer_vip',
        subject: 'order',
        type: 'boolean',
        label: 'VIP buyer',
        recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'vip' }] },
      }),
      ctx,
    );
    const refused = await commandBus.send(new M.RemoveFactCommand({ key: 'order.buyer_vip' }), ctx);
    const error = refused._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(FactInUse);
    expect((error as FactInUse).dependents).toEqual(['rule:flag-vips']);
    expect(repository.definitions.has('order.buyer_vip')).toBe(true);

    deps = [];
    const removed = await commandBus.send(new M.RemoveFactCommand({ key: 'order.buyer_vip' }), ctx);
    expect(removed._unsafeUnwrap()).toEqual({ key: 'order.buyer_vip', removed: true });
    expect(repository.definitions.has('order.buyer_vip')).toBe(false);
  });

  it('retire keeps a fact resolving but marks it; restore brings it back; usage names referrers', async () => {
    const { commandBus, queryBus, ctx, facts } = setup({ dependents: async () => ['rule: r1'] });
    const M = facts.messages;
    await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.buyer_email',
        subject: 'order',
        type: 'string',
        label: 'Buyer email',
        recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'email' }] },
      }),
      ctx,
    );
    const retired = await commandBus.send(
      new M.RetireFactCommand({ key: 'order.buyer_email' }),
      ctx,
    );
    expect(retired._unsafeUnwrap()).toMatchObject({ status: 'retired', source: 'stored' });
    // still resolves — nothing that reads it went inert
    const r = await queryBus.send(new M.ExplainFactsQuery({ subject: 'order', id: 'o-1' }), ctx);
    expect(r._unsafeUnwrap().outcomes['order.buyer_email']).toEqual({
      status: 'resolved',
      value: 'a@x.io',
    });
    const listed = await queryBus.send(new M.ListFactsQuery({}), ctx);
    expect(listed._unsafeUnwrap().facts.find((f) => f.key === 'order.buyer_email')?.status).toBe(
      'retired',
    );
    const usage = await queryBus.send(new M.FactUsageQuery({ key: 'order.buyer_email' }), ctx);
    expect(usage._unsafeUnwrap()).toEqual({ key: 'order.buyer_email', dependents: ['rule: r1'] });
    const restored = await commandBus.send(
      new M.RestoreFactCommand({ key: 'order.buyer_email' }),
      ctx,
    );
    expect(restored._unsafeUnwrap().status).toBe('active');
    const missing = await commandBus.send(new M.RetireFactCommand({ key: 'order.nope' }), ctx);
    expect(missing._unsafeUnwrapErr()).toBeInstanceOf(FactNotFound);
  });

  it('explain resolves one subject to outcomes — absent is not error, and the bag holds resolved values only', async () => {
    const { commandBus, queryBus, ctx, facts } = setup();
    const M = facts.messages;
    await commandBus.send(
      new M.DefineFactCommand({
        key: 'order.buyer_email',
        subject: 'order',
        type: 'string',
        label: 'Buyer email',
        recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'email' }] },
      }),
      ctx,
    );
    const r = await queryBus.send(new M.ExplainFactsQuery({ subject: 'order', id: 'o-2' }), ctx);
    expect(r._unsafeUnwrap()).toMatchObject({
      subject: 'order',
      id: 'o-2',
      outcomes: {
        'order.is_big': { status: 'resolved', value: false },
        'order.buyer_email': { status: 'absent' },
      },
      facts: { 'order.is_big': false },
    });
    const gone = await queryBus.send(new M.ExplainFactsQuery({ subject: 'order', id: 'o-9' }), ctx);
    expect(gone._unsafeUnwrap().outcomes['order.is_big']).toEqual({
      status: 'error',
      error: 'subject not found',
    });
  });

  it('a stored definition the graph no longer supports is reported, not served', async () => {
    const { queryBus, ctx, facts, repository } = setup();
    repository.definitions.set('order.buyer_phone', {
      key: 'order.buyer_phone',
      subject: 'order',
      type: 'string',
      label: 'Phone',
      description: '',
      recipe: { kind: 'path', steps: [{ property: 'buyer' }, { property: 'phone' }] },
      maintenance: 'on_read',
      status: 'active',
      scope: {},
    });
    const listed = await queryBus.send(new facts.messages.ListFactsQuery({}), ctx);
    expect(listed._unsafeUnwrap().facts.map((f) => f.key)).toEqual(['order.is_big']);
    expect(listed._unsafeUnwrap().problems).toEqual([
      { key: 'order.buyer_phone', reason: "'buyer' has no property 'phone'" },
    ]);
  });
});
