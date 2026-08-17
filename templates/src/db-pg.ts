// kernel:orm=pg
// Raw SQL over a pg pool: the kernel ships both halves (pgTransactions +
// pgEventLogWriter — see their doc comments for the expected DDL).
import {
  createTxStorage,
  pgEventLogWriter,
  pgTransactions,
  type PgClientLike,
  type PgPoolLike,
} from '@mcorrigan89/kernel';

// TODO: import { Pool } from 'pg'; const pool = new Pool({ connectionString: process.env['DATABASE_URL'] });
const pool = null as unknown as PgPoolLike;

export const rootClient = pool;
export const runner = pgTransactions(pool);
export const txStorage = createTxStorage<PgClientLike>();
export const logWriter = pgEventLogWriter(); // table 'event_log' — pass { table } to change
