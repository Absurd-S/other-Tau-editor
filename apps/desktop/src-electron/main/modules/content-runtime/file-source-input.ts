import type Database from "better-sqlite3";
import { net } from "electron";
import { join } from "node:path";
import databaseModule from "../database";
import {
  replicaDatabaseProfile,
  replicaDatabasePhysicalConnection,
} from "../database-replication/managed";
import { resourceReferenceId } from "@tau/db-schema/replication";
import { prepareReplicaFileSource } from "../database-replication/resource-source";
import { localResourcePath } from "../collaboration/local-resource-path";
import { readFile } from "node:fs/promises";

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
  return prepareReplicaFileForDatabase(db, reference || fallback, check);
}

export async function prepareReplicaFileForDatabase(
  db: Database.Database,
  reference: string,
  check: () => void
): Promise<string> {
  const preparation = replicaFilePreparation(db, check);
  if (
    reference.startsWith("tau-resource:") &&
    !db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resourceReferenceId(reference))
  )
    throw new Error("文件资源清单缺失，原引用保留");
  return prepareReplicaFileSource(reference, preparation);
}

export function replicaFilePreparation(
  db: Database.Database,
  check: () => void
): Parameters<typeof prepareReplicaFileSource>[1] & {
  read(reference: string): Promise<Uint8Array>;
} {
  if (db.inTransaction) throw new Error("文件资源准备不能持有业务写锁");
  const physical = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, connection]) => replicaDatabasePhysicalConnection(connection) === physical
  )?.[0];
  if (!name) throw new Error("文件资源所属资料库未连接");
  const context = databaseModule.replicaResourceContext(name);
  const current = () => {
    check();
    const location = databaseModule.replicaResourceContext(name);
    const connection = databaseModule.getDatabase(name);
    if (
      !db.open ||
      !connection ||
      replicaDatabasePhysicalConnection(connection) !== physical ||
      location.locationId !== context.locationId ||
      location.directory !== context.directory
    )
      throw new Error("文件准备期间资料库来源已变化，原资料保留");
  };
  current();
  return {
    directory: join(context.directory, "resources"),
    localPath: value => localResourcePath(value, context),
    files: {
      importFile: (path, check) =>
        databaseModule.importReplicaResource(name, path, check ?? current),
    },
    download: url => net.fetch(url, { signal: AbortSignal.timeout(60_000) }),
    read: async reference => {
      const path = await databaseModule.resolveReplicaResource(name, reference, current);
      if (!path) throw new Error("会话原件尚未到齐，原文件保留");
      const bytes = await readFile(path);
      current();
      return bytes;
    },
    check: current,
  };
}

export async function prepareReplicaPdfSessionRemoval(
  db: Database.Database,
  ids: readonly string[],
  check: () => void
) {
  if (!ids.length || !replicaDatabaseProfile(db)) return;
  const source = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
  if (typeof source !== "string" || !source) throw new Error("会话所属资料库来源缺失，原资料保留");
  const { capturePdfSessionLogs } = await import("../database-replication/prepare-pdf-sources");
  const preparation = replicaFilePreparation(db, check);
  await capturePdfSessionLogs(db, { ...preparation, source }, new Map(), new Set(ids));
  preparation.check();
}
