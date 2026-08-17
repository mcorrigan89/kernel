// Type-level proof of the actor vocabulary model: the core registry is
// EMPTY; this test build composes the classic preset (imported by other
// specs) with an app-declared member, exactly as a consuming app would.
// Note augmentations are global per TS program — an app that wants ONLY
// {user, system} simply declares those two and never imports the preset.
import { describe, expect, expectTypeOf, it } from 'vitest';
import './actors.js';
import { reactionContext, type Actor } from './index.js';

declare module './index.js' {
  interface ActorRegistry {
    webhook: { endpointId: string };
  }
}

describe('ActorRegistry composition', () => {
  it('preset members and app-declared members narrow side by side', () => {
    const hook: Actor = { type: 'webhook', endpointId: 'ep-1' };
    if (hook.type === 'webhook') expectTypeOf(hook.endpointId).toEqualTypeOf<string>();
    const user: Actor = { type: 'user', userId: 'u1' };
    if (user.type === 'user') expectTypeOf(user.userId).toEqualTypeOf<string>();
    expect(hook.type).toBe('webhook');
  });

  it('kernel machinery accepts any declared actor — it never branches on type', () => {
    const ctx = reactionContext({
      meta: { hop: 0, eventLogId: 'evt-1' },
      actor: { type: 'webhook', endpointId: 'ep-1' },
      grants: { modules: new Set(), permissions: new Set() },
      identity: {},
    });
    expect(ctx.actor).toEqual({ type: 'webhook', endpointId: 'ep-1' });
    expect(ctx.hop).toBe(1);
    expect(ctx.causationEventId).toBe('evt-1');
  });
});
