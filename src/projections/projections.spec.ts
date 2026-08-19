import '../actors.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineEvent } from '../index.js';
import type { TransactionRunner } from '../middleware/transaction.js';
import {
  defineProjection,
  memoryEventLogSource,
  memoryProjectionCheckpoints,
  type LoggedEvent,
  type ProjectionCheckpointStore,
} from './projection.js';
import { ProjectionRunner } from './runner.js';

class InvoiceSentEvent extends defineEvent(
  'invoices.sent',
  z.object({ invoiceId: z.string(), totalCents: z.int() }),
) {}
class InvoicePaidEvent extends defineEvent('invoices.paid', z.object({ invoiceId: z.string() })) {}

function logged(position: number, eventType: string, data: Record<string, unknown>): LoggedEvent {
  return { position, eventLogId: `e${position}`, eventType, data, occurredAt: new Date() };
}

/** staged-write tx: the runner's exactly-once guarantee needs a real
 *  commit/rollback boundary, so the spec builds one (like the scaffold's) */
class Tx {
  private staged: (() => void)[] = [];
  stage(apply: () => void) {
    this.staged.push(apply);
  }
  commit() {
    for (const apply of this.staged) apply();
  }
}

function setup() {
  const source = memoryEventLogSource();
  const totals = new Map<string, number>(); // the projection's "table"
  const paid = new Set<string>();

  // checkpoint store that joins the staged tx — commits with the fold
  const positions = new Map<string, number>();
  const checkpoints: ProjectionCheckpointStore = {
    async get(name) {
      return positions.get(name) ?? 0;
    },
    async set(name, position, client) {
      (client as Tx).stage(() => positions.set(name, position));
    },
  };

  const runner: TransactionRunner<Tx> = {
    async run(fn) {
      const tx = new Tx();
      const result = await fn(tx); // a throw = rollback (staged writes dropped)
      tx.commit();
      return result;
    },
  };

  const summary = defineProjection(
    'invoice-summary',
    (on) => {
      on(InvoiceSentEvent, ({ invoiceId, totalCents }, _event, client) => {
        (client as Tx).stage(() => totals.set(invoiceId, totalCents));
      });
      on(InvoicePaidEvent, ({ invoiceId }, _event, client) => {
        (client as Tx).stage(() => paid.add(invoiceId));
      });
    },
    {
      truncate: (client) =>
        (client as Tx).stage(() => {
          totals.clear();
          paid.clear();
        }),
    },
  );

  return { source, totals, paid, positions, checkpoints, runner, summary };
}

describe('defineProjection', () => {
  it('duplicate handlers throw; payload types flow from the event class', () => {
    expect(() =>
      defineProjection('x', (on) => {
        on(InvoicePaidEvent, () => {});
        on(InvoicePaidEvent, () => {});
      }),
    ).toThrow(/duplicate handler for 'invoices.paid'/);
    defineProjection('y', (on) =>
      on(InvoiceSentEvent, (data) => {
        // @ts-expect-error — totalCents is a number, not a string
        const s: string = data.totalCents;
        void s;
      }),
    );
  });
});

describe('ProjectionRunner — folding and checkpoints', () => {
  it('folds its events, ignores everyone else’s, advances the checkpoint past both', async () => {
    const t = setup();
    t.source.events.push(
      logged(1, 'invoices.sent', { invoiceId: 'i1', totalCents: 500 }),
      logged(2, 'widgets.created', { title: 'not ours' }), // ignored, but counted past
      logged(3, 'invoices.paid', { invoiceId: 'i1' }),
    );
    const runner = new ProjectionRunner({
      source: t.source,
      checkpoints: t.checkpoints,
      runner: t.runner as TransactionRunner<never>,
      projections: [t.summary],
    });

    expect(await runner.tick()).toBe(3);
    expect(t.totals.get('i1')).toBe(500);
    expect(t.paid.has('i1')).toBe(true);
    expect(t.positions.get('invoice-summary')).toBe(3);
    expect(await runner.tick()).toBe(0); // caught up
  });

  it('EXACTLY-ONCE under a crash: the failed batch rolls back whole, the retry applies whole', async () => {
    const t = setup();
    t.source.events.push(logged(1, 'invoices.sent', { invoiceId: 'i1', totalCents: 500 }));

    let failures = 0;
    const errors: string[] = [];
    const flaky = defineProjection('flaky', (on) => {
      on(InvoiceSentEvent, ({ invoiceId, totalCents }, _event, client) => {
        (client as Tx).stage(() =>
          t.totals.set(invoiceId, (t.totals.get(invoiceId) ?? 0) + totalCents),
        );
        if (failures++ === 0) throw new Error('transient handler crash'); // AFTER staging a write
      });
    });
    const runner = new ProjectionRunner({
      source: t.source,
      checkpoints: t.checkpoints,
      runner: t.runner as TransactionRunner<never>,
      projections: [flaky],
      onError: (e, name) => errors.push(`${name}:${(e as Error).message}`),
    });

    expect(await runner.tick()).toBe(0); // crashed: nothing folded, nothing advanced
    expect(t.totals.has('i1')).toBe(false); // the staged write rolled back with the tx
    expect(t.positions.get('flaky')).toBeUndefined();
    expect(errors).toEqual(['flaky:transient handler crash']);

    expect(await runner.tick()).toBe(1); // retry folds the same event — exactly once
    expect(t.totals.get('i1')).toBe(500); // 500, not 1000: no double-apply
    expect(t.positions.get('flaky')).toBe(1);
  });

  it('a poison projection never blocks its siblings — each ticks in its own tx', async () => {
    const t = setup();
    t.source.events.push(logged(1, 'invoices.paid', { invoiceId: 'i1' }));
    const poison = defineProjection('poison', (on) => {
      on(InvoicePaidEvent, () => {
        throw new Error('always broken');
      });
    });
    const runner = new ProjectionRunner({
      source: t.source,
      checkpoints: t.checkpoints,
      runner: t.runner as TransactionRunner<never>,
      projections: [poison, t.summary],
      onError: () => {},
    });

    await runner.tick();
    expect(t.paid.has('i1')).toBe(true); // summary progressed
    expect(t.positions.get('invoice-summary')).toBe(1);
    expect(t.positions.get('poison')).toBeUndefined(); // parked at its checkpoint
  });

  it('batches respect batchSize; catchUp() drains to the end', async () => {
    const t = setup();
    for (let i = 1; i <= 7; i++)
      t.source.events.push(logged(i, 'invoices.paid', { invoiceId: `i${i}` }));
    const runner = new ProjectionRunner(
      {
        source: t.source,
        checkpoints: t.checkpoints,
        runner: t.runner as TransactionRunner<never>,
        projections: [t.summary],
      },
      { batchSize: 3 },
    );

    expect(await runner.tick()).toBe(3); // one batch
    expect(t.positions.get('invoice-summary')).toBe(3);
    expect(await runner.catchUp()).toBe(4); // the rest
    expect(t.paid.size).toBe(7);
  });

  it('rebuild(): truncate + checkpoint reset atomically, then refold via catchUp', async () => {
    const t = setup();
    t.source.events.push(
      logged(1, 'invoices.sent', { invoiceId: 'i1', totalCents: 500 }),
      logged(2, 'invoices.paid', { invoiceId: 'i1' }),
    );
    const runner = new ProjectionRunner({
      source: t.source,
      checkpoints: t.checkpoints,
      runner: t.runner as TransactionRunner<never>,
      projections: [t.summary],
    });
    await runner.catchUp();
    t.totals.set('corrupted', 999); // simulate drift the rebuild must wipe

    await runner.rebuild('invoice-summary');
    expect(t.totals.size).toBe(0); // truncated
    expect(t.positions.get('invoice-summary')).toBe(0);

    expect(await runner.catchUp()).toBe(2); // full refold
    expect(t.totals.get('i1')).toBe(500);
    expect(t.totals.has('corrupted')).toBe(false);
  });

  it('rebuild refuses without truncate; unknown names and duplicate names throw', async () => {
    const t = setup();
    const bare = defineProjection('bare', (on) => void on(InvoicePaidEvent, () => {}));
    const runner = new ProjectionRunner({
      source: t.source,
      checkpoints: t.checkpoints,
      runner: t.runner as TransactionRunner<never>,
      projections: [bare],
    });
    await expect(runner.rebuild('bare')).rejects.toThrow(/has no truncate/);
    await expect(runner.rebuild('nope')).rejects.toThrow(/unknown projection/);
    expect(
      () =>
        new ProjectionRunner({
          source: t.source,
          checkpoints: t.checkpoints,
          runner: t.runner as TransactionRunner<never>,
          projections: [bare, bare],
        }),
    ).toThrow(/duplicate projection name/);
  });

  it('schema-form payloads are verified before the handler; corrupted rows park the projection', async () => {
    const t = setup();
    t.source.events.push(logged(1, 'invoices.sent', { invoiceId: 'i1', totalCents: 'garbage' }));
    const errors: string[] = [];
    const runner = new ProjectionRunner({
      source: t.source,
      checkpoints: t.checkpoints,
      runner: t.runner as TransactionRunner<never>,
      projections: [t.summary],
      onError: (_e, name) => errors.push(name),
    });

    expect(await runner.tick()).toBe(0);
    expect(errors).toEqual(['invoice-summary']); // loud, parked, no garbage folded
    expect(t.totals.size).toBe(0);
  });

  it('memory helpers behave: source orders by position, checkpoints default to 0', async () => {
    const source = memoryEventLogSource();
    source.events.push(logged(2, 'a', {}), logged(1, 'a', {}));
    expect((await source.readAfter(0, 10, null)).map((e) => e.position)).toEqual([1, 2]);
    expect((await source.readAfter(1, 10, null)).map((e) => e.position)).toEqual([2]);
    const checkpoints = memoryProjectionCheckpoints();
    expect(await checkpoints.get('new', null)).toBe(0);
  });
});
