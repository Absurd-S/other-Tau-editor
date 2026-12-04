import {
  canonicalJson,
  readFieldValue,
  readObject,
  readText,
  type FieldValue,
  type ReplicaSqlRow,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec } from "./replica-json-value";

/** 按相邻声明选择集合，其余键按原文本整体竞争。 */
export function keyedTextReplicaCodec(
  column: string,
  setKeys: readonly string[],
  set: ReplicaValueCodec
): ReplicaValueCodec {
  const register = jsonValueReplicaCodec();
  const selected = (key: string) => (setKeys.includes(key) ? set : register);
  const text = (values: readonly SqlValue[]) => {
    if (values.length !== 1 || values[0]?.kind !== "text")
      throw new Error("键值偏好要求单列原文本");
    return values[0].value;
  };
  const keyFor = (row: ReplicaSqlRow | undefined) => {
    const key = row?.[column];
    if (key?.kind !== "text") throw new Error("键值偏好缺少文本键");
    return key.value;
  };
  const input = (key: string, values: readonly SqlValue[]): readonly SqlValue[] => {
    const raw = text(values);
    if (!setKeys.includes(key)) return [{ kind: "text", value: JSON.stringify(raw) }];
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items) || items.some(item => typeof item !== "string"))
      throw new Error("键值偏好的集合成员必须是文本");
    return values;
  };
  const encode = (key: string, field: FieldValue): FieldValue => ({
    kind: "values",
    values: [{ kind: "text", value: canonicalJson({ key, field }) }],
  });
  const decode = (value: FieldValue) => {
    if (value.kind !== "values") throw new Error("键值偏好不能使用整列引用");
    const state = readObject(JSON.parse(text(value.values)));
    return { key: readText(state.key), field: readFieldValue(state.field) };
  };
  return {
    fromSql(values, previous, context) {
      const key = keyFor(context.row),
        before = previous && decode(previous);
      if (before && before.key !== key) throw new Error("键值偏好不能改变所属键");
      return encode(key, selected(key).fromSql(input(key, values), before?.field, context));
    },
    toSql(value) {
      const { key, field } = decode(value),
        values = selected(key).toSql(field);
      if (setKeys.includes(key)) {
        input(key, values);
        return values;
      }
      const raw: unknown = JSON.parse(text(values));
      if (typeof raw !== "string") throw new Error("键值偏好原文本无效");
      return [{ kind: "text", value: raw }];
    },
    merge(left, right) {
      const a = decode(left),
        b = decode(right);
      if (a.key !== b.key) throw new Error("不能合并不同偏好键");
      return encode(a.key, selected(a.key).merge(a.field, b.field));
    },
    normalizeSql(values, row) {
      const key = keyFor(row);
      input(key, values);
      return setKeys.includes(key) ? set.normalizeSql!(values) : values;
    },
  };
}
