import '../actors.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createTxStorage,
  InMemoryEventBus,
  type DomainEventLike,
  type EventMeta,
} from '../index.js';
import { EventSourcedEntity } from './entity.js';
import { EventSourcedRepository, type EventSourcedRepositoryDeps } from './repository.js';
import { memorySnapshotStore } from './snapshot.js';
import { memoryEventStore } from './store.js';

class BumpedEvent implements DomainEventLike {
  readonly eventType = 'counters.bumped';
  readonly occurredAt = new Date();
  readonly data: Record<string, unknown> = {};
}

class Counter extends EventSourcedEntity {
  n = 0;
  static blank(id: string) {
    return new Counter(id);
  }
  bump() {
    this.raise(new BumpedEvent());
  }
  protected applyEvent(): void {
    this.n += 1;
  }
  override toSnapshot() {
    return { n: this.n };
  }
  override fromSnapshot(state: Record<string, unknown>) {
    this.n = state['n'] as number;
  }
}

class NoSnapshotCounter extends EventSourcedEntity {
  static blank(id: string) {
    return new NoSnapshotCounter(id);
  }
  bump() {
    this.raise(new BumpedEvent());
  }
  protected applyEvent(): void {}
}

const META: EventMeta = { actor: { type: 'system', name: 't' }, hop: 0 };

function setup(overrides?: Partial<NonNullable<EventSourcedRepositoryDeps<Counter>['snapshots']>>) {
  const store = memoryEventStore();
  const snapshots = memorySnapshotStore();
  const txStorage = createTxStorage<string>();
  const errors: string[] = [];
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
  const repo = new EventSourcedRepository<Counter>({
    store,
    eventBus,
    txBuffer: txStorage,
    rootClient: 'ROOT',
    hydrate: (id) => Counter.blank(id),
    snapshots: { store: snapshots, every: 3, onError: (e) => errors.push(String(e)), ...overrides },
  });
  return { store, snapshots, repo, errors };
}

async function persistBumps(
  t: { repo: EventSourcedRepository<Counter> },
  id: string,
  count: number,
) {
  const loaded = (await t.repo.load(id)) ?? Counter.blank(id);
  for (let i = 0; i < count; i++) loaded.bump();
  (await t.repo.save(loaded, META))._unsafeUnwrap();
}

describe('snapshots — cache of the fold', () => {
  it('a long replay writes a snapshot; the next load restores + replays only the tail', async () => {
    const t = setup();
    await persistBumps(t, 'c1', 4);

    expect(t.snapshots.snapshots.size).toBe(0); // save never snapshots
    const loaded = (await t.repo.load('c1'))!; // 4-event replay ≥ every:3 → write
    expect(loaded.n).toBe(4);
    expect(t.snapshots.snapshots.get('c1')).toMatchObject({
      version: 4,
      schemaVersion: 1,
      state: { n: 4 },
    });

    await persistBumps(t, 'c1', 1); // v5
    const readSpy = vi.spyOn(t.store, 'readStream');
    const again = (await t.repo.load('c1'))!;
    expect(again.n).toBe(5);
    expect(again.persistedVersion).toBe(5);
    expect(readSpy).toHaveBeenCalledWith('c1', 'ROOT', 4); // tail-only replay, from the snapshot
    expect(t.snapshots.snapshots.get('c1')!.version).toBe(4); // 1-event tail < every → no refresh
  });

  it('schemaVersion mismatch = invalidation: full replay, then a fresh snapshot overwrites', async () => {
    const t = setup();
    await persistBumps(t, 'c1', 4);
    await t.repo.load('c1'); // snapshot @ v4, schema 1

    const upgraded = setup({ schemaVersion: 2 });
    upgraded.snapshots.snapshots.set('c1', t.snapshots.snapshots.get('c1')!);
    upgraded.store.rows.push(...t.store.rows);

    const readSpy = vi.spyOn(upgraded.store, 'readStream');
    const loaded = (await upgraded.repo.load('c1'))!;
    expect(loaded.n).toBe(4); // correct despite the stale snapshot
    expect(readSpy).toHaveBeenCalledWith('c1', 'ROOT', 0); // ignored → replay from zero
    expect(upgraded.snapshots.snapshots.get('c1')).toMatchObject({ schemaVersion: 2, version: 4 });
  });

  it('snapshot-store failures are cache misses, never command failures', async () => {
    const t = setup();
    await persistBumps(t, 'c1', 4);
    t.snapshots.load = async () => {
      throw new Error('snapshot db down');
    };
    t.snapshots.save = async () => {
      throw new Error('snapshot db down');
    };

    const loaded = (await t.repo.load('c1'))!; // full replay, write fails silently
    expect(loaded.n).toBe(4);
    expect(t.errors).toEqual(['Error: snapshot db down', 'Error: snapshot db down']); // load + write reported
  });

  it('optimistic concurrency anchors on the snapshot version unchanged', async () => {
    const t = setup();
    await persistBumps(t, 'c1', 4);
    await t.repo.load('c1'); // snapshot @ v4

    const viaSnapshot = (await t.repo.load('c1'))!;
    viaSnapshot.bump();
    (await t.repo.save(viaSnapshot, META))._unsafeUnwrap(); // append @ expected v4 → v5 works
    expect(t.store.rows.map((r) => r.streamVersion)).toEqual([1, 2, 3, 4, 5]);
  });

  it('snapshots configured on an entity without the pair throws loudly', async () => {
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
    const repo = new EventSourcedRepository<NoSnapshotCounter>({
      store,
      eventBus,
      txBuffer: txStorage,
      rootClient: 'ROOT',
      hydrate: (id) => NoSnapshotCounter.blank(id),
      snapshots: { store: memorySnapshotStore(), every: 1 },
    });
    const counter = NoSnapshotCounter.blank('c1');
    counter.bump();
    (await repo.save(counter, META))._unsafeUnwrap();
    await expect(repo.load('c1')).rejects.toThrow(/has no toSnapshot/);
  });

  it('memorySnapshotStore keeps versions monotonic — except schema bumps, which win', async () => {
    const snapshots = memorySnapshotStore();
    await snapshots.save('s', { version: 5, schemaVersion: 1, state: { n: 5 } }, null);
    await snapshots.save('s', { version: 3, schemaVersion: 1, state: { n: 3 } }, null); // stale racer
    expect((await snapshots.load('s', null))!.version).toBe(5);
    await snapshots.save('s', { version: 5, schemaVersion: 2, state: { n: 5 } }, null); // same version, new schema
    expect((await snapshots.load('s', null))!.schemaVersion).toBe(2);
  });
});
