import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { mainReplicaProtocolOptions } from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import type { TablePolicy } from "@tau/db-schema/replication";
import replicaSql from "@tau/db-schema/schema/main-replica.sql?raw";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

export const identity = { source: "library", actor: "mobile", epoch: "facts" };

export function factRules(driver: ReplicaDriver): Record<string, TablePolicy> {
  return Object.fromEntries(
    readReplicationCatalog(driver.db).map(({ name }) => [
      name,
      name === "notes"
        ? {}
        : name === "versions"
          ? { appendOnly: true, rowSnapshot: "immutable-physical@1" }
          : { scope: "local" },
    ])
  );
}

// 每份当前正文与其只追加版本合计 128 KiB，均有独立身份，版本引用正文。
export async function buildFactBaseline(driver: ReplicaDriver, mib: number) {
  const db = driver.db;
  const free = statfsSync(db.name);
  if (free.bavail * free.bsize < (mib * 2 + 4096) * 1024 ** 2)
    throw new Error("隔离库磁盘预算不足");
  db.exec(
    replicaSql +
      `;
    INSERT INTO library_identity VALUES(1,'library','base',NULL,1);
    INSERT INTO schema_meta VALUES('local_generation','generation',1);
    CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,score INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE versions(id INTEGER PRIMARY KEY AUTOINCREMENT,note_id INTEGER NOT NULL REFERENCES notes(id),body TEXT NOT NULL);
    CREATE INDEX versions_note ON versions(note_id);
  `
  );
  const note = db.prepare("INSERT INTO notes VALUES(?,?,0,?)"),
    version = db.prepare("INSERT INTO versions VALUES(?,?,?)");
  const rows = mib * 8;
  const paragraphs = Array.from({ length: 256 }, (_, i) => {
    const hash = createHash("sha256")
      .update("chapter-" + i)
      .digest("hex");
    return (
      "In chapter " +
      i +
      ", the team reviewed the survey responses and noted changes to the original draft. Reference " +
      hash +
      "\n"
    )
      .repeat(8)
      .slice(0, 1024);
  });
  const body = (id: number, size: number) => {
    const parts = Array.from({ length: size }, (_, i) => paragraphs[(id * 89 + i * 53) % 256]);
    return (String(id) + "\n" + parts.join("")).slice(0, size * 1024);
  };
  const insert = db.transaction((start: number) => {
    for (let i = start; i < Math.min(rows + 1, start + 128); i++) {
      note.run(i, "note-" + i, body(i, 8));
      version.run(i, i, body(i + rows, 120));
    }
  });
  for (let i = 1; i <= rows; i += 128) {
    insert(i);
    // 建库不计入测量，分段将执行权交还给评测进程。
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  db.pragma("wal_checkpoint(TRUNCATE)");
  await new Promise<void>(resolve => setImmediate(resolve));
  const store = await ReplicaStore.open(
    driver,
    identity,
    factRules(driver),
    undefined,
    undefined,
    {},
    {
      ...mainReplicaProtocolOptions(),
      metadataStorage: 2,
    }
  );
  const configuration = {
    sourceId: identity.source,
    actor: identity.actor,
    epoch: identity.epoch,
    generation: "generation",
    profileHash: store.profile.hash,
    tables: store.profile.tables.map(table => table.name),
  };
  db.prepare(
    "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
  ).run(JSON.stringify(configuration));
  db.pragma("wal_checkpoint(TRUNCATE)");
  return store;
}
