import type Database from "better-sqlite3";
import type { ReplicationProfile, ReplicationTable } from "@tau/db-schema/replication";
import { quoteIdentifier as quote } from "./catalog";
import type { ReplicaRowAddress } from "./codec-admissions";
import { bindValue } from "./physical";

// 只分解单列、同存储类型的实际外键。复合键和隐式类型转换交回 SQLite。
function rowChecks(table: ReplicationTable, profile: ReplicationProfile, incremental = false) {
  const checks: string[] = [];
  for (const key of table.foreignKeys) {
    const target = profile.tables.find(item => item.name === key.targetTable);
    const column = target?.columns.find(item => item.name === key.targetColumns[0]);
    const type = column?.type.toLowerCase();
    if (
      !target ||
      key.columns.length !== 1 ||
      key.targetColumns.length !== 1 ||
      !key.columns[0] ||
      !column ||
      (!(type === "integer" && target.primaryKey.length === 1 && column.primaryKey) &&
        !(incremental && type === "text"))
    )
      return;
    const child = "c." + quote(key.columns[0]);
    const parent = "p." + quote(column.name);
    checks.push(`(${child} IS NULL OR (typeof(${child})='${type}' AND EXISTS (
      SELECT 1 FROM ${quote(target.name)} AS p WHERE ${parent}=+${child} AND typeof(${parent})='${type}')))`);
  }
  return `SELECT ${checks.join(" AND ")} FROM ${quote(table.name)} AS c`;
}

export function* checkPageForeignKeys(db: Database.Database, profile: ReplicationProfile) {
  let count = 0;
  for (const table of profile.tables) {
    if (!table.foreignKeys.length) continue;
    const sql = rowChecks(table, profile);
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

function checkReferencedColumn(
  db: Database.Database,
  target: ReplicationTable,
  name: string,
  changes: readonly ReplicaRowAddress[],
  requireExisting = false
): (() => boolean) | undefined {
  if (target.primaryKey.length !== 1) return;
  const [pk] = target.primaryKey;
  if (!pk) return;
  const column = target.columns.find(item => item.name === name);
  const type = column?.type.toUpperCase();
  if (type !== "TEXT" && type !== "INTEGER") return;
  const checks: (() => boolean)[] = [];
  const read = db
    .prepare(
      `SELECT typeof(${quote(name)}) || ':' || hex(${quote(name)}) FROM ${quote(target.name)} WHERE ${quote(pk)} IS ?`
    )
    .pluck();
  for (const address of changes) {
    if (address.table !== target.name) continue;
    const values = address.key.map(bindValue);
    const before = read.get(...values);
    if (before === undefined && !requireExisting) continue;
    if (typeof before !== "string" || !before.startsWith(type.toLowerCase() + ":")) return;
    checks.push(() => read.get(...values) === before);
  }
  return () => checks.every(check => check());
}

/** 对同一主键逐列比对整组目标值。新行也会改变依赖方观测到的存在性。 */
export function preparePageReferenceTargets(
  db: Database.Database,
  profile: ReplicationProfile,
  changes: readonly ReplicaRowAddress[],
  targets: ReadonlyMap<string, ReadonlySet<string> | undefined>
) {
  const proofs = new Map<string, () => boolean>();
  for (const name of new Set(changes.map(change => change.table))) {
    const columns = targets.get(name);
    const table = profile.tables.find(item => item.name === name);
    if (!columns?.size || !table || table.primaryKey.length !== 1) continue;
    const checks = [...new Set([...table.primaryKey, ...columns])].map(column =>
      checkReferencedColumn(db, table, column, changes, true)
    );
    if (checks.every(check => check !== undefined))
      proofs.set(name, () => checks.every(check => check()));
  }
  return () => {
    const preserved = new Map<string, ReadonlySet<string>>();
    for (const [name, check] of proofs) if (check()) preserved.set(name, targets.get(name)!);
    return preserved;
  };
}

/** 在候选写入前固定被引用键。父键消失或变化时不能仅凭改动子行证明约束。 */
export function preparePageForeignKeys(
  db: Database.Database,
  profile: ReplicationProfile,
  changes: readonly ReplicaRowAddress[]
): (() => boolean) | undefined {
  if (!changes.length) return () => true;
  const changed = new Set(changes.map(address => address.table));
  const present = new Set<string>();
  const checks: (() => boolean)[] = [];
  for (const table of profile.tables) {
    if (!table.foreignKeys.length) continue;
    for (const key of table.foreignKeys) {
      if (!changed.has(key.targetTable)) continue;
      const target = profile.tables.find(item => item.name === key.targetTable);
      const name = key.targetColumns[0];
      if (!target || !name || key.targetColumns.length !== 1 || target.primaryKey.length !== 1)
        return;
      const id = JSON.stringify([target.name, name]);
      if (present.has(id)) continue;
      present.add(id);
      const preserved = checkReferencedColumn(db, target, name, changes);
      if (!preserved) return;
      checks.push(preserved);
    }
    if (!changed.has(table.name)) continue;
    const sql = rowChecks(table, profile, true);
    if (!sql) return;
    const check = db
      .prepare(
        `${sql} WHERE ${table.primaryKey.map(column => "c." + quote(column) + " IS ?").join(" AND ")}`
      )
      .pluck();
    for (const address of changes) {
      if (address.table !== table.name) continue;
      checks.push(() => {
        const valid = check.get(...address.key.map(bindValue));
        return valid === undefined || valid === 1n;
      });
    }
  }
  return () => checks.every(check => check());
}
