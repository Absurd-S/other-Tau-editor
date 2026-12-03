import type Database from "better-sqlite3";
import { net } from "electron";
import { join } from "node:path";
import databaseModule from "../database";
import { replicaDatabaseProfile } from "../database-replication/managed";
import { prepareReplicaFileSource } from "../database-replication/resource-source";
import { localResourcePath } from "../collaboration/local-resource-path";

export async function prepareReplicaFileInput(
  db: Database.Database,
  table: string,
  reference: string,
  check: () => void = () => undefined,
  fallback = ""
): Promise<string> {
  if (
    !replicaDatabaseProfile(db)
      ?.tables.find(item => item.name === table)
      ?.fields.some(field =>
        field.codecReferences?.some(reference => reference.targetTable === "resource_blobs")
      )
  )
    return reference;
  if (db.inTransaction) throw new Error("文件资源准备不能持有业务写锁");
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("文件资源所属资料库未连接");
  const context = databaseModule.replicaResourceContext(name);
  const current = () => {
    check();
    const location = databaseModule.replicaResourceContext(name);
    if (
      !db.open ||
      databaseModule.getDatabase(name) !== db ||
      location.locationId !== context.locationId ||
      location.directory !== context.directory
    )
      throw new Error("文件准备期间资料库来源已变化，原资料保留");
  };
  return prepareReplicaFileSource(reference || fallback, {
    directory: join(context.directory, "resources"),
    localPath: value => localResourcePath(value, context),
    files: {
      importFile: (path, check) =>
        databaseModule.importReplicaResource(name, path, check ?? current),
    },
    download: url => net.fetch(url, { signal: AbortSignal.timeout(60_000) }),
    check: current,
  });
}
