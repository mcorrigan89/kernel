import '../actors.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineEvent, type DomainEventLike } from '../index.js';
import { applies } from './applies.js';
import { EventSourcedEntity } from './entity.js';

// schema form — payloadSchema rides on the class, eventType stays a LITERAL
const depositedPayload = z.object({ cents: z.int().min(1) });
class DepositedEvent extends defineEvent('accounts.deposited', depositedPayload) {}
class WithdrewEvent extends defineEvent('accounts.withdrew', z.object({ cents: z.int() })) {}
// phantom form — no schema, compile-only typing
class OpenedEvent extends defineEvent<{ owner: string }>('accounts.opened') {}
class RetiredEvent extends defineEvent<Record<string, never>>('accounts.retired_2024') {}

class Account extends EventSourcedEntity {
  balance = 0;
  owner = '';

  static blank(id: string) {
    return new Account(id);
  }

  static open(id: string, owner: string) {
    const account = new Account(id);
    account.raise(new OpenedEvent({ owner }));
    return account;
  }

  deposit(cents: number) {
    this.raise(new DepositedEvent({ cents }));
  }

  protected applyEvent = applies((on) => {
    on(OpenedEvent, ({ owner }) => {
      this.owner = owner; // owner: string — inferred from the phantom generic
    });
    on(DepositedEvent, ({ cents }) => {
      this.balance += cents; // cents: number — inferred from the schema
    });
    on(WithdrewEvent, ({ cents }) => {
      this.balance -= cents;
    });
  });
}

const structural = (eventType: string, data: Record<string, unknown>): DomainEventLike => ({
  eventType,
  data,
  occurredAt: new Date(),
});

describe('applies — typed dispatch', () => {
  it('folds live raises and structural replays through the same appliers', () => {
    const account = Account.open('a1', 'alice');
    account.deposit(500);
    expect(account.owner).toBe('alice');
    expect(account.balance).toBe(500);

    const replayed = Account.blank('a1');
    replayed.loadFromHistory([
      {
        streamId: 'a1',
        streamVersion: 1,
        eventType: 'accounts.opened',
        data: { owner: 'alice' },
        occurredAt: new Date(),
        eventLogId: 'e1',
      },
      {
        streamId: 'a1',
        streamVersion: 2,
        eventType: 'accounts.deposited',
        data: { cents: 500 },
        occurredAt: new Date(),
        eventLogId: 'e2',
      },
    ]);
    expect(replayed.owner).toBe('alice');
    expect(replayed.balance).toBe(500);
  });

  it('eventType literals survive the schema form (union/ts-pattern enabler)', () => {
    const eventType: 'accounts.deposited' = new DepositedEvent({ cents: 1 }).eventType;
    expect(eventType).toBe('accounts.deposited');
    applies((on) =>
      on(DepositedEvent, (data) => {
        // @ts-expect-error — cents is a number, not a string: payload types flow into the applier
        const s: string = data.cents;
        void s;
      }),
    );
  });

  it('an unregistered event cannot even be RAISED — the throw fires at development time', () => {
    class Unregistered extends defineEvent<Record<string, never>>('accounts.unknown') {}
    class Sparse extends EventSourcedEntity {
      static blank(id: string) {
        return new Sparse(id);
      }
      poke() {
        this.raise(new Unregistered({}));
      }
      protected applyEvent = applies((on) => void on(OpenedEvent, () => {}));
    }
    expect(() => Sparse.blank('s1').poke()).toThrow(/no applier for 'accounts.unknown'/);
  });

  it("{ unknown: 'ignore' } skips deliberately retired event types on replay", () => {
    class Tolerant extends EventSourcedEntity {
      n = 0;
      static blank(id: string) {
        return new Tolerant(id);
      }
      protected applyEvent = applies(
        (on) =>
          void on(DepositedEvent, () => {
            this.n += 1;
          }),
        { unknown: 'ignore' },
      );
    }
    const entity = Tolerant.blank('t1');
    entity.loadFromHistory([
      {
        streamId: 't1',
        streamVersion: 1,
        eventType: RetiredEvent.eventType,
        data: {},
        occurredAt: new Date(),
        eventLogId: 'e1',
      },
      {
        streamId: 't1',
        streamVersion: 2,
        eventType: 'accounts.deposited',
        data: { cents: 5 },
        occurredAt: new Date(),
        eventLogId: 'e2',
      },
    ]);
    expect(entity.n).toBe(1);
  });

  it('duplicate registration throws at build time', () => {
    expect(() =>
      applies((on) => {
        on(DepositedEvent, () => {});
        on(DepositedEvent, () => {});
      }),
    ).toThrow(/duplicate applier for 'accounts.deposited'/);
  });
});

describe('applies — replay validation via payloadSchema', () => {
  it('replayed structural payloads are parsed; corrupted rows fail loudly', () => {
    const fold = applies((on) => void on(DepositedEvent, () => {}));
    expect(() => fold(structural('accounts.deposited', { cents: 'not-a-number' }))).toThrow();
    expect(() => fold(structural('accounts.deposited', { cents: 100 }))).not.toThrow();
  });

  it('live instances skip the parse (already validated at construction)', () => {
    const parseSpy = vi.spyOn(depositedPayload, 'parse');
    const fold = applies((on) => void on(DepositedEvent, () => {}));

    fold(new DepositedEvent({ cents: 100 })); // constructor parsed; dispatch must not
    const parsesAfterLive = parseSpy.mock.calls.length;
    fold(structural('accounts.deposited', { cents: 100 })); // replay parses
    expect(parseSpy.mock.calls.length).toBe(parsesAfterLive + 1);
    expect(parsesAfterLive).toBe(1); // exactly the constructor's own parse

    parseSpy.mockRestore();
  });

  it('phantom-form events (no schema) dispatch without validation', () => {
    let seen: unknown;
    const fold = applies(
      (on) =>
        void on(OpenedEvent, (data) => {
          seen = data;
        }),
    );
    fold(structural('accounts.opened', { owner: 42 })); // wrong shape, no schema to catch it
    expect(seen).toEqual({ owner: 42 }); // compile-only typing — the documented trade
  });
});
