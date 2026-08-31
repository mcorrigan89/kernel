import { describe, expect, it } from 'vitest';
import { pgAuditReader } from './audit-reader.js';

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

const PAYLOAD = { orgId: 'org-1', someInput: 'x' };

describe('pgAuditReader', () => {
  it('list: scoping, filters, keyset pagination, newest-first', async () => {
    const client = fakeClient([
      {
        rows: [
          {
            id: 'e2',
            event_type: 'a.b',
            payload: '{"n":1}',
            actor: '{"type":"rule","ruleId":"r1"}',
            hop: 1,
            causation_event_id: 'e1',
            occurred_at: '2026-01-02T00:00:00Z',
          },
        ],
      },
    ]);
    const reader = pgAuditReader({
      client,
      scopes: [{ column: 'organization_id', payloadKey: 'orgId' }],
    });

    const rows = await reader.list(
      {
        limit: 50,
        eventType: 'a.b',
        actorType: 'rule',
        before: { occurredAt: new Date('2026-01-03'), id: 'e9' },
      },
      PAYLOAD,
    );

    const { sql, params } = client.calls[0]!;
    expect(sql).toContain('AND organization_id = $1'); // tenancy first, from the payload
    expect(sql).toContain('AND event_type = $2');
    expect(sql).toContain(`AND actor->>'type' = $3`);
    expect(sql).toContain('AND (occurred_at, id) < ($4, $5)'); // keyset, tie-broken by id
    expect(sql).toContain('ORDER BY occurred_at DESC, id DESC LIMIT $6');
    expect(params[0]).toBe('org-1');
    expect(params[5]).toBe(50);

    expect(rows[0]).toMatchObject({
      id: 'e2',
      actor: { type: 'rule', ruleId: 'r1' },
      data: { n: 1 },
      causationEventId: 'e1',
    });
    expect(rows[0]!.occurredAt).toBeInstanceOf(Date);
  });

  it('byId and causedBy carry the scope; unscoped readers are explicit', async () => {
    const client = fakeClient();
    const reader = pgAuditReader({ client, scopes: [{ column: 'org_id', payloadKey: 'orgId' }] });
    await reader.byId('e1', PAYLOAD);
    expect(client.calls[0]!.sql).toContain('WHERE id = $1 AND org_id = $2');
    await reader.causedBy('e1', PAYLOAD);
    expect(client.calls[1]!.sql).toContain('WHERE causation_event_id = $1 AND org_id = $2');
    expect(client.calls[1]!.sql).toContain('ORDER BY occurred_at ASC, id ASC');

    const open = pgAuditReader({ client: fakeClient() }); // no scopes — single-tenant choice
    await open.byId('e1', PAYLOAD); // payload ignored, by configuration
  });

  it('rejects non-identifier config loudly', () => {
    expect(() => pgAuditReader({ client: fakeClient(), table: 'log; DROP TABLE x' })).toThrow(
      /invalid SQL identifier/,
    );
    expect(() =>
      pgAuditReader({ client: fakeClient(), scopes: [{ column: 'a; --', payloadKey: 'x' }] }),
    ).toThrow(/invalid SQL identifier/);
  });
});

describe('pgAuditReader — count, eventTypes, date bounds', () => {
  it('list applies from (>=) and to (<) around the keyset condition', async () => {
    const client = fakeClient([{ rows: [] }]);
    const reader = pgAuditReader({ client, scopes: [{ column: 'org_id', payloadKey: 'orgId' }] });
    await reader.list(
      { limit: 10, from: new Date('2026-01-02T00:00:00Z'), to: new Date('2026-01-04T00:00:00Z') },
      PAYLOAD,
    );
    const { sql, params } = client.calls[0]!;
    expect(sql).toContain('occurred_at >= $2');
    expect(sql).toContain('occurred_at < $3');
    expect(params).toEqual([
      'org-1',
      new Date('2026-01-02T00:00:00Z'),
      new Date('2026-01-04T00:00:00Z'),
      10,
    ]);
  });

  it('count mirrors the list filters without keyset/limit', async () => {
    const client = fakeClient([{ rows: [{ n: 42 }] }]);
    const reader = pgAuditReader({ client, scopes: [{ column: 'org_id', payloadKey: 'orgId' }] });
    const n = await reader.count!({ limit: 10, eventType: 'a.b', actorType: 'rule' }, PAYLOAD);
    expect(n).toBe(42);
    const { sql, params } = client.calls[0]!;
    expect(sql).toContain('count(*)::int');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual(['org-1', 'a.b', 'rule']);
  });

  it('eventTypes is scoped and sorted', async () => {
    const client = fakeClient([{ rows: [{ event_type: 'a.one' }, { event_type: 'b.two' }] }]);
    const reader = pgAuditReader({ client, scopes: [{ column: 'org_id', payloadKey: 'orgId' }] });
    const types = await reader.eventTypes!(PAYLOAD);
    expect(types).toEqual(['a.one', 'b.two']);
    const { sql, params } = client.calls[0]!;
    expect(sql).toContain('SELECT DISTINCT');
    expect(sql).toContain('ORDER BY event_type');
    expect(params).toEqual(['org-1']);
  });
});
