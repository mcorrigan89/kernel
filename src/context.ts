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

/** The actor vocabulary — EMPTY in the core, declared by the app.
 *
 *  The kernel never branches on actor types (it carries and records them;
 *  their semantics are your conventions), so it has no business dictating
 *  which actors your app has. Bring the vocabulary in with:
 *
 *    import '@mcorrigan89/kernel/actors';
 *
 *  for the classic five (user/agent/rule/system/seed). Layers compose: a
 *  rules engine can augment 'rule' into existence, an agent integration
 *  'agent' — each guaranteed present exactly when the code that needs it is
 *  in the build. Until something declares at least one actor type, Actor is
 *  `never` and no context can be constructed — the compiler forcing the
 *  vocabulary to be stated is the point.
 *
 *  NOTE for consumers: `declare module '@mcorrigan89/kernel' { interface
 *  ActorRegistry {...} }` does NOT work. This interface is declared HERE and
 *  only re-exported from index.ts, so augmenting the package root creates a
 *  new, unrelated interface — it compiles, contributes nothing, and shows up
 *  later as a baffling `Type '"user"' is not assignable to type '"agent"'`.
 *  Augmentation only merges reliably against the declaration site, which the
 *  `./registry` subpath exposes for exactly this purpose:
 *
 *    declare module '@mcorrigan89/kernel/registry' {
 *      interface ActorRegistry {
 *        user: { userId: string };
 *        system: { name: string };
 *      }
 *    }
 *
 *  (Internal augmentations — actors.ts, agent/index.ts — target
 *  './context.js', the same file, so all declarations merge.) */
export interface ActorRegistry {}

export type Actor = {
  [K in keyof ActorRegistry]: { type: K } & ActorRegistry[K];
}[keyof ActorRegistry];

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
  /** explicit exactly-once key for the IdempotencyMiddleware (e.g. a
   *  client-supplied Idempotency-Key header). Reactions don't need to set
   *  this — the middleware derives a key from causationEventId. */
  idempotencyKey?: string | undefined;
}

/** Build the CallerContext for an ENTRY-POINT dispatch — a transport acting
 *  on a direct request. Encodes the invariants callerContext/reactionContext
 *  split between them: an entry point is always hop 0 with no causation
 *  (nonzero hops are reactionContext's job), and requestId defaults to a
 *  fresh UUID. What this deliberately does NOT do is resolve identity —
 *  turning a session into actor/grants/identity is app code, the one place
 *  identity enters the system. Wrap this in your transport's own builder:
 *
 *    export function makeCallerContext(session: Session) {
 *      return callerContext({
 *        transport: 'http',
 *        actor: { type: 'user', userId: session.userId },
 *        grants: resolveGrants(session),
 *        identity: { organizationId: session.orgId, byUserId: session.userId },
 *      });
 *    } */
export function callerContext<TIdentity>(args: {
  /** which edge is building this context, e.g. 'http' | 'agent' | 'cli' */
  transport: string;
  actor: Actor;
  grants: Grants;
  identity: TIdentity;
  requestId?: string;
  /** pass through a client-supplied Idempotency-Key header, if you take one */
  idempotencyKey?: string;
}): CallerContext<TIdentity> {
  return {
    requestId: args.requestId ?? crypto.randomUUID(),
    transport: args.transport,
    actor: args.actor,
    grants: args.grants,
    identity: args.identity,
    hop: 0,
    idempotencyKey: args.idempotencyKey,
  };
}

/** Build the CallerContext for a REACTIVE dispatch — a subscriber or engine
 *  acting because an event was delivered. This is where the causal chain is
 *  continued: hop increments (cap it in your engine to terminate reaction
 *  chains structurally) and causationEventId becomes the delivered event's
 *  own log row id, so the new dispatch's events record exactly WHY they
 *  happened. Reactive actors are 'system' or 'rule' — never a person's
 *  identity; grants are whatever authority your app gives reactions
 *  (typically org-level). */
export function reactionContext<TIdentity>(args: {
  /** the meta handed to your subscriber's handle(event, meta) */
  meta: { hop: number; eventLogId?: string | undefined };
  actor: Actor;
  grants: Grants;
  identity: TIdentity;
  transport?: string;
  requestId?: string;
}): CallerContext<TIdentity> {
  return {
    requestId: args.requestId ?? crypto.randomUUID(),
    transport: args.transport ?? 'system',
    actor: args.actor,
    grants: args.grants,
    identity: args.identity,
    hop: args.meta.hop + 1,
    causationEventId: args.meta.eventLogId,
  };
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
