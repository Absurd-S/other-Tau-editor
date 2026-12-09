import type Database from "better-sqlite3";
import { referenceKey, type RowReference } from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { ReplicaIdentities } from "./reference-storage";
import type { StoredReplicaRow } from "./row-encoding";
import { storedPayloadSizeSql } from "./stored-payload";
import { decodeStoredKey } from "./stored-values";
import { REPLICA_ROW_WITNESS_PREFIX } from "./row-witness";

export type ReplicaRowProjection = "baseline" | "COALESCE(materialized,baseline)" | "materialized";
type Pair = StoredReplicaRow & { baseline: Buffer | null; materialized: Buffer | null };
type Record = Pair & {
  id?: bigint;
  encoded?: Uint8Array;
  cursor?: string | bigint | Uint8Array;
  bytes?: bigint;
};
const legacyColumns = "row_key,table_name,global_key,birth";
const integerColumns = "i.row_key AS encoded,i.table_name,r.id";
const fromInteger = "replica_rows r JOIN replica_identity i ON i.id=r.id";
export function legacyReplicaRowsRange(table: string, key?: string): readonly [string, string] {
  const prefix = JSON.stringify(key === undefined ? [table] : [table, key]).slice(0, -1);
  return [prefix + ",", prefix + "-"];
}

/** 将本机布局与逻辑行编解码隔开，原捕获队列仍可按旧表示读取。 */
export class ReplicaRowRecords {
  readonly identities: ReplicaIdentities;
  constructor(readonly db: Database.Database) {
    this.identities = new ReplicaIdentities(db);
  }
  private get integer() {
    return this.identities.integerRows;
  }
  private statement(sql: string) {
    return this.identities.statement(sql);
  }
  private projection(value: ReplicaRowProjection) {
    return this.integer ? value.replace(/\b(materialized|baseline)\b/g, "r.$1") : value;
  }
  normalize(row: Record): StoredReplicaRow {
    if (!this.integer) return row;
    if (!row.encoded) throw new Error("复制引用材料缺失");
    const ref = this.identities.reference(row.encoded, row.table_name);
    return {
      ...row,
      row_key: referenceKey(ref),
      table_name: ref.table,
      global_key: ref.key,
      birth: ref.birth,
    };
  }
  get(ref: RowReference, projection: ReplicaRowProjection): StoredReplicaRow | undefined {
    const p = this.projection(projection);
    const value = this.integer
      ? this.statement(
          `SELECT ${integerColumns},${p} AS payload FROM ${fromInteger} WHERE i.row_key=? AND ${p} IS NOT NULL`
        ).get(this.identities.key(ref))
      : this.statement(
          `SELECT ${legacyColumns},${p} AS payload FROM replica_rows WHERE row_key=? AND ${p} IS NOT NULL`
        ).get(referenceKey(ref));
    return value ? this.normalize(value as Record) : undefined;
  }
  size(ref: RowReference, projection: ReplicaRowProjection): bigint | undefined {
    const p = this.projection(projection);
    return (
      this.integer
        ? this.statement(
            `SELECT length(${p}) FROM ${fromInteger} WHERE i.row_key=? AND ${p} IS NOT NULL`
          )
            .safeIntegers()
            .pluck()
            .get(this.identities.key(ref))
        : this.statement(
            `SELECT length(${p}) FROM replica_rows WHERE row_key=? AND ${p} IS NOT NULL`
          )
            .safeIntegers()
            .pluck()
            .get(referenceKey(ref))
    ) as bigint | undefined;
  }
  exists(ref: RowReference): boolean {
    return this.size(ref, "COALESCE(materialized,baseline)") !== undefined;
  }
  localKeys(table: string): readonly (readonly import("@tau/db-schema/replication").SqlValue[])[] {
    const sql = this.integer
      ? `SELECT i.local_key FROM ${fromInteger} WHERE i.table_name=? AND i.local_key IS NOT NULL AND COALESCE(r.materialized,r.baseline)IS NOT NULL`
      : "SELECT i.local_key FROM replica_identity i JOIN replica_rows r ON r.row_key=json_array(i.table_name,i.global_key,i.birth)WHERE i.table_name=?";
    return this.statement(sql).pluck().all(table).map(decodeStoredKey);
  }
  hasOnlyPhysicalWitnesses(table: string): boolean {
    if (
      this.statement("SELECT 1 FROM sqlite_schema WHERE name='replica_unknown_state'").get() &&
      this.statement("SELECT 1 FROM replica_unknown_state WHERE table_name=? LIMIT 1").get(table)
    )
      return false;
    const p = this.projection("COALESCE(materialized,baseline)"),
      scope = this.scope(table);
    return !this.statement(
      `SELECT 1 FROM ${this.integer ? fromInteger : "replica_rows"} WHERE ${p} IS NOT NULL${scope.sql} AND (typeof(${p})<>'blob' OR substr(${p},1,?)<>?) LIMIT 1`
    ).get(...scope.values, REPLICA_ROW_WITNESS_PREFIX.length, REPLICA_ROW_WITNESS_PREFIX);
  }
  pair(ref: RowReference): Pair | undefined {
    const value = this.integer
      ? this.statement(
          `SELECT ${integerColumns},r.baseline,r.materialized,COALESCE(r.materialized,r.baseline)AS payload FROM ${fromInteger} WHERE i.row_key=? AND COALESCE(r.materialized,r.baseline)IS NOT NULL`
        ).get(this.identities.key(ref))
      : this.statement(
          `SELECT ${legacyColumns},baseline,materialized,COALESCE(materialized,baseline)AS payload FROM replica_rows WHERE row_key=?`
        ).get(referenceKey(ref));
    return value ? (this.normalize(value as Record) as Pair) : undefined;
  }
  update(ref: RowReference, baseline: Buffer | null, materialized: Buffer | null): void {
    const address = this.identities.address(ref);
    if (address === undefined) return;
    this.statement(
      `UPDATE replica_rows SET baseline=?,materialized=? WHERE ${this.integer ? "id" : "row_key"}=?`
    ).run(baseline, materialized, address);
  }
  nextBaseline(): bigint {
    return this.integer
      ? (this.statement(
          "SELECT COALESCE(MAX(baseline_order)+1,0)FROM replica_rows WHERE baseline_order IS NOT NULL"
        )
          .safeIntegers()
          .pluck()
          .get() as bigint)
      : 0n;
  }
  restoreBaseline(ref: RowReference, bytes: Buffer | null): boolean {
    const address = this.identities.address(ref);
    if (address === undefined) return false;
    return (
      this.statement(
        this.integer
          ? "UPDATE replica_rows SET materialized=COALESCE(materialized,baseline),baseline=?,baseline_order=CASE WHEN ? IS NULL THEN NULL ELSE baseline_order END WHERE id=?"
          : "UPDATE replica_rows SET materialized=COALESCE(materialized,baseline),baseline=? WHERE row_key=?"
      ).run(...(this.integer ? [bytes, bytes, address] : [bytes, address])).changes === 1
    );
  }
  restoreBaselineOrder(scratch: Database.Database): void {
    if (!this.integer) return;
    scratch.exec(
      "CREATE TABLE baseline_order(row_key TEXT PRIMARY KEY NOT NULL,address INTEGER NOT NULL)WITHOUT ROWID"
    );
    try {
      const insert = scratch.prepare("INSERT INTO baseline_order VALUES(?,?)");
      for (const row of this.scan("baseline") as Iterable<Record>) {
        if (typeof row.id !== "bigint") throw new Error("复制基线地址损坏");
        insert.run(row.row_key, row.id);
      }
      this.db.exec("UPDATE replica_rows SET baseline_order=NULL");
      const update = this.statement("UPDATE replica_rows SET baseline_order=? WHERE id=?");
      let ordinal = 0n;
      for (const address of scratch
        .prepare("SELECT address FROM baseline_order ORDER BY row_key")
        .safeIntegers()
        .pluck()
        .iterate())
        update.run(ordinal++, address);
    } finally {
      scratch.exec("DROP TABLE baseline_order");
    }
  }
  write(
    ref: RowReference,
    kind: "baseline" | "materialized",
    bytes: Buffer | null,
    ordinal?: bigint
  ): void {
    if (this.integer) {
      const id = this.identities.address(ref, true);
      if (kind === "baseline")
        this.statement(
          "UPDATE replica_rows SET baseline=?,baseline_order=COALESCE(baseline_order,?) WHERE id=?"
        ).run(bytes, ordinal ?? this.nextBaseline(), id);
      else this.statement("UPDATE replica_rows SET materialized=? WHERE id=?").run(bytes, id);
    } else if (bytes === null) {
      this.statement(`UPDATE replica_rows SET ${kind}=NULL WHERE row_key=?`).run(referenceKey(ref));
    } else {
      this.statement(
        `INSERT INTO replica_rows(row_key,table_name,global_key,birth,${kind})VALUES(?,?,?,?,?) ON CONFLICT(row_key)DO UPDATE SET ${kind}=excluded.${kind}`
      ).run(referenceKey(ref), ref.table, ref.key, ref.birth, bytes);
    }
  }
  count(kind: "current" | "baseline"): number {
    const condition =
      kind === "baseline" ? "baseline IS NOT NULL" : "COALESCE(materialized,baseline)IS NOT NULL";
    const count = Number(
      this.statement(`SELECT count(*)FROM replica_rows WHERE ${condition}`).pluck().get()
    );
    if (!Number.isSafeInteger(count)) throw new Error("复制行数超出范围");
    return count;
  }
  private scope(table?: string, key?: string, skipLowerBound = false) {
    if (table === undefined) return { sql: "", values: [] };
    const range = this.integer
        ? this.identities.range(table, key)
        : legacyReplicaRowsRange(table, key),
      column = this.integer ? "i.row_key" : "row_key";
    return {
      sql: `${skipLowerBound ? "" : ` AND ${column}>=?`} AND ${column}<?`,
      values: skipLowerBound ? range.slice(1) : range,
    };
  }
  *scan(
    projection: ReplicaRowProjection,
    table?: string,
    key?: string,
    pair = false
  ): Generator<StoredReplicaRow> {
    const p = this.projection(projection),
      scope = this.scope(table, key);
    const sql = this.integer
      ? `SELECT ${integerColumns},${p} AS payload,${pair ? "r.baseline,r.materialized," : ""}${storedPayloadSizeSql(p)} AS bytes FROM ${fromInteger} WHERE ${p} IS NOT NULL${scope.sql}`
      : `SELECT ${legacyColumns},${p} AS payload,${pair ? "baseline,materialized," : ""}${storedPayloadSizeSql(p)} AS bytes FROM replica_rows WHERE ${p} IS NOT NULL${scope.sql}`;
    for (const row of this.statement(sql).iterate(...scope.values) as Iterable<Record>)
      yield this.normalize(row);
  }
  *pages(
    projection: ReplicaRowProjection,
    size: number,
    table?: string,
    key?: string,
    pair = false
  ): Generator<StoredReplicaRow[]> {
    if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error("复制分页大小无效");
    const p = this.projection(projection),
      from = this.integer ? fromInteger : "replica_rows";
    const order = this.integer
      ? projection === "baseline"
        ? "r.baseline_order"
        : "i.row_key"
      : "row_key";
    const address = this.integer ? "r.id" : "row_key";
    let cursor: string | bigint | Uint8Array | undefined;
    for (;;) {
      // 引用顺序内的续页已越过范围下界，保留双下界会使SQLite反复扫描前缀。
      const scope = this.scope(
        table,
        key,
        cursor !== undefined && (!this.integer || projection !== "baseline")
      );
      const values = [...scope.values, ...(cursor === undefined ? [] : [cursor])];
      const ordered =
        this.integer && projection === "baseline" ? " AND r.baseline_order IS NOT NULL" : "";
      const sql = `WITH candidates AS MATERIALIZED (
        SELECT ${address} AS address,${order} AS cursor,${storedPayloadSizeSql(p)} AS bytes FROM ${from}
        WHERE ${p} IS NOT NULL${ordered}${scope.sql}${cursor === undefined ? "" : ` AND ${order}>?`} ORDER BY ${order} LIMIT ${size}
      ),bounded AS (SELECT address,SUM(bytes+1)OVER(ORDER BY cursor)AS bytes FROM candidates)
      SELECT ${this.integer ? integerColumns + (pair ? ",r.baseline,r.materialized" : "") : legacyColumns + (pair ? ",baseline,materialized" : "")},${p} AS payload,${order} AS cursor FROM ${from}
      WHERE ${address} IN(SELECT address FROM bounded WHERE bytes<=${4 * 1024 * 1024 - 1} OR address=(SELECT address FROM candidates ORDER BY cursor LIMIT 1)) ORDER BY ${order}`;
      const page = this.statement(sql).all(...values) as Record[];
      if (!page.length) return;
      cursor = page.at(-1)?.cursor;
      yield page.map(row => this.normalize(row));
    }
  }
  created(): RowReference[] {
    if (this.integer)
      return (
        this.statement(
          `SELECT i.row_key AS encoded,i.table_name FROM ${fromInteger} WHERE r.baseline IS NULL AND r.materialized IS NOT NULL`
        ).all() as Record[]
      ).map(row => this.identities.reference(row.encoded!, row.table_name));
    return (
      this.statement(
        "SELECT table_name,global_key,birth FROM replica_rows WHERE baseline IS NULL"
      ).all() as Record[]
    ).map(row => ({ table: row.table_name, key: row.global_key, birth: row.birth }));
  }
  removeDerived(ref: RowReference): void {
    const address = this.identities.address(ref);
    if (address === undefined) return;
    this.statement(
      this.integer
        ? "UPDATE replica_rows SET materialized=NULL WHERE id=? AND baseline IS NULL"
        : "DELETE FROM replica_rows WHERE row_key=? AND baseline IS NULL"
    ).run(address);
  }
}
