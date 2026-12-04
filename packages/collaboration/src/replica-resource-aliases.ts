import {
  canonicalJson,
  readObject,
  resourceValueReference,
  type ReplicaValueCodec,
  type SqlValue,
  type FieldValue,
} from "@tau/db-schema/replication";

export interface ResourceAlias {
  readonly reference: string;
  readonly name: string;
  readonly mime: string;
}
export function readResourceAliases(values: readonly SqlValue[]): Record<string, ResourceAlias> {
  if (values.length !== 1 || values[0]?.kind !== "text") throw new Error("资源映射要求单列对象");
  const aliases = readObject(JSON.parse(values[0].value));
  for (const [key, value] of Object.entries(aliases)) {
    const entry = readObject(value);
    if (
      !key ||
      typeof entry.reference !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.mime !== "string"
    )
      throw new Error("资源映射无效");
    resourceValueReference(entry.reference);
  }
  return aliases as Record<string, ResourceAlias>;
}
const field = (value: FieldValue) => {
  if (value.kind !== "values") throw new Error("资源映射不能使用整列引用");
  return readResourceAliases(value.values);
};
const encode = (value: Record<string, ResourceAlias>): FieldValue => ({
  kind: "values",
  values: [{ kind: "text", value: canonicalJson(value) }],
});
const union = (left: Record<string, ResourceAlias>, right: Record<string, ResourceAlias>) => {
  for (const [key, value] of Object.entries(left))
    if (Object.hasOwn(right, key) && canonicalJson(right[key]) !== canonicalJson(value))
      throw new Error("同一资源原标识存在不同原字节，原映射保留");
  return { ...left, ...right };
};
export const resourceAliasesReplicaCodec: ReplicaValueCodec = {
  fromSql(values, previous) {
    const next = readResourceAliases(values),
      before = previous && field(previous);
    if (
      before &&
      Object.keys(before).some(
        key => !Object.hasOwn(next, key) || canonicalJson(next[key]) !== canonicalJson(before[key])
      )
    )
      throw new Error("资源历史映射不能覆盖或移除");
    return encode(
      before
        ? Object.fromEntries(Object.entries(next).filter(([key]) => !Object.hasOwn(before, key)))
        : next
    );
  },
  toSql(value) {
    return [{ kind: "text", value: canonicalJson(field(value)) }];
  },
  merge: (left, right) => encode(union(field(left), field(right))),
  normalizeSql(values) {
    return [{ kind: "text", value: canonicalJson(readResourceAliases(values)) }];
  },
  references: value =>
    [...new Set(Object.values(field(value)).map(entry => entry.reference))].map(
      resourceValueReference
    ),
};
