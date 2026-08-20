// ═══ Failures as values, written for three audiences ════════════════════════
//
// Nothing built on this kernel THROWS for a business-rule violation. Handlers
// return neverthrow Result<T, DomainError>, and the transaction middleware
// treats an Err value as the rollback signal — state changes, event-log rows,
// everything unwinds together, then the SAME Err is handed back to the caller
// as a value. Throwing is reserved for programmer error.
//
// Each error class serves three readers at once:
//   · `message` (the super() arg)  — for LOGS: precise, includes ids
//   · `userMessage`                — for HUMANS: safe to render verbatim
//   · `agentGuidance`              — for an LLM AGENT: an imperative
//     instruction ("do not retry; fetch the record and report its status").
//     For an agent the error IS the UI. The base class derives default
//     guidance from `kind`; override where a bespoke instruction earns it.
//
// `kind` is the load-bearing taxonomy — consumers key off it:
//   · map it to an HTTP status at your transport boundary (validation→400,
//     not_found→404, conflict→409, permission/entitlement→403,
//     transient→503, internal→500)
//   · DEFAULT_GUIDANCE picks the agent's fallback instruction — note each
//     one encodes a RETRY POLICY (retry once / never / verify first), which
//     is most of what keeps a model from flailing
//
// DomainErrors extend Error (real stacks for logs; `instanceof DomainError`
// distinguishes modeled failure from actual crash) but travel inside Result
// values, never across a throw boundary.

export type ErrorKind =
  | 'validation' // input was malformed → fixable by the caller
  | 'not_found' // referenced thing doesn't exist
  | 'conflict' // valid input, but state disagrees
  | 'permission' // caller's role doesn't allow this
  | 'entitlement' // caller's org/plan doesn't include this
  | 'transient' // timing/infrastructure — retrying may succeed
  | 'internal'; // our bug — nothing the caller can do

export const DEFAULT_GUIDANCE: Record<ErrorKind, string> = {
  validation: 'The input was invalid. Correct the field named in the message and retry once.',
  not_found:
    'The referenced item does not exist. Verify the identifier with a query tool before retrying; if you have no way to find it, ask the user.',
  conflict:
    'The operation conflicts with current state. Do not retry with the same input; explain the conflict to the user and ask how to proceed.',
  permission:
    'The current user’s role does not allow this. Do not retry. Tell the user they lack permission and who to contact.',
  entitlement:
    'This feature is not enabled for this organization. Do not retry. Tell the user it is not part of their plan.',
  transient:
    'A temporary failure. Retry the same call once; if it fails again, stop and tell the user to try later.',
  internal:
    'An unexpected internal error. Do not retry, do not speculate about the cause. Apologize and suggest trying again later.',
};

export abstract class DomainError extends Error {
  /** stable + machine-readable, dotted: 'invoices.already_sent' */
  abstract readonly code: string;
  abstract readonly kind: ErrorKind;
  /** Safe to relay verbatim to the end user. Never contains internals. */
  abstract readonly userMessage: string;

  /** Instruction to the agent: what to do next. Override for bespoke guidance. */
  get agentGuidance(): string {
    return DEFAULT_GUIDANCE[this.kind];
  }
}

// ── Kernel-level errors (raised by the bus/middleware, not domains) ─────────

export class ModuleNotEnabledError extends DomainError {
  readonly code = 'kernel.module_not_enabled';
  readonly kind = 'entitlement' as const;
  readonly userMessage: string;
  /** set by the EntitlementMiddleware per its disclosure policy — how much
   *  a denied caller learns is a per-caller decision, not a constant */
  guidance?: string;
  constructor(public readonly module: string) {
    super(`module '${module}' is not enabled for this caller`);
    this.userMessage = `This feature (${module}) is not enabled for your organization.`;
  }
  override get agentGuidance(): string {
    return this.guidance ?? DEFAULT_GUIDANCE[this.kind];
  }
}

export class PermissionDeniedError extends DomainError {
  readonly code = 'kernel.permission_denied';
  readonly kind = 'permission' as const;
  readonly userMessage = 'Your role does not allow this action.';
  /** set by the EntitlementMiddleware per its disclosure policy */
  guidance?: string;
  constructor(public readonly permission: string) {
    super(`caller lacks permission '${permission}'`);
  }
  override get agentGuidance(): string {
    return this.guidance ?? DEFAULT_GUIDANCE[this.kind];
  }
}

/** Raised by the bus when a message declares required identity keys
 *  (`identity: ['scopeId']`) and the dispatching ctx did not supply one —
 *  e.g. a scoped operation dispatched before a scope was resolved. The wire
 *  input was FINE; the caller's context is what's lacking, which is why this
 *  is 'permission'-kinded rather than validation. */
export class MissingIdentityError extends DomainError {
  readonly code = 'kernel.missing_identity';
  readonly kind = 'permission' as const;
  readonly userMessage = 'You are not in a context where this action is available.';
  constructor(
    public readonly messageName: string,
    public readonly missing: string[],
  ) {
    super(`'${messageName}' requires identity ${missing.join(', ')} — absent from the caller ctx`);
  }
  override get agentGuidance(): string {
    return `The caller context lacks ${this.missing.join(', ')} (e.g. no active scope or no authenticated user). The input was fine — do not retry with different input; tell the user this action is unavailable in the current context.`;
  }
}

/** Raised by the bus when a message payload fails its wire schema — so every
 *  transport gets input validation for free, before any middleware runs. */
export class InvalidInputError extends DomainError {
  readonly code = 'kernel.invalid_input';
  readonly kind = 'validation' as const;
  readonly userMessage: string;
  constructor(
    public readonly messageName: string,
    public readonly issues: { path: string; message: string }[],
  ) {
    super(
      `invalid input for '${messageName}': ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
    );
    this.userMessage = `The input was invalid: ${issues.map((i) => i.path).join(', ')}.`;
  }
}
