import '../actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  createTxStorage,
  defineEvent,
  defineModule,
  DomainError,
  InMemoryEventBus,
  TransactionMiddleware,
  QueryBus,
  type CallerContext,
  type DomainEventLike,
  type EventMeta,
  type PendingEvent,
  type TransactionRunner,
} from '../index.js';
import { DurableEventBus, type OutboxEntry, type OutboxStore } from '../events/durable-bus.js';
import { EventSourcedEntity } from './entity.js';
import { EventSourcedRepository } from './repository.js';
import { memoryEventStore, StaleStreamError } from './store.js';

// ── the aggregate under test: a fold over deposit/withdraw events ────────────

class OpenedEvent extends defineEvent<{ accountId: string }>('accounts.opened') {}
class DepositedEvent extends defineEvent<{ cents: number }>('accounts.deposited') {}
class WithdrewEvent extends defineEvent<{ cents: number }>('accounts.withdrew') {}

class InsufficientFunds extends DomainError {
  readonly code = 'accounts.insufficient_funds';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'Not enough funds.';
}

class Account extends EventSourcedEntity {
  balance = 0;

  static blank(id: string): Account {
    return new Account(id);
  }

  static open(id: string): Account {
    const account = new Account(id);
    account.raise(new OpenedEvent({ accountId: id }));
    return account;
  }

  deposit(cents: number): void {
    this.raise(new DepositedEvent({ cents }));
  }

  withdraw(cents: number) {
    if (cents > this.balance)
      return err(new InsufficientFunds(`have ${this.balance}, want ${cents}`));
    this.raise(new WithdrewEvent({ cents }));
    return ok(undefined);
  }

  protected applyEvent(event: DomainEventLike): void {
    switch (event.eventType) {
      case 'accounts.deposited':
        this.balance += event.data['cents'] as number;
        break;
      case 'accounts.withdrew':
        this.balance -= event.data['cents'] as number;
        break;
    }
  }
}

const META: EventMeta = { actor: { type: 'user', userId: 'u1' }, hop: 0 };
const ACC = '00000000-0000-4000-8000-0000000000aa';

function repoSetup() {
  const store = memoryEventStore();
  const txStorage = createTxStorage<string>();
  const delivered: string[] = [];
  const eventBus = new InMemoryEventBus({
    logWriter: {
      async write() {
        throw new Error('publishPersisted must never re-write');
      },
    },
    rootClient: 'ROOT',
    txBuffer: txStorage,
    onError: () => {},
  });
  eventBus.subscribeAll({ handle: (e) => void delivered.push(e.eventType) });
  const repo = new EventSourcedRepository<Account>({
    store,
    eventBus,
    txBuffer: txStorage,
    rootClient: 'ROOT',
    hydrate: (id) => Account.blank(id),
  });
  return { store, txStorage, eventBus, repo, delivered };
}

describe('EventSourcedEntity — the fold discipline', () => {
  it('raise applies immediately; loadFromHistory replays to identical state', () => {
    const account = Account.open(ACC);
    account.deposit(500);
    expect(account.withdraw(200).isOk()).toBe(true);
    expect(account.balance).toBe(300); // live state comes from applyEvent, not assignments
    expect(account.persistedVersion).toBe(0); // nothing persisted yet

    const events = account.publishEvents();
    expect(events.map((e) => e.eventType)).toEqual([
      'accounts.opened',
      'accounts.deposited',
      'accounts.withdrew',
    ]);
    expect(account.publishEvents()).toEqual([]); // drained — double-publish impossible

    const replayed = Account.blank(ACC);
    replayed.loadFromHistory(
      events.map((event, i) => ({
        streamId: ACC,
        streamVersion: i + 1,
        eventType: event.eventType,
        data: event.data,
        occurredAt: event.occurredAt,
        eventLogId: `evt-${i}`,
      })),
    );
    expect(replayed.balance).toBe(300); // same fold, same state
    expect(replayed.persistedVersion).toBe(3);
  });

  it('the entity refuses invalid transitions without raising', () => {
    const account = Account.open(ACC);
    account.deposit(100);
    const result = account.withdraw(500);
    expect(result._unsafeUnwrapErr()).toBeInstanceOf(InsufficientFunds);
    expect(account.publishEvents().map((e) => e.eventType)).toEqual([
      'accounts.opened',
      'accounts.deposited', // no withdrew event — nothing happened
    ]);
  });
});

describe('EventSourcedRepository — load/save', () => {
  it('save appends + delivers via publishPersisted; load replays', async () => {
    const t = repoSetup();
    const account = Account.open(ACC);
    account.deposit(500);

    const saved = await t.repo.save(account, META);
    expect(saved.isOk()).toBe(true);
    expect(account.persistedVersion).toBe(2);
    expect(t.delivered).toEqual(['accounts.opened', 'accounts.deposited']); // no tx → immediate
    expect(t.store.rows.map((r) => r.streamVersion)).toEqual([1, 2]);

    const loaded = await t.repo.load(ACC);
    expect(loaded).toBeDefined();
    expect(loaded!.balance).toBe(500);
    expect(loaded!.persistedVersion).toBe(2);
    expect(await t.repo.load('missing-stream')).toBeUndefined();
  });

  it('inside a transaction: append uses the tx client, delivery waits in the buffer', async () => {
    const t = repoSetup();
    const account = Account.open(ACC);
    const txStore = { tx: 'TX', pending: [] as PendingEvent[], meta: META };
    await t.txStorage.run(txStore, async () => {
      const saved = await t.repo.save(account); // meta inherited from the tx store
      expect(saved.isOk()).toBe(true);
    });
    expect(t.delivered).toEqual([]); // buffered, not delivered
    expect(txStore.pending).toHaveLength(1);
    expect(txStore.pending[0]!.eventLogId).toBeDefined(); // store assigned the id
  });

  it('a concurrent writer loses with StaleStreamError and nothing advances', async () => {
    const t = repoSetup();
    const first = Account.open(ACC);
    first.deposit(100);
    await t.repo.save(first, META);

    // two sessions load v2, both mutate, both save — second one must lose
    const sessionA = (await t.repo.load(ACC))!;
    const sessionB = (await t.repo.load(ACC))!;
    sessionA.deposit(10);
    sessionB.deposit(20);
    expect((await t.repo.save(sessionA, META)).isOk()).toBe(true);

    const conflict = await t.repo.save(sessionB, META);
    const error = conflict._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(StaleStreamError);
    expect(error.kind).toBe('conflict');
    expect(sessionB.persistedVersion).toBe(2); // NOT advanced — reload-and-retry stays coherent

    const reloaded = (await t.repo.load(ACC))!;
    expect(reloaded.balance).toBe(110); // only the winner's deposit
  });

  it('saving with no raised events is a no-op; outside a tx meta is required', async () => {
    const t = repoSetup();
    const account = Account.blank(ACC);
    expect((await t.repo.save(account)).isOk()).toBe(true); // no events → no meta needed
    const opened = Account.open(ACC);
    await expect(t.repo.save(opened)).rejects.toThrow(/requires explicit meta/);
  });
});

describe('event sourcing through the full kernel (command → append → reaction)', () => {
  const { command } = createMessageKit(z.object({ orgId: z.uuid() }));
  const ORG = '00000000-0000-4000-8000-000000000001';

  class DepositCommand extends command({
    name: 'accounts.deposit',
    module: 'accounts',
    description: 'x',
    input: z.object({ accountId: z.uuid(), cents: z.int().min(1) }),
    output: z.object({ balance: z.int() }),
  }) {}

  class WithdrawCommand extends command({
    name: 'accounts.withdraw',
    module: 'accounts',
    description: 'x',
    input: z.object({ accountId: z.uuid(), cents: z.int().min(1) }),
    output: z.object({ balance: z.int() }),
  }) {}

  function kernelSetup() {
    const store = memoryEventStore();
    const txStorage = createTxStorage<string>();
    const catalog = new Catalog();
    const commandBus = new CommandBus(catalog);
    const queryBus = new QueryBus(catalog); // unused; satisfies ModuleBuses shape
    const runner: TransactionRunner<string> = {
      async run(fn) {
        return fn('TX');
      },
    };
    const delivered: { type: string; meta: EventMeta }[] = [];
    const eventBus = new InMemoryEventBus({
      logWriter: {
        async write() {
          throw new Error('sourced events must not hit the log writer');
        },
      },
      rootClient: 'ROOT',
      txBuffer: txStorage,
      onError: () => {},
    });
    eventBus.subscribeAll({
      handle: (e, meta) => void delivered.push({ type: e.eventType, meta }),
    });
    commandBus.use(new TransactionMiddleware(runner, txStorage, eventBus));

    const accounts = new EventSourcedRepository<Account>({
      store,
      eventBus,
      txBuffer: txStorage,
      rootClient: 'ROOT',
      hydrate: (id) => Account.blank(id),
    });

    const accountsModule = defineModule<{ accounts: EventSourcedRepository<Account> }>(
      'accounts',
      (m) => {
        m.command(DepositCommand, (d) => ({
          async handle(msg) {
            const account =
              (await d.accounts.load(msg.payload.accountId)) ?? Account.open(msg.payload.accountId);
            account.deposit(msg.payload.cents);
            const saved = await d.accounts.save(account);
            if (saved.isErr()) return err(saved.error);
            return ok({ balance: account.balance });
          },
        }));
        m.command(WithdrawCommand, (d) => ({
          async handle(msg) {
            const account = await d.accounts.load(msg.payload.accountId);
            if (!account) return err(new InsufficientFunds('no such account'));
            const withdrew = account.withdraw(msg.payload.cents);
            if (withdrew.isErr()) return err(withdrew.error);
            const saved = await d.accounts.save(account);
            if (saved.isErr()) return err(saved.error);
            return ok({ balance: account.balance });
          },
        }));
      },
    );
    composeModules({ commandBus, queryBus, eventBus }, { accounts }, [accountsModule]);

    const ctx: CallerContext = {
      requestId: 'r',
      transport: 'test',
      actor: { type: 'user', userId: 'u1' },
      grants: { modules: new Set(['accounts']), permissions: new Set() },
      identity: { orgId: ORG },
      hop: 0,
    };
    return { commandBus, store, delivered, ctx };
  }

  it('commands fold state from the stream; delivery is after commit with meta intact', async () => {
    const t = kernelSetup();
    expect(
      (
        await t.commandBus.send(new DepositCommand({ accountId: ACC, cents: 500 }), t.ctx)
      )._unsafeUnwrap(),
    ).toEqual({ balance: 500 });
    expect(
      (
        await t.commandBus.send(new WithdrawCommand({ accountId: ACC, cents: 200 }), t.ctx)
      )._unsafeUnwrap(),
    ).toEqual({ balance: 300 });

    // stream is the source of truth: opened@1, deposited@2, withdrew@3
    expect(t.store.rows.map((r) => [r.eventType, r.streamVersion])).toEqual([
      ['accounts.opened', 1],
      ['accounts.deposited', 2],
      ['accounts.withdrew', 3],
    ]);
    // delivered after commit, meta carrying the dispatch's actor
    expect(t.delivered.map((d) => d.type)).toEqual([
      'accounts.opened',
      'accounts.deposited',
      'accounts.withdrew',
    ]);
    expect(t.delivered[0]!.meta.actor).toEqual({ type: 'user', userId: 'u1' });
    expect(t.delivered[0]!.meta.eventLogId).toBeDefined();
  });

  it('a domain refusal returns the Err and appends nothing new', async () => {
    const t = kernelSetup();
    await t.commandBus.send(new DepositCommand({ accountId: ACC, cents: 100 }), t.ctx);
    const rowsBefore = t.store.rows.length;
    const result = await t.commandBus.send(
      new WithdrawCommand({ accountId: ACC, cents: 999 }),
      t.ctx,
    );
    expect(result._unsafeUnwrapErr()).toBeInstanceOf(InsufficientFunds);
    expect(t.store.rows.length).toBe(rowsBefore);
  });
});

describe('DurableEventBus.publishPersisted', () => {
  it('enqueues delivery rows for already-persisted entries without re-writing the log', async () => {
    const enqueued: { entries: OutboxEntry[]; client: unknown }[] = [];
    const outbox: OutboxStore = {
      async enqueue(entries, client) {
        enqueued.push({ entries, client });
      },
      async claimDue() {
        return [];
      },
      async markDelivered() {},
      async markFailed() {},
    };
    const delivered: string[] = [];
    const bus = new DurableEventBus({
      logWriter: {
        async write() {
          throw new Error('must not write');
        },
      },
      outbox,
      rootClient: 'ROOT',
      txBuffer: { getStore: () => undefined },
      onError: () => {},
    });
    class Happened extends defineEvent<{ n: number }>('es.happened') {}
    bus.subscribe(
      Happened,
      { handle: (e) => void delivered.push(e.eventType) },
      { name: 'watcher' },
    );

    await bus.publishPersisted([
      { event: new Happened({ n: 1 }), meta: META, eventLogId: 'evt-77' },
    ]);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.client).toBe('ROOT');
    expect(enqueued[0]!.entries[0]).toMatchObject({ eventLogId: 'evt-77', subscriber: 'watcher' });
    expect(delivered).toEqual(['es.happened']); // no tx → fast path runs now
  });
});
