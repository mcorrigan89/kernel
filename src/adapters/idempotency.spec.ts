import { describe, expect, it } from 'vitest';
import { pgIdempotencyStore } from './idempotency.js';

describe('pgIdempotencyStore', () => {
  function fakeClient(rowCount: number) {
    const calls: { sql: string; params: unknown[] }[] = [];
    return {
      calls,
      client: {
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params: params ?? [] });
          return { rowCount };
        },
      },
    };
  }

  it('insert-on-conflict: rowCount 1 → claimed, 0 → duplicate', async () => {
    const claimed = fakeClient(1);
    expect(await pgIdempotencyStore().claim('k1', claimed.client)).toBe('claimed');
    expect(claimed.calls[0]!.sql).toBe(
      'INSERT INTO idempotency_keys (key) VALUES ($1) ON CONFLICT (key) DO NOTHING',
    );
    expect(claimed.calls[0]!.params).toEqual(['k1']);
    const dup = fakeClient(0);
    expect(await pgIdempotencyStore().claim('k1', dup.client)).toBe('duplicate');
  });

  it('identifiers are validated', () => {
    expect(() => pgIdempotencyStore({ table: 'x; DROP' })).toThrow(/invalid SQL identifier/);
  });
});
