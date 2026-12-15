import { sha256 } from "@noble/hashes/sha2.js";
import {
  NODE_CONTRACT_PROPERTY,
  validateContentContractsWithDigest,
} from "@tau/db-schema/content-contracts";
import {
  contractResourceSpecs,
  contentResourceSlots,
  contentResourceValues,
  type ContentResourceSpec,
} from "@tau/db-schema/content-resources";
import {
  CONTENT_ENTITY_NODE_CONTRACTS,
  contentMetadataReference,
  isContentEntityReference,
} from "@tau/db-schema/content-identities";
import {
  canonicalJson,
  readObject,
  readSqlValue,
  sqlValue,
  resourceValueReference,
  type FieldValue,
  type ReplicaValueCodec,
  type SqlValue,
  type ValueReference,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec, readReplicaJson } from "./replica-json-value";

function json(values: readonly SqlValue[]): unknown {
  if (values.length !== 1 || values[0]?.kind !== "text") throw new Error("内联笔记要求 JSON 文本");
  return readReplicaJson(values[0].value);
}
const encoded = (value: unknown): readonly SqlValue[] => [sqlValue(canonicalJson(value))];
const digest = (value: string) =>
  Array.from(sha256(new TextEncoder().encode(value)), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");

/** 笔记的节点与契约属于同一版本，引用只按已核验的节点声明解释。 */
export function documentReferences(value: unknown): ValueReference[] {
  const document = readObject(value),
    contracts = validateContentContractsWithDigest(document.contracts, digest),
    references: ValueReference[] = [];
  if (!Array.isArray(document.content)) throw new Error("内联笔记正文无效");
  const visit = (value: unknown) => {
    const node = readObject(value);
    if (!Array.isArray(node.children)) {
      if (typeof node.text !== "string") throw new Error("内联笔记文本无效");
      return;
    }
    const id = node[NODE_CONTRACT_PROPERTY],
      contract = typeof id === "string" && contracts[id];
    if (!contract || contract.domain !== "editor-node" || contract.type !== node.type)
      throw new Error("内联笔记节点契约尚未准备");
    for (const slot of contentResourceSlots(node, contractResourceSpecs(contract)))
      for (const reference of contentResourceValues(slot))
        if (contract.resources.length || reference.startsWith("tau-resource:"))
          references.push(resourceValueReference(reference));
    const entity = CONTENT_ENTITY_NODE_CONTRACTS[contract.type];
    const metadata = contentMetadataReference(node, contract.owner, contract.type);
    if ((entity && entity.owner === contract.owner) || metadata) {
      const target = metadata ?? node.entityRef;
      if (!isContentEntityReference(target) || target.kind !== (metadata?.kind ?? entity?.kind))
        throw new Error("内联笔记实体槽缺少稳定身份");
      references.push({
        required: false,
        target: {
          table: "entity_identities",
          birth: "keyed",
          key: canonicalJson([
            ["entity_id", { kind: "values", values: [sqlValue(target.entityId)] }],
            ["entity_kind", { kind: "values", values: [sqlValue(target.kind)] }],
          ]),
        },
      });
    }
    for (const child of node.children) visit(child);
  };
  for (const node of document.content) visit(node);
  return references;
}

export function inlineNotesReplicaCodec(records: ReplicaValueCodec): ReplicaValueCodec {
  const pack = (values: readonly SqlValue[]) => {
    const list = json(values);
    if (!Array.isArray(list)) throw new Error("内联笔记要求列表");
    return encoded(
      list.map(value => {
        const { note, contracts, ...row } = readObject(value),
          document = { content: note, contracts };
        documentReferences(document);
        return { ...row, note: document };
      })
    );
  };
  const unpack = (value: FieldValue): readonly SqlValue[] => {
    const list = json(records.toSql(value));
    if (!Array.isArray(list)) throw new Error("内联笔记要求列表");
    return encoded(
      list.map(value => {
        const { note, ...row } = readObject(value),
          document = readObject(note);
        documentReferences(document);
        return { ...row, note: document.content, contracts: document.contracts };
      })
    );
  };
  return {
    fromSql: (values, previous, context) => records.fromSql(pack(values), previous, context),
    toSql: unpack,
    merge: records.merge,
    normalizeSql(values) {
      records.normalizeSql?.(pack(values));
      return encoded(json(values));
    },
    references(value) {
      const list = json(unpack(value)) as Record<string, unknown>[];
      return [
        ...new Map(
          list
            .flatMap(row => documentReferences({ content: row.note, contracts: row.contracts }))
            .map(reference => [canonicalJson(reference), reference])
        ).values(),
      ];
    },
  };
}

export function resourceJsonReplicaCodec(specs: readonly ContentResourceSpec[]): ReplicaValueCodec {
  const references = (value: unknown) =>
    contentResourceSlots(value, specs).flatMap(slot =>
      contentResourceValues(slot).map(resourceValueReference)
    );
  const register = jsonValueReplicaCodec(value => {
    references(value);
  });
  return {
    ...register,
    references(value) {
      const sql = register.toSql(value)[0];
      return sql?.kind === "text" ? references(readReplicaJson(sql.value)) : [];
    },
  };
}

export function inlineDocumentReplicaCodec(notes: ReplicaValueCodec): ReplicaValueCodec {
  const unpad = (value: FieldValue): FieldValue => {
    if (
      value.kind !== "values" ||
      value.values.length !== 2 ||
      value.values[1]?.kind !== "null" ||
      !value.values[0]
    )
      throw new Error("内联文档字段数量无效");
    return { ...value, values: [value.values[0]] };
  };
  const pad = (value: FieldValue): FieldValue => {
    if (value.kind !== "values" || value.values.length !== 1) throw new Error("内联文档载荷无效");
    return { ...value, values: [...value.values, sqlValue(null)] };
  };
  const pack = (values: readonly SqlValue[]) => {
    if (values.length !== 2) throw new Error("内联文档需要正文和契约");
    const content = values[0]?.kind === "null" ? [] : json([values[0]!]);
    const contracts = json([values[1]!]);
    return encoded([{ id: "document", note: content, contracts }]);
  };
  const unpack = (value: FieldValue) => {
    const rows = json(notes.toSql(unpad(value)));
    if (!Array.isArray(rows) || rows.length !== 1 || readObject(rows[0]).id !== "document")
      throw new Error("内联文档身份无效");
    const row = readObject(rows[0]);
    return [sqlValue(canonicalJson(row.note)), sqlValue(canonicalJson(row.contracts))];
  };
  return {
    fromSql: (values, previous, context) =>
      pad(notes.fromSql(pack(values), previous && unpad(previous), context)),
    toSql: unpack,
    merge: (left, right) => pad(notes.merge(unpad(left), unpad(right))),
    references: value => notes.references?.(unpad(value)) ?? [],
    normalizeSql(values) {
      const list = json(pack(values)) as { note: unknown; contracts: unknown }[];
      return [sqlValue(canonicalJson(list[0]!.note)), sqlValue(canonicalJson(list[0]!.contracts))];
    },
  };
}

/** 多个内联文档与相邻标量组成同一快照，复用内联笔记的契约／资源验证。 */
export function inlineDocumentFieldsReplicaCodec(
  width: number,
  documents: readonly (readonly [content: number, contracts: number])[]
): ReplicaValueCodec {
  const notes = inlineNotesReplicaCodec(jsonValueReplicaCodec());
  const slots = new Set(documents.flat());
  if (
    !Number.isSafeInteger(width) ||
    width < 2 ||
    !documents.length ||
    slots.size !== documents.length * 2 ||
    [...slots].some(index => !Number.isInteger(index) || index < 0 || index >= width)
  )
    throw new Error("内联文档字段组声明无效");
  const pack = (values: readonly SqlValue[]) => {
    if (values.length !== width) throw new Error("内联文档字段组宽度无效");
    return encoded(
      documents.map(([content, contracts], index) => ({
        id: `document:${index}`,
        note: values[content]?.kind === "null" ? [] : json([values[content]!]),
        contracts: json([values[contracts]!]),
        ...(index === 0
          ? { columns: values.map((value, column) => (slots.has(column) ? null : value)) }
          : {}),
      }))
    );
  };
  const unpack = (values: readonly SqlValue[]) => {
    const rows = json(values);
    if (!Array.isArray(rows) || rows.length !== documents.length)
      throw new Error("内联文档字段组数量无效");
    const columns = readObject(rows[0]).columns;
    if (!Array.isArray(columns) || columns.length !== width)
      throw new Error("内联文档字段组载荷无效");
    const result = columns.map((value, index) =>
      slots.has(index) ? sqlValue(null) : readSqlValue(value)
    );
    documents.forEach(([content, contracts], index) => {
      const row = readObject(rows[index]);
      if (row.id !== `document:${index}`) throw new Error("内联文档字段组身份无效");
      result[content] = sqlValue(canonicalJson(row.note));
      result[contracts] = sqlValue(canonicalJson(row.contracts));
    });
    return result;
  };
  const unpad = (value: FieldValue): FieldValue => {
    if (
      value.kind !== "values" ||
      value.values.length !== width ||
      value.values.slice(1).some(item => item.kind !== "null") ||
      !value.values[0]
    )
      throw new Error("内联文档字段组编码无效");
    return { ...value, values: [value.values[0]] };
  };
  const pad = (value: FieldValue): FieldValue => {
    if (value.kind !== "values" || value.values.length !== 1)
      throw new Error("内联文档字段组编码无效");
    return {
      ...value,
      values: [...value.values, ...Array.from({ length: width - 1 }, () => sqlValue(null))],
    };
  };
  return {
    fromSql: (values, previous, context) =>
      pad(notes.fromSql(pack(values), previous && unpad(previous), context)),
    toSql: value => unpack(notes.toSql(unpad(value))),
    merge: (left, right) => pad(notes.merge(unpad(left), unpad(right))),
    references: value => notes.references?.(unpad(value)) ?? [],
    normalizeSql(values) {
      const packed = pack(values);
      return unpack(notes.normalizeSql?.(packed) ?? packed);
    },
  };
}
