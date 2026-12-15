import type Database from "better-sqlite3";
import { join } from "node:path";
import { ReplicaResourceFiles } from "../database-replication/resource-files";

export function localResourceFixture(db: Database.Database, root: string) {
  return new ReplicaResourceFiles(
    { driver: { db }, write: body => db.transaction(() => body(db))() },
    join(root, "resources")
  );
}
