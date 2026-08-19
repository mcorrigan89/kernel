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
