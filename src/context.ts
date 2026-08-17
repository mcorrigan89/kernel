// ═══ CallerContext: the identity spine ══════════════════════════════════════
//
// A CallerContext travels with every dispatch. It is built by the TRANSPORT
// (your HTTP context, agent session, automation engine) — never by the
// message payload, which is why identity can't be caller- or model-supplied.
// Its journey: transport constructs it → middleware judges it (entitlement)
// and stamps it into the tx store (transaction) → events inherit its
// actor/hop/causation as EventMeta → your event-log rows record it forever.
// The audit trail is this object, persisted.
//
// TIdentity is YOUR app's scoping shape (e.g. { organizationId, byUserId } —
// or { workspaceId }, or {} for single-tenant). The bus merges ctx.identity
// into every message payload after wire validation, so handlers see it and
// wire schemas never mention it. Declared once via createMessageKit.
//
// `actor` answers "who did this" for the audit log — it is NOT the
// authorization input (grants are). An automation acts with org-level grants
// but is recorded as {type:'rule', ruleId}: what a caller MAY do and what it
// IS are deliberately separate axes.

export type Actor =
  | { type: 'user'; userId: string }
  | { type: 'agent'; userId: string } // a conversational agent acting for a user
  | { type: 'rule'; ruleId: string } // an automation
  | { type: 'system'; name: string } // reactive subscribers
  | { type: 'seed' };

export interface Grants {
  /** feature areas the caller's org/plan has enabled — checked against a message's `module` */
  modules: Set<string>;
  /** role permissions — checked against a message's `permission` */
  permissions: Set<string>;
}

export interface CallerContext<TIdentity = Record<string, unknown>> {
  /** correlates every log line and dispatch in one request/reaction chain */
  requestId: string;
  /** which edge built this context, e.g. 'http' | 'agent' | 'automation' | 'system' */
  transport: string;
  actor: Actor;
  /** what the caller MAY do — resolved once by the transport; middleware only reads */
  grants: Grants;
  /** your scoping fields, merged into every payload by the bus */
  identity: TIdentity;
  /** event-chain depth — reactive callers increment; cap it in your engine */
  hop: number;
  /** event-log id of the event whose delivery caused this dispatch — set by
   *  reactive callers; undefined for direct actions. hop says how deep the
   *  chain is; this says exactly WHY. */
  causationEventId?: string | undefined;
}

export type Next<TResult> = () => Promise<TResult>;

export interface IBusMiddleware {
  execute<TResult>(message: object, ctx: CallerContext, next: Next<TResult>): Promise<TResult>;
}

/** Duck-typed neverthrow check — middleware can't prove TResult is a Result
 *  (the phantom type is compile-time only), so the middleware that react to
 *  failure (logging's warn line, transaction's rollback) sniff for the
 *  Result shape at runtime instead. */
export function isResult(
  value: unknown,
): value is { isErr(): boolean; isOk(): boolean; error?: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { isErr?: unknown }).isErr === 'function' &&
    typeof (value as { isOk?: unknown }).isOk === 'function'
  );
}
