import '../actors.js';
import { describe, expect, it } from 'vitest';
import { defineEvent } from './event.js';
import type { EventMeta, PendingEvent } from './event-bus.js';
import {
  DurableEventBus,
  OutboxDispatcher,
  type ClaimedDelivery,
  type OutboxEntry,
  type OutboxStore,
} from './durable-bus.js';

class Sent extends defineEvent<{ invoiceId: string }>('invoices.sent') {}

const META: EventMeta = { actor: { type: 'user', userId: 'u1' }, hop: 0 };

// an in-memory OutboxStore faithful to the contract: pending rows with
// notBefore/attempts, claim honors due-time and lease, marks mutate state
function fakeStore() {
  type Row = {
    eventLogId: string;
    subscriber: string;
    status: 'pending' | 'delivered' | 'failed';
    attempts: number;
    notBefore: Date;
    lastError?: string;
    // rehydration payload, captured at enqueue for test simplicity
    eventType: string;
    data: Record<string, unknown>;
    occurredAt: Date;
    meta: EventMeta;
  };
  const rows: Row[] = [];
  const eventsById = new Map<
    string,
    { eventType: string; data: Record<string, unknown>; occurredAt: Date; meta: EventMeta }
  >();

  const store: OutboxStore & { rows: Row[]; recordEvent: (id: string, e: PendingEvent) => void } = {
    rows,
    recordEvent(id, entry) {
      eventsById.set(id, {
        eventType: entry.event.eventType,
        data: entry.event.data,
        occurredAt: entry.event.occurredAt,
        meta: entry.meta,
      });
    },
    async enqueue(entries: OutboxEntry[]) {
      for (const e of entries) {
        const known = eventsById.get(e.eventLogId)!;
        rows.push({ ...e, status: 'pending', attempts: 0, ...known });
      }
    },
    async claimDue(limit, now, leaseMs) {
      const due = rows.filter((r) => r.status === 'pending' && r.notBefore <= now).slice(0, limit);
      for (const r of due) r.notBefore = new Date(now.getTime() + leaseMs); // the lease
      return due.map((r): ClaimedDelivery => ({
        eventLogId: r.eventLogId,
        subscriber: r.subscriber,
        attempts: r.attempts,
        eventType: r.eventType,
        data: r.data,
        occurredAt: r.occurredAt,
        meta: r.meta,
      }));
    },
    async markDelivered(id, subscriber) {
      const row = rows.find((r) => r.eventLogId === id && r.subscriber === subscriber)!;
      row.status = 'delivered';
    },
    async markFailed(id, subscriber, error, nextAttemptAt) {
      const row = rows.find((r) => r.eventLogId === id && r.subscriber === subscriber)!;
      row.attempts += 1;
      row.lastError = error;
      if (nextAttemptAt === null) row.status = 'failed';
      else row.notBefore = nextAttemptAt;
    },
  };
  return store;
}

function makeBus(store: ReturnType<typeof fakeStore>, graceMs = 30_000) {
  let seq = 0;
  const errors: string[] = [];
  const bus = new DurableEventBus({
    logWriter: {
      async write(entries) {
        for (const entry of entries) {
          entry.eventLogId = `evt-${++seq}`;
          store.recordEvent(entry.eventLogId, entry);
        }
      },
    },
    outbox: store,
    rootClient: null,
    txBuffer: { getStore: () => undefined }, // publish outside tx in these tests
    onError: (e, type, sub) => errors.push(`${type}:${sub}:${(e as Error).message}`),
    graceMs,
  });
  return { bus, errors };
}

describe('DurableEventBus — subscriptions need stable names', () => {
  it('rejects unnamed and duplicate subscribers at wiring time', () => {
    const { bus } = makeBus(fakeStore());
    expect(() => bus.subscribe(Sent, { handle: () => {} })).toThrow(/stable \{ name \}/);
    bus.subscribe(Sent, { handle: () => {} }, { name: 'a' });
    expect(() => bus.subscribe(Sent, { handle: () => {} }, { name: 'a' })).toThrow(/duplicate/);
  });
});

describe('DurableEventBus — publish + fast path', () => {
  it('enqueues one row per subscriber, delivers immediately, marks delivered', async () => {
    const store = fakeStore();
    const { bus } = makeBus(store);
    const ran: string[] = [];
    bus.subscribe(Sent, { handle: () => void ran.push('a') }, { name: 'a' });
    bus.subscribe(Sent, { handle: () => void ran.push('b') }, { name: 'b' });

    await bus.publish([new Sent({ invoiceId: 'i1' })], META);

    expect(ran).toEqual(['a', 'b']);
    expect(store.rows.map((r) => [r.subscriber, r.status])).toEqual([
      ['a', 'delivered'],
      ['b', 'delivered'],
    ]);
  });

  it('one failing subscriber never blocks its sibling — independent rows', async () => {
    const store = fakeStore();
    const { bus, errors } = makeBus(store);
    bus.subscribe(
      Sent,
      {
        handle: () => {
          throw new Error('boom');
        },
      },
      { name: 'bad' },
    );
    const ran: string[] = [];
    bus.subscribe(Sent, { handle: () => void ran.push('good') }, { name: 'good' });

    await bus.publish([new Sent({ invoiceId: 'i1' })], META);

    expect(ran).toEqual(['good']);
    const bad = store.rows.find((r) => r.subscriber === 'bad')!;
    expect(bad.status).toBe('pending'); // due for the dispatcher's retry
    expect(bad.attempts).toBe(1);
    expect(bad.lastError).toContain('boom');
    expect(store.rows.find((r) => r.subscriber === 'good')!.status).toBe('delivered');
    expect(errors).toHaveLength(1);
  });
});

describe('DurableEventBus — the transactional publish path', () => {
  it('log rows AND outbox rows ride the ambient tx; delivery waits for deliver()', async () => {
    const store = fakeStore();
    let seq = 0;
    const writeClients: unknown[] = [];
    const enqueueClients: unknown[] = [];
    const txStore = { tx: 'TX' as unknown, pending: [] as PendingEvent[], meta: META };
    const bus = new DurableEventBus({
      logWriter: {
        async write(entries, client) {
          writeClients.push(client);
          for (const entry of entries) {
            entry.eventLogId = `evt-${++seq}`;
            store.recordEvent(entry.eventLogId, entry);
          }
        },
      },
      outbox: {
        ...store,
        async enqueue(entries: OutboxEntry[], client: unknown) {
          enqueueClients.push(client);
          return store.enqueue(entries, client);
        },
      },
      rootClient: 'ROOT',
      txBuffer: { getStore: () => txStore },
      onError: () => {},
      graceMs: 30_000,
    });
    const ran: string[] = [];
    bus.subscribe(Sent, { handle: () => void ran.push('a') }, { name: 'a' });

    await bus.publish([new Sent({ invoiceId: 'i1' })]);

    // atomicity: both writes used the SAME tx client the middleware owns
    expect(writeClients).toEqual(['TX']);
    expect(enqueueClients).toEqual(['TX']);
    expect(txStore.pending).toHaveLength(1);
    expect(ran).toHaveLength(0); // nothing delivered pre-commit
    expect(store.rows[0]!.notBefore.getTime()).toBeGreaterThan(Date.now()); // the grace window

    // ...and after "commit", the middleware's deliver() runs the fast path
    await bus.deliver(txStore.pending);
    expect(ran).toEqual(['a']);
    expect(store.rows[0]!.status).toBe('delivered');
  });

  it('a log writer that fails to assign ids is a loud error — the outbox cannot track without them', async () => {
    const store = fakeStore();
    const bus = new DurableEventBus({
      logWriter: { write: async () => {} }, // BUG: never assigns eventLogId
      outbox: store,
      rootClient: null,
      txBuffer: { getStore: () => undefined },
      onError: () => {},
    });
    bus.subscribe(Sent, { handle: () => {} }, { name: 'a' });
    await expect(bus.publish([new Sent({ invoiceId: 'i1' })], META)).rejects.toThrow(
      /did not assign eventLogId/,
    );
  });
});

describe('OutboxDispatcher — start/stop lifecycle', () => {
  it('start polls on the interval; stop halts the loop', async () => {
    const store = fakeStore();
    let ticks = 0;
    const dispatcher = new OutboxDispatcher(
      {
        store: {
          ...store,
          async claimDue(limit, now, leaseMs) {
            ticks += 1;
            return store.claimDue(limit, now, leaseMs);
          },
        },
        redeliver: async () => {},
      },
      { pollIntervalMs: 5 },
    );
    dispatcher.start();
    dispatcher.start(); // idempotent — no second loop
    await new Promise((resolve) => setTimeout(resolve, 40));
    dispatcher.stop();
    const at = ticks;
    expect(at).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ticks).toBe(at); // stopped means stopped
  });

  it('a store outage does not kill the loop', async () => {
    let calls = 0;
    const dispatcher = new OutboxDispatcher(
      {
        store: {
          enqueue: async () => {},
          markDelivered: async () => {},
          markFailed: async () => {},
          async claimDue() {
            calls += 1;
            throw new Error('db down');
          },
        },
        redeliver: async () => {},
      },
      { pollIntervalMs: 5 },
    );
    dispatcher.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    dispatcher.stop();
    expect(calls).toBeGreaterThanOrEqual(2); // kept polling through failures
  });
});

describe('OutboxDispatcher — the crash window closes', () => {
  it('rows the fast path never delivered are claimed and redelivered with meta intact', async () => {
    const store = fakeStore();
    const { bus } = makeBus(store, 0); // no grace — due immediately
    const seen: { id: unknown; meta: EventMeta }[] = [];
    bus.subscribe(
      Sent,
      { handle: (e, meta) => void seen.push({ id: e.data['invoiceId'], meta }) },
      { name: 'a' },
    );

    // simulate the crash window: publish writes log + outbox rows, then the
    // process "dies" before deliver() — so we simply never call it
    const entry: PendingEvent = {
      event: new Sent({ invoiceId: 'i9' }),
      meta: { ...META, causationEventId: 'evt-0' },
    };
    await bus['deps'].logWriter.write([entry], null);
    await store.enqueue(
      [{ eventLogId: entry.eventLogId!, subscriber: 'a', notBefore: new Date(0) }],
      null,
    );

    const dispatcher = new OutboxDispatcher({ store, redeliver: (c) => bus.redeliver(c) });
    const processed = await dispatcher.tick();

    expect(processed).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.id).toBe('i9');
    expect(seen[0]!.meta.eventLogId).toBe(entry.eventLogId); // causation link survives replay
    expect(seen[0]!.meta.causationEventId).toBe('evt-0');
    expect(store.rows[0]!.status).toBe('delivered');
  });

  it('failures back off exponentially; exhaustion dead-letters with the callback', async () => {
    const store = fakeStore();
    const { bus } = makeBus(store, 0);
    bus.subscribe(
      Sent,
      {
        handle: () => {
          throw new Error('always');
        },
      },
      { name: 'a' },
    );
    await bus['deps'].logWriter.write(
      [{ event: new Sent({ invoiceId: 'i1' }), meta: META } as PendingEvent],
      null,
    );
    await store.enqueue([{ eventLogId: 'evt-1', subscriber: 'a', notBefore: new Date(0) }], null);

    const dead: string[] = [];
    const dispatcher = new OutboxDispatcher(
      {
        store,
        redeliver: (c) => bus.redeliver(c),
        onDeadLetter: (c) => void dead.push(c.subscriber),
      },
      { maxAttempts: 3, baseDelayMs: 1000, leaseMs: 0 },
    );

    const t0 = new Date('2026-01-01T00:00:00Z');
    await dispatcher.tick(t0); // attempt 1 (attempts 0 → backoff 1000 * 2^0)
    expect(store.rows[0]!.notBefore.getTime()).toBe(t0.getTime() + 1000);

    await dispatcher.tick(new Date(t0.getTime() + 1001)); // attempt 2 → backoff 2000
    expect(store.rows[0]!.attempts).toBe(2);

    await dispatcher.tick(new Date(t0.getTime() + 5000)); // attempt 3 = maxAttempts → dead
    expect(store.rows[0]!.status).toBe('failed');
    expect(dead).toEqual(['a']);
  });

  it('the lease prevents double-claiming while an attempt is in flight', async () => {
    const store = fakeStore();
    const { bus } = makeBus(store, 0);
    bus.subscribe(Sent, { handle: () => {} }, { name: 'a' });
    await bus['deps'].logWriter.write(
      [{ event: new Sent({ invoiceId: 'i1' }), meta: META } as PendingEvent],
      null,
    );
    await store.enqueue([{ eventLogId: 'evt-1', subscriber: 'a', notBefore: new Date(0) }], null);

    const now = new Date();
    const first = await store.claimDue(10, now, 60_000);
    const second = await store.claimDue(10, now, 60_000); // same instant: leased away
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  it('a removed/renamed subscriber fails the claim (and would exhaust to dead-letter)', async () => {
    const store = fakeStore();
    const { bus } = makeBus(store, 0);
    // note: no subscriber registered at all
    await bus['deps'].logWriter.write(
      [{ event: new Sent({ invoiceId: 'i1' }), meta: META } as PendingEvent],
      null,
    );
    await store.enqueue(
      [{ eventLogId: 'evt-1', subscriber: 'ghost', notBefore: new Date(0) }],
      null,
    );
    const failures: string[] = [];
    const dispatcher = new OutboxDispatcher({
      store,
      redeliver: (c) => bus.redeliver(c),
      onError: (e) => void failures.push((e as Error).message),
    });
    await dispatcher.tick();
    expect(failures[0]).toContain("no subscriber 'ghost'");
    expect(store.rows[0]!.attempts).toBe(1);
  });
});
