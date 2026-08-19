// Domain events are self-describing facts, stated in the past tense: a
// stable `eventType` string (minification-safe; doubles as an automation
// trigger name if you build rules on top), and a serializable data payload
// destined for your event-log table.
//
// Why eventType lives BOTH static and instance-side: the static copy is what
// eventBus.subscribe(EventClass, …) keys on (subscribe by class, no magic
// strings at call sites); the instance copy is what the event-log row reads
// off a live event. `occurredAt` is stamped at construction — the moment the
// domain method ran — which can precede the commit that makes it visible;
// your log row's createdAt is the authoritative persisted ordering.

import type { z } from 'zod';

export interface DomainEventLike {
  readonly eventType: string;
  readonly occurredAt: Date;
  readonly data: Record<string, unknown>;
  /** Subscriber-only side channel — NEVER persisted. Log writers and event
   *  stores write `data` and nothing else, so a secret placed here (a raw
   *  token, an email body) STRUCTURALLY cannot enter the audit trail, and a
   *  replayed/redelivered event never has it (subscribers must treat it as
   *  best-effort: present on live delivery, absent on redelivery). */
  readonly transient?: Record<string, unknown> | undefined;
}

export interface EventClass<TEvent extends DomainEventLike = DomainEventLike> {
  readonly eventType: string;
  new (...args: never[]): TEvent;
}

/**
 * Two forms:
 *
 *   // typed payload, no runtime validation (events are raised by your own
 *   // entities — an invalid one is a bug, not bad input):
 *   class InvoiceSent extends defineEvent<{ invoiceId: string }>('invoices.sent') {}
 *
 *   // schema'd payload — validated at construction (throws on programmer
 *   // error), and the schema's .describe()s document the event for any
 *   // surface that wants to render it:
 *   class InvoiceSent extends defineEvent('invoices.sent', invoiceSentPayload) {}
 *
 * Both forms accept an optional second constructor argument, `transient` —
 * subscriber-only data that never persists (see DomainEventLike.transient).
 * The typed form types it (second generic); the schema form leaves it loose:
 *
 *   class UserRegistered extends defineEvent<
 *     { userId: string },              // persisted — the audit trail
 *     { verificationToken: string }    // transient — the email subscriber's input
 *   >('users.registered') {}
 *   entity.raise(new UserRegistered({ userId }, { verificationToken }));
 *
 * The schema form also preserves the eventType STRING LITERAL in the types
 * (`eventType: 'invoices.sent'`, not `string`) — which is what lets a
 * discriminated union of events narrow in a switch or ts-pattern match.
 * The typed form can't: explicitly supplying TData disables inference for
 * the remaining type parameters, so its literal widens to `string` (a TS
 * limitation — there is no partial type-argument inference). Sourced
 * aggregates should prefer the schema form anyway: their payloads are
 * long-lived storage, and the schema is what validates them on replay.
 */
export function defineEvent<
  TData extends Record<string, unknown>,
  TTransient extends Record<string, unknown> = never,
>(
  eventType: string,
): {
  readonly eventType: string;
  new (
    data: TData,
    transient?: TTransient,
  ): DomainEventLike & { data: TData; transient?: TTransient | undefined };
};
export function defineEvent<TSchema extends z.ZodType, TType extends string = string>(
  eventType: TType,
  schema: TSchema,
): {
  readonly eventType: TType;
  readonly payloadSchema: TSchema;
  new (
    data: z.output<TSchema>,
    transient?: Record<string, unknown>,
  ): DomainEventLike & {
    readonly eventType: TType;
    data: z.output<TSchema>;
    transient?: Record<string, unknown> | undefined;
  };
};
export function defineEvent(eventType: string, schema?: z.ZodType) {
  return class {
    static readonly eventType = eventType;
    static readonly payloadSchema = schema;
    readonly eventType = eventType;
    readonly occurredAt = new Date();
    readonly data: Record<string, unknown>;
    readonly transient?: Record<string, unknown> | undefined;
    constructor(data: Record<string, unknown>, transient?: Record<string, unknown>) {
      this.data = schema ? (schema.parse(data) as Record<string, unknown>) : data;
      this.transient = transient;
    }
  };
}
