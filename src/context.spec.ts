import './actors.js';
import { describe, expect, it } from 'vitest';
import { callerContext, reactionContext } from './context.js';

const grants = { modules: new Set(['billing']), permissions: new Set(['invoices:write']) };
const identity = { organizationId: 'org-1', byUserId: 'u-1' };

describe('callerContext — the entry-point builder', () => {
  it('pins hop to 0 and mints a requestId', () => {
    const ctx = callerContext({
      transport: 'http',
      actor: { type: 'user', userId: 'u-1' },
      grants,
      identity,
    });
    expect(ctx.hop).toBe(0);
    expect(ctx.causationEventId).toBeUndefined();
    expect(ctx.requestId).toMatch(/[0-9a-f-]{36}/);
    expect(ctx.identity).toBe(identity);
  });

  it('passes through an explicit requestId and idempotencyKey', () => {
    const ctx = callerContext({
      transport: 'http',
      actor: { type: 'user', userId: 'u-1' },
      grants,
      identity,
      requestId: 'req-42',
      idempotencyKey: 'client-key-1',
    });
    expect(ctx.requestId).toBe('req-42');
    expect(ctx.idempotencyKey).toBe('client-key-1');
  });

  it('pairs with reactionContext: entry at hop 0, reaction at hop+1 with causation', () => {
    const entry = callerContext({
      transport: 'http',
      actor: { type: 'user', userId: 'u-1' },
      grants,
      identity,
    });
    const reaction = reactionContext({
      meta: { hop: entry.hop, eventLogId: 'evt-9' },
      actor: { type: 'system', name: 'reactor' },
      grants,
      identity,
    });
    expect(reaction.hop).toBe(1);
    expect(reaction.causationEventId).toBe('evt-9');
  });
});
