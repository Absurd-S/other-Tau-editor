import type Database from "better-sqlite3";
import { compactReplicaMetadataPayloads } from "@tau/database-replication/metadata-maintenance";
import { usesIntegerReplicaRows } from "@tau/database-replication/reference-storage";

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
type SchemaObject = { type: string; name: string; sql: string };

/** 只重排私有元数据，原键、列、额外约束、队列及用户事实不重写。 */
export function upgradeReplicaMetadata(db: Database.Database): void {
  if (!db.inTransaction || Number(db.pragma("foreign_keys", { simple: true })) !== 0)
    throw new Error("复制元数据布局升级需要开库事务及外键保护边界");
  if (usesIntegerReplicaRows(db)) {
    compactReplicaMetadataPayloads(db);
    return;
  }
  const legacy = Number(db.pragma("legacy_alter_table", { simple: true }));
  db.pragma("legacy_alter_table=ON");
  try {
    for (const table of ["replica_identity", "replica_rows"]) {
      const sql = db
        .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
        .pluck()
        .get(table) as string | undefined;
      if (!sql) continue;
      let definition = sql.slice(sql.indexOf("("));
      const columns = db.pragma(`main.table_xinfo(${quote(table)})`) as {
        name: string;
        type: string;
        hidden: number;
      }[];
      const local = columns.find(column => column.name === "local_key");
      if (
        table === "replica_identity" &&
        (!local || !["TEXT", "BLOB"].includes(local.type.toUpperCase()))
      )
        throw new Error("复制本机键类型不受支持，原材料保留");
      let changed = false;
      if (table === "replica_identity" && local?.type.toUpperCase() === "TEXT") {
        const pattern = /\b(local_key\s+)TEXT\b/i;
        if (!pattern.test(definition)) throw new Error("复制本机键定义不能无损升级，原材料保留");
        definition = definition.replace(pattern, "$1BLOB");
        changed = true;
      }
      const without = Number(
        db
          .prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?")
          .pluck()
          .get(table)
      );
      if (without !== 1) {
        if (!definition.trimEnd().endsWith(")"))
          throw new Error("复制元数据布局不受支持，原材料保留");
        definition += " WITHOUT ROWID";
        changed = true;
      }
      if (!changed) continue;
      const objects = db
        .prepare(
          "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid"
        )
        .all(table) as SchemaObject[];
      const temporary = db
        .prepare(
          "SELECT type,name,sql FROM temp.sqlite_schema WHERE tbl_name=? AND type='trigger' AND sql IS NOT NULL ORDER BY rowid"
        )
        .all(table) as SchemaObject[];
      const name = `_tau_compact_${table}`;
      const names = columns
        .filter(column => Number(column.hidden) === 0)
        .map(column => quote(column.name))
        .join(",");
      db.exec(`CREATE TABLE main.${quote(name)} ${definition}`);
      const target = db.pragma(`main.table_xinfo(${quote(name)})`) as {
        name: string;
        type: string;
      }[];
      if (
        table === "replica_identity" &&
        target.find(column => column.name === "local_key")?.type.toUpperCase() !== "BLOB"
      )
        throw new Error("复制本机键定义不能无损升级，原材料保留");
      db.exec(
        `INSERT INTO main.${quote(name)}(${names}) SELECT ${names} FROM main.${quote(table)}; DROP TABLE main.${quote(table)}; ALTER TABLE main.${quote(name)} RENAME TO ${quote(table)}`
      );
      for (const object of objects)
        if (object.name !== "idx_replica_rows_entity") db.exec(object.sql);
      for (const object of temporary)
        db.exec(object.sql.replace(/^CREATE\s+TRIGGER\b/i, "CREATE TEMP TRIGGER"));
    }
    db.exec("DROP INDEX IF EXISTS idx_replica_rows_entity");
    compactReplicaMetadataPayloads(db);
  } finally {
    db.pragma(`legacy_alter_table=${legacy}`);
  }
}
