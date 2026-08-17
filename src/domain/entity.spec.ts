import { describe, expect, it } from 'vitest';
import { BaseEntity, TrackedChild, syncChildren } from './entity.js';
import { defineEvent } from '../events/event.js';

class ThingHappened extends defineEvent<{ thingId: string }>('things.happened') {}

class Thing extends BaseEntity {
  constructor() {
    super();
  }
  act() {
    this.addEvent(new ThingHappened({ thingId: this.id }));
  }
}

class Line extends TrackedChild {
  constructor(public quantity: number) {
    super();
  }
  static create(quantity: number) {
    return TrackedChild.born(new Line(quantity));
  }
  changeQuantity(quantity: number) {
    this.quantity = quantity;
    this.touch();
  }
}

describe('BaseEntity', () => {
  it('collects events; publishEvents drains exactly once', () => {
    const thing = new Thing();
    thing.act();
    thing.act();
    const first = thing.publishEvents();
    expect(first).toHaveLength(2);
    expect(first[0]!.eventType).toBe('things.happened');
    expect(thing.publishEvents()).toHaveLength(0); // drained — double publish impossible
  });
});

describe('TrackedChild + syncChildren', () => {
  it('creates the new, updates the changed, skips the rest — and clears flags', async () => {
    const untouched = new Line(1);
    const changed = new Line(2);
    changed.changeQuantity(5);
    const fresh = Line.create(3);

    const created: Line[] = [];
    const updated: Line[] = [];
    await syncChildren([untouched, changed, fresh], {
      create: async (line) => created.push(line),
      update: async (line) => updated.push(line),
    });

    expect(created).toEqual([fresh]);
    expect(updated).toEqual([changed]);
    expect(fresh.isNew).toBe(false);
    expect(changed.isChanged).toBe(false);

    // second sweep: nothing left to do
    created.length = 0;
    updated.length = 0;
    await syncChildren([untouched, changed, fresh], {
      create: async (line) => created.push(line),
      update: async (line) => updated.push(line),
    });
    expect(created).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });
});
