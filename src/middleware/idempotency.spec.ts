import '../actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  createMessageKit,
  createTxStorage,
  DomainError,
  IdempotencyMiddleware,
  InMemoryEventBus,
  isDuplicateOperation,
  TransactionMiddleware,
  type CallerContext,
  type IdempotencyStore,
  type TransactionRunner,
} from '../index.js';

const { command } = createMessageKit(z.object({ orgId: z.uuid() }));
const ORG = '00000000-0000-4000-8000-000000000001';

class ChargeCommand extends command({
  name: 'payments.charge',
  module: 'billing',
  description: 'x',
  input: z.object({ amountCents: z.int() }),
  output: z.object({ charged: z.boolean() }),
}) {}

class Broke extends DomainError {
  readonly code = 'payments.broke';
  readonly kind = 'conflict' as const;
  readonly userMessage = 'No.';
}

// a fake store where claims are transactional: staged into the fake tx and
// only durable on commit — exactly the semantics the pg adapter gets for free
class FakeTx {
  staged: (() => void)[] = [];
  commit() {
    for (const apply of this.staged) apply();
  }
}

function setup() {
  const keys = new Set<string>();
  const claims: string[] = [];
  const store: IdempotencyStore = {
    async claim(key, client) {
      claims.push(key);
      if (keys.has(key)) return 'duplicate';
      (client as FakeTx).staged.push(() => keys.add(key));
      return 'claimed';
    },
  };
  const runner: TransactionRunner<FakeTx> = {
    async run(fn) {
      const tx = new FakeTx();
      const result = await fn(tx);
      tx.commit();
      return result;
    },
  };
  const txStorage = createTxStorage<FakeTx>();
  const eventBus = new InMemoryEventBus({
    logWriter: { write: async () => {} },
    rootClient: null,
    txBuffer: txStorage,
    onError: () => {},
  });
  const catalog = new Catalog();
  const bus = new CommandBus(catalog);
  bus.use(
    new TransactionMiddleware(runner, txStorage, eventBus),
    new IdempotencyMiddleware(store, txStorage), // innermost — inside the tx
  );
  let handlerRuns = 0;
  let failNext = false;
  bus.register(ChargeCommand, () => ({
    async handle() {
      handlerRuns += 1;
      if (failNext) return err(new Broke('nope'));
      return ok({ charged: true });
    },
  }));
  const ctx = (over: Partial<CallerContext> = {}): CallerContext => ({
    requestId: 'r1',
    transport: 'http',
    actor: { type: 'user', userId: 'u1' },
    grants: { modules: new Set(), permissions: new Set() },
    identity: { orgId: ORG },
    hop: 0,
    ...over,
  });
  return {
    bus,
    ctx,
    claims,
    keys,
    runs: () => handlerRuns,
    setFail: (v: boolean) => (failNext = v),
  };
}

describe('IdempotencyMiddleware', () => {
  it('no key, no causation → passthrough, nothing claimed', async () => {
    const t = setup();
    const result = await t.bus.send(new ChargeCommand({ amountCents: 100 }), t.ctx());
    expect(result.isOk()).toBe(true);
    expect(t.claims).toHaveLength(0);
  });

  it('explicit key: first claim runs the handler; the second is a typed duplicate', async () => {
    const t = setup();
    const first = await t.bus.send(
      new ChargeCommand({ amountCents: 100 }),
      t.ctx({ idempotencyKey: 'k1' }),
    );
    expect(first.isOk()).toBe(true);
    const second = await t.bus.send(
      new ChargeCommand({ amountCents: 100 }),
      t.ctx({ idempotencyKey: 'k1' }),
    );
    expect(second.isErr()).toBe(true);
    expect(isDuplicateOperation(second._unsafeUnwrapErr())).toBe(true);
    expect(second._unsafeUnwrapErr().code).toBe('kernel.duplicate_operation');
    expect(t.runs()).toBe(1); // the handler never ran the second time
  });

  it('reactions derive their key from causation — redelivery dedupes with zero consumer code', async () => {
    const t = setup();
    const reactive = () => t.ctx({ causationEventId: 'evt-42', hop: 1 });
    await t.bus.send(new ChargeCommand({ amountCents: 100 }), reactive());
    const redelivered = await t.bus.send(new ChargeCommand({ amountCents: 100 }), reactive());
    expect(redelivered._unsafeUnwrapErr().code).toBe('kernel.duplicate_operation');
    expect(t.claims[0]).toBe('evt-42:payments.charge'); // causation + message name
    expect(t.runs()).toBe(1);
  });

  it('a failed attempt rolls the claim back — the retry is NOT a duplicate', async () => {
    const t = setup();
    t.setFail(true);
    const failed = await t.bus.send(
      new ChargeCommand({ amountCents: 100 }),
      t.ctx({ idempotencyKey: 'k2' }),
    );
    expect(failed._unsafeUnwrapErr().code).toBe('payments.broke');
    expect(t.keys.has('k2')).toBe(false); // rollback erased the claim

    t.setFail(false);
    const retry = await t.bus.send(
      new ChargeCommand({ amountCents: 100 }),
      t.ctx({ idempotencyKey: 'k2' }),
    );
    expect(retry.isOk()).toBe(true);
    expect(t.runs()).toBe(2);
  });

  it('explicit key wins over the derived causation key', async () => {
    const t = setup();
    await t.bus.send(
      new ChargeCommand({ amountCents: 100 }),
      t.ctx({ idempotencyKey: 'explicit', causationEventId: 'evt-1' }),
    );
    expect(t.claims[0]).toBe('explicit');
  });
});
