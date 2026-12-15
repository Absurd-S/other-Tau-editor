import {
  canonicalJson,
  encodeCodecSqlReferences,
  encodeJsonReferences,
  isEmptyReplicationReference,
  isReplicaConstantDefault,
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

/** 默认值在独立空SQLite中按真实亲和性求值，不触及原库或把非确定表达式猜成迁移规则。 */
export function prepareReplicaProfileUpgrade(
  driver: ReplicaDriver,
  previous: ReplicationProfile,
  next: ReplicationProfile,
  codecs: ReplicaCodecs = {}
) {
  const defaults = new Map<string, string>();
  let values: Map<string, Record<string, SqlValue>> | undefined;
  // 当前版本的输入不消耗历史默认值。路径先校验，首次转换需要新增列时再由 SQLite 求值。
  const evaluate = () => {
    const rows = new Map<string, Record<string, SqlValue>>();
    const scratch = driver.fork();
    try {
      for (const [table, sql] of defaults) {
        scratch.db.exec(sql);
        const row = scratch.db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).get() as Record<
          string,
          NativeScalar
        >;
        rows.set(
          table,
          Object.fromEntries(Object.entries(row).map(([key, value]) => [key, sqlValue(value)]))
        );
      }
      defaults.clear();
      return rows;
    } finally {
      scratch.close();
    }
  };
  const compatibleCodec = (before: string, after: string) =>
    codecs[after]?.wireCompatibleWith?.includes(before) === true;
  // 先核验已有契约，不能为了求默认值而接纳不支持的身份或字段变化。
  const upgrade = replicaProfileUpgrade(
    previous,
    next,
    (table, field, origin) => {
      const row = (values ??= evaluate()).get(table.name);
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
  const byName = new Map(next.tables.map(table => [table.name, table]));
  for (const old of previous.tables) {
    const table = byName.get(old.name);
    if (!table) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 原表缺失");
    const oldIds = new Set(old.fields.map(field => field.id));
    const columns = table.fields
      .filter(field => !oldIds.has(field.id))
      .flatMap(field => field.columns)
      .map(name => {
        const column = table.columns.find(column => column.name === name);
        if (!column) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 新列缺失");
        if (column.defaultValue !== null && !isReplicaConstantDefault(column.defaultValue))
          throw new Error(
            `REPLICA_PROFILE_MIGRATION_REQUIRED: 非常量默认值需要显式迁移: ${table.name}.${name}`
          );
        if (
          column.notNull &&
          (column.defaultValue === null || /^\(*\s*NULL\s*\)*$/i.test(column.defaultValue))
        )
          throw new Error(
            `REPLICA_PROFILE_MIGRATION_REQUIRED: 非空新列缺少默认值: ${table.name}.${name}`
          );
        return column;
      });
    if (!columns.length) continue;
    const name = quoteIdentifier(table.name);
    defaults.set(
      table.name,
      `CREATE TABLE ${name} (${columns.map(column => `${quoteIdentifier(column.name)} ${quoteIdentifier(column.type)}${column.notNull ? " NOT NULL" : ""}${column.defaultValue === null ? "" : ` DEFAULT ${column.defaultValue}`}`).join(",")});INSERT INTO ${name} DEFAULT VALUES`
    );
  }
  return upgrade;
}
