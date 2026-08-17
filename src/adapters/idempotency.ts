// Raw-SQL idempotency store — schema as config, same stance as
// pgEventLogWriter. Pairs with pgTransactions: the claim INSERT rides the
// command's own BEGIN/COMMIT, which is the entire guarantee.
//
// Suggested DDL:
//
//   CREATE TABLE idempotency_keys (
//     key        text PRIMARY KEY,
//     created_at timestamptz NOT NULL DEFAULT now()
//   );
//
// Rows are small and append-only; prune old ones on whatever horizon your
// redelivery window needs (e.g. DELETE WHERE created_at < now() - '7 days').

import type { IdempotencyStore } from '../middleware/idempotency.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<{ rowCount?: number | null } | unknown>;
}

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`idempotency: invalid SQL identifier '${name}'`);
  return name;
}

export interface PgIdempotencyStoreOptions {
  /** default 'idempotency_keys' */
  table?: string;
  /** default 'key' */
  keyColumn?: string;
}

export function pgIdempotencyStore(options: PgIdempotencyStoreOptions = {}): IdempotencyStore {
  const table = identifier(options.table ?? 'idempotency_keys');
  const keyColumn = identifier(options.keyColumn ?? 'key');
  const sql = `INSERT INTO ${table} (${keyColumn}) VALUES ($1) ON CONFLICT (${keyColumn}) DO NOTHING`;

  return {
    async claim(key, client) {
      const result = (await (client as QueryableClient).query(sql, [key])) as {
        rowCount?: number | null;
      };
      // rowCount 1 = inserted (first claim); 0 = conflict (duplicate)
      return result?.rowCount === 0 ? 'duplicate' : 'claimed';
    },
  };
}
