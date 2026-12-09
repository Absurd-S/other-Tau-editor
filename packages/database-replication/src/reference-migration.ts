import type Database from "better-sqlite3";
import { canonicalJson, referenceKey, type RowReference } from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import {
  ReplicaIdentities,
  usesIntegerReplicaRows,
  writeReplicaReferenceBasis,
  invalidateReplicaReferenceLayout,
} from "./reference-storage";
import {
  decodeStoredReference,
  encodeStoredReference,
  decodeStoredKey,
  encodeStoredKey,
} from "./stored-values";
import referenceSql from "@tau/db-schema/schema/replica-reference-storage.sql?raw";
import { replicaSqlReader } from "./sql-fields";
import type { NativeScalar } from "./driver";

const temporaryRows = "_tau_reference_rows",
  temporaryIdentity = "_tau_reference_identity";
const targetSql = referenceSql
  .replace(/\breplica_rows\b/g, temporaryRows)
  .replace(/\breplica_identity\b/g, temporaryIdentity);

type LegacyIdentity = {
  table_name: string;
  global_key: string;
  birth: string;
  local_key: Uint8Array;
};
type LegacyRow = LegacyIdentity & {
  row_key: string;
  baseline: Uint8Array | string | null;
  materialized: Uint8Array | string | null;
};
function reference(row: LegacyIdentity): RowReference {
  if ([row.table_name, row.global_key, row.birth].some(value => typeof value !== "string"))
    throw new Error("REPLICA_STORAGE_DAMAGED: 复制引用字段类型损坏，原材料保留");
  return { table: row.table_name, key: row.global_key, birth: row.birth };
}

/** 仅供已冻结开库、保全原捕获并持有迁移事务的宿主调用。 */
export function upgradeReplicaReferenceStorage(db: Database.Database): void {
  if (!db.inTransaction) throw new Error("复制引用布局升级需要开库事务");
  if (usesIntegerReplicaRows(db)) {
    new ReplicaIdentities(db);
    return;
  }
  for (const table of ["replica_capture_batches", "replica_capture_parts"]) {
    if (
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table) &&
      db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
    )
      throw new Error("REPLICA_CAPTURE_PENDING: 先按原布局确认捕获队列，原材料保留");
  }
  const allowed = {
    replica_rows: ["row_key", "table_name", "global_key", "birth", "baseline", "materialized"],
    replica_identity: ["table_name", "global_key", "birth", "local_key"],
  };
  for (const [table, names] of Object.entries(allowed)) {
    const columns = db.prepare(`SELECT name FROM pragma_table_xinfo('${table}')`).all() as {
      name: string;
    }[];
    if (!columns.length || columns.some(column => !names.includes(column.name)))
      throw new Error("REPLICA_STORAGE_DAMAGED: 私有元数据存在未知列，原材料保留");
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE tbl_name=? AND type IN('trigger','index')AND sql IS NOT NULL AND name<>'idx_replica_rows_entity'"
        )
        .get(table) ||
      db.prepare("SELECT 1 FROM temp.sqlite_schema WHERE tbl_name=? AND type='trigger'").get(table)
    )
      throw new Error("REPLICA_STORAGE_DAMAGED: 私有元数据存在未知约束，原材料保留");
  }
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema m JOIN pragma_foreign_key_list(m.name) f WHERE m.type='table' AND f.\"table\" IN('replica_rows','replica_identity') LIMIT 1"
      )
      .get()
  )
    throw new Error("REPLICA_STORAGE_DAMAGED: 私有元数据存在外部外键，原材料保留");
  const birth = db
    .prepare(
      "SELECT birth FROM replica_identity GROUP BY birth ORDER BY count(*)DESC,birth LIMIT 1"
    )
    .pluck()
    .get();
  const tables = db
    .prepare(
      "SELECT table_name FROM replica_identity UNION SELECT table_name FROM replica_rows ORDER BY table_name"
    )
    .pluck()
    .all() as string[];
  const basis = { sharedBirth: typeof birth === "string" ? birth : "", tables };
  writeReplicaReferenceBasis(db, basis);
  const legacy = Number(db.pragma("legacy_alter_table", { simple: true }));
  const foreignKeys = Number(db.pragma("foreign_keys", { simple: true }));
  db.pragma("legacy_alter_table=ON");
  try {
    db.exec(
      foreignKeys
        ? targetSql
        : targetSql.replace(`REFERENCES ${temporaryRows}(id)`, "REFERENCES replica_rows(id)")
    );
    const allocate = db.prepare(`INSERT INTO ${temporaryRows} DEFAULT VALUES`).safeIntegers();
    const insertIdentity = db.prepare(
      `INSERT INTO ${temporaryIdentity}(row_key,id,table_name,local_key)VALUES(?,?,?,?)`
    );
    const pack = (ref: RowReference) => {
      const key = encodeStoredReference(ref, basis);
      if (canonicalJson(decodeStoredReference(key, basis)) !== canonicalJson(ref))
        throw new Error("REPLICA_STORAGE_DAMAGED: 复制引用不能无损转换，原材料保留");
      return key;
    };
    const identityReader = replicaSqlReader(db, {
      name: "replica_identity",
      columns: allowed.replica_identity.map(name => ({ name })),
    });
    const rowReader = replicaSqlReader(db, {
      name: "replica_rows",
      columns: allowed.replica_rows.map(name => ({ name })),
    });
    const decode = <T>(
      values: NativeScalar[],
      names: readonly string[],
      read: ReturnType<typeof replicaSqlReader>
    ): T =>
      Object.fromEntries(read.decode(values).map((value, index) => [names[index], value])) as T;
    const identitySql = identityReader.select;
    const nextIdentity = db
      .prepare(
        `${identitySql} WHERE(table_name,global_key,birth)>(?,?,?)ORDER BY table_name,global_key,birth LIMIT 64`
      )
      .raw();
    let identities = db
      .prepare(`${identitySql} ORDER BY table_name,global_key,birth LIMIT 64`)
      .raw()
      .all() as NativeScalar[][];
    while (identities.length) {
      for (const input of identities) {
        const row = decode<LegacyIdentity>(input, allowed.replica_identity, identityReader);
        const id = allocate.run().lastInsertRowid;
        const values = decodeStoredKey(row.local_key),
          local = encodeStoredKey(values);
        if (canonicalJson(decodeStoredKey(local)) !== canonicalJson(values))
          throw new Error("REPLICA_STORAGE_DAMAGED: 本机键不能无损转换，原材料保留");
        insertIdentity.run(pack(reference(row)), id, row.table_name, local);
      }
      const last = decode<LegacyIdentity>(
        identities.at(-1)!,
        allowed.replica_identity,
        identityReader
      );
      identities = nextIdentity.all(
        last.table_name,
        last.global_key,
        last.birth
      ) as NativeScalar[][];
    }
    const rowSql = rowReader.select;
    const nextRow = db.prepare(`${rowSql} WHERE row_key>? ORDER BY row_key LIMIT 1`).raw();
    const find = db
      .prepare(`SELECT id FROM ${temporaryIdentity} WHERE row_key=?`)
      .safeIntegers()
      .pluck();
    const update = db.prepare(
      `UPDATE ${temporaryRows} SET baseline=?,materialized=?,baseline_order=? WHERE id=?`
    );
    let input = db.prepare(`${rowSql} ORDER BY row_key LIMIT 1`).raw().get() as
        | NativeScalar[]
        | undefined,
      ordinal = 0n;
    while (input) {
      const row = decode<LegacyRow>(input, allowed.replica_rows, rowReader);
      const ref = reference(row),
        key = pack(ref);
      if (row.row_key !== referenceKey(ref))
        throw new Error("REPLICA_STORAGE_DAMAGED: 复制行与引用不一致，原材料保留");
      let id = find.get(key);
      if (id === undefined) {
        id = allocate.run().lastInsertRowid;
        insertIdentity.run(key, id, ref.table, null);
      }
      update.run(
        typeof row.baseline === "string" || row.baseline === null
          ? row.baseline
          : Buffer.from(row.baseline),
        typeof row.materialized === "string" || row.materialized === null
          ? row.materialized
          : Buffer.from(row.materialized),
        row.baseline === null ? null : ordinal++,
        id
      );
      input = nextRow.get(row.row_key) as NativeScalar[] | undefined;
    }
    db.exec(`DROP TABLE replica_identity;DROP TABLE replica_rows;
      ALTER TABLE ${temporaryRows} RENAME TO replica_rows;
      ALTER TABLE ${temporaryIdentity} RENAME TO replica_identity;`);
    if (db.prepare("PRAGMA foreign_key_check(replica_identity)").get())
      throw new Error("REPLICA_STORAGE_DAMAGED: 复制引用升级未通过外键核验");
  } finally {
    invalidateReplicaReferenceLayout(db);
    db.pragma(`legacy_alter_table=${legacy}`);
  }
}
