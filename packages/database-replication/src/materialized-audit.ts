import {
  canonicalJson,
  normalizeJsonSql,
  sqlValue,
  type ReplicaCodecs,
  type ReplicationProfile,
  type ReplicationTable,
  type SqlValue,
} from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { quoteIdentifier } from "./catalog";
import { ChunkedBlobVerifier } from "./chunked-blobs";
import { createHash } from "./crypto";
import type { NativeScalar, ReplicaDriver } from "./driver";
import { validateReplicaHierarchies } from "./hierarchy";
import { LocalRows } from "./local-rows";
import { PhysicalRows } from "./physical";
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

/** 完整冷核验逐页检查，摘要多重集存于同后端私有临时库，不展开全库逻辑行。 */
export function assertStoredReplicaFacts(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: ReplicaRows,
  codecs: ReplicaCodecs
): void {
  assertMaterializedScope(driver, profile, true);
  const proof = driver.scratch();
  const mismatch = (table: string) =>
    new Error(`检测到未进入复制事务的写入，保留本机数据并暂停覆盖: ${table}`);
  const digest = (table: ReplicationTable, values: readonly SqlValue[]) =>
    Buffer.from(
      createHash("sha256")
        .update(normalizedMaterializedValues(table, codecs, values))
        .digest("hex"),
      "hex"
    );
  try {
    proof.db.exec(
      "PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-8192;CREATE TABLE expected(table_name TEXT NOT NULL,digest BLOB NOT NULL,remaining INTEGER NOT NULL,PRIMARY KEY(table_name,digest)) WITHOUT ROWID"
    );
    const tables = new Map(profile.tables.map(table => [table.name, table]));
    const insert = proof.db.prepare(
      "INSERT INTO expected VALUES(?,?,1) ON CONFLICT(table_name,digest) DO UPDATE SET remaining=remaining+1"
    );
    const remove = proof.db.prepare(
      "UPDATE expected SET remaining=remaining-1 WHERE table_name=? AND digest=? AND remaining>0"
    );
    proof.db.transaction(() => {
      for (const page of rows.currentPages(64)) {
        const physical = new PhysicalRows(profile, page, [], driver.db, codecs, {
          existingOnly: true,
          row: ref => rows.current(ref),
          binding: ref => rows.byReference(ref),
        });
        for (const row of page) {
          if (row.deleted) continue;
          const table = tables.get(row.ref.table);
          if (!table) throw new Error("复制核验事实表缺失");
          insert.run(table.name, digest(table, physical.values(row).map(sqlValue)));
        }
      }
      const local = new LocalRows(driver.db, profile, codecs);
      for (const table of profile.tables)
        for (const row of driver.db
          .prepare(`SELECT * FROM ${quoteIdentifier(table.name)}`)
          .iterate() as Iterable<Record<string, NativeScalar>>) {
          if (local.isLocal(table, row)) continue;
          const values = table.columns.map(column => sqlValue(row[column.name] ?? null));
          if (remove.run(table.name, digest(table, values)).changes !== 1)
            throw mismatch(table.name);
        }
      const missing = proof.db
        .prepare("SELECT table_name FROM expected WHERE remaining<>0 LIMIT 1")
        .pluck()
        .get();
      if (typeof missing === "string") throw mismatch(missing);
    })();
  } finally {
    proof.close();
  }
}
