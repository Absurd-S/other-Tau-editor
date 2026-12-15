import {
  canonicalJson,
  readObject,
  readFieldValue,
  readSqlValue,
  readJsonValueReferences,
  normalizeJsonSql,
  type SqlValue,
  type JsonReferenceDefinition,
  type FieldValue,
  type ReplicaValueCodec,
  type ReplicaSqlRow,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec } from "./replica-json-value";

/** 已有规范文档时只传投影标记，旧不透明快照保留原SQL值。 */
export function projectedValueReplicaCodec(
  slotColumn: string,
  definitions: readonly JsonReferenceDefinition[] = [],
  projectedSql: (row: ReplicaSqlRow) => boolean = row => row[slotColumn]?.kind === "text",
  projectedValue: SqlValue = { kind: "null" },
  extraColumns: readonly string[] = []
): ReplicaValueCodec {
  const register = jsonValueReplicaCodec();
  const marker: FieldValue = {
    kind: "values",
    values: [{ kind: "text", value: '{"projected":true}' }],
  };
  const read = (value: FieldValue) => {
    if (value.kind !== "values" || value.values.length !== 1 || value.values[0]?.kind !== "text")
      throw new Error("投影或快照字段无效");
    const raw = readObject(JSON.parse(value.values[0].value));
    if (raw.projected !== true && raw.projected !== false) throw new Error("投影或快照标记无效");
    return raw.projected === true
      ? { projected: true as const }
      : { projected: false as const, field: readFieldValue(raw.field) };
  };
  const encode = (field: FieldValue): FieldValue => ({
    kind: "values",
    values: [{ kind: "text", value: canonicalJson({ projected: false, field }) }],
  });
  const sql = (value: FieldValue): readonly SqlValue[] => {
    const state = read(value);
    if (state.projected) return [projectedValue];
    const raw = register.toSql(state.field)[0];
    if (raw?.kind !== "text") throw new Error("旧快照原SQL编码无效");
    return [readSqlValue(JSON.parse(raw.value))];
  };
  const normalized = (values: readonly SqlValue[]) => {
    if (!definitions.length) return values;
    const value = values[0];
    if (
      !value ||
      values.length !== 1 ||
      (value.kind !== "null" && (value.kind !== "text" || !Array.isArray(JSON.parse(value.value))))
    )
      throw new Error("旧白板页面清单格式无效，原材料保留");
    return [normalizeJsonSql(value)];
  };
  return {
    captureColumns: [slotColumn, ...extraColumns],
    projectedSql,
    fromSql(values, previous, context) {
      const projected = context.row !== undefined && projectedSql(context.row),
        before = previous && read(previous);
      if (before?.projected && !projected) throw new Error("旧快照转换须显式迁移，原材料保留");
      if (projected) return marker;
      if (values.length !== 1 || !values[0]) throw new Error("旧快照缺少原SQL值");
      return encode(
        register.fromSql(
          [{ kind: "text", value: canonicalJson(values[0]) }],
          before && !before.projected ? before.field : undefined,
          context
        )
      );
    },
    merge(left, right) {
      const a = read(left),
        b = read(right);
      return a.projected || b.projected ? marker : encode(register.merge(a.field, b.field));
    },
    toSql: sql,
    prepareSql: (values, row) => (row && projectedSql(row) ? [projectedValue] : normalized(values)),
    sqlReferences: values =>
      definitions.length && values[0]?.kind !== "null" ? [{ column: 0, definitions }] : [],
    references: value =>
      definitions.length ? readJsonValueReferences(sql(value)[0]!, definitions) : [],
    normalizeSql: (values, row) =>
      row && projectedSql(row) ? [projectedValue] : normalized(values),
  };
}
