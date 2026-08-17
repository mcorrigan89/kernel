import { describe, expect, it } from 'vitest';
import { pgOutboxStore } from './outbox.js';

function fakeClient(responses: { rows?: unknown[] }[] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let i = 0;
  return {
    calls,
    client: {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params: params ?? [] });
        return responses[i++] ?? { rows: [] };
      },
    },
  };
}

describe('pgOutboxStore', () => {
  it('enqueue: one multi-row INSERT on the PUBLISH tx client', async () => {
    const pub = fakeClient();
    const root = fakeClient();
    const store = pgOutboxStore({ client: root.client });
    const at = new Date();
    await store.enqueue(
      [
        { eventLogId: 'e1', subscriber: 'a', notBefore: at },
        { eventLogId: 'e1', subscriber: 'b', notBefore: at },
      ],
      pub.client,
    );
    expect(root.calls).toHaveLength(0); // atomicity: rides the publish tx
    expect(pub.calls[0]!.sql).toBe(
      'INSERT INTO event_deliveries (event_log_id, subscriber, next_attempt_at) VALUES ($1, $2, $3), ($4, $5, $6)',
    );
  });

  it('claimDue: SKIP LOCKED claim + lease, then rehydrates from the event log', async () => {
    const root = fakeClient([
      { rows: [{ event_log_id: 'e1', subscriber: 'a', attempts: 2 }] },
      {
        rows: [
          {
            id: 'e1',
            event_type: 'invoices.sent',
            payload: '{"invoiceId":"i1"}',
            actor: '{"type":"user","userId":"u1"}',
            hop: 0,
            causation_event_id: 'e0',
            occurred_at: '2026-01-01T00:00:00Z',
          },
        ],
      },
    ]);
    const store = pgOutboxStore({ client: root.client });
    const claimed = await store.claimDue(10, new Date(), 60_000);

    expect(root.calls[0]!.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(root.calls[0]!.sql).toContain("status = 'pending'");
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      eventLogId: 'e1',
      subscriber: 'a',
      attempts: 2,
      eventType: 'invoices.sent',
      data: { invoiceId: 'i1' },
      meta: { actor: { type: 'user', userId: 'u1' }, hop: 0, causationEventId: 'e0' },
    });
  });

  it('markFailed: null nextAttemptAt dead-letters, a date reschedules', async () => {
    const root = fakeClient();
    const store = pgOutboxStore({ client: root.client });
    await store.markFailed('e1', 'a', 'boom', null);
    expect(root.calls[0]!.sql).toContain("THEN 'failed' ELSE 'pending'");
    expect(root.calls[0]!.params).toEqual(['e1', 'a', 'boom', null]);
    await store.markDelivered('e1', 'a');
    expect(root.calls[1]!.sql).toContain("status = 'delivered'");
  });

  it('identifiers are validated', () => {
    expect(() => pgOutboxStore({ client: { query: async () => ({}) }, deliveriesTable: 'x;' })).toThrow(
      /invalid SQL identifier/,
    );
  });
});
