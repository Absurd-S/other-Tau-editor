import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import schema from "@tau/db-schema/schema/main/57_recovery_records.sql?raw";
import rules from "@tau/db-schema/schema/collaboration-recovery.json";
import identities from "@tau/db-schema/schema/collaboration-recovery-identities.sql?raw";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { quoteIdentifier } from "@tau/database-replication/catalog";
import type { NativeScalar } from "../database-replication/driver";

interface Scope {
  column: string;
  prefix: string;
}

/** 原行退出与完整恢复包、恢复持有必须在调用方的同一事务提交。 */
export function archiveCacheSession(
  db: Database.Database,
  documentId: string,
  reason: string
): string {
  return archiveCacheRows(db, documentId, reason);
}

export function archiveCacheWorkspace(
  db: Database.Database,
  workspaces: readonly string[],
  reason: string,
  force = false
): string | undefined {
  if (!db.inTransaction) throw new Error("缓存保全需要原写入事务");
  if (!workspaces.length) throw new Error("缓存工作区范围为空");
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
    .pluck()
    .all() as string[];
  const populated =
    force ||
    tables.some(table => {
      if (rules.excludedPrefixes.some(prefix => table.startsWith(prefix))) return false;
      const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as {
        name: string;
      }[];
      if (!columns.some(value => value.name === rules.workspaceColumn)) return false;
      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(rules.workspaceColumn)} IN (${workspaces.map(() => "?").join(",")})${table === "entity_holds" ? " AND holder NOT GLOB 'recovery:*'" : ""} LIMIT 1`
          )
          .get(...workspaces)
      );
    });
  if (!populated) return;
  return archiveCacheRows(db, JSON.stringify(workspaces), reason, workspaces);
}

function workspaceDocuments(
  db: Database.Database,
  tables: readonly string[],
  workspaces: readonly string[]
) {
  const documents = new Set<string>();
  const workspace = JSON.stringify(workspaces);
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all() as {
      name: string;
    }[];
    if (
      !columns.some(column => column.name === rules.workspaceColumn) ||
      !columns.some(column => column.name === rules.documentColumn)
    )
      continue;
    const column = quoteIdentifier(rules.documentColumn);
    for (const row of db
      .prepare(
        `SELECT DISTINCT ${column} AS document FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(rules.workspaceColumn)} IN (SELECT value FROM json_each(?)) AND typeof(${column})='text'`
      )
      .iterate(workspace) as Iterable<{ document: string }>)
      documents.add(row.document);
  }
  for (const row of db
    .prepare(
      `SELECT id FROM sessions WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.mode')='local' AND json_extract(metadata,'$.source.databaseName') IN (SELECT value FROM json_each(?)) END`
    )
    .iterate(workspace) as Iterable<{ id: string }>)
    documents.add(row.id);
  return [...documents];
}

function archiveCacheRows(
  db: Database.Database,
  documentId: string,
  reason: string,
  workspaces?: readonly string[]
): string {
  if (!db.inTransaction) throw new Error("缓存保全需要原写入事务");
  db.exec(schema);
  const key = "cache-recovery-source";
  const existing = db.prepare("SELECT value FROM settings WHERE key=?").pluck().get(key);
  const source = existing === undefined ? randomUUID() : JSON.parse(String(existing));
  if (typeof source !== "string" || !source) throw new Error("缓存恢复来源无效");
  if (existing === undefined)
    db.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run(key, JSON.stringify(source));
  const batch = randomUUID();
  db.prepare(
    "INSERT INTO cache_recovery_batches(id,document_id,scope_kind,reason) VALUES(?,?,?,?)"
  ).run(batch, documentId, workspaces ? "workspace" : "document", reason);
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .pluck()
      .all() as string[]
  ).filter(name => !rules.excludedPrefixes.some(prefix => name.startsWith(prefix)));
  const documents = workspaces ? workspaceDocuments(db, tables, workspaces) : [documentId];
  const identify = db.prepare(identities).pluck();
  const aliases = [
    ...new Set(documents.flatMap(document => identify.all({ document }) as string[])),
  ];
  const archive = new RecoveryRowStore(db, source, new Set(tables));
  const save = db.prepare(
    "INSERT INTO cache_recovery_members(batch_id,position,record_id) VALUES(?,?,?)"
  );
  let position = 0;
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all() as {
      name: string;
      pk: number;
    }[];
    const scope = (rules.scopes as Record<string, Scope>)[table];
    const all = rules.allRows.includes(table);
    const workspaceScoped =
      workspaces && columns.some(value => value.name === rules.workspaceColumn);
    const column = workspaceScoped
      ? rules.workspaceColumn
      : (scope?.column ?? rules.documentColumn);
    if (!all && !columns.some(value => value.name === column)) continue;
    const keys = columns.filter(value => value.pk > 0).sort((a, b) => a.pk - b.pk);
    if (!keys.length) throw new Error("缓存材料缺少稳定主键，原记录保留");
    const selected = all
      ? []
      : workspaceScoped
        ? [...workspaces]
        : scope
          ? documents.map(document => scope.prefix + document)
          : aliases;
    const values = all ? [] : workspaces ? [JSON.stringify(selected)] : selected;
    const where = all
      ? ""
      : ` WHERE ${quoteIdentifier(column)} IN (${workspaces ? "SELECT value FROM json_each(?)" : values.map(() => "?").join(",")})${workspaces && table === "entity_holds" ? " AND holder NOT GLOB 'recovery:*'" : ""}`;
    const names = keys.map(value => quoteIdentifier(value.name)).join(",");
    const select = `SELECT ${names} FROM ${quoteIdentifier(table)}${where}`;
    const first = db.prepare(`${select} ORDER BY ${names} LIMIT 1`).raw().safeIntegers(true);
    const next = db
      .prepare(
        `${select}${all ? " WHERE" : " AND"} (${names})>(${keys.map(() => "?").join(",")}) ORDER BY ${names} LIMIT 1`
      )
      .raw()
      .safeIntegers(true);
    let previous: NativeScalar[] | undefined;
    for (;;) {
      const row = (previous ? next.get(...values, ...previous) : first.get(...values)) as
        | NativeScalar[]
        | undefined;
      if (!row) break;
      if (row.some(value => value === null)) throw new Error("缓存材料主键为空，原记录保留");
      const record = archive.capture({ table, key: row }, reason, batch);
      save.run(batch, position++, record.id);
      previous = row;
    }
  }
  if (!position) throw new Error("缓存保全未捕获任何材料");
  const held = workspaces
    ? `workspace_id IN (${workspaces.map(() => "?").join(",")}) AND holder NOT GLOB 'recovery:*'`
    : "holder=?";
  db.prepare(`INSERT OR IGNORE INTO entity_holds(workspace_id,holder,reason,source_id,entity_kind,entity_id)
    SELECT workspace_id,?,'cache-recovery',source_id,entity_kind,entity_id FROM entity_holds WHERE ${held}`).run(
    `recovery:${batch}`,
    ...(workspaces ? workspaces : [`document:${documentId}`])
  );
  return batch;
}
