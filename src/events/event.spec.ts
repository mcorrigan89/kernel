import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineEvent } from './event.js';

describe('defineEvent', () => {
  it('typed form: static + instance eventType, stamped occurredAt, data passthrough', () => {
    class Sent extends defineEvent<{ invoiceId: string }>('invoices.sent') {}
    const event = new Sent({ invoiceId: 'inv-1' });
    expect(Sent.eventType).toBe('invoices.sent'); // subscribe() keys on the static
    expect(event.eventType).toBe('invoices.sent'); // log rows read the instance
    expect(event.data).toEqual({ invoiceId: 'inv-1' });
    expect(event.occurredAt).toBeInstanceOf(Date);
  });

  it('schema form: validates at construction — an invalid event is a bug, so it throws', () => {
    const payload = z.object({ invoiceId: z.string().min(1), amountCents: z.int() });
    class Sent extends defineEvent('invoices.sent', payload) {}
    expect(new Sent({ invoiceId: 'inv-1', amountCents: 500 }).data.amountCents).toBe(500);
    expect(() => new Sent({ invoiceId: '', amountCents: 1.5 } as never)).toThrow();
  });
});
