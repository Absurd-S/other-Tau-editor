import {
  canonicalJson,
  encodeCodecSqlReferences,
  encodeJsonReferences,
  isEmptyReplicationReference,
  replicaProfileUpgrade,
  sqlValue,
  withCodecValueReferences,
  type ReplicaCodecs,
  type ReplicationProfile,
  type SqlValue,
  type ValueReference,
} from "@tau/db-schema/replication";
import type { NativeScalar, ReplicaDriver } from "./driver";
import { quoteIdentifier } from "./catalog";

function constantDefault(input: string): boolean {
  let expression = input.trim();
  while (expression.startsWith("(") && expression.endsWith(")"))
    expression = expression.slice(1, -1).trim();
  return /^(?:NULL|TRUE|FALSE|[+-]?(?:0x[0-9a-f]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)|'(?:[^']|'')*'|x'(?:[0-9a-f]{2})*')$/i.test(
    expression
  );
}

/** 默认值在独立空SQLite中按真实亲和性求值，不触及原库或把非确定表达式猜成迁移规则。 */
export function prepareReplicaProfileUpgrade(
  driver: ReplicaDriver,
  previous: ReplicationProfile,
  next: ReplicationProfile,
  codecs: ReplicaCodecs = {}
) {
  const values = new Map<string, Record<string, SqlValue>>();
  const compatibleCodec = (before: string, after: string) =>
    codecs[after]?.wireCompatibleWith?.includes(before) === true;
  // 先核验已有契约，不能为了求默认值而接纳不支持的身份或字段变化。
  replicaProfileUpgrade(
    previous,
    next,
    () => {
      throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 默认值未准备");
    },
    compatibleCodec
  );
  const scratch = driver.fork();
  try {
    for (const old of previous.tables) {
      const table = next.tables.find(table => table.name === old.name);
      if (!table) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 原表缺失");
      const oldIds = new Set(old.fields.map(field => field.id));
      const columns = table.fields
        .filter(field => !oldIds.has(field.id))
        .flatMap(field => field.columns)
        .map(name => {
          const column = table.columns.find(column => column.name === name);
          if (!column) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 新列缺失");
          if (column.defaultValue !== null && !constantDefault(column.defaultValue))
            throw new Error(
              `REPLICA_PROFILE_MIGRATION_REQUIRED: 非常量默认值需要显式迁移: ${table.name}.${name}`
            );
          return column;
        });
      if (!columns.length) continue;
      const name = quoteIdentifier(table.name);
      scratch.db.exec(
        `CREATE TABLE ${name} (${columns.map(column => `${quoteIdentifier(column.name)} ${quoteIdentifier(column.type)}${column.notNull ? " NOT NULL" : ""}${column.defaultValue === null ? "" : ` DEFAULT ${column.defaultValue}`}`).join(",")});INSERT INTO ${name} DEFAULT VALUES`
      );
      const row = scratch.db.prepare(`SELECT * FROM ${name}`).get() as Record<string, NativeScalar>;
      values.set(
        table.name,
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key, sqlValue(value)]))
      );
    }
  } finally {
    scratch.close();
  }
  return replicaProfileUpgrade(
    previous,
    next,
    (table, field, origin) => {
      const row = values.get(table.name);
      let sql = field.columns.map(column => {
        const value = row?.[column];
        if (!value) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 新字段默认值缺失");
        return value;
      });
      const unresolved = (): never => {
        throw new Error(
          `REPLICA_PROFILE_MIGRATION_REQUIRED: 新引用需要拥有者迁移: ${table.name}.${field.id}`
        );
      };
      if (field.reference && !isEmptyReplicationReference(field, sql)) unresolved();
      let references: readonly ValueReference[] | undefined;
      if (field.jsonReferences) {
        const value = sql[0];
        if (sql.length !== 1 || !value) return unresolved();
        const encoded = encodeJsonReferences(value, field.jsonReferences, unresolved);
        sql = [encoded.value];
        references = encoded.references;
      }
      if (!field.codec)
        return { kind: "values", values: sql, ...(references ? { references } : {}) };
      const codec = codecs[field.codec];
      if (!codec) throw new Error(`复制合并类型未装配: ${field.codec}`);
      if (codec.prepareSql)
        throw new Error(
          `REPLICA_PROFILE_MIGRATION_REQUIRED: 依赖整行的类型需要显式迁移: ${table.name}.${field.id}`
        );
      if (codec.sqlReferences) sql = [...encodeCodecSqlReferences(field, codec, sql, unresolved)];
      const value = codec.fromSql(sql, undefined, {
        ...origin.stamp,
        event: origin.event,
        row,
      });
      if (
        value.kind !== "values" ||
        canonicalJson(codec.toSql(value)) !==
          canonicalJson(codec.normalizeSql ? codec.normalizeSql(sql, row) : sql)
      )
        throw new Error(
          `REPLICA_PROFILE_MIGRATION_REQUIRED: 新类型不能还原默认值: ${table.name}.${field.id}`
        );
      return field.codecReferences
        ? withCodecValueReferences(field, value, codecs)
        : { ...value, ...(references ? { references } : {}) };
    },
    compatibleCodec
  );
}
