// kernel:orm=prisma
// Prisma: the runner adapts $transaction; you write the ~10-line event-log
// writer against your schema (an EventLog model with eventType/payload/
// actor/hop/causationEventId columns).
import {
  createTxStorage,
  prismaTransactions,
  type EventLogWriter,
} from '@mcorrigan89/kernel';

// TODO: import { PrismaClient } from '@prisma/client'; const prisma = new PrismaClient();
type PrismaLike = Parameters<typeof prismaTransactions>[0];
const prisma = null as unknown as PrismaLike;

export const rootClient = prisma;
export const runner = prismaTransactions(prisma);
export const txStorage = createTxStorage<unknown>();

export const logWriter: EventLogWriter = {
  async write(_entries, _client) {
    // TODO (~10 lines): for each entry, create an event-log row WITH the
    // given client (the tx client inside a command) and assign
    // entry.eventLogId = row.id. See the EventLogWriter doc comment.
    throw new Error('TODO: implement the event-log writer for your Prisma schema');
  },
};
