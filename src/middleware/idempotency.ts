// ═══ Layer 4 of the onion (optional) — exactly-once processing ══════════════
//
// INNERMOST when used: use(logging, entitlement, transaction, idempotency).
// It must run INSIDE the transaction, because the whole trick is that the
// idempotency-key claim commits atomically with the command's effects:
//
//   · first delivery: claim INSERTs the key (riding the ambient tx), the
//     handler runs, everything commits together
//   · redelivered reaction: the claim hits a duplicate → the handler never
//     runs → Err(kernel.duplicate_operation), which reactive callers treat
//     as "already done"
//   · handler returns Err: the transaction rolls back INCLUDING the claim —
//     a failed attempt never poisons the key, so retries work
//
// Where keys come from, in precedence order:
//   1. ctx.idempotencyKey — explicitly set by a transport (e.g. a
//      client-supplied Idempotency-Key header)
//   2. derived for REACTIONS: `${causationEventId}:${messageName}` — every
//      reactive dispatch already carries the event row id that caused it,
//      which uniquely names "the reaction to this event". Redelivery of the
//      same event produces the same key. Free exactly-once for the dominant
//      reaction shape, no consumer code.
//   3. neither → the middleware passes through (direct user actions are not
//      deduplicated unless the transport opts in)
//
// The honest boundary: this makes TRANSACTIONAL work exactly-once. External
// side effects (email, payments) live outside the transaction — forward the
// key to providers that accept idempotency keys; no bus design can do it
// for them.

import { err } from 'neverthrow';
import type { CallerContext, IBusMiddleware, Next } from '../context.js';
import { DomainError } from '../domain/error.js';

/** YOUR adapter: attempt to record `key` using the given transaction client.
 *  'claimed' = first time; 'duplicate' = key exists (a completed prior
 *  attempt). Must be an atomic insert-if-absent (unique constraint). */
export interface IdempotencyStore {
  claim(key: string, client: unknown): Promise<'claimed' | 'duplicate'>;
}

export class DuplicateOperationError extends DomainError {
  readonly code = 'kernel.duplicate_operation';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'This operation was already performed.';
  override get agentGuidance(): string {
    return 'This exact operation already completed — do not retry it. If you need its outcome, fetch the current state with a query tool.';
  }
  constructor(
    public readonly key: string,
    public readonly messageName: string,
  ) {
    super(`duplicate operation '${messageName}' (idempotency key '${key}')`);
  }
}

interface TxStoreAccess {
  getStore(): { tx: unknown } | undefined;
}

export class IdempotencyMiddleware implements IBusMiddleware {
  constructor(
    private readonly store: IdempotencyStore,
    private readonly txStorage: TxStoreAccess,
  ) {}

  async execute<T>(message: object, ctx: CallerContext, next: Next<T>): Promise<T> {
    if ((message as { messageKind?: string }).messageKind !== 'command') return next();

    const messageName = (message as { messageName?: string }).messageName ?? 'unknown';
    const key =
      ctx.idempotencyKey ??
      (ctx.causationEventId ? `${ctx.causationEventId}:${messageName}` : undefined);
    if (!key) return next();

    // atomicity requires the ambient tx; without one (mis-ordered middleware,
    // or a bus with no transaction layer) claiming would be unsafe — pass
    // through rather than fake a guarantee
    const txStore = this.txStorage.getStore();
    if (!txStore) return next();

    const outcome = await this.store.claim(key, txStore.tx);
    if (outcome === 'duplicate') {
      return err(new DuplicateOperationError(key, messageName)) as T;
    }
    return next();
  }
}

/** For reactive callers: a duplicate is "already done", not a failure. */
export function isDuplicateOperation(error: unknown): error is DuplicateOperationError {
  return error instanceof DuplicateOperationError;
}
