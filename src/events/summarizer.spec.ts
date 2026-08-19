import { describe, expect, it } from 'vitest';
import { EventSummarizerRegistry } from './summarizer.js';

describe('EventSummarizerRegistry', () => {
  it('describes registered types; falls back to the event type otherwise', () => {
    const registry = new EventSummarizerRegistry();
    registry.register({
      'invoices.sent': (payload) => `Invoice ${payload['invoiceId']} sent`,
    });
    expect(registry.describe('invoices.sent', { invoiceId: 'INV-1' })).toBe('Invoice INV-1 sent');
    expect(registry.describe('invoices.unknown', {})).toBe('invoices.unknown');
  });

  it('NEVER throws: a stale summarizer degrades one row to its event name', () => {
    const registry = new EventSummarizerRegistry();
    registry.register({
      'a.broken': (payload) => (payload['gone'] as { deep: string }).deep, // old shape — throws
      'a.blank': () => '   ', // whitespace-only → fallback too
    });
    expect(registry.describe('a.broken', {})).toBe('a.broken');
    expect(registry.describe('a.blank', {})).toBe('a.blank');
  });

  it('last registration wins; known lists the vocabulary sorted', () => {
    const registry = new EventSummarizerRegistry();
    registry.register({ 'b.two': () => 'first', 'a.one': () => 'x' });
    registry.register({ 'b.two': () => 'second' });
    expect(registry.describe('b.two', {})).toBe('second');
    expect(registry.known).toEqual(['a.one', 'b.two']);
  });
});
