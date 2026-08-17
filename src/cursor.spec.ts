import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from './cursor.js';

describe('keyset cursor', () => {
  it('round-trips a (createdAt, id) pair', () => {
    const at = new Date('2026-08-17T10:30:00.123Z');
    expect(decodeCursor(encodeCursor(at, 'row-42'))).toEqual({ createdAt: at, id: 'row-42' });
  });

  it('undefined → null (first page)', () => {
    expect(decodeCursor(undefined)).toBeNull();
  });

  // malformed cursors fail OPEN to the first page — a stale bookmark or a
  // hand-edited query param must never 500 a list endpoint
  it.each([
    ['not base64url', '!!!'],
    ['no separator', Buffer.from('12345').toString('base64url')],
    ['non-numeric millis', Buffer.from('abc:id-1').toString('base64url')],
    ['missing id', Buffer.from('1712345:').toString('base64url')],
    ['empty string', ''],
  ])('malformed (%s) → null', (_label, cursor) => {
    expect(decodeCursor(cursor)).toBeNull();
  });
});
