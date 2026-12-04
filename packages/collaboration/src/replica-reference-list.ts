import {
  canonicalJson,
  readObject,
  readReference,
  referenceKey,
  sqlValue,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";

export function referenceListReplicaCodec(
  records: ReplicaValueCodec,
  targetTable: string
): ReplicaValueCodec {
  const list = (values: readonly SqlValue[]): unknown[] => {
    if (values.length !== 1) throw new Error("引用列表需要单列");
    const value = values[0];
    const result: unknown =
      value?.kind === "null" ? [] : value?.kind === "text" ? JSON.parse(value.value) : undefined;
    if (!Array.isArray(result)) throw new Error("引用列表需要JSON数组");
    return result;
  };
  const target = (value: unknown) => {
    const marker = readObject(value),
      reference = readReference(marker.$tauRef);
    if (
      Object.keys(marker).length !== 2 ||
      marker.$type !== "number" ||
      reference.table !== targetTable
    )
      throw new Error("引用列表目标或类型不匹配");
    return reference;
  };
  const packed = (values: readonly SqlValue[]) => [
    sqlValue(
      canonicalJson(list(values).map(value => ({ id: referenceKey(target(value)), value })))
    ),
  ];
  const unpacked = (value: Parameters<ReplicaValueCodec["toSql"]>[0]) =>
    list(records.toSql(value)).map(entry => {
      const row = readObject(entry);
      if (row.id !== referenceKey(target(row.value))) throw new Error("引用列表身份不匹配");
      return row.value;
    });
  return {
    prepareSql: values => [sqlValue(canonicalJson(list(values)))],
    sqlReferences: () => [
      { column: 0, definitions: [{ path: ["*"], targetTable, required: false }] },
    ],
    fromSql: (values, previous, context) => records.fromSql(packed(values), previous, context),
    toSql: value => [sqlValue(canonicalJson(unpacked(value)))],
    merge: records.merge,
    normalizeSql: values => [sqlValue(canonicalJson(list(values)))],
    references: value => unpacked(value).map(value => ({ target: target(value), required: false })),
  };
}
