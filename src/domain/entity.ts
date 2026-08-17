// The two base classes an aggregate needs — and deliberately nothing more.
// Entity modeling (state machines, invariants, guard ordering) stays
// hand-written app code: the moment invariants become configuration, you
// can't read the rule and the compiler can't check it.

import type { DomainEventLike } from '../events/event.js';

// Aggregate roots RECORD what happened (addEvent); handlers persist and then
// drain the list (publishEvents) into the event bus. The split keeps
// entities bus-blind — a domain method appends to a private array, nothing
// more, so entity unit tests assert on collected events with zero
// infrastructure. addEvent is PROTECTED (only the entity's own methods may
// claim something happened); publishEvents drains, so double-publishing is
// structurally impossible.
export abstract class BaseEntity {
  public readonly id: string;
  private events: DomainEventLike[] = [];

  protected constructor(id?: string) {
    this.id = id ?? crypto.randomUUID();
  }

  protected addEvent(event: DomainEventLike): void {
    this.events.push(event);
  }

  public publishEvents(): DomainEventLike[] {
    const drained = this.events;
    this.events = [];
    return drained;
  }
}

// Child entities of an aggregate (reachable only through their root) carry
// dirty flags a repository's save() walks: INSERT the new, UPDATE the
// changed, skip the rest — a hand-rolled unit of work with zero magic.
// Mutating methods call touch(); static factories wrap new instances in
// born(). See syncChildren() for the save-side sweep.
export abstract class TrackedChild {
  /** persistence hints consumed by your repository's save() */
  isNew = false;
  isChanged = false;

  protected touch(): void {
    this.isChanged = true;
  }

  protected static born<T extends TrackedChild>(child: T): T {
    child.isNew = true;
    return child;
  }
}

/** The repository-side sweep over a TrackedChild collection: create the new,
 *  update the changed, clear the flags. Your ops keep the column mapping —
 *  visible, greppable app code; this owns only the loop. */
export async function syncChildren<T extends TrackedChild>(
  children: readonly T[],
  ops: { create(child: T): Promise<unknown>; update(child: T): Promise<unknown> },
): Promise<void> {
  for (const child of children) {
    if (child.isNew) {
      await ops.create(child);
      child.isNew = false;
    } else if (child.isChanged) {
      await ops.update(child);
      child.isChanged = false;
    }
  }
}
