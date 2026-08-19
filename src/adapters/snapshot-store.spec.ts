import { describe, expect, it } from 'vitest';
import { pgSnapshotStore } from './snapshot-store.js';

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

describe('pgSnapshotStore', () => {
  it('save upserts with a monotonic-version guard', async () => {
    const client = fakeClient();
    await pgSnapshotStore().save(
      'acc-1',
      { version: 7, schemaVersion: 2, state: { balance: 300 } },
      client,
    );

    const { sql, params } = client.calls[0]!;
    expect(sql).toContain('INSERT INTO stream_snapshots');
    expect(sql).toContain('ON CONFLICT (stream_id) DO UPDATE');
    expect(sql).toContain('WHERE stream_snapshots.version < EXCLUDED.version'); // racing loaders can't regress
    expect(sql).toContain('IS DISTINCT FROM EXCLUDED.schema_version'); // …but a schema bump always wins
    expect(params).toEqual(['acc-1', 7, 2, '{"balance":300}']);
  });

  it('load returns undefined on miss and parses string-or-object state', async () => {
    const empty = fakeClient([{ rows: [] }]);
    expect(await pgSnapshotStore().load('missing', empty)).toBeUndefined();

    const client = fakeClient([
      { rows: [{ version: 7, schema_version: 2, state: '{"balance":300}' }] },
    ]);
    const snapshot = await pgSnapshotStore().load('acc-1', client);
    expect(snapshot).toEqual({ version: 7, schemaVersion: 2, state: { balance: 300 } });
    expect(client.calls[0]!.sql).toContain('WHERE stream_id = $1');
  });

  it('rejects non-identifier config loudly', () => {
    expect(() => pgSnapshotStore({ table: 'snap; DROP TABLE users' })).toThrow(
      /invalid SQL identifier/,
    );
  });
});
