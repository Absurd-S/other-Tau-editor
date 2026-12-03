import type Database from "better-sqlite3";
import type { ColumnDefinition, TableDefinition } from "@tau/db-schema/replication";
export const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

export function readReplicationCatalog(db: Database.Database): TableDefinition[] {
  const tables = db
    .prepare(
      "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as { name: string; sql: string }[];
  return resolveReplicationCatalog(
    tables.map(table => ({
      ...table,
      columns: db.prepare(`PRAGMA table_info(${quoteIdentifier(table.name)})`).all(),
      indexOrigins: db.prepare(`PRAGMA index_list(${quoteIdentifier(table.name)})`).all(),
      foreign: db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table.name)})`).all(),
      indexes: db
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name"
        )
        .all(table.name),
      triggers: db
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY name"
        )
        .all(table.name),
    })) as ReplicationCatalogTable[]
  );
}

/** 原生宿主只读取SQL元数据，列与隐式外键的解释由共同逻辑完成。 */
export interface ReplicationCatalogTable {
  readonly name: string;
  readonly sql: string;
  readonly columns: readonly {
    name: string;
    type: string;
    notnull: bigint | number;
    pk: bigint | number;
    dflt_value: string | null;
  }[];
  readonly indexOrigins: readonly { origin: string }[];
  readonly foreign: readonly {
    id: bigint | number;
    seq: bigint | number;
    table: string;
    from: string;
    to: string | null;
  }[];
  readonly indexes: { name: string; sql: string }[];
  readonly triggers: { name: string; sql: string }[];
}

export function resolveReplicationCatalog(
  tables: readonly ReplicationCatalogTable[]
): TableDefinition[] {
  const columns = new Map(
    tables.map(table => {
      const raw = table.columns;
      const primary = raw.filter(column => Number(column.pk) > 0);
      const indexes = table.indexOrigins;
      const rowidKey =
        primary.length === 1 &&
        primary[0]?.type.trim().toUpperCase() === "INTEGER" &&
        !indexes.some(index => index.origin === "pk") &&
        !/\bWITHOUT\s+ROWID\b/i.test(table.sql)
          ? primary[0]?.name
          : undefined;
      return [
        table.name,
        raw.map(
          column =>
            ({
              name: column.name,
              type: column.type,
              notNull: Number(column.notnull) !== 0 || column.name === rowidKey,
              primaryKey: Number(column.pk),
              defaultValue: column.dflt_value,
            }) satisfies ColumnDefinition
        ),
      ] as const;
    })
  );
  return tables.map(table => {
    const own = columns.get(table.name);
    if (!own) throw new Error(`同步 schema 列缺失: ${table.name}`);
    const foreign = table.foreign;
    const ids = [...new Set(foreign.map(row => String(row.id)))].sort();
    const foreignKeys = ids.map(id => {
      const rows = foreign
        .filter(row => String(row.id) === id)
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      const target = rows[0]?.table;
      if (!target) throw new Error("同步外键目标缺失");
      const targetPrimary = (columns.get(target) ?? [])
        .filter(column => column.primaryKey)
        .sort((a, b) => a.primaryKey - b.primaryKey);
      return {
        columns: rows.map(row => row.from),
        targetTable: target,
        targetColumns: rows.map((row, index) => row.to ?? targetPrimary[index]?.name ?? ""),
      };
    });
    return {
      name: table.name,
      sql: table.sql,
      columns: own,
      foreignKeys,
      indexes: table.indexes,
      triggers: table.triggers,
    };
  });
}
