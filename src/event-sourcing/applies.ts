// ═══ applies(): the typed fold builder ══════════════════════════════════════
//
// Registers one applier per event CLASS, so the payload type flows from
// defineEvent's generic into the callback — no casts, no magic strings, and
// a typo'd field name is a compile error:
//
//   protected applyEvent = applies((on) => {
//     on(OpenedEvent,    () => {});
//     on(DepositedEvent, ({ cents }) => { this.balance += cents; });
//     on(WithdrewEvent,  ({ cents }) => { this.balance -= cents; });
//   });
//
// What the coverage guarantee actually is: not compile-time exhaustiveness
// (that needs a maintained union type — see the README's fold recipes), but
// something close in practice. raise() dispatches through applyEvent, so an
// event with no registered applier CANNOT EVEN BE RAISED — the first entity
// unit test that exercises the new domain method throws, at development
// time, not during some future replay. The same throw at replay time is the
// guard the union style needs anyway: deleting a legacy event class removes
// it from any union silently, but its rows are still in the stream.
//
// Validation rides for free: schema-form defineEvent classes carry their
// payloadSchema as a static, and dispatch distinguishes live from replayed
// with instanceof — your own raised instances were validated at construction
// and skip the parse; structural events (loadFromHistory, durable-bus
// redelivery) are parsed before the applier sees them, so replayed `data`
// is verified, not asserted.

import type { z } from 'zod';
import type { DomainEventLike, EventClass } from '../events/event.js';

type Applier<TEvent extends DomainEventLike> = (data: TEvent['data'], event: TEvent) => void;

export type ApplierRegistrar = <TEvent extends DomainEventLike>(
  eventClass: EventClass<TEvent> & { payloadSchema?: z.ZodType | undefined },
  apply: Applier<TEvent>,
) => void;

export interface AppliesOptions {
  /** an event type with no registered applier (default 'throw' — a fold
   *  that silently skips history is folding a lie). 'ignore' is for
   *  deliberately retired event types whose rows remain in old streams. */
  unknown?: 'throw' | 'ignore';
}

interface RegisteredApplier {
  // typed Function, not a constructor type: instanceof against a ctor whose
  // instance type IS DomainEventLike would narrow the negated branch to
  // `never` — we want the runtime check with no narrowing at all
  ctor: Function;
  schema: z.ZodType | undefined;
  apply: (data: unknown, event: DomainEventLike) => void;
}

export function applies(
  build: (on: ApplierRegistrar) => void,
  options: AppliesOptions = {},
): (event: DomainEventLike) => void {
  const appliers = new Map<string, RegisteredApplier>();

  build((eventClass, apply) => {
    if (appliers.has(eventClass.eventType)) {
      throw new Error(`applies: duplicate applier for '${eventClass.eventType}'`);
    }
    appliers.set(eventClass.eventType, {
      ctor: eventClass,
      schema: eventClass.payloadSchema,
      apply: apply as (data: unknown, event: DomainEventLike) => void,
    });
  });

  return (event) => {
    const entry = appliers.get(event.eventType);
    if (!entry) {
      if (options.unknown === 'ignore') return;
      throw new Error(
        `applies: no applier for '${event.eventType}' — register on(${event.eventType.split('.').pop() ?? event.eventType}Event, ...) or, if the type is deliberately retired, use { unknown: 'ignore' }`,
      );
    }
    const data =
      entry.schema && !(event instanceof entry.ctor)
        ? (entry.schema.parse(event.data) as Record<string, unknown>)
        : event.data;
    entry.apply(data, event);
  };
}
