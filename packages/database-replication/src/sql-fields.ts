import type Database from "better-sqlite3";
import {
  encodeSqlFieldValue,
  isEmptyReplicationReference,
  normalizeUnorderedReferences,
  replicationTable,
  selectSqlReferenceTarget,
  sqlValue,
  type FieldValue,
  type ReplicaCodecs,
  type ReplicaSqlRow,
  type ReplicaValueCodec,
  type ReplicationProfile,
  type ReplicationTable,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { quoteIdentifier } from "./catalog";
import type { NativeScalar } from "./driver";

const encodings = new WeakMap<Database.Database, string>();
export function replicaSqlEncoding(db: Database.Database): string {
  const known = encodings.get(db);
  if (known) return known;
  const encoding = db.pragma("encoding", { simple: true });
  if (!["UTF-8", "UTF-16le", "UTF-16be"].includes(String(encoding)))
    throw new Error("SQLite 文本编码不受支持，原始数据保留");
  encodings.set(db, String(encoding));
  return String(encoding);
}

export function replicaSqlReader(
  db: Database.Database,
  table: { readonly name: string; readonly columns: readonly { readonly name: string }[] }
) {
  const columns = table.columns.map(column => quoteIdentifier(column.name));
  const encoding = replicaSqlEncoding(db);
  const select = `SELECT ${[...columns, ...columns.map(column => `CASE WHEN typeof(${column})='text' THEN CAST(${column} AS BLOB) ELSE NULL END`)].join(",")} FROM ${quoteIdentifier(table.name)}`;
  const decode = (input: readonly NativeScalar[]): NativeScalar[] => {
    if (input.length !== columns.length * 2) throw new Error("捕获列结构不一致");
    const values = input.slice(0, columns.length);
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      if (typeof value !== "string") continue;
      sqlValue(value);
      const expected = Buffer.from(value, encoding === "UTF-8" ? "utf8" : "utf16le");
      if (encoding === "UTF-16be") expected.swap16();
      const original = input[columns.length + index];
      if (!Buffer.isBuffer(original) || !expected.equals(original))
        throw new Error("SQLite 文本不能无损编码，原始字节保留供恢复");
    }
    return values;
  };
  return { select, decode };
}

export type ReplicaSqlReferenceResolver = (
  table: string,
  columns: readonly string[],
  values: readonly SqlValue[],
  required: boolean
) => RowReference;

/** 捕获和不可变物理行重建共用字段、codec及引用编码。 */
export function encodeReplicaSqlFields(
  profile: ReplicationProfile,
  table: ReplicationTable,
  row: ReplicaSqlRow,
  codecs: ReplicaCodecs,
  context: Parameters<ReplicaValueCodec["fromSql"]>[2],
  resolve: ReplicaSqlReferenceResolver,
  previous?: (field: string) => FieldValue | undefined
): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = Object.create(null);
  for (const field of table.fields) {
    const values = field.columns.map(column => {
      const value = row[column];
      if (value === undefined) throw new Error("复制字段列缺失");
      return value;
    });
    if (!field.reference || isEmptyReplicationReference(field, values)) {
      fields[field.id] = encodeSqlFieldValue(
        field,
        values,
        codecs,
        { ...context, row },
        (value, definition) => {
          const target = replicationTable(profile, definition.targetTable);
          return resolve(
            target.name,
            target.primaryKey,
            [sqlValue(typeof value === "number" ? BigInt(value) : value)],
            definition.required !== false
          );
        },
        field.codec ? previous?.(field.id) : undefined
      );
      continue;
    }
    let target = field.reference.table;
    if (field.reference.variants && field.reference.discriminator) {
      const selected = selectSqlReferenceTarget(
        field.reference,
        row[field.reference.discriminator]
      );
      if (selected === undefined)
        throw new Error(`多态引用类型未声明: ${table.name}.${field.reference.discriminator}`);
      if (selected === null) {
        fields[field.id] = { kind: "values", values };
        continue;
      }
      target = selected;
    }
    fields[field.id] = {
      kind: "reference",
      target: resolve(target, field.reference.columns, values, field.reference.required !== false),
    };
  }
  return normalizeUnorderedReferences(table, fields);
}
