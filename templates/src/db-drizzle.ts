// kernel:orm=drizzle
// Drizzle: the runner adapts db.transaction(cb); you write the ~10-line
// event-log writer against your event_log table.
import {
  createTxStorage,
  drizzleTransactions,
  type EventLogWriter,
} from '@mcorrigan89/kernel';

// TODO: import { drizzle } from 'drizzle-orm/node-postgres'; const db = drizzle(...);
type DrizzleLike = Parameters<typeof drizzleTransactions>[0];
const db = null as unknown as DrizzleLike;

export const rootClient = db;
export const runner = drizzleTransactions(db);
export const txStorage = createTxStorage<unknown>();

export const logWriter: EventLogWriter = {
  async write(_entries, _client) {
    // TODO (~10 lines): insert one row per entry with the given client (the
    // tx client inside a command) and assign entry.eventLogId. See the
    // EventLogWriter doc comment.
    throw new Error('TODO: implement the event-log writer for your Drizzle schema');
  },
};
