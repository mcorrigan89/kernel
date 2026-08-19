import '../actors.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createTxStorage, defineEvent, InMemoryEventBus, type EventMeta } from '../index.js';
import { applies } from './applies.js';
import { EventSourcedEntity } from './entity.js';
import { EventSourcedRepository, type EventSourcedRepositoryDeps } from './repository.js';
import { memorySnapshotStore } from './snapshot.js';
import { memoryEventStore, type EventStore, type StoredEvent } from './store.js';

class TickedEvent extends defineEvent('meters.ticked', z.object({ n: z.int() })) {}
// the checkpoint: an ORDINARY domain event whose payload seeds state
class RebasedEvent extends defineEvent('meters.rebased', z.object({ total: z.int() })) {}
class ClosedPeriodEvent extends defineEvent('meters.period_closed', z.object({ total: z.int() })) {}

class Meter extends EventSourcedEntity {
  total = 0;
  static blank(id: string) {
    return new Meter(id);
  }
  tick(n: number) {
    this.raise(new TickedEvent({ n }));
  }
  rebase() {
    this.raise(new RebasedEvent({ total: this.total }));
  }
  protected applyEvent = applies((on) => {
    on(TickedEvent, ({ n }) => {
      this.total += n;
    });
    on(RebasedEvent, ({ total }) => {
      this.total = total;
    }); // RESET, not increment
    on(ClosedPeriodEvent, ({ total }) => {
      this.total = total;
    });
  });
  override toSnapshot() {
    return { total: this.total };
  }
  override fromSnapshot(state: Record<string, unknown>) {
    this.total = state['total'] as number;
  }
}

const META: EventMeta = { actor: { type: 'system', name: 't' }, hop: 0 };

function setup(deps?: Partial<EventSourcedRepositoryDeps<Meter>>) {
  const store = memoryEventStore();
  const txStorage = createTxStorage<string>();
  const eventBus = new InMemoryEventBus({
    logWriter: {
      async write() {
        throw new Error('no');
      },
    },
    rootClient: 'ROOT',
    txBuffer: txStorage,
    onError: () => {},
  });
  const repo = new EventSourcedRepository<Meter>({
    store,
    eventBus,
    txBuffer: txStorage,
    rootClient: 'ROOT',
    hydrate: (id) => Meter.blank(id),
    checkpoint: { eventType: 'meters.rebased' },
    ...deps,
  });
  return { store, repo, eventBus, txStorage };
}

/** seed the store directly: [type, data] pairs become v1..vn */
function seedStream(
  store: { rows: StoredEvent[] },
  id: string,
  events: [string, Record<string, unknown>][],
) {
  events.forEach(([eventType, data], i) => {
    store.rows.push({
      streamId: id,
      streamVersion: i + 1,
      eventType,
      data,
      occurredAt: new Date(),
      eventLogId: `seed-${i + 1}`,
    });
  });
}

describe('checkpoint anchoring', () => {
  it('replays from the newest checkpoint INCLUSIVE — its payload seeds state', async () => {
    const t = setup();
    seedStream(t.store, 'm1', [
      ['meters.ticked', { n: 5 }],
      ['meters.ticked', { n: 3 }],
      ['meters.rebased', { total: 8 }], // v3 — the anchor
      ['meters.ticked', { n: 2 }],
    ]);
    const readSpy = vi.spyOn(t.store, 'readStream');

    const meter = (await t.repo.load('m1'))!;
    expect(meter.total).toBe(10); // 8 seeded + 2 ticked
    expect(meter.persistedVersion).toBe(4); // concurrency anchors on the FULL stream version
    expect(readSpy).toHaveBeenCalledWith('m1', 'ROOT', 2); // v3 replays (exclusive from v2)
  });

  it('multiple checkpoint types anchor on the latest of ANY', async () => {
    const t = setup({ checkpoint: { eventType: ['meters.rebased', 'meters.period_closed'] } });
    seedStream(t.store, 'm1', [
      ['meters.rebased', { total: 1 }],
      ['meters.ticked', { n: 100 }],
      ['meters.period_closed', { total: 101 }], // v3 — later kind wins
      ['meters.ticked', { n: 4 }],
    ]);
    const meter = (await t.repo.load('m1'))!;
    expect(meter.total).toBe(105);
  });

  it('pre-checkpoint events are never folded — their appliers can be deleted', async () => {
    const t = setup();
    seedStream(t.store, 'm1', [
      ['meters.retired_2024', { legacy: true }], // NO applier registered — would throw if folded
      ['meters.rebased', { total: 42 }],
      ['meters.ticked', { n: 1 }],
    ]);
    const meter = (await t.repo.load('m1'))!;
    expect(meter.total).toBe(43); // load succeeds despite the unknown legacy type below the anchor
  });

  it('a stream without a checkpoint event replays from zero, unchanged', async () => {
    const t = setup();
    seedStream(t.store, 'm1', [
      ['meters.ticked', { n: 5 }],
      ['meters.ticked', { n: 3 }],
    ]);
    const meter = (await t.repo.load('m1'))!;
    expect(meter.total).toBe(8);
  });

  it('the checkpoint written through the normal save path anchors the next load', async () => {
    const t = setup();
    const meter = Meter.blank('m1');
    meter.tick(5);
    meter.tick(3);
    meter.rebase(); // ordinary domain method raising the boundary event
    (await t.repo.save(meter, META))._unsafeUnwrap();

    const readSpy = vi.spyOn(t.store, 'readStream');
    const loaded = (await t.repo.load('m1'))!;
    expect(loaded.total).toBe(8);
    expect(readSpy).toHaveBeenCalledWith('m1', 'ROOT', 2); // anchored at the rebase (v3)

    loaded.tick(2); // and appends continue past it
    (await t.repo.save(loaded, META))._unsafeUnwrap();
    expect(t.store.rows.map((r) => r.streamVersion)).toEqual([1, 2, 3, 4]);
  });
});

describe('checkpoint × snapshot precedence — the LATER anchor wins', () => {
  it('snapshot newer than the checkpoint: restore it, replay from its version', async () => {
    const snapshots = memorySnapshotStore();
    const t = setup({ snapshots: { store: snapshots, every: 100 } });
    seedStream(t.store, 'm1', [
      ['meters.rebased', { total: 8 }], // v1
      ['meters.ticked', { n: 1 }], // v2
      ['meters.ticked', { n: 1 }], // v3
    ]);
    await snapshots.save('m1', { version: 2, schemaVersion: 1, state: { total: 9 } }, null);

    const readSpy = vi.spyOn(t.store, 'readStream');
    const meter = (await t.repo.load('m1'))!;
    expect(meter.total).toBe(10);
    expect(readSpy).toHaveBeenCalledWith('m1', 'ROOT', 2); // snapshot v2 beats checkpoint v1
  });

  it('snapshot older than the checkpoint is ignored: fresh fold from the checkpoint', async () => {
    const snapshots = memorySnapshotStore();
    const t = setup({ snapshots: { store: snapshots, every: 100 } });
    seedStream(t.store, 'm1', [
      ['meters.ticked', { n: 100 }], // v1 — the stale snapshot folded this era
      ['meters.rebased', { total: 8 }], // v2 — the boundary
      ['meters.ticked', { n: 1 }], // v3
    ]);
    await snapshots.save('m1', { version: 1, schemaVersion: 1, state: { total: 100 } }, null);

    const readSpy = vi.spyOn(t.store, 'readStream');
    const meter = (await t.repo.load('m1'))!;
    expect(meter.total).toBe(9); // 8 seeded + 1 — the pre-checkpoint snapshot never restored
    expect(readSpy).toHaveBeenCalledWith('m1', 'ROOT', 1); // anchored at the checkpoint (v2)
  });
});

describe('checkpoint configuration errors', () => {
  it('a store without latestVersionOf refuses loudly', async () => {
    const bare: EventStore = {
      append: async () => {
        throw new Error('unused');
      },
      readStream: async () => [],
      // no latestVersionOf
    };
    const t = setup({ store: bare });
    await expect(t.repo.load('m1')).rejects.toThrow(/does not implement latestVersionOf/);
  });
});
