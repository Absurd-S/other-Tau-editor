import { inlineDocumentReferences, pluginValueReplicaCodec } from "@tau/collaboration/replication";
import { pluginCreateInputStorage } from "@tau/db-schema/plugin-storage";
import {
  canonicalJson,
  readObject,
  sqlValue,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";

const columns = ["input_value", "input_contract"];
const codec = pluginValueReplicaCodec(columns, 0, 1);
const legacy = [
  sqlValue('{"legacy":true}'),
  sqlValue('{"references":[],"resources":[],"version":1}'),
];
const absent = (values: readonly SqlValue[]) =>
  values.length === 2 && values.every(value => value.kind === "null");
const prepare = (values: readonly SqlValue[]) => {
  if (absent(values)) return legacy;
  if (values.length !== 2 || values.some(value => value.kind !== "text"))
    throw new Error("插件创建参数原件与声明必须同时存在");
  const value = readObject(JSON.parse((values[0] as { kind: "text"; value: string }).value));
  const expected = pluginCreateInputStorage(String(value.entity), value.input);
  if (
    expected.input_value === null ||
    canonicalJson(JSON.parse((values[1] as { kind: "text"; value: string }).value)) !==
      expected.input_contract
  )
    throw new Error("插件创建参数声明与公开输入不符");
  return values;
};
const documents = (value: unknown) => {
  const envelope = readObject(value),
    input = readObject(envelope.input);
  return ["description", "notes"].flatMap(field => {
    const body = input[field];
    if (!body || typeof body !== "object" || !("nodes" in body)) return [];
    const document = readObject(body);
    return inlineDocumentReferences({ content: document.nodes, contracts: document.contracts });
  });
};

export const pluginCreateInputCodec: ReplicaValueCodec = {
  ...codec,
  prepareSql: values => codec.prepareSql!(prepare(values), {}),
  normalizeSql: (values, row) => (absent(values) ? values : codec.normalizeSql!(values, row)),
  projectSql(values) {
    const projected = codec.projectSql!(values);
    return canonicalJson(projected) === canonicalJson(legacy)
      ? [sqlValue(null), sqlValue(null)]
      : projected;
  },
  references(value) {
    const references = codec.references!(value);
    const [stored] = codec.toSql(value);
    if (stored?.kind !== "text") throw new Error("插件创建参数编码无效");
    const snapshot = readObject(JSON.parse(stored.value));
    return [...references, ...(snapshot.payload ? documents(snapshot.payload) : [])];
  },
  rowValidation: {
    ...codec.rowValidation!,
    validate(row, read) {
      const values = columns.map(column => row[column]!);
      prepare(values);
      if (!absent(values)) {
        const input = readObject(JSON.parse((values[0] as { kind: "text"; value: string }).value));
        if (row.entity?.kind !== "text" || input.entity !== row.entity.value)
          throw new Error("插件创建参数与目标类型不符");
        codec.rowValidation!.validate(row, read);
        documents(JSON.parse((values[0] as { kind: "text"; value: string }).value));
      }
    },
  },
};
