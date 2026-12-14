import type { ReplicaLocalScope } from "@tau/db-schema/replication";
import {
  canonicalJson,
  normalizeJsonSql,
  sqlValue,
  type ReplicaCodecs,
  type ReplicationProfile,
  type ReplicationTable,
  type SqlValue,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { isReplicaBytes } from "./bytes";
import { quoteIdentifier } from "./catalog";
import { ChunkedBlobVerifier } from "./chunked-blobs";
import type { CapturedRow, NativeScalar, ReplicaDriver } from "./driver";
import { validateReplicaHierarchies } from "./hierarchy";
import { LocalRows } from "./local-rows";
import { bindValue, type IdentityBinding, PhysicalRows } from "./physical";
import { encodeStoredKey } from "./stored-values";
import type { ReplicaRows } from "./rows";
import { validateReplicaSlotKeys } from "./slot-keys";
import { validateReplicaUniqueKeys } from "./unique-keys";

export function assertMaterializedScope(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  complete = false
): void {
  if (
    driver.db
      .prepare("SELECT active FROM replica_install_context WHERE id='main'")
      .pluck()
      .get() !== 0n
  )
    throw new Error("复制安装作用域尚未结束，原资料保留");
  validateReplicaHierarchies(driver.db, profile);
  validateReplicaSlotKeys(driver.db, profile);
  validateReplicaUniqueKeys(driver.db, profile);
  if (complete) new ChunkedBlobVerifier(driver.db, profile).validate(undefined, true);
}

export function normalizedMaterializedValues(
  table: ReplicationTable,
  codecs: ReplicaCodecs,
  input: readonly SqlValue[]
): string {
  const values = new Map(table.columns.map((column, index) => [column.name, input[index]]));
  for (const field of table.fields) {
    const normalize = field.codec ? codecs[field.codec]?.normalizeSql : undefined;
    const before = field.columns.map(column => {
      const value = values.get(column);
      if (!value) throw new Error("复制审计列缺失");
      return value;
    });
    const after = normalize ? normalize(before, Object.fromEntries(values)) : before;
    for (const [index, column] of field.columns.entries()) {
      const value = after[index];
      if (!value) throw new Error("复制审计类型列数无效");
      values.set(column, field.jsonReferences ? normalizeJsonSql(value) : value);
    }
  }
  return canonicalJson(table.columns.map(column => values.get(column.name)));
}

/** 增列会给新字段补入不同的历史时钟。仅当原行和回放行按整组 codec 核对相等时才沿用原编码。 */
export function equivalentReplicaUpdates(
  db: Database.Database,
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  changes: readonly CapturedRow[]
): boolean {
  return changes.every(change => {
    if (change.operation !== "update") return false;
    const table = profile.tables.find(table => table.name === change.table);
    if (!table) return false;
    const keys = table.primaryKey.map(
      key => change.oldValues[table.columns.findIndex(column => column.name === key)]
    );
    if (keys.some(value => value === undefined)) return false;
    const original = db
      .prepare(
        `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(key => quoteIdentifier(key) + " IS ?").join(" AND ")}`
      )
      .get(...keys) as Record<string, NativeScalar> | undefined;
    if (!original) return false;
    const before = table.columns.map(column => sqlValue(original[column.name] ?? null));
    const after = before.map((value, i) => {
      const next = change.newValues[i];
      return next === undefined ? value : sqlValue(next);
    });
    return (
      normalizedMaterializedValues(table, codecs, before) ===
      normalizedMaterializedValues(table, codecs, after)
    );
  });
}

function sameScalar(expected: NativeScalar, actual: NativeScalar) {
  if (expected === actual) return typeof expected !== "number" || Number.isFinite(expected);
  if (!isReplicaBytes(expected) || !isReplicaBytes(actual) || expected.length !== actual.length)
    return false;
  for (let index = 0; index < expected.length; index++)
    if (expected[index] !== actual[index]) return false;
  return true;
}

/** 逐行原值核对，加上物理主键单射与全范围计数，证明全部事实恰好一一对应。 */
export function* auditStoredReplicaFacts(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: ReplicaRows,
  codecs: ReplicaCodecs,
  localScope?: ReplicaLocalScope,
  pages?: ReturnType<ReplicaRows["scanCurrentPages"]>
): Generator<number, LocalRows> {
  assertMaterializedScope(driver, profile, true);
  const proof = driver.scratch();
  const mismatch = (table: string) =>
    new Error(`检测到未进入复制事务的写入，保留本机数据并暂停覆盖: ${table}`);
  try {
    proof.db.exec(
      "PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-24576;CREATE TABLE expected(table_name TEXT NOT NULL,local_key BLOB NOT NULL,PRIMARY KEY(table_name,local_key)) WITHOUT ROWID"
    );
    const tables = new Map(profile.tables.map(table => [table.name, table]));
    const inserts = new Map<number, Database.Statement>();
    const counts = new Map<string, bigint>(),
      reads = new Map<string, Database.Statement>();
    const local = new LocalRows(driver.db, profile, codecs, undefined, localScope);
    // 只有私有临时库保持事务。开库分批让出线程时，来源连接由调用方复核。
    proof.db.exec("BEGIN");
    const bindings: IdentityBinding[] = [];
    for (const page of pages ??
      rows.scanCurrentPages(
        driver.pages ? 32 : 64,
        bindings,
        driver.pages ? 512 * 1024 : undefined
      )) {
      const physical = new PhysicalRows(profile, page, bindings, driver.db, codecs, {
        existingOnly: true,
        row: ref => rows.current(ref),
        binding: ref => rows.byReference(ref),
      });
      const keys = new Map<string, NativeScalar[]>();
      for (const row of page) {
        if (row.deleted) continue;
        const table = tables.get(row.ref.table);
        if (!table) throw new Error("复制核验事实表缺失");
        let read = reads.get(table.name);
        if (!read) {
          read = driver.db.prepare(
            `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
          );
          reads.set(table.name, read);
        }
        const actual = read.get(...physical.binding(row.ref).local.map(bindValue)) as
          | Record<string, NativeScalar>
          | undefined;
        if (!actual || local.isLocal(table, actual, undefined, true)) throw mismatch(table.name);
        // 相等的原值已经由物理映射核对类型，只有差异才需要 codec 规范化和二进制转码。
        const expected = physical.values(row);
        const identical = table.columns.every((column, index) => {
          const value = expected[index];
          return value !== undefined && sameScalar(value, actual[column.name] ?? null);
        });
        if (
          !identical &&
          normalizedMaterializedValues(table, codecs, expected.map(sqlValue)) !==
            normalizedMaterializedValues(
              table,
              codecs,
              table.columns.map(column => sqlValue(actual[column.name] ?? null))
            )
        )
          throw mismatch(table.name);
        const key = table.primaryKey.map(column => sqlValue(actual[column] ?? null));
        const addresses = keys.get(table.name) ?? [];
        addresses.push(table.name, encodeStoredKey(key));
        keys.set(table.name, addresses);
        counts.set(table.name, (counts.get(table.name) ?? 0n) + 1n);
      }
      // 唯一性由同一临时表跨页保证，批量插入减少 WASM 往返。
      for (const [name, addresses] of keys) {
        for (let offset = 0; offset < addresses.length; offset += 64) {
          const params = addresses.slice(offset, offset + 64);
          const count = params.length / 2;
          let insert = inserts.get(count);
          if (!insert) {
            insert = proof.db.prepare(
              "INSERT INTO expected VALUES" +
                Array(count).fill("(?,?)").join(",") +
                " ON CONFLICT DO NOTHING"
            );
            inserts.set(count, insert);
          }
          if (insert.run(...params).changes !== count) throw mismatch(name);
        }
      }
      yield page.length;
    }
    for (const table of profile.tables) {
      let actual = 0n;
      if (driver.pages) {
        // SQLite 的 count(*) 快路径会在一次 step 中同步读取整棵树。
        const rows = driver.db.prepare(`SELECT 1 FROM ${quoteIdentifier(table.name)}`).iterate();
        for (const value of rows) {
          if (!value) throw mismatch(table.name);
          if (++actual % 32n === 0n) yield 0;
        }
      } else {
        actual = driver.db
          .prepare(`SELECT count(*) FROM ${quoteIdentifier(table.name)}`)
          .pluck()
          .get() as bigint;
      }
      // 已证明事实主键单射；总数相等时无需再次遍历不可变流水。
      if (actual !== (counts.get(table.name) ?? 0n) && local.tables.has(table.name)) {
        actual = 0n;
        let visited = 0;
        for (const row of driver.db
          .prepare(`SELECT * FROM ${quoteIdentifier(table.name)}`)
          .iterate() as Iterable<Record<string, NativeScalar>>) {
          if (!local.isLocal(table, row)) actual++;
          if (driver.pages && ++visited % 8 === 0) yield 0;
        }
      }
      if (actual !== (counts.get(table.name) ?? 0n)) throw mismatch(table.name);
    }
    proof.db.exec("COMMIT");
    return local;
  } finally {
    proof.close();
  }
}
