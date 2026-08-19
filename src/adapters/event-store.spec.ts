import '../actors.js';
import { describe, expect, it } from 'vitest';
import { defineEvent } from '../events/event.js';
import type { EventMeta, PendingEvent } from '../events/event-bus.js';
import { StaleStreamError } from '../event-sourcing/store.js';
import { pgEventStore } from './event-store.js';

class Deposited extends defineEvent<{ cents: number }>('accounts.deposited') {}

const META: EventMeta = {
  actor: { type: 'user', userId: 'u1' },
  hop: 2,
  causationEventId: 'evt-parent',
};

function fakeClient(results: { rowCount?: number; rows?: unknown[] }[] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return results.shift() ?? { rowCount: 1, rows: [] };
    },
  };
}

describe('pgEventStore.append', () => {
  it('inserts stream coordinates + full causal meta, assigning ids pre-insert', async () => {
    const client = fakeClient();
    let n = 0;
    const store = pgEventStore({ idFactory: () => `id-${++n}` });
    const entries: PendingEvent[] = [
      { event: new Deposited({ cents: 100 }), meta: META },
      { event: new Deposited({ cents: 200 }), meta: META },
    ];

    const result = await store.append({ streamId: 'acc-1', expectedVersion: 5, entries, client });

    expect(result.isOk()).toBe(true);
    expect(entries.map((e) => e.eventLogId)).toEqual(['id-1', 'id-2']);
    expect(client.calls).toHaveLength(2);
    const sql = client.calls[0]!.sql;
    expect(sql).toContain('INSERT INTO event_log');
    expect(sql).toContain(
      'ON CONFLICT (stream_id, stream_version) WHERE stream_id IS NOT NULL DO NOTHING',
    );
    // versions continue from expectedVersion: 6 then 7
    expect(client.calls[0]!.params[7]).toBe('acc-1');
    expect(client.calls[0]!.params[8]).toBe(6);
    expect(client.calls[1]!.params[8]).toBe(7);
    expect(client.calls[0]!.params[4]).toBe(2); // hop rides along
    expect(client.calls[0]!.params[5]).toBe('evt-parent'); // so does causation
  });

  it('rowCount 0 = lost the optimistic race → Err(StaleStreamError), insert loop stops', async () => {
    const client = fakeClient([{ rowCount: 1 }, { rowCount: 0 }]);
    const store = pgEventStore();
    const entries: PendingEvent[] = [
      { event: new Deposited({ cents: 1 }), meta: META },
      { event: new Deposited({ cents: 2 }), meta: META },
      { event: new Deposited({ cents: 3 }), meta: META },
    ];

    const result = await store.append({ streamId: 'acc-1', expectedVersion: 0, entries, client });

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(StaleStreamError);
    expect(client.calls).toHaveLength(2); // third insert never attempted
  });

  it('rejects non-identifier config loudly', () => {
    expect(() => pgEventStore({ table: 'log; DROP TABLE users' })).toThrow(
      /invalid SQL identifier/,
    );
  });
});

describe('pgEventStore.latestVersionOf', () => {
  it('queries max stream_version over the given types; undefined when none', async () => {
    const client = fakeClient([{ rows: [{ v: 7 }] }, { rows: [{ v: null }] }]);
    const store = pgEventStore();

    expect(
      await store.latestVersionOf!('acc-1', ['acc.migrated_v2', 'acc.period_closed'], client),
    ).toBe(7);
    expect(client.calls[0]!.sql).toContain('SELECT max(stream_version)');
    expect(client.calls[0]!.sql).toContain('event_type = ANY($2)');
    expect(client.calls[0]!.params).toEqual(['acc-1', ['acc.migrated_v2', 'acc.period_closed']]);

    expect(await store.latestVersionOf!('acc-2', ['acc.migrated_v2'], client)).toBeUndefined();
  });
});

describe('pgEventStore.readStream', () => {
  it('reads in version order and rehydrates rows (json string or object payload)', async () => {
    const client = fakeClient([
      {
        rows: [
          {
            id: 'e1',
            event_type: 'accounts.deposited',
            payload: { cents: 100 },
            occurred_at: new Date('2026-01-01'),
            stream_id: 'acc-1',
            stream_version: 1,
          },
          {
            id: 'e2',
            event_type: 'accounts.withdrew',
            payload: '{"cents":40}',
            occurred_at: '2026-01-02T00:00:00Z',
            stream_id: 'acc-1',
            stream_version: 2,
          },
        ],
      },
    ]);
    const store = pgEventStore();

    const events = await store.readStream('acc-1', client, 0);

    expect(client.calls[0]!.sql).toContain('WHERE stream_id = $1 AND stream_version > $2');
    expect(client.calls[0]!.sql).toContain('ORDER BY stream_version');
    expect(client.calls[0]!.params).toEqual(['acc-1', 0]);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ streamVersion: 1, data: { cents: 100 }, eventLogId: 'e1' });
    expect(events[1]!.data).toEqual({ cents: 40 }); // string payload parsed
    expect(events[1]!.occurredAt).toBeInstanceOf(Date);
  });
});
