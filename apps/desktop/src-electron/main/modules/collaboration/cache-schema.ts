import schema from "@tau/db-schema/schema/collaboration.sql?raw";
import migration from "@tau/db-schema/schema/collaboration.migrations.json";
import { documentHistorySchema } from "@tau/collaboration";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

function version(db: Database.Database) {
  const value = Number(db.pragma("user_version", { simple: true }));
  if (!Number.isSafeInteger(value) || value < 0 || value > migration.version)
    throw new Error(`COLLAB_CACHE_UPGRADE_REQUIRED: 本机缓存版本不受支持 (${value})`);
  return value;
}

export function prepareCollaborationCache(db: Database.Database) {
  version(db);
  db.pragma("synchronous = FULL");
  db.transaction(() => {
    const previous = version(db);
    if (previous < migration.digestBeforeVersion) {
      for (const index of migration.replaceIndexes) db.exec(`DROP INDEX IF EXISTS ${quote(index)}`);
      for (const { table, column, definition, digestOf } of migration.columns) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
          continue;
        const columns = db.pragma(`table_info(${quote(table)})`) as { name: string }[];
        if (!columns.some(value => value.name === column))
          db.exec(`ALTER TABLE ${quote(table)} ADD COLUMN ${quote(column)} ${definition}`);
        const select = `SELECT rowid AS position,${quote(digestOf)} AS state FROM ${quote(table)}`;
        const first = db
          .prepare(`${select} WHERE ${quote(column)} IS NULL ORDER BY rowid LIMIT 1`)
          .safeIntegers(true);
        const next = db
          .prepare(`${select} WHERE rowid>? AND ${quote(column)} IS NULL ORDER BY rowid LIMIT 1`)
          .safeIntegers(true);
        const save = db.prepare(`UPDATE ${quote(table)} SET ${quote(column)}=? WHERE rowid=?`);
        let after: bigint | null = null;
        for (;;) {
          const row = (after === null ? first.get() : next.get(after)) as
            | { position: bigint; state: Buffer }
            | undefined;
          if (!row) break;
          if (!Buffer.isBuffer(row.state)) throw new Error("COLLAB_CACHE_FAILED: 缓存原件不是字节");
          save.run(createHash("sha256").update(row.state).digest("hex"), row.position);
          after = row.position;
        }
      }
    }
    db.exec(schema);
    db.exec(documentHistorySchema);
    if (previous !== migration.version) db.pragma(`user_version=${migration.version}`);
  }).immediate();
  db.pragma("journal_mode = WAL");
}
