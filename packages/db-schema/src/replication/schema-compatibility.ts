import { compatibleReplicaField } from "./profile-upgrade";
import type { ReplicationProfile, ReplicationTable } from "./profile";
import { canonicalSql, canonicalTableSql } from "./schema-shape";
import { canonicalJson } from "./value";

export function isReplicaConstantDefault(input: string): boolean {
  let expression = input.trim();
  while (expression.startsWith("(") && expression.endsWith(")"))
    expression = expression.slice(1, -1).trim();
  return /^(?:NULL|TRUE|FALSE|[+-]?(?:0x[0-9a-f]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)|'(?:[^']|'')*'|x'(?:[0-9a-f]{2})*')$/i.test(
    expression
  );
}

export interface ReplicaSchemaCompatibility {
  readonly kind: "unchanged" | "additive" | "breaking";
  readonly reasons: readonly string[];
}

const equal = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

/** 兼容性只允许新声明扩展；已有身份、合并、引用和SQL约束必须保持。 */
export function classifyReplicaSchemaChange(
  previous: ReplicationProfile,
  current: ReplicationProfile
): ReplicaSchemaCompatibility {
  if (previous.hash === current.hash) return { kind: "unchanged", reasons: [] };
  const reasons: string[] = [];
  const addedTables = new Set(
    current.tables
      .filter(table => !previous.tables.some(old => old.name === table.name))
      .map(table => table.name)
  );
  const names = [...new Set([...previous.tables, ...current.tables].map(table => table.name))];
  for (const old of previous.tables) {
    const next = current.tables.find(table => table.name === old.name);
    const reject = (part: string) => reasons.push(`${old.name}:${part}`);
    if (!next) {
      reject("removed-table");
      continue;
    }
    const semantics = (table: ReplicationTable) => ({
      ...Object.fromEntries(
        Object.entries(table).filter(
          ([key]) =>
            ![
              "sql",
              "columns",
              "fields",
              "groups",
              "indexes",
              "columnScopes",
              "columnDefaults",
            ].includes(key)
        )
      ),
      // 与指纹一样按 SQL 词法比较，跨平台换行不改变触发器语义。
      triggers: table.triggers.map(trigger => ({
        ...trigger,
        sql: canonicalSql(trigger.sql, names),
      })),
    });
    if (!equal(semantics(old), semantics(next))) reject("storage-contract");
    const existingColumns = new Set(old.columns.map(column => column.name));
    for (const key of ["columnScopes", "columnDefaults"] as const) {
      const existing = Object.fromEntries(
        Object.entries(next[key]).filter(([column]) => existingColumns.has(column))
      );
      if (!equal(old[key], existing)) reject(key);
    }
    for (const column of old.columns) {
      const target = next.columns.find(item => item.name === column.name);
      const shape = (value: typeof column) => ({
        ...value,
        type: canonicalSql(value.type),
        defaultValue: canonicalSql(value.defaultValue ?? "NULL"),
      });
      if (!target || !equal(shape(column), shape(target))) reject(`column:${column.name}`);
    }
    for (const field of old.fields)
      if (
        !compatibleReplicaField(
          field,
          next.fields.find(item => item.id === field.id),
          addedTables,
          () => false
        )
      )
        reject(`field:${field.id}`);
    const oldFields = new Set(old.fields.map(field => field.id));
    const groups = next.groups.filter(group => group.some(field => oldFields.has(field)));
    if (!equal(groups, old.groups)) reject("atomic-groups");
    const added = new Set(
      next.columns
        .filter(column => !old.columns.some(item => item.name === column.name))
        .map(column => column.name)
    );
    for (const field of next.fields.filter(field => !oldFields.has(field.id)))
      if (field.columns.some(column => !added.has(column))) reject(`reused-column:${field.id}`);
    const shape = (table: ReplicationTable) =>
      canonicalTableSql(table.sql, table.columns, names) as {
        declarations: readonly (readonly string[])[];
        suffix: readonly string[];
      };
    const before = shape(old),
      after = shape(next);
    const sqlName = (value: string) =>
      value.replace(/[A-Z]/g, character => character.toLowerCase());
    const addedSql = new Set([...added].map(sqlName));
    const declarations = after.declarations.filter(item => !addedSql.has(item[0] ?? ""));
    if (!equal(before, { ...after, declarations })) reject("sql-constraints");
    for (const column of next.columns.filter(column => added.has(column.name))) {
      const declaration = after.declarations.find(item => item[0] === sqlName(column.name));
      if (
        column.primaryKey ||
        (column.defaultValue !== null && !isReplicaConstantDefault(column.defaultValue)) ||
        (column.notNull &&
          (column.defaultValue === null || /^\(*\s*NULL\s*\)*$/i.test(column.defaultValue))) ||
        !equal(declaration ?? null, [sqlName(column.name), ...canonicalSql(column.type)])
      )
        reject(`unsafe-addition:${column.name}`);
    }
    const indexes = (table: ReplicationTable) =>
      table.indexes
        .filter(index => /^\s*CREATE\s+UNIQUE\b/i.test(index.sql))
        .map(index => ({ name: index.name, sql: canonicalSql(index.sql, names) }));
    if (!equal(indexes(old), indexes(next))) reject("unique-indexes");
  }
  return { kind: reasons.length ? "breaking" : "additive", reasons };
}

export function assertReplicaProtocolEpoch(
  previous: { readonly protocolEpoch: number; readonly profile: ReplicationProfile },
  current: { readonly protocolEpoch: number; readonly profile: ReplicationProfile }
): ReplicaSchemaCompatibility {
  for (const epoch of [previous.protocolEpoch, current.protocolEpoch])
    if (!Number.isSafeInteger(epoch) || epoch < 1)
      throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  const result = classifyReplicaSchemaChange(previous.profile, current.profile);
  if (
    current.protocolEpoch < previous.protocolEpoch ||
    (result.kind === "breaking" && current.protocolEpoch === previous.protocolEpoch)
  )
    throw new Error(`REPLICA_PROTOCOL_EPOCH_REQUIRED: ${result.reasons.join(",")}`);
  return result;
}
