import type Database from "better-sqlite3";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import declarations from "@tau/db-schema/schema/main/57_recovery_records.replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import type {
  ReplicaCheckpoint,
  ReplicaCheckpointSource,
  TablePolicy,
} from "@tau/db-schema/replication";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { binding } from "./fixture";

export const subjectTable =
  "CREATE TABLE IF NOT EXISTS custom_subject(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL)";
export const recoveryInputTables = `${subjectTable};
  CREATE TABLE IF NOT EXISTS raw_history(id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER,target INTEGER,type TEXT,action TEXT);
  CREATE TABLE IF NOT EXISTS recovery_links(record_id TEXT PRIMARY KEY NOT NULL REFERENCES recovery_records(id));`;
const stores: ReplicaStore[] = [];
export function closeRecoveryReplicas() {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
}
export function captureRawHistory(db: Database.Database) {
  db.prepare(
    "INSERT OR IGNORE INTO schema_meta(key,value,updated_at) VALUES('fixture_recovery_source',lower(hex(randomblob(16))),0)"
  ).run();
  const source = db
    .prepare("SELECT value FROM schema_meta WHERE key='fixture_recovery_source'")
    .pluck()
    .get() as string;
  const archive = new RecoveryRowStore(db, source, new Set(["raw_history"]));
  const ids = db
    .prepare("SELECT id FROM raw_history ORDER BY id")
    .safeIntegers(true)
    .pluck()
    .all() as bigint[];
  for (const id of ids) {
    const record = archive.capture(
      { table: "raw_history", key: [id] },
      "legacy-original",
      `record:${id}`
    );
    db.prepare("INSERT OR IGNORE INTO recovery_links(record_id) VALUES(?)").run(record.id);
  }
  return { captured: ids.length };
}
export async function recoveryReplica(
  actor: string,
  checkpoint?: ReplicaCheckpoint | ReplicaCheckpointSource,
  initialize?: (db: Database.Database) => void,
  filename = ":memory:",
  options: ReplicaStoreOptions = {}
) {
  const driver = new ReplicaDriver({ nativeBinding: binding }, filename);
  driver.db.exec(MAIN_SQL + ";" + recoveryInputTables);
  initialize?.(driver.db);
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    readReplicationCatalog(driver.db).map(table => [
      table.name,
      table.name === "custom_subject"
        ? {}
        : table.name === "recovery_links"
          ? { identity: "natural" }
          : (declarations[table.name as keyof typeof declarations]?.policy ?? { scope: "local" }),
    ])
  );
  try {
    const store = await ReplicaStore.open(
      driver,
      { source: "recovery-activity", epoch: "epoch", actor },
      policies,
      checkpoint,
      undefined,
      standardReplicaCodecs,
      options
    );
    stores.push(store);
    return { store, policies };
  } catch (error) {
    driver.close();
    throw error;
  }
}
export function copyRecoveryFacts(source: Database.Database, target: Database.Database) {
  for (const table of ["recovery_records", "recovery_record_parts", "recovery_links"]) {
    for (const row of source.prepare(`SELECT * FROM ${table}`).all() as Record<
      string,
      null | number | bigint | string | Buffer
    >[]) {
      const names = Object.keys(row);
      target
        .prepare(
          `INSERT INTO ${table}(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`
        )
        .run(...names.map(name => row[name]));
    }
  }
}
