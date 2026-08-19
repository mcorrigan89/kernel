// ═══ Snapshot-store adapter: one upserted row per stream ════════════════════
//
// Same posture as the other pg adapters: raw SQL, schema as explicit config,
// identifiers validated. DDL:
//
//   CREATE TABLE stream_snapshots (
//     stream_id      text PRIMARY KEY,
//     version        int NOT NULL,
//     schema_version int NOT NULL,
//     state          jsonb NOT NULL,
//     updated_at     timestamptz NOT NULL DEFAULT now()
//   );
//
// The upsert only advances (WHERE stored.version < EXCLUDED.version), so
// concurrent loaders racing to refresh the cache can't regress it — unless
// schema_version changed, which always wins: an invalidated snapshot is
// worthless at any version. Dropping the table (or any row) is always safe —
// snapshots are derived data.

import type { SnapshotStore, StreamSnapshot } from '../event-sourcing/snapshot.js';

interface QueryableClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`snapshot-store: invalid SQL identifier '${name}'`);
  return name;
}

export interface PgSnapshotStoreOptions {
  /** default 'stream_snapshots' */
  table?: string;
  columns?: {
    streamId?: string;
    version?: string;
    schemaVersion?: string;
    state?: string;
    updatedAt?: string;
  };
}

export function pgSnapshotStore(options: PgSnapshotStoreOptions = {}): SnapshotStore {
  const table = identifier(options.table ?? 'stream_snapshots');
  const col = {
    streamId: identifier(options.columns?.streamId ?? 'stream_id'),
    version: identifier(options.columns?.version ?? 'version'),
    schemaVersion: identifier(options.columns?.schemaVersion ?? 'schema_version'),
    state: identifier(options.columns?.state ?? 'state'),
    updatedAt: identifier(options.columns?.updatedAt ?? 'updated_at'),
  };

  const saveSql =
    `INSERT INTO ${table} (${col.streamId}, ${col.version}, ${col.schemaVersion}, ${col.state}, ${col.updatedAt}) ` +
    `VALUES ($1, $2, $3, $4, now()) ` +
    `ON CONFLICT (${col.streamId}) DO UPDATE ` +
    `SET ${col.version} = EXCLUDED.${col.version}, ${col.schemaVersion} = EXCLUDED.${col.schemaVersion}, ` +
    `${col.state} = EXCLUDED.${col.state}, ${col.updatedAt} = now() ` +
    `WHERE ${table}.${col.version} < EXCLUDED.${col.version} ` +
    `OR ${table}.${col.schemaVersion} IS DISTINCT FROM EXCLUDED.${col.schemaVersion}`;

  const loadSql =
    `SELECT ${col.version} AS version, ${col.schemaVersion} AS schema_version, ${col.state} AS state ` +
    `FROM ${table} WHERE ${col.streamId} = $1`;

  return {
    async load(streamId, client) {
      const result = (await (client as QueryableClient).query(loadSql, [streamId])) as {
        rows: {
          version: number;
          schema_version: number;
          state: Record<string, unknown> | string;
        }[];
      };
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        version: row.version,
        schemaVersion: row.schema_version,
        state:
          typeof row.state === 'string'
            ? (JSON.parse(row.state) as Record<string, unknown>)
            : row.state,
      };
    },

    async save(streamId, snapshot: StreamSnapshot, client) {
      await (client as QueryableClient).query(saveSql, [
        streamId,
        snapshot.version,
        snapshot.schemaVersion,
        JSON.stringify(snapshot.state),
      ]);
    },
  };
}
