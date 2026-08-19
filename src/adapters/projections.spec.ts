import { describe, expect, it } from 'vitest';
import { pgEventLogSource, pgProjectionCheckpoints } from './projections.js';

function fakeClient(results: { rows?: unknown[] }[] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return results.shift() ?? { rows: [] };
    },
  };
}

describe('pgEventLogSource', () => {
  it('reads in position order behind the safety lag, rehydrating rows', async () => {
    const client = fakeClient([
      {
        rows: [
          {
            position: '4',
            id: 'e4',
            event_type: 'invoices.sent',
            payload: '{"cents":100}',
            actor: '{"type":"user","userId":"u1"}',
            hop: 0,
            causation_event_id: null,
            occurred_at: '2026-01-01T00:00:00Z',
          },
          {
            position: 5,
            id: 'e5',
            event_type: 'invoices.paid',
            payload: { ok: true },
            actor: { type: 'system', name: 's' },
            hop: 1,
            causation_event_id: 'e4',
            occurred_at: new Date('2026-01-02'),
          },
        ],
      },
    ]);
    const source = pgEventLogSource({ safetyLagMs: 5000 });

    const events = await source.readAfter(3, 50, client);

    const sql = client.calls[0]!.sql;
    expect(sql).toContain('WHERE position > $1');
    expect(sql).toContain("created_at < now() - interval '5000 milliseconds'"); // the commit-order guard
    expect(sql).toContain('ORDER BY position LIMIT $2');
    expect(client.calls[0]!.params).toEqual([3, 50]);

    expect(events[0]).toMatchObject({
      position: 4,
      eventLogId: 'e4',
      data: { cents: 100 },
      actor: { type: 'user', userId: 'u1' },
    });
    expect(events[1]).toMatchObject({ position: 5, hop: 1, causationEventId: 'e4' });
    expect(events[0]!.occurredAt).toBeInstanceOf(Date);
  });

  it('rejects non-identifier config loudly', () => {
    expect(() => pgEventLogSource({ table: 'log; DROP TABLE users' })).toThrow(
      /invalid SQL identifier/,
    );
  });
});

describe('pgProjectionCheckpoints', () => {
  it('get defaults to 0; set upserts', async () => {
    const client = fakeClient([{ rows: [] }, { rows: [] }, { rows: [{ position: '42' }] }]);
    const checkpoints = pgProjectionCheckpoints();

    expect(await checkpoints.get('summary', client)).toBe(0);
    await checkpoints.set('summary', 42, client);
    expect(await checkpoints.get('summary', client)).toBe(42);

    expect(client.calls[1]!.sql).toContain('INSERT INTO projection_checkpoints');
    expect(client.calls[1]!.sql).toContain('ON CONFLICT (name) DO UPDATE');
    expect(client.calls[1]!.params).toEqual(['summary', 42]);
  });
});
