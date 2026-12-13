import type Database from "better-sqlite3";
import type { ReplicationProfile, ReplicationTable } from "@tau/db-schema/replication";
import { quoteIdentifier as quote } from "./catalog";
import type { ReplicaRowAddress } from "./codec-admissions";
import { bindValue } from "./physical";

// 已核验的父键仍在原地址时，未改动的子行不会失去目标。
// 仅分解指向单列 INTEGER 主键的实际外键，复合键和类型转换交回 SQLite。
function integerChecks(table: ReplicationTable, profile: ReplicationProfile) {
  const checks: string[] = [];
  for (const key of table.foreignKeys) {
    const target = profile.tables.find(item => item.name === key.targetTable);
    const column = target?.columns.find(item => item.name === key.targetColumns[0]);
    if (
      !target ||
      key.columns.length !== 1 ||
      !key.columns[0] ||
      target.primaryKey.length !== 1 ||
      !column?.primaryKey ||
      column.type.toUpperCase() !== "INTEGER"
    )
      return;
    const child = "c." + quote(key.columns[0]);
    checks.push(`(${child} IS NULL OR (typeof(${child})='integer' AND EXISTS (
      SELECT 1 FROM ${quote(target.name)} AS p WHERE p.${quote(column.name)}=+${child})))`);
  }
  return `SELECT ${checks.join(" AND ")} FROM ${quote(table.name)} AS c`;
}

export function* checkPageForeignKeys(db: Database.Database, profile: ReplicationProfile) {
  let count = 0;
  for (const table of profile.tables) {
    if (!table.foreignKeys.length) continue;
    const sql = integerChecks(table, profile);
    let native = !sql;
    if (sql) {
      for (const valid of db.prepare(sql).pluck().iterate()) {
        if (valid !== 1n) {
          native = true;
          break;
        }
        if (++count % 16 === 0) yield 0;
      }
    }
    if (native && (db.pragma(`foreign_key_check(${quote(table.name)})`) as unknown[]).length)
      throw new Error("事实镜像外键核验失败");
  }
}

export function pageForeignKeysValid(
  db: Database.Database,
  profile: ReplicationProfile,
  changes: readonly ReplicaRowAddress[]
): boolean {
  if (!changes.length) return true;
  const changed = new Set(changes.map(address => address.table));
  const present = new Set<string>();
  for (const table of profile.tables) {
    if (!table.foreignKeys.length) continue;
    for (const key of table.foreignKeys) {
      if (!changed.has(key.targetTable)) continue;
      const target = profile.tables.find(item => item.name === key.targetTable);
      if (
        !target ||
        key.targetColumns.length !== 1 ||
        target.primaryKey.length !== 1 ||
        !target.primaryKey[0] ||
        key.targetColumns[0] !== target.primaryKey[0] ||
        !target.columns.some(column => column.primaryKey && column.type.toUpperCase() === "INTEGER")
      )
        return false;
      if (present.has(target.name)) continue;
      const exists = db.prepare(
        `SELECT 1 FROM ${quote(target.name)} WHERE ${quote(target.primaryKey[0])} IS ?`
      );
      for (const address of changes) {
        if (address.table === target.name && !exists.get(...address.key.map(bindValue)))
          return false;
      }
      present.add(target.name);
    }
    if (!changed.has(table.name)) continue;
    const sql = integerChecks(table, profile);
    if (!sql) return false;
    const check = db
      .prepare(
        `${sql} WHERE ${table.primaryKey.map(column => "c." + quote(column) + " IS ?").join(" AND ")}`
      )
      .pluck();
    for (const address of changes) {
      if (address.table !== table.name) continue;
      const valid = check.get(...address.key.map(bindValue));
      if (valid !== undefined && valid !== 1n) return false;
    }
  }
  return true;
}
