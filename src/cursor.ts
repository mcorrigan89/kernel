// Keyset-pagination cursors — opaque to clients, trivial to us.
//
// How it works: a page's last row is encoded as base64url("millis:id"); the
// next page's WHERE is (createdAt < c) OR (createdAt = c AND id < rowId)
// over an (createdAt desc, id desc) ordering — the id breaks ties between
// rows created in the same millisecond. Unlike OFFSET, a row inserted
// mid-scroll can't shift the window: the cursor names a position in the
// data, not a count from the top. Malformed cursors decode to null → first
// page (a stale bookmark must never 500).

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.getTime()}:${id}`).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
  if (!cursor) return null;
  const [ms, id] = Buffer.from(cursor, 'base64url').toString('utf8').split(':');
  const millis = Number(ms);
  if (!Number.isFinite(millis) || !id) return null;
  return { createdAt: new Date(millis), id };
}
