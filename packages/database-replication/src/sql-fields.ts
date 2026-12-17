import type Database from "better-sqlite3";
import {
  canonicalJson,
  codecSqlDefinitions,
  visitJsonReferences,
  type ReplicationField,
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
import { ReplicaReferenceMissing } from "./diagnostics";
import { Buffer, encodeUtf8 } from "./bytes";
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
      const expected = encoding === "UTF-8" ? encodeUtf8(value) : Buffer.from(value, "utf16le");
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
) => RowReference | undefined;

function fieldValues(field: ReplicationField, row: ReplicaSqlRow) {
  return field.columns.map(column => {
    const value = row[column];
    if (value === undefined) throw new Error("复制字段列缺失");
    return value;
  });
}

function referenceTarget(table: ReplicationTable, field: ReplicationField, row: ReplicaSqlRow) {
  const ref = field.reference;
  if (!ref) throw new Error("复制引用未声明");
  if (!ref.variants || !ref.discriminator) return ref.table;
  const target = selectSqlReferenceTarget(ref, row[ref.discriminator]);
  if (target === undefined)
    throw new Error(`多态引用类型未声明: ${table.name}.${ref.discriminator}`);
  return target;
}

function missing(
  table: ReplicationTable,
  field: ReplicationField,
  row: ReplicaSqlRow,
  target: string,
  values: readonly SqlValue[],
  sourceField = field.columns.join("+")
): never {
  throw new ReplicaReferenceMissing(
    table.name,
    sourceField,
    canonicalJson(table.primaryKey.map(column => row[column])),
    target,
    canonicalJson(values)
  );
}

/** 只验证物理目标。跨表身份尚未分配完毕，不能在扫描阶段尝试绑定。 */
export function checkBootstrapReferences(
  profile: ReplicationProfile,
  table: ReplicationTable,
  fields: readonly ReplicationField[],
  row: ReplicaSqlRow,
  codecs: ReplicaCodecs,
  exists: (name: string, columns: readonly string[], values: readonly SqlValue[]) => boolean
) {
  for (const field of fields) {
    const values = fieldValues(field, row);
    if (field.reference && !isEmptyReplicationReference(field, values)) {
      const target = referenceTarget(table, field, row);
      if (
        target &&
        field.reference.required !== false &&
        !exists(target, field.reference.columns, values)
      )
        missing(table, field, row, target, values);
      continue;
    }
    const visit =
      (column: number): Parameters<typeof visitJsonReferences>[2] =>
      (value, definition) => {
        if (definition.required === false) return;
        const target = replicationTable(profile, definition.targetTable);
        const key = [sqlValue(typeof value === "number" ? BigInt(value) : value)];
        if (!exists(target.name, target.primaryKey, key))
          missing(table, field, row, target.name, key, field.columns[column]);
      };
    if (field.jsonReferences && values[0])
      visitJsonReferences(values[0], field.jsonReferences, visit(0));
    const codec = field.codec && codecs[field.codec];
    if (!codec || !codec.sqlReferences) continue;
    const prepared = codec.prepareSql?.(values, row) ?? values;
    for (const group of codecSqlDefinitions(field, codec, prepared)) {
      const input = prepared[group.column];
      if (!input) throw new Error("存储类型的 SQL 引用列缺失");
      visitJsonReferences(input, group.definitions, visit(group.column));
    }
  }
}

/** 捕获和不可变物理行重建共用字段、codec及引用编码。 */
export function encodeReplicaSqlFields(
  profile: ReplicationProfile,
  table: ReplicationTable,
  row: ReplicaSqlRow,
  codecs: ReplicaCodecs,
  context: Parameters<ReplicaValueCodec["fromSql"]>[2],
  resolve: ReplicaSqlReferenceResolver,
  previous?: (field: string) => FieldValue | undefined,
  selected?: ReadonlySet<string>
): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = Object.create(null);
  for (const field of table.fields) {
    if (selected && !selected.has(field.id)) continue;
    const values = fieldValues(field, row);
    if (!field.reference || isEmptyReplicationReference(field, values)) {
      fields[field.id] = encodeSqlFieldValue(
        field,
        values,
        codecs,
        { ...context, row },
        (value, definition) => {
          const target = replicationTable(profile, definition.targetTable);
          const key = [sqlValue(typeof value === "number" ? BigInt(value) : value)];
          return (
            resolve(target.name, target.primaryKey, key, definition.required !== false) ??
            missing(table, field, row, target.name, key)
          );
        },
        field.codec ? previous?.(field.id) : undefined
      );
      continue;
    }
    const target = referenceTarget(table, field, row);
    if (!target) {
      fields[field.id] = { kind: "values", values };
      continue;
    }
    fields[field.id] = {
      kind: "reference",
      target:
        resolve(target, field.reference.columns, values, field.reference.required !== false) ??
        missing(table, field, row, target, values),
    };
  }
  return normalizeUnorderedReferences(table, fields);
}
