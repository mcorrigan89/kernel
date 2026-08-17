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
 */
export function defineEvent<TData extends Record<string, unknown>>(
  eventType: string,
): { readonly eventType: string; new (data: TData): DomainEventLike & { data: TData } };
export function defineEvent<TSchema extends z.ZodType>(
  eventType: string,
  schema: TSchema,
): {
  readonly eventType: string;
  readonly payloadSchema: TSchema;
  new (data: z.output<TSchema>): DomainEventLike & { data: z.output<TSchema> };
};
export function defineEvent(eventType: string, schema?: z.ZodType) {
  return class {
    static readonly eventType = eventType;
    static readonly payloadSchema = schema;
    readonly eventType = eventType;
    readonly occurredAt = new Date();
    readonly data: Record<string, unknown>;
    constructor(data: Record<string, unknown>) {
      this.data = schema ? (schema.parse(data) as Record<string, unknown>) : data;
    }
  };
}
