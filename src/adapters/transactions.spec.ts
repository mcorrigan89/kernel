import { describe, expect, it } from 'vitest';
import {
  callbackTransactions,
  drizzleTransactions,
  pgTransactions,
  prismaTransactions,
} from './transactions.js';

describe('prismaTransactions', () => {
  it('passes fn and mapped options through to $transaction', async () => {
    const calls: unknown[] = [];
    const client = {
      async $transaction<T>(fn: (tx: string) => Promise<T>, options?: object): Promise<T> {
        calls.push(options);
        return fn('the-tx');
      },
    };
    const runner = prismaTransactions(client);
    const result = await runner.run(async (tx) => tx.toUpperCase(), { timeout: 9000 });
    expect(result).toBe('THE-TX');
    expect(calls[0]).toEqual({ timeout: 9000 });
  });
});

describe('callbackTransactions', () => {
  it('adapts a drizzle/kysely-style transaction callback', async () => {
    const runner = callbackTransactions<{ id: number }>(async (fn) => fn({ id: 7 }));
    expect(await runner.run(async (tx) => tx.id * 2)).toBe(14);
  });

  it('a throwing fn propagates (the ORM rolls back)', async () => {
    const runner = callbackTransactions<null>(async (fn) => fn(null));
    await expect(
      runner.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });
});

describe('pgTransactions (raw SQL)', () => {
  function fakePool() {
    const queries: string[] = [];
    let released = 0;
    const client = {
      async query(sql: string) {
        queries.push(sql);
        return {};
      },
      release() {
        released += 1;
      },
    };
    return { pool: { connect: async () => client }, queries, releasedCount: () => released };
  }

  it('BEGIN → fn(client) → COMMIT, then release', async () => {
    const { pool, queries, releasedCount } = fakePool();
    const runner = pgTransactions(pool);
    const result = await runner.run(async (tx) => {
      await tx.query('INSERT INTO invoices …');
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(queries).toEqual(['BEGIN', 'INSERT INTO invoices …', 'COMMIT']);
    expect(releasedCount()).toBe(1);
  });

  it('a throw → ROLLBACK, the ORIGINAL error propagates, connection released', async () => {
    const { pool, queries, releasedCount } = fakePool();
    const runner = pgTransactions(pool);
    await expect(
      runner.run(async () => {
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(queries).toEqual(['BEGIN', 'ROLLBACK']);
    expect(releasedCount()).toBe(1);
  });

  it('timeout becomes SET LOCAL statement_timeout, scoped to the tx', async () => {
    const { pool, queries } = fakePool();
    await pgTransactions(pool).run(async () => 'x', { timeout: 5000 });
    expect(queries).toEqual(['BEGIN', 'SET LOCAL statement_timeout = 5000', 'COMMIT']);
  });

  it('a dead connection during ROLLBACK still surfaces the original error', async () => {
    let released = 0;
    const client = {
      async query(sql: string) {
        if (sql === 'ROLLBACK') throw new Error('connection lost');
        return {};
      },
      release() {
        released += 1;
      },
    };
    const runner = pgTransactions({ connect: async () => client });
    await expect(
      runner.run(async () => {
        throw new Error('the real failure');
      }),
    ).rejects.toThrow('the real failure');
    expect(released).toBe(1);
  });
});

describe('drizzleTransactions', () => {
  function fakeDrizzle() {
    const configs: unknown[] = [];
    let rolledBack = 0;
    const db = {
      async transaction<T>(
        fn: (tx: { marker: string }) => Promise<T>,
        config?: object,
      ): Promise<T> {
        configs.push(config);
        try {
          return await fn({ marker: 'drizzle-tx' });
        } catch (e) {
          rolledBack += 1; // drizzle rolls back on throw…
          throw e; // …and rethrows
        }
      },
    };
    return { db, configs, rolledBackCount: () => rolledBack };
  }

  it('runs fn against the tx and passes construction-time config through', async () => {
    const { db, configs } = fakeDrizzle();
    const runner = drizzleTransactions(db, { isolationLevel: 'serializable' });
    const result = await runner.run(async (tx) => tx.marker.toUpperCase());
    expect(result).toBe('DRIZZLE-TX');
    expect(configs[0]).toEqual({ isolationLevel: 'serializable' });
  });

  it('kernel per-call timeout options are deliberately NOT forwarded (pool/session concern)', async () => {
    const { db, configs } = fakeDrizzle();
    await drizzleTransactions(db).run(async () => 'x', { timeout: 9000, maxWait: 100 });
    expect(configs[0]).toBeUndefined();
  });

  it('a throwing fn rolls back and propagates — same contract as every adapter', async () => {
    const { db, rolledBackCount } = fakeDrizzle();
    await expect(
      drizzleTransactions(db).run(async () => {
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(rolledBackCount()).toBe(1);
  });
});
