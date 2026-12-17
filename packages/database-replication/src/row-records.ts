import { referenceKey, type RowReference, type SqlValue } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { Buffer } from "./bytes";
import { ReplicaIdentities } from "./reference-storage";
import type { StoredReplicaRow } from "./row-encoding";
import { REPLICA_ROW_WITNESS_PREFIX } from "./row-witness";
import { storedPayloadSizeSql } from "./stored-payload";
import { decodeStoredKey, encodeStoredKey } from "./stored-values";
export type ReplicaRowProjection = "baseline" | "COALESCE(materialized,baseline)" | "materialized";
type Pair = StoredReplicaRow & {
  baseline: Buffer | null;
  materialized: Buffer | null;
};
type Record = Pair & {
  id?: bigint;
  encoded?: Uint8Array;
  cursor?: string | bigint | Uint8Array;
  bytes?: bigint;
};
const integerColumns = "i.row_key AS encoded,i.table_name,r.id";
const fromInteger = "replica_rows r JOIN replica_identity i ON i.id=r.id";
/** 将紧凑本机布局与逻辑行编解码隔开。 */
export class ReplicaRowRecords {
  readonly identities: ReplicaIdentities;
  constructor(readonly db: Database.Database) {
    this.identities = new ReplicaIdentities(db);
  }
  private statement(sql: string) {
    return this.identities.statement(sql);
  }
  private projection(value: ReplicaRowProjection) {
    return value.replace(/\b(materialized|baseline)\b/g, "r.$1");
  }
  normalize(row: Record): StoredReplicaRow {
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
    if (!this.identities.initialized) return;
    const p = this.projection(projection);
    const value = this.statement(
      `SELECT ${integerColumns},${p} AS payload FROM ${fromInteger} WHERE i.row_key=? AND ${p} IS NOT NULL`
    ).get(this.identities.key(ref));
    return value ? this.normalize(value as Record) : undefined;
  }
  size(ref: RowReference, projection: ReplicaRowProjection): bigint | undefined {
    if (!this.identities.initialized) return;
    const p = this.projection(projection);
    return this.statement(
      `SELECT length(${p}) FROM ${fromInteger} WHERE i.row_key=? AND ${p} IS NOT NULL`
    )
      .safeIntegers()
      .pluck()
      .get(this.identities.key(ref)) as bigint | undefined;
  }
  exists(ref: RowReference): boolean {
    return this.size(ref, "COALESCE(materialized,baseline)") !== undefined;
  }
  hasMaterializedBinding(table: string, key: readonly SqlValue[]): boolean {
    if (!this.identities.initialized) return false;
    // 绑定和逻辑行在同一快照内联查，仍解码校验表名、校验和与规范地址。
    const row = this.statement(
      `SELECT i.row_key, r.materialized IS NOT NULL OR r.baseline IS NOT NULL
       FROM replica_identity i LEFT JOIN replica_rows r ON r.id=i.id
       WHERE i.table_name=? AND i.local_key=?`
    )
      .raw()
      .get(table, encodeStoredKey(key)) as [Uint8Array, number | bigint] | undefined;
    if (!row) return false;
    const ref = this.identities.reference(row[0], table);
    return this.identities.key(ref).equals(row[0]) ? Boolean(row[1]) : this.exists(ref);
  }
  localKeys(table: string): readonly (readonly import("@tau/db-schema/replication").SqlValue[])[] {
    const sql = `SELECT i.local_key FROM ${fromInteger} WHERE i.table_name=? AND i.local_key IS NOT NULL AND COALESCE(r.materialized,r.baseline)IS NOT NULL`;
    return this.statement(sql).pluck().all(table).map(decodeStoredKey);
  }
  hasOnlyPhysicalWitnesses(table: string): boolean {
    if (!this.identities.initialized) return true;
    if (
      this.statement("SELECT 1 FROM sqlite_schema WHERE name='replica_unknown_state'").get() &&
      this.statement("SELECT 1 FROM replica_unknown_state WHERE table_name=? LIMIT 1").get(table)
    )
      return false;
    const p = this.projection("COALESCE(materialized,baseline)"),
      scope = this.scope(table);
    return !this.statement(
      `SELECT 1 FROM ${fromInteger} WHERE ${p} IS NOT NULL${scope.sql} AND (typeof(${p})<>'blob' OR substr(${p},1,?)<>?) LIMIT 1`
    ).get(...scope.values, REPLICA_ROW_WITNESS_PREFIX.length, REPLICA_ROW_WITNESS_PREFIX);
  }
  pair(ref: RowReference, witnessOnly = false): Pair | undefined {
    if (!this.identities.initialized) return;
    const filter = witnessOnly
      ? " AND (substr(r.baseline,1,2)=? OR substr(r.materialized,1,2)=?)"
      : "";
    const magic = REPLICA_ROW_WITNESS_PREFIX.subarray(0, 2);
    const value = this.statement(
      `SELECT ${integerColumns},r.baseline,r.materialized FROM ${fromInteger} WHERE i.row_key=? AND COALESCE(r.materialized,r.baseline)IS NOT NULL${filter}`
    ).get(this.identities.key(ref), ...(witnessOnly ? [magic, magic] : [])) as Record | undefined;
    if (!value) return;
    const payload = value.materialized ?? value.baseline;
    if (payload) return this.normalize({ ...value, payload }) as Pair;
  }
  update(ref: RowReference, baseline: Buffer | null, materialized: Buffer | null): void {
    const address = this.identities.address(ref);
    if (address === undefined) return;
    this.statement(`UPDATE replica_rows SET baseline=?,materialized=? WHERE ${"id"}=?`).run(
      baseline,
      materialized,
      address
    );
  }
  nextBaseline(): bigint {
    return this.statement(
      "SELECT COALESCE(MAX(baseline_order)+1,0)FROM replica_rows WHERE baseline_order IS NOT NULL"
    )
      .safeIntegers()
      .pluck()
      .get() as bigint;
  }
  restoreBaseline(ref: RowReference, bytes: Buffer | null): boolean {
    const address = this.identities.address(ref);
    if (address === undefined) return false;
    return (
      this.statement(
        "UPDATE replica_rows SET materialized=COALESCE(materialized,baseline),baseline=?,baseline_order=CASE WHEN ? IS NULL THEN NULL ELSE baseline_order END WHERE id=?"
      ).run(...[bytes, bytes, address]).changes === 1
    );
  }
  write(
    ref: RowReference,
    kind: "baseline" | "materialized",
    bytes: Buffer | null,
    ordinal?: bigint
  ): void {
    {
      const id = this.identities.address(ref, true);
      if (kind === "baseline")
        this.statement(
          "UPDATE replica_rows SET baseline=?,baseline_order=COALESCE(baseline_order,?) WHERE id=?"
        ).run(bytes, ordinal ?? this.nextBaseline(), id);
      else this.statement("UPDATE replica_rows SET materialized=? WHERE id=?").run(bytes, id);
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
    const range = this.identities.range(table, key),
      column = "i.row_key";
    return {
      sql: `${skipLowerBound ? "" : ` AND ${column}>=?`} AND ${column}<?`,
      values: skipLowerBound ? range.slice(1) : range,
    };
  }
  *scan(
    projection: ReplicaRowProjection,
    table?: string,
    key?: string,
    pair = false,
    withBinding = false,
    cursor?: { after?: bigint }
  ): Generator<StoredReplicaRow & { local_key?: Uint8Array | null }> {
    if (!this.identities.initialized) return;
    const p = this.projection(projection),
      scope = this.scope(table, key);
    const order = cursor
      ? cursor.after === undefined
        ? " ORDER BY r.id"
        : " AND r.id>? ORDER BY r.id"
      : "";
    const values = cursor?.after === undefined ? scope.values : [...scope.values, cursor.after];
    const sql = `SELECT ${integerColumns},${withBinding ? "i.local_key," : ""}${p} AS payload,${pair ? "r.baseline,r.materialized," : ""}${storedPayloadSizeSql(p)} AS bytes FROM ${fromInteger} WHERE ${p} IS NOT NULL${scope.sql}${order}`;
    for (const row of this.statement(sql).iterate(...values) as Iterable<Record>)
      yield this.normalize(row);
  }
  *pages(
    projection: ReplicaRowProjection | "rollupBaseline" | "rollupCreated",
    size: number,
    table?: string,
    key?: string,
    pair = false
  ): Generator<StoredReplicaRow[]> {
    if (!this.identities.initialized) return;
    if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error("复制分页大小无效");
    const byBaseline = projection === "baseline" || projection === "rollupBaseline";
    const p = this.projection(
      projection === "rollupBaseline" || projection === "rollupCreated"
        ? "COALESCE(materialized,baseline)"
        : projection
    );
    const order = byBaseline ? "r.baseline_order" : "i.row_key";
    const address = "r.id";
    let cursor: string | bigint | Uint8Array | undefined;
    for (;;) {
      // 引用顺序内的续页已越过范围下界，保留双下界会使SQLite反复扫描前缀。
      const scope = this.scope(table, key, cursor !== undefined && !byBaseline);
      const values = [...scope.values, ...(cursor === undefined ? [] : [cursor])];
      const ordered = byBaseline
        ? " AND r.baseline_order IS NOT NULL"
        : projection === "rollupCreated"
          ? " AND r.baseline IS NULL"
          : "";
      const sql = `WITH candidates AS MATERIALIZED (
        SELECT ${address} AS address,${order} AS cursor,${storedPayloadSizeSql(p)} AS bytes FROM ${fromInteger}
        WHERE ${p} IS NOT NULL${ordered}${scope.sql}${cursor === undefined ? "" : ` AND ${order}>?`} ORDER BY ${order} LIMIT ${size}
      ),bounded AS (SELECT address,SUM(bytes+1)OVER(ORDER BY cursor)AS bytes FROM candidates)
      SELECT ${integerColumns + (pair ? ",r.baseline,r.materialized" : "")},${p} AS payload,${order} AS cursor FROM ${fromInteger}
      WHERE ${address} IN(SELECT address FROM bounded WHERE bytes<=${4 * 1024 * 1024 - 1} OR address=(SELECT address FROM candidates ORDER BY cursor LIMIT 1)) ORDER BY ${order}`;
      const page = this.statement(sql).all(...values) as Record[];
      if (!page.length) return;
      cursor = page.at(-1)?.cursor;
      yield page.map(row => this.normalize(row));
    }
  }
  created(): RowReference[] {
    return (
      this.statement(
        `SELECT i.row_key AS encoded,i.table_name FROM ${fromInteger} WHERE r.baseline IS NULL AND r.materialized IS NOT NULL`
      ).all() as Record[]
    ).map(row => this.identities.reference(row.encoded!, row.table_name));
  }
  removeDerived(ref: RowReference): void {
    const address = this.identities.address(ref);
    if (address === undefined) return;
    this.statement("UPDATE replica_rows SET materialized=NULL WHERE id=? AND baseline IS NULL").run(
      address
    );
  }
}
