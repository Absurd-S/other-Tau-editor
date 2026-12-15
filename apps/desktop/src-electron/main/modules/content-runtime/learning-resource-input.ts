import type Database from "better-sqlite3";
import {
  prepareLearningResourceSource,
  type LearningResourceSource,
} from "@tau/database-replication/main/learning-resources";
import { prepareReplicaFileForDatabase } from "./file-source-input";
import {
  prepareReplicaWrite,
  replicaDatabaseProfile,
  replicaDatabasePhysicalConnection,
} from "../database-replication/managed";
import databaseModule from "../database";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import ContentTable from "../tables/content";
import { getAbsoluteMarkdownPath } from "../vibe-learning-index-queue/markdown-store";

export function legacyClipMarkdownPath(originalPath: string) {
  return /^~\/\.editor\/(resources\/clip-[^/\\]+\.md)$/.exec(originalPath)?.[1] ?? null;
}

export async function prepareLearningMarkdownPath(
  db: Database.Database,
  id: number,
  path: string,
  checkScope: () => void = () => undefined
) {
  if (!replicaDatabaseProfile(db)?.tables.some(table => table.name === "vibe_learning_resources"))
    return null;
  const connection = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, current]) => replicaDatabasePhysicalConnection(current) === connection
  )?.[0];
  if (!name) throw new Error("学习资料所属库未连接");
  const original = db
    .prepare("SELECT CAST(create_time AS TEXT) FROM vibe_learning_resources WHERE id=?")
    .pluck()
    .get(id);
  const check = () => {
    checkScope();
    if (
      !db.open ||
      databaseModule.getDatabase(name) !== db ||
      db
        .prepare("SELECT CAST(create_time AS TEXT) FROM vibe_learning_resources WHERE id=?")
        .pluck()
        .get(id) !== original
    )
      throw new Error("学习资料转换期间原来源已变化，原件保留");
  };
  check();
  const reference = await databaseModule.importReplicaResource(
    name,
    getAbsoluteMarkdownPath(path, name),
    check
  );
  const ready = prepareReplicaWrite(db);
  if (ready) await ready;
  check();
  return reference;
}

export async function prepareReplicaLearningResource<T extends LearningResourceSource>(
  db: Database.Database,
  input: T,
  force = false,
  check: () => void = () => undefined
) {
  if (
    !force &&
    !replicaDatabaseProfile(db)?.tables.some(table => table.name === "vibe_learning_resources")
  )
    return input;
  const physical = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, connection]) => replicaDatabasePhysicalConnection(connection) === physical
  )?.[0];
  if (!name) throw new Error("学习资料所属库未连接");
  const scope = () => {
    check();
    const current = databaseModule.getDatabase(name);
    if (!db.open || !current || replicaDatabasePhysicalConnection(current) !== physical)
      throw new Error("学习资料准备期间原连接已变化");
  };
  scope();
  const prepared = await prepareLearningResourceSource(input, reference =>
    prepareReplicaFileForDatabase(db, reference, scope)
  );
  const ready = prepareReplicaWrite(db);
  if (ready) await ready;
  scope();
  return prepared;
}

export async function prepareLegacyLearningResources(
  db: Database.Database,
  source: string,
  check: () => void
) {
  const physical = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, connection]) => replicaDatabasePhysicalConnection(connection) === physical
  )?.[0];
  if (!name) throw new Error("学习资料所属库未连接");
  const archive = new RecoveryRowStore(db, source, new Set(["vibe_learning_resources"]));
  let after = 0n;
  const selection =
    "SELECT id,original_path,resource_type,source_type,source_meta_info,source_content_id,thumbnail_resource,markdown_resource,markdown_path,CAST(create_time AS TEXT) AS birth FROM vibe_learning_resources";
  const encoded = (value: unknown) =>
    JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry));
  while (true) {
    const rows = db
      .prepare(`${selection} WHERE id>? ORDER BY id LIMIT 64`)
      .safeIntegers(true)
      .all(after) as {
      id: bigint;
      original_path: string;
      resource_type: string;
      source_type: string | null;
      source_meta_info: string | null;
      source_content_id: bigint | null;
      thumbnail_resource: string | null;
      markdown_resource: string | null;
      markdown_path: string | null;
      birth: string;
    }[];
    if (!rows.length) return;
    for (const row of rows) {
      const current = () => {
        check();
        const connection = databaseModule.getDatabase(name);
        if (
          !db.open ||
          !connection ||
          replicaDatabasePhysicalConnection(connection) !== physical ||
          encoded(db.prepare(`${selection} WHERE id=?`).safeIntegers(true).get(row.id)) !==
            encoded(row)
        )
          throw new Error("学习来源准备期间原行或连接已变化，原件保留");
      };
      current();
      const prepared = await prepareReplicaLearningResource(
        db,
        {
          originalPath: row.original_path,
          sourceType: row.source_type,
          sourceMetaInfo: row.source_meta_info,
          sourceContentId: row.source_content_id === null ? null : Number(row.source_content_id),
          thumbnailResource: row.thumbnail_resource,
        },
        true,
        current
      );
      let markdown = row.markdown_resource;
      // 旧网页剪藏的原件与正文指向同一个文件，缺失时也沿用原件的缺件描述。
      const clipPath =
        row.resource_type === "md" && row.source_type === "remote"
          ? legacyClipMarkdownPath(row.original_path)
          : null;
      if (!markdown && clipPath && (!row.markdown_path || row.markdown_path === clipPath))
        markdown = prepared.originalPath;
      if (!markdown && row.markdown_path) {
        markdown = await databaseModule.importReplicaResource(
          name,
          getAbsoluteMarkdownPath(row.markdown_path, name),
          current
        );
      }
      current();
      if (
        prepared.originalPath === row.original_path &&
        prepared.sourceMetaInfo === row.source_meta_info &&
        prepared.sourceContentId ===
          (row.source_content_id === null ? null : Number(row.source_content_id)) &&
        prepared.thumbnailResource === row.thumbnail_resource &&
        markdown === row.markdown_resource
      ) {
        after = row.id;
        continue;
      }
      db.transaction(() => {
        current();
        archive.capture(
          { table: "vibe_learning_resources", key: [row.id] },
          "legacy-learning-source",
          `vibe_learning_resources:${row.id}`
        );
        if (prepared.sourceContentId !== null && row.source_content_id === null) {
          if (!db.prepare("SELECT 1 FROM contents WHERE id=?").get(prepared.sourceContentId))
            throw new Error("学习来源原正文缺失，原行保留");
          ContentTable.retain(db, prepared.sourceContentId);
        }
        db.prepare(
          "UPDATE vibe_learning_resources SET original_path=?,source_meta_info=?,source_content_id=?,thumbnail_resource=?,markdown_resource=? WHERE id=?"
        ).run(
          prepared.originalPath,
          prepared.sourceMetaInfo,
          prepared.sourceContentId,
          prepared.thumbnailResource,
          markdown,
          row.id
        );
      })();
      after = row.id;
    }
  }
}
