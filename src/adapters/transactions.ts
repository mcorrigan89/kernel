// ═══ Transaction adapters: bring your own database ══════════════════════════
//
// The kernel's transaction boundary is one interface — TransactionRunner —
// and these factories wrap the common shapes into it. All parameter types
// are STRUCTURAL (no ORM/driver dependencies): if your client has the shape,
// it fits; if it doesn't, `callbackTransactions` adapts anything with a
// transaction-callback API in one line, and `pgTransactions` speaks raw SQL
// to anything pool-shaped.
//
// The contract every adapter must honor (it is what the kernel's guarantees
// rest on): run(fn) executes fn against a transaction client; fn RESOLVING
// commits; fn THROWING rolls back and rethrows. Nothing else.

import type { TransactionOptions, TransactionRunner } from '../middleware/transaction.js';

// ── Prisma (and anything else exposing $transaction) ────────────────────────

export interface PrismaLikeClient<TTx = unknown> {
  $transaction<T>(
    fn: (tx: TTx) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T>;
}

/** const runner = prismaTransactions(prisma); */
export function prismaTransactions<TTx>(client: PrismaLikeClient<TTx>): TransactionRunner<TTx> {
  return {
    run: (fn, options) =>
      client.$transaction(fn, {
        ...(options?.maxWait !== undefined ? { maxWait: options.maxWait } : {}),
        ...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
      }),
  };
}

// ── Drizzle ─────────────────────────────────────────────────────────────────

/** drizzle's transaction config, structurally (drizzle-orm/pg-core shape) */
export interface DrizzleTxConfigLike {
  isolationLevel?: 'read uncommitted' | 'read committed' | 'repeatable read' | 'serializable';
  accessMode?: 'read only' | 'read write';
  deferrable?: boolean;
}

export interface DrizzleLikeDatabase<TTx = unknown> {
  transaction<T>(fn: (tx: TTx) => Promise<T>, config?: DrizzleTxConfigLike): Promise<T>;
}

/**
 *   const runner = drizzleTransactions(db);
 *   const runner = drizzleTransactions(db, { isolationLevel: 'serializable' });
 *
 * A useful comparison with prismaTransactions: Prisma parameterizes
 * maxWait/timeout PER TRANSACTION, so the kernel's TransactionOptions map
 * straight through; Drizzle parameterizes isolation/access — a property of
 * the adapter, fixed at construction — and treats timeouts as a pool/session
 * concern, so the kernel's per-call timeout options are deliberately ignored
 * here (set statement_timeout on your pool, or use pgTransactions which
 * applies it as SET LOCAL). Same TransactionRunner contract either way:
 * resolve → commit, throw → rollback. Note drizzle's own tx.rollback()
 * throws internally, which satisfies the contract for free.
 */
export function drizzleTransactions<TTx>(
  db: DrizzleLikeDatabase<TTx>,
  config?: DrizzleTxConfigLike,
): TransactionRunner<TTx> {
  return { run: (fn) => db.transaction(fn, config) };
}

// ── Callback-style ORMs: Kysely, knex.transaction, TypeORM… ─────────────────

/**
 * The catch-all for anything with a transaction-callback API:
 *
 *   const runner = callbackTransactions<Transaction<DB>>((fn) => kysely.transaction().execute(fn));
 *   const runner = callbackTransactions<Knex.Transaction>((fn) => knex.transaction(fn));
 *
 * Timeout options are ignored here — configure them where your ORM does.
 */
export function callbackTransactions<TTx>(
  transact: <T>(fn: (tx: TTx) => Promise<T>) => Promise<T>,
): TransactionRunner<TTx> {
  return { run: (fn) => transact(fn) };
}

// ── Raw SQL over a pg-style pool (node-postgres shape, structurally) ────────

export interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  release(): void;
}

export interface PgPoolLike<TClient extends PgClientLike = PgClientLike> {
  connect(): Promise<TClient>;
}

/**
 * BEGIN/COMMIT/ROLLBACK over a dedicated pooled connection — the tx client
 * your repositories receive from getClient() IS the checked-out connection,
 * so every query inside the handler rides the same transaction:
 *
 *   const runner = pgTransactions(pool);
 *   // in a repository: await txStorage.getClient(pool as never)…
 *
 * A `timeout` option becomes SET LOCAL statement_timeout (scoped to the tx).
 */
export function pgTransactions<TClient extends PgClientLike>(
  pool: PgPoolLike<TClient>,
): TransactionRunner<TClient> {
  return {
    async run<T>(fn: (tx: TClient) => Promise<T>, options?: TransactionOptions): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (options?.timeout !== undefined) {
          await client.query(`SET LOCAL statement_timeout = ${Math.floor(options.timeout)}`);
        }
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        // best-effort rollback: the original error is what must propagate,
        // even if the connection died and ROLLBACK itself fails
        try {
          await client.query('ROLLBACK');
        } catch {
          /* connection-level failure — pool disposal handles the rest */
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
