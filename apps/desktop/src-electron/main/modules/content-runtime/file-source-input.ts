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
import { RecoveryRowStore } from "../database-replication/recovery-rows";
import { mediaSourceLocation } from "@tau/collaboration/replication";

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

export async function prepareReplicaMediaSessionRemoval(
  db: Database.Database,
  ids: readonly string[],
  check: () => void
) {
  if (!ids.length || !replicaDatabaseProfile(db)) return;
  const source = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
  if (typeof source !== "string" || !source) throw new Error("会话所属资料库来源缺失，原资料保留");
  const { captureMediaSessionLogs } = await import("../database-replication/prepare-pdf-sources");
  const preparation = replicaFilePreparation(db, check);
  await captureMediaSessionLogs(db, { ...preparation, source }, new Map(), new Set(ids));
  preparation.check();
}

export async function prepareReplicaMediaInput<T extends { type: string }>(
  db: Database.Database,
  table: string,
  metadata: T,
  check: () => void = () => undefined
): Promise<T> {
  const location = mediaSourceLocation(metadata);
  if (
    !location?.reference ||
    (location.field === "url" && /^https?:\/\//i.test(location.reference))
  )
    return metadata;
  const reference = await prepareReplicaFileInput(db, table, location.reference, check);
  return { ...metadata, [location.field]: reference };
}

export async function prepareLegacyMediaSources(
  db: Database.Database,
  table: "video_notes" | "audio_note_sources" | "web_link",
  source: string,
  check: () => void
): Promise<void> {
  const archive = new RecoveryRowStore(db, source, new Set([table]));
  let after: bigint | null = null;
  while (true) {
    check();
    const page = db.transaction(() => {
      const selection =
        table === "web_link"
          ? "id,json_object('type',source_type,CASE WHEN source_type='local' THEN 'filePath' ELSE 'url' END,url) meta_info,'{}' speakers"
          : "id,meta_info,speakers";
      const rows = db
        .prepare(`SELECT ${selection} FROM ${table} WHERE (? IS NULL OR id>?) ORDER BY id LIMIT 16`)
        .safeIntegers(true)
        .all(after, after) as { id: bigint; meta_info: string; speakers: string | null }[];
      return rows.map(row => ({
        ...row,
        fingerprint: archive.fingerprint({ table, key: [row.id] }),
      }));
    })();
    if (!page.length) return;
    for (const row of page) {
      const ref = { table, key: [row.id] };
      const before = row.fingerprint;
      const current = () => {
        check();
        if (db.transaction(() => archive.fingerprint(ref))() !== before)
          throw new Error("媒体准备期间原行已变化，请重试");
      };
      const meta: unknown = JSON.parse(row.meta_info);
      const location = mediaSourceLocation(meta);
      const reference =
        location?.reference &&
        !(location.field === "url" && /^https?:\/\//i.test(location.reference))
          ? await prepareReplicaFileForDatabase(db, location.reference, current)
          : location?.reference;
      const metadata =
        location && reference !== location.reference
          ? JSON.stringify({ ...(meta as object), [location.field]: reference })
          : row.meta_info;
      const speakers = row.speakers === "" || row.speakers === null ? "{}" : row.speakers;
      if (metadata !== row.meta_info || speakers !== row.speakers)
        db.transaction(() => {
          current();
          archive.capture(ref, "legacy-media-source", `${table}:${row.id}`);
          if (table === "web_link")
            db.prepare("UPDATE web_link SET url=? WHERE id=?").run(reference, row.id);
          else
            db.prepare(`UPDATE ${table} SET meta_info=?, speakers=? WHERE id=?`).run(
              metadata,
              speakers,
              row.id
            );
        })();
      after = row.id;
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
