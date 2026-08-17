// kernel:orm=memory
// The in-memory database: staged transactional writes and an event log.
// This is the scaffold's runnable default — swap the whole file for one of
// the real adapters (`kernel init --orm prisma|drizzle|pg` generates them).
import { createTxStorage, type EventLogWriter, type TransactionRunner } from '@mcorrigan89/kernel';

/** Staged-write transaction: writes buffer until commit; a throw discards. */
export class Tx {
  private staged: (() => void)[] = [];
  stage(apply: () => void) {
    this.staged.push(apply);
  }
  commit() {
    for (const apply of this.staged) apply();
  }
}

export interface EventLogRow {
  id: string;
  type: string;
  actor: string;
  hop: number;
  causation: string | null;
}

const tables = new Map<string, Map<string, unknown>>();

export const rootClient = {
  /** a named collection — domain repositories pick their row type */
  table<TRow>(name: string): Map<string, TRow> {
    let t = tables.get(name);
    if (!t) {
      t = new Map();
      tables.set(name, t);
    }
    return t as Map<string, TRow>;
  },
  eventLog: [] as EventLogRow[],
};

export const runner: TransactionRunner<Tx> = {
  async run(fn) {
    const tx = new Tx();
    const result = await fn(tx); // a throw here = rollback (staged writes dropped)
    tx.commit();
    return result;
  },
};

export const txStorage = createTxStorage<Tx>();

// The one required adapter: events -> the event log, atomic with state.
let seq = 0;
export const logWriter: EventLogWriter = {
  async write(entries, client) {
    for (const entry of entries) {
      entry.eventLogId = `evt-${++seq}`;
      const row: EventLogRow = {
        id: entry.eventLogId,
        type: entry.event.eventType,
        actor: entry.meta.actor.type,
        hop: entry.meta.hop,
        causation: entry.meta.causationEventId ?? null,
      };
      if (client instanceof Tx) client.stage(() => rootClient.eventLog.push(row));
      else rootClient.eventLog.push(row);
    }
  },
};
