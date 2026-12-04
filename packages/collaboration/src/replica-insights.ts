import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  canonicalJson,
  compareText,
  readObject,
  readFieldValue,
  readSqlValue,
  sqlValue,
  readJsonValueReferences,
  orderedValueReferences,
  type FieldValue,
  type SqlValue,
  type ReplicaValueCodec,
  type JsonReferenceDefinition,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec, readReplicaJson } from "./replica-json-value";
import { jsonObjectReplicaCodec } from "./replica-json-object";

function json(value: SqlValue | undefined): unknown {
  if (value?.kind !== "text") throw new Error("洞见字段要求JSON文本");
  return readReplicaJson(value.value);
}
function dismissedKey(input: unknown): Record<string, unknown> {
  if (typeof input !== "string") {
    const value = readObject(input);
    if (
      typeof value.kind !== "string" ||
      !Array.isArray(value.contents) ||
      typeof value.text !== "string" ||
      Object.keys(value).length !== 4
    )
      throw new Error("洞见忽略身份格式无效");
    return {
      ...value,
      contents: [...value.contents].sort((a, b) => compareText(canonicalJson(a), canonicalJson(b))),
    };
  }
  const first = input.indexOf("\0"),
    second = input.indexOf("\0", first + 1);
  if (first <= 0 || second < 0) throw new Error("旧洞见忽略身份无法解析，原材料保留");
  const kind = input.slice(0, first),
    under = input.slice(first + 1, second),
    tail = input.slice(second + 1);
  if (under && !/^[1-9][0-9]*$/.test(under)) throw new Error("洞见分支地址无效");
  if (["asked", "gap", "thin"].includes(kind))
    return { kind, under: under || null, contents: [], text: tail };
  if (
    !["bridge", "dup", "conflict", "chain", "pattern", "belong"].includes(kind) ||
    !/^[1-9][0-9]*(?:,[1-9][0-9]*)*$/.test(tail)
  )
    throw new Error("旧洞见忽略目标无法证明，原材料保留");
  return { kind, under: under || null, contents: tail.split(",").sort(), text: "" };
}
function localDismissedKey(input: unknown): string {
  const value = readObject(input),
    contents = value.contents;
  if (typeof value.kind !== "string" || !Array.isArray(contents) || typeof value.text !== "string")
    throw new Error("洞见忽略身份格式无效");
  const ids = contents
    .map(value => {
      if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value))
        throw new Error("洞见忽略目标未还原");
      return value;
    })
    .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  if (
    value.under !== null &&
    (typeof value.under !== "string" || !/^[1-9][0-9]*$/.test(value.under))
  )
    throw new Error("洞见忽略分支未还原");
  return `${value.kind}\0${value.under ?? ""}\0${ids.length ? ids.join(",") : value.text}`;
}

/** 分析快照整体竞争；对已有标记的处理不改换快照，独立处理与忽略集合复用共同合并类型。 */
export function insightSnapshotReplicaCodec(
  set: ReplicaValueCodec,
  options: {
    readonly knowledge?: true;
    readonly generationColumns: readonly number[];
    readonly references: readonly {
      readonly column: number;
      readonly definitions: readonly JsonReferenceDefinition[];
    }[];
  }
): ReplicaValueCodec {
  const normalizeSet = set.normalizeSql;
  if (!normalizeSet) throw new Error("洞见缺少共同集合规范化处理器");
  const snapshot = jsonValueReplicaCodec(),
    flags = jsonObjectReplicaCodec();
  const prepare = (values: readonly SqlValue[]): readonly SqlValue[] => {
    const result = { ...readObject(json(values[0])) };
    if (options.knowledge) {
      if (result.dismissed !== undefined && !Array.isArray(result.dismissed))
        throw new Error("洞见忽略集合无效");
      result.dismissed = ((result.dismissed as unknown[] | undefined) ?? []).map(dismissedKey);
    }
    return [sqlValue(canonicalJson(result)), ...values.slice(1)];
  };
  const generation = (values: readonly SqlValue[]) =>
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          canonicalJson([
            values[0],
            ...options.generationColumns.map(index => {
              const value = values[index];
              if (!value) throw new Error("洞见快照列缺失");
              return value;
            }),
          ])
        )
      )
    );
  const state = (field: FieldValue) => {
    if (
      field.kind !== "values" ||
      !field.values.length ||
      field.values.slice(1).some(value => value.kind !== "null")
    )
      throw new Error("洞见快照编码无效");
    const value = readObject(json(field.values[0]));
    if (value.version !== 1 || Object.keys(value).length !== 4) throw new Error("洞见快照版本无效");
    return {
      snapshot: readFieldValue(value.snapshot),
      flags: readFieldValue(value.flags),
      dismissed: readFieldValue(value.dismissed),
      width: field.values.length,
    };
  };
  const base = (value: ReturnType<typeof state>) => {
    const raw = json(snapshot.toSql(value.snapshot)[0]);
    if (!Array.isArray(raw) || raw.length !== value.width) throw new Error("洞见快照列数无效");
    return raw.map(readSqlValue);
  };
  const pack = (
    value: { snapshot: FieldValue; flags: FieldValue; dismissed: FieldValue },
    width: number
  ): FieldValue => ({
    kind: "values",
    values: [
      sqlValue(canonicalJson({ version: 1, ...value })),
      ...Array.from({ length: width - 1 }, () => sqlValue(null)),
    ],
  });
  const key = (collection: string, id: string) => canonicalJson([collection, id]);
  const mapRecords = (
    result: Record<string, unknown>,
    transform: (item: Record<string, unknown>, key: string) => Record<string, unknown>
  ) => {
    for (const collection of ["marks", "asks"]) {
      if (result[collection] === undefined) continue;
      if (!Array.isArray(result[collection])) throw new Error("洞见记录集合无效");
      const ids = new Set<string>();
      result[collection] = (result[collection] as unknown[]).map(raw => {
        const item = { ...readObject(raw) };
        if (typeof item.id !== "string" || !item.id || ids.has(item.id))
          throw new Error("洞见记录身份缺失或重复");
        ids.add(item.id);
        if (Object.hasOwn(item, "status") && typeof item.status !== "string")
          throw new Error("洞见处理状态无效");
        return transform(item, key(collection, item.id));
      });
    }
  };
  const project = (field: FieldValue): readonly SqlValue[] => {
    const value = state(field),
      values = base(value),
      result = { ...readObject(json(values[0])) },
      statuses = readObject(json(flags.toSql(value.flags)[0]));
    const seen = `seen:${generation(values)}`;
    mapRecords(result, (item, name) => {
      if (Object.hasOwn(statuses, name)) {
        if (typeof statuses[name] !== "string") throw new Error("洞见处理状态无效");
        item.status = statuses[name];
      }
      return item;
    });
    if (Object.hasOwn(statuses, seen)) result.seenAt = statuses[seen];
    if (options.knowledge) result.dismissed = json(set.toSql(value.dismissed)[0]);
    return [sqlValue(canonicalJson(result)), ...values.slice(1)];
  };
  return {
    prepareSql: prepare,
    projectSql(values) {
      const result = { ...readObject(json(values[0])) };
      if (options.knowledge) {
        if (!Array.isArray(result.dismissed)) throw new Error("洞见忽略集合无效");
        result.dismissed = result.dismissed.map(localDismissedKey);
      }
      return [sqlValue(canonicalJson(result)), ...values.slice(1)];
    },
    fromSql(values, previous, context) {
      const prepared = prepare(values),
        result = { ...readObject(json(prepared[0])) },
        statuses: Record<string, unknown> = Object.create(null);
      const prior = previous && state(previous);
      mapRecords(result, (item, name) => {
        if (Object.hasOwn(item, "status")) statuses[name] = item.status;
        delete item.status;
        return item;
      });
      const dismissed = options.knowledge ? result.dismissed : [];
      if (options.knowledge) delete result.dismissed;
      const seen = result.seenAt;
      delete result.seenAt;
      const plain = [sqlValue(canonicalJson(result)), ...prepared.slice(1)];
      if (seen !== undefined) statuses[`seen:${generation(plain)}`] = seen;
      return pack(
        {
          snapshot: snapshot.fromSql([sqlValue(canonicalJson(plain))], prior?.snapshot, context),
          flags: flags.fromSql([sqlValue(canonicalJson(statuses))], prior?.flags, context),
          dismissed: set.fromSql([sqlValue(canonicalJson(dismissed))], prior?.dismissed, context),
        },
        values.length
      );
    },
    toSql: project,
    merge(left, right) {
      const a = state(left),
        b = state(right);
      if (a.width !== b.width) throw new Error("洞见快照列数不一致");
      return pack(
        {
          snapshot: snapshot.merge(a.snapshot, b.snapshot),
          flags: flags.merge(a.flags, b.flags),
          dismissed: set.merge(a.dismissed, b.dismissed),
        },
        a.width
      );
    },
    normalizeSql(values) {
      const prepared = prepare(values),
        result = { ...readObject(json(prepared[0])) };
      if (options.knowledge)
        result.dismissed = json(normalizeSet([sqlValue(canonicalJson(result.dismissed))])[0]);
      return [sqlValue(canonicalJson(result)), ...prepared.slice(1)];
    },
    sqlReferences: () => options.references,
    references(value) {
      const values = project(value);
      return orderedValueReferences(
        options.references.flatMap(group => {
          const value = values[group.column];
          if (!value) throw new Error("洞见引用列缺失");
          return readJsonValueReferences(value, group.definitions);
        })
      );
    },
  };
}
