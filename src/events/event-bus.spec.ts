import '../actors.js';
import { describe, expect, it } from 'vitest';
import { defineEvent } from './event.js';
import { InMemoryEventBus, type EventMeta, type PendingEvent } from './event-bus.js';

class Sent extends defineEvent<{ id: string }>('invoices.sent') {}
class Other extends defineEvent<{ id: string }>('invoices.other') {}

const META: EventMeta = { actor: { type: 'user', userId: 'u1' }, hop: 0 };

function setup(txStore?: { tx: unknown; pending: PendingEvent[]; meta: EventMeta }) {
  const writes: { count: number; client: unknown }[] = [];
  const errors: string[] = [];
  let seq = 0;
  const bus = new InMemoryEventBus({
    logWriter: {
      async write(entries, client) {
        writes.push({ count: entries.length, client });
        for (const entry of entries) entry.eventLogId = `evt-${++seq}`;
      },
    },
    rootClient: 'ROOT',
    txBuffer: { getStore: () => txStore },
    onError: (e, type) => errors.push(`${type}:${(e as Error).message}`),
  });
  return { bus, writes, errors };
}

describe('InMemoryEventBus — the transactional path', () => {
  it('buffers into the store and writes with the TX client; nothing delivers yet', async () => {
    const txStore = { tx: 'TX', pending: [] as PendingEvent[], meta: META };
    const t = setup(txStore);
    const seen: string[] = [];
    t.bus.subscribe(Sent, { handle: (e) => void seen.push(e.data['id'] as string) });

    await t.bus.publish([new Sent({ id: 'a' })]); // no explicit meta: inherits the store's

    expect(t.writes).toEqual([{ count: 1, client: 'TX' }]);
    expect(txStore.pending).toHaveLength(1);
    expect(txStore.pending[0]!.meta).toBe(META); // handlers never see ctx — meta comes from the dispatch
    expect(seen).toHaveLength(0); // delivery is the middleware's after-commit job
  });
});

describe('InMemoryEventBus — outside a transaction', () => {
  it('with explicit meta: writes via the ROOT client and delivers immediately', async () => {
    const t = setup(undefined);
    const seen: (string | undefined)[] = [];
    t.bus.subscribe(Sent, { handle: (_e, meta) => void seen.push(meta.eventLogId) });

    await t.bus.publish([new Sent({ id: 'a' })], META);

    expect(t.writes).toEqual([{ count: 1, client: 'ROOT' }]);
    expect(seen).toEqual(['evt-1']); // delivery stamped with the row id
  });

  it('without meta: refuses — an unattributed event must never reach the log', async () => {
    const t = setup(undefined);
    await expect(t.bus.publish([new Sent({ id: 'a' })])).rejects.toThrow(/requires explicit meta/);
    expect(t.writes).toHaveLength(0);
  });

  it('publishing zero events is a no-op', async () => {
    const t = setup(undefined);
    await t.bus.publish([]);
    expect(t.writes).toHaveLength(0);
  });
});

describe('InMemoryEventBus — delivery isolation (the documented guarantee)', () => {
  it('a throwing subscriber is reported and NEVER breaks siblings or later events', async () => {
    const t = setup(undefined);
    const seen: string[] = [];
    t.bus.subscribe(Sent, {
      handle: () => {
        throw new Error('subscriber bug');
      },
    });
    t.bus.subscribe(Sent, { handle: (e) => void seen.push(`sibling:${e.data['id']}`) });
    t.bus.subscribeAll({ handle: (e) => void seen.push(`wildcard:${e.eventType}`) });

    await t.bus.publish([new Sent({ id: 'a' })], META);
    await t.bus.publish([new Other({ id: 'b' })], META);

    expect(t.errors).toEqual(['invoices.sent:subscriber bug']);
    expect(seen).toEqual(['sibling:a', 'wildcard:invoices.sent', 'wildcard:invoices.other']);
  });
});

describe('transient event data — the subscriber-only side channel', () => {
  class Registered extends defineEvent<{ userId: string }, { rawToken: string }>(
    'users.registered',
  ) {}

  it('reaches subscribers on live delivery; the log writer persists data only', async () => {
    const t = setup(undefined);
    const seen: (string | undefined)[] = [];
    t.bus.subscribe(Registered, {
      handle: (event) =>
        void seen.push((event as InstanceType<typeof Registered>).transient?.rawToken),
    });

    await t.bus.publish([new Registered({ userId: 'u1' }, { rawToken: 'SECRET' })], META);

    expect(seen).toEqual(['SECRET']); // the email subscriber gets its input...
    // ...while everything persisted (entry.event.data) omits it structurally
    expect(t.writes).toHaveLength(1);
  });
});

describe('publishImmediate — the audit carve-out', () => {
  it('writes with the ROOT client and delivers now, even INSIDE a transaction', async () => {
    const txStore = { tx: 'TX', pending: [] as PendingEvent[], meta: META };
    const t = setup(txStore); // ambient transaction present
    const seen: string[] = [];
    t.bus.subscribe(Sent, { handle: (e) => void seen.push(e.data['id'] as string) });

    await t.bus.publishImmediate([new Sent({ id: 'failed-login' })], META);

    expect(t.writes).toEqual([{ count: 1, client: 'ROOT' }]); // NOT the tx client
    expect(txStore.pending).toHaveLength(0); // never buffered — survives the rollback
    expect(seen).toEqual(['failed-login']); // delivered immediately
  });
});
