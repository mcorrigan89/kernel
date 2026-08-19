import '../actors.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Catalog, CommandBus, createMessageKit, defineEvent } from '../index.js';
import { captureEventBus, grantsFor, makeCtx } from './index.js';

describe('makeCtx', () => {
  it('defaults everything but actor and identity', () => {
    const ctx = makeCtx({ actor: { type: 'user', userId: 'u1' }, identity: { orgId: 'o1' } });
    expect(ctx).toMatchObject({ requestId: 'req-test', transport: 'test', hop: 0 });
    expect(ctx.identity).toEqual({ orgId: 'o1' });
  });
});

describe('grantsFor', () => {
  it('derives the fully-granted caller from the catalog itself', () => {
    const { command } = createMessageKit(z.object({}));
    class A extends command({
      name: 'a.do',
      module: 'alpha',
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      permission: 'alpha:write',
    }) {}
    class B extends command({
      name: 'b.do',
      module: 'beta',
      description: 'x',
      input: z.object({}),
      output: z.object({}),
    }) {}
    const catalog = new Catalog();
    const bus = new CommandBus(catalog);
    bus.register(A, () => ({ handle: async () => ({}) as never }));
    bus.register(B, () => ({ handle: async () => ({}) as never }));
    const grants = grantsFor(catalog);
    expect([...grants.modules].sort()).toEqual(['alpha', 'beta']);
    expect([...grants.permissions]).toEqual(['alpha:write']);
  });
});

describe('captureEventBus', () => {
  class Happened extends defineEvent<{ id: string }>('things.happened') {}

  it('records publishes; deliver fans out to subscribers with eventLogId', async () => {
    const bus = captureEventBus();
    const seen: string[] = [];
    bus.subscribe(Happened, {
      handle: (e, meta) => void seen.push(`${e.data['id']}:${meta.eventLogId}`),
    });

    await bus.publish([new Happened({ id: 'x' })]);
    expect(bus.published).toHaveLength(1);
    expect(seen).toHaveLength(0); // publish records, never delivers — like the real tx path

    await bus.deliver([
      {
        event: new Happened({ id: 'y' }),
        meta: { actor: { type: 'system', name: 't' }, hop: 0 },
        eventLogId: 'evt-9',
      },
    ]);
    expect(seen).toEqual(['y:evt-9']);
  });
});
