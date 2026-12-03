import {
  canonicalJson,
  readSqlValue,
  resourceReferenceId,
  resourceValueReference,
  type FieldValue,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec, readReplicaJson } from "./replica-json-value";

function source(value: unknown): readonly SqlValue[] {
  if (!Array.isArray(value) || !value.length) throw new Error("文件来源字段缺少资源");
  const values = value.map(readSqlValue);
  const reference = values[0];
  if (reference?.kind !== "text") throw new Error("文件来源尚未保全为资料库资源");
  resourceReferenceId(reference.value);
  return values;
}

const register = jsonValueReplicaCodec(value => {
  source(value);
});
function inner(value: FieldValue): FieldValue {
  if (
    value.kind !== "values" ||
    !value.values.length ||
    value.values.slice(1).some(item => item.kind !== "null")
  )
    throw new Error("文件来源寄存器列数无效");
  return { kind: "values", values: [value.values[0]] };
}
function packed(value: FieldValue, width: number): FieldValue {
  if (value.kind !== "values" || value.values.length !== 1)
    throw new Error("文件来源寄存器格式无效");
  return {
    kind: "values",
    values: [
      value.values[0],
      ...Array.from({ length: width - 1 }, () => ({ kind: "null" as const })),
    ],
  };
}
function decode(value: FieldValue): readonly SqlValue[] {
  const sql = register.toSql(inner(value))[0];
  if (sql?.kind !== "text") throw new Error("文件来源寄存器格式无效");
  const values = source(readReplicaJson(sql.value));
  if (value.kind !== "values" || values.length !== value.values.length)
    throw new Error("文件来源寄存器列数无效");
  return values;
}

/** 首列是内容寻址资源，其余来源属性随同一个版本竞争，不拼出另一份文件来源。 */
export const resourceSourceReplicaCodec: ReplicaValueCodec = {
  fromSql(values, previous, context) {
    return packed(
      register.fromSql(
        [{ kind: "text", value: canonicalJson(source(values)) }],
        previous && inner(previous),
        context
      ),
      values.length
    );
  },
  toSql: decode,
  merge(left, right) {
    const before = decode(left),
      after = decode(right);
    if (before.length !== after.length) throw new Error("文件来源寄存器列数无效");
    return packed(register.merge(inner(left), inner(right)), before.length);
  },
  normalizeSql: source,
  references(value) {
    const reference = decode(value)[0];
    if (reference?.kind !== "text") throw new Error("文件来源缺少资源身份");
    return [resourceValueReference(reference.value)];
  },
};
