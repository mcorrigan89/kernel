// Layer 3 of the onion — INNERMOST, wrapping only the handler itself.
// Commands are the transaction boundary: everything a handler writes commits
// or rolls back as one unit. Your DB client rolls back on THROW, but kernel
// failures are VALUES — the Rollback wrapper bridges the two worlds: an Err
// Result is thrown INTERNALLY to trigger rollback, caught, and handed back
// to the caller as the value it always was. The caller never sees an
// exception; the database never sees a half-applied command.
//
// Step by step (execute below):
//   (0) queries pass straight through — no writes to protect
//   (1) open an interactive transaction (resolve → COMMIT, throw → ROLLBACK)
//   (2) put {tx, event buffer, actor/hop/causation} into AsyncLocalStorage
//       for the DURATION of the handler's async call graph — every
//       repository getClient() and eventBus.publish() finds it; a concurrent
//       request finds its own
//   (3) run the handler (next() — we are innermost)
//   (4) Err value → throw Rollback(err): state + event-log rows unwind
//       together; buffered events are never delivered
//   (5) capture the buffer before the store dies; return → COMMIT
//   (6) after commit — and only then — deliver to subscribers. We are
//       OUTSIDE the ALS scope now, so anything a subscriber dispatches
//       starts its own fresh transaction rather than nesting in ours.
//   (7) unwrap our own Rollback signal back to the Err value; anything else
//       (connection loss, timeout, programmer error) re-throws — genuine
//       crashes stay crashes.

import type { CallerContext, IBusMiddleware, Next } from '../context.js';
import { isResult } from '../context.js';
import type { IEventBus, PendingEvent } from '../events/event-bus.js';
import type { TxStorage } from './tx-storage.js';

/** The kernel's ONLY database opinion: something that can run a callback
 *  inside a transaction — fn resolving commits, fn throwing rolls back.
 *  Adapters for Prisma, callback-style ORMs (Drizzle/Kysely/knex), and raw
 *  SQL over a pg pool live in adapters/transactions.ts; anything else is a
 *  ~10-line adapter away. */
export interface TransactionRunner<TTx = unknown> {
  run<T>(fn: (tx: TTx) => Promise<T>, options?: TransactionOptions): Promise<T>;
}

class Rollback extends Error {
  constructor(public readonly result: unknown) {
    super('rollback');
  }
}

export interface TransactionOptions {
  /** ms to wait for a free connection (default 5s) */
  maxWait?: number;
  /** ceiling (not a hold) on how long a command's tx may stay open — size it
   *  for your longest legitimate command, not your average (default 60s) */
  timeout?: number;
}

export class TransactionMiddleware<TTx> implements IBusMiddleware {
  constructor(
    private readonly runner: TransactionRunner<TTx>,
    private readonly txStorage: TxStorage<TTx>,
    private readonly eventBus: IEventBus,
    private readonly options: TransactionOptions = {},
  ) {}

  async execute<T>(message: object, ctx: CallerContext, next: Next<T>): Promise<T> {
    if ((message as { messageKind?: string }).messageKind !== 'command') {
      return next(); // (0) reads don't need write transactions
    }

    let committed: PendingEvent[] = [];
    try {
      const result = await this.runner.run(
        async (tx) => {
          // (2) birth of the ambient context
          const pending: PendingEvent[] = [];
          const meta = { actor: ctx.actor, hop: ctx.hop, causationEventId: ctx.causationEventId };
          // (3) the handler runs here
          const value = await this.txStorage.run({ tx, pending, meta }, next);
          // (4) the value/throw bridge
          if (isResult(value) && value.isErr()) {
            throw new Rollback(value);
          }
          // (5) capture before the store dies with this callback
          committed = pending;
          return value;
        },
        { maxWait: this.options.maxWait ?? 5_000, timeout: this.options.timeout ?? 60_000 },
      );

      // (6) strictly after commit
      await this.eventBus.deliver(committed);
      return result;
    } catch (e) {
      // (7) unwrap our own signal; real crashes propagate
      if (e instanceof Rollback) return e.result as T;
      throw e;
    }
  }
}
