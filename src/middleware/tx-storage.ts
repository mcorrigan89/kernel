// The ambient-transaction store: one AsyncLocalStorage holding the tx
// client, the event buffer, and the caller's actor/hop/causation for the
// duration of a command handler's async call graph. Repositories find the
// client via getClient(); the event bus finds the buffer and meta. That is
// how handlers and repositories keep clean signatures — nothing threads a tx
// handle or a caller context through domain code, and concurrent requests
// can never see each other's transaction.
//
// Generic over YOUR transaction-client type:
//   const txStorage = createTxStorage<Prisma.TransactionClient>();

import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventMeta, PendingEvent } from '../events/event-bus.js';

export interface TxStore<TTx = unknown> {
  tx: TTx;
  /** events published during the transaction — delivered only after commit */
  pending: PendingEvent[];
  /** actor/hop/causation for events published inside this dispatch */
  meta: EventMeta;
}

export interface TxStorage<TTx = unknown> {
  run<T>(store: TxStore<TTx>, fn: () => Promise<T>): Promise<T>;
  getStore(): TxStore<TTx> | undefined;
  /** The repository idiom: the ambient tx client inside a command, your root
   *  client outside one (queries, seeds, scripts) — no signature changes. */
  getClient<TRoot>(root: TRoot): TTx | TRoot;
}

export function createTxStorage<TTx = unknown>(): TxStorage<TTx> {
  const als = new AsyncLocalStorage<TxStore<TTx>>();
  return {
    run: (store, fn) => als.run(store, fn),
    getStore: () => als.getStore(),
    getClient: <TRoot>(root: TRoot) => als.getStore()?.tx ?? root,
  };
}
