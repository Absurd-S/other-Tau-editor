import type Database from "better-sqlite3";
import {
  canonicalJson,
  referenceKey,
  sqlValue,
  type LogicalRow,
  type ReplicaCodecs,
  type ReplicationProfile,
  type RowReference,
  type SqlValue,
  type Stamp,
  type TablePolicy,
} from "@tau/db-schema/replication";
import type { NativeScalar } from "./driver";
import { bindValue, type IdentityBinding } from "./physical";
import { quoteIdentifier } from "./catalog";
import { encodeReplicaSqlFields, replicaSqlReader } from "./sql-fields";

export interface ReplicaPhysicalIdentity {
  byReference(ref: RowReference): IdentityBinding | undefined;
  byReferences?(refs: readonly RowReference[]): IdentityBinding[];
  binding(table: string, key: readonly SqlValue[]): IdentityBinding | undefined;
}

type PageRow = { binding: IdentityBinding; values?: NativeScalar[] };

/** 只读重建无法证明的行继续使用完整逻辑载荷。 */
export class ReplicaPhysicalRows {
  private readonly readers = new Map<
    string,
    { statement: Database.Statement; decode: ReturnType<typeof replicaSqlReader>["decode"] }
  >();
  private readonly unknown: Database.Statement | undefined;
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile,
    private readonly codecs: ReplicaCodecs,
    private readonly policies: Readonly<Record<string, TablePolicy>>,
    private readonly identity: ReplicaPhysicalIdentity,
    private readonly pageRows?: ReadonlyMap<string, PageRow>
  ) {
    this.unknown = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='replica_unknown_state'")
      .get()
      ? db.prepare(
          "SELECT 1 FROM replica_unknown_state WHERE table_name=? AND global_key=? AND birth=? LIMIT 1"
        )
      : undefined;
  }
  page(refs: readonly RowReference[], budget = { bytes: 4 * 1024 * 1024 }): ReplicaPhysicalRows {
    if (refs.length > 1000) throw new Error("REPLICA_CAPACITY: 物理重建页超过预算");
    const bindings =
      this.identity.byReferences?.(refs) ??
      refs.flatMap(ref => {
        const binding = this.identity.byReference(ref);
        return binding ? [binding] : [];
      });
    const rows = new Map<string, PageRow>();
    for (const binding of bindings) rows.set(referenceKey(binding.ref), { binding });
    for (const table of this.profile.tables) {
      if (
        !table.appendOnly ||
        table.fields.some(
          field => field.codec && this.codecs[field.codec]?.physicalReconstruction !== true
        )
      )
        continue;
      const selected = bindings.filter(binding => binding.ref.table === table.name);
      if (!selected.length) continue;
      const sql = replicaSqlReader(this.db, table);
      const columns = table.primaryKey.map(column =>
        table.columns.findIndex(item => item.name === column)
      );
      const addresses = new Map(
        selected.map(binding => [canonicalJson(binding.local), binding.ref])
      );
      const size = Math.max(1, Math.floor(128 / table.primaryKey.length));
      for (let start = 0; start < selected.length; start += size) {
        const page = selected.slice(start, start + size);
        const predicate = `(${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")})`;
        const where = page.map(() => predicate).join(" OR ");
        const parameters = page.flatMap(binding => binding.local.map(bindValue));
        const sizes = table.columns
          .map(column => {
            const name = quoteIdentifier(column.name);
            return `CASE typeof(${name}) WHEN 'text' THEN octet_length(${name}) WHEN 'blob' THEN octet_length(${name}) ELSE 8 END`;
          })
          .join("+");
        const bytes = Number(
          this.db
            .prepare(
              `SELECT COALESCE(sum(${sizes}),0) FROM ${quoteIdentifier(table.name)} WHERE ${where}`
            )
            .pluck()
            .get(...parameters)
        );
        if (!Number.isSafeInteger(bytes) || bytes < 0)
          throw new Error("REPLICA_STORAGE_DAMAGED: 物理重建页大小损坏");
        if (bytes > budget.bytes) {
          for (const binding of page) rows.delete(referenceKey(binding.ref));
          continue;
        }
        budget.bytes -= bytes;
        const found = this.db
          .prepare(`${sql.select} WHERE ${where}`)
          .raw()
          .all(...parameters) as NativeScalar[][];
        for (const input of found) {
          const values = sql.decode(input);
          const ref = addresses.get(canonicalJson(columns.map(index => sqlValue(values[index]!))));
          if (!ref) throw new Error("REPLICA_STORAGE_DAMAGED: 物理重建页返回了其他身份");
          rows.get(referenceKey(ref))!.values = values;
        }
      }
    }
    return new ReplicaPhysicalRows(
      this.db,
      this.profile,
      this.codecs,
      this.policies,
      this.identity,
      rows
    );
  }
  reconstruct(ref: RowReference, lifecycle: Stamp, event: string): LogicalRow | undefined {
    const table = this.profile.tables.find(table => table.name === ref.table);
    if (
      !table?.appendOnly ||
      table.fields.some(
        field => field.codec && this.codecs[field.codec]?.physicalReconstruction !== true
      )
    )
      return;
    const cached = this.pageRows?.get(referenceKey(ref));
    const binding = cached?.binding ?? this.identity.byReference(ref);
    if (!binding) return;
    if (cached && !cached.values) return;
    let values = cached?.values;
    if (!values) {
      let reader = this.readers.get(table.name);
      if (!reader) {
        const sql = replicaSqlReader(this.db, table);
        reader = {
          statement: this.db
            .prepare(
              `${sql.select} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
            )
            .raw(),
          decode: sql.decode,
        };
        this.readers.set(table.name, reader);
      }
      const input = reader.statement.get(...binding.local.map(bindValue)) as
        | NativeScalar[]
        | undefined;
      if (!input) return;
      values = reader.decode(input);
    }
    const row = Object.fromEntries(
      table.columns.map((column, index) => [column.name, sqlValue(values[index]!)])
    );
    const fields = encodeReplicaSqlFields(
      this.profile,
      table,
      row,
      this.codecs,
      { ...lifecycle, event },
      (name, columns, values) => {
        const target = this.profile.tables.find(table => table.name === name);
        if (!target) throw new Error("物理行重建的引用表缺失");
        let key = values;
        if (canonicalJson(columns) !== canonicalJson(target.primaryKey)) {
          const physical = this.db
            .prepare(
              `SELECT ${target.primaryKey.map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(name)} WHERE ${columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
            )
            .raw()
            .get(...values.map(bindValue)) as NativeScalar[] | undefined;
          if (!physical) throw new Error("物理行重建的引用主键缺失");
          key = physical.map(sqlValue);
        }
        // SQLite整数主键的文本引用沿用捕获时的规范十进制转换。
        key = key.map((value, index) => {
          const column = target.columns.find(column => column.name === target.primaryKey[index]);
          if (column?.type.toUpperCase() !== "INTEGER" || value.kind !== "text") return value;
          if (!/^-?(0|[1-9][0-9]*)$/.test(value.value))
            throw new Error("整数历史目标要求规范十进制地址");
          return sqlValue(BigInt(value.value));
        });
        const targetBinding = this.identity.binding(name, key);
        if (!targetBinding) throw new Error("物理行重建的引用身份缺失");
        return targetBinding.ref;
      }
    );
    return {
      ref,
      deleted: false,
      lifecycle,
      lifecycleEvent: event,
      fields: Object.fromEntries(
        Object.entries(fields).map(([id, value]) => [id, { value, stamp: lifecycle, event }])
      ),
    };
  }
  proves(row: LogicalRow): boolean {
    if (
      row.deleted ||
      this.policies[row.ref.table]?.rowSnapshot !== "immutable-physical@1" ||
      this.unknown?.get(row.ref.table, row.ref.key, row.ref.birth) ||
      Object.values(row.fields).some(
        field =>
          field.sources !== undefined ||
          field.event !== row.lifecycleEvent ||
          canonicalJson(field.stamp) !== canonicalJson(row.lifecycle)
      )
    )
      return false;
    try {
      const restored = this.reconstruct(row.ref, row.lifecycle, row.lifecycleEvent);
      return restored !== undefined && canonicalJson(restored) === canonicalJson(row);
    } catch {
      return false;
    }
  }
}
