import '../actors.js'; // the five-actor preset, as a consumer opts in
import { describe, expect, it } from 'vitest';
import { pgEventLogWriter } from './event-log.js';
import { defineEvent } from '../events/event.js';
import type { PendingEvent } from '../events/event-bus.js';

class Sent extends defineEvent<{ invoiceId: string }>('invoices.sent') {}

function entryOf(over: Partial<PendingEvent['meta']> = {}): PendingEvent {
  return {
    event: new Sent({ invoiceId: 'inv-1' }),
    meta: { actor: { type: 'user', userId: 'u1' }, hop: 0, ...over },
  };
}

function fakeClient() {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    client: {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return {};
      },
    },
  };
}

describe('pgEventLogWriter', () => {
  it('inserts one row per event and assigns eventLogId BEFORE the insert', async () => {
    const { client, calls } = fakeClient();
    let n = 0;
    const writer = pgEventLogWriter({ idFactory: () => `evt-${++n}` });
    const entries = [entryOf(), entryOf({ hop: 1, causationEventId: 'evt-0' })];
    await writer.write(entries, client);

    expect(entries[0]!.eventLogId).toBe('evt-1'); // the causation link delivery hands out
    expect(calls[0]!.sql).toBe(
      'INSERT INTO event_log (id, event_type, payload, actor, hop, causation_event_id, occurred_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    );
    expect(calls[0]!.params.slice(0, 6)).toEqual([
      'evt-1',
      'invoices.sent',
      JSON.stringify({ invoiceId: 'inv-1' }),
      JSON.stringify({ type: 'user', userId: 'u1' }),
      0,
      null,
    ]);
    // the reactive entry carries its causation through to the column
    expect(calls[1]!.params[5]).toBe('evt-0');
  });

  it('table and column names are configurable', async () => {
    const { client, calls } = fakeClient();
    const writer = pgEventLogWriter({ table: 'audit_events', columns: { eventType: 'kind' } });
    await writer.write([entryOf()], client);
    expect(calls[0]!.sql).toContain('INSERT INTO audit_events (id, kind,');
  });

  it('identifiers are validated — a config typo fails loudly, not weirdly', () => {
    expect(() => pgEventLogWriter({ table: 'evil; DROP TABLE x' })).toThrow(
      /invalid SQL identifier/,
    );
    expect(() => pgEventLogWriter({ columns: { hop: 'hop count' } })).toThrow(
      /invalid SQL identifier/,
    );
  });
});

describe('transient exclusion — the structural guarantee', () => {
  it('a secret in event.transient can never reach the SQL parameters', async () => {
    class Registered extends defineEvent<{ userId: string }, { rawToken: string }>(
      'users.registered',
    ) {}
    const calls: unknown[][] = [];
    const writer = pgEventLogWriter();
    await writer.write(
      [
        {
          event: new Registered({ userId: 'u1' }, { rawToken: 'SECRET-TOKEN' }),
          meta: { actor: { type: 'user', userId: 'u1' }, hop: 0 },
        },
      ],
      { query: async (_sql: string, params: unknown[] = []) => void calls.push(params) },
    );
    expect(JSON.stringify(calls)).not.toContain('SECRET-TOKEN'); // writes data, and only data
    expect(JSON.stringify(calls)).toContain('u1');
  });
});
