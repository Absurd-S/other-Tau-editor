import {
  canonicalJson,
  readSqlValue,
  readObject,
  resourceReferenceId,
  resourceValueReference,
  isRemoteFileWithoutSnapshot,
  type FieldValue,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec, readReplicaJson } from "./replica-json-value";
import { isSafeResource } from "./resource-policy";

export function mediaSourceLocation(
  value: unknown
): { field: string; reference: string } | undefined {
  const meta = readObject(value);
  if (typeof meta.type !== "string" || !meta.type) throw new Error("媒体来源类型无效");
  const field =
    meta.type === "local"
      ? "filePath"
      : meta.type === "recording"
        ? "resourcePath"
        : meta.type === "remote"
          ? "url"
          : meta.type === "image"
            ? "value"
            : undefined;
  if (!field) return undefined;
  if (typeof meta[field] !== "string") throw new Error("媒体来源地址无效");
  if (meta.type === "image" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(meta[field] as string))
    return undefined;
  return { field, reference: meta[field] as string };
}
function mediaResources(values: readonly SqlValue[], allowMissingOriginal = false): string[] {
  const first = values[0];
  if (
    allowMissingOriginal &&
    values.length === 3 &&
    (first?.kind === "null" || first?.kind === "text") &&
    values[1]?.kind === "integer" &&
    values[1].value === "0" &&
    values[2]?.kind === "text" &&
    isRemoteFileWithoutSnapshot({
      filePath: first.kind === "text" ? first.value : null,
      isLocal: false,
      remoteUrl: values[2].value,
    })
  )
    return [];
  if (values.length === 1 && first?.kind === "null") return [];
  if (first?.kind !== "text") throw new Error("文件来源尚未保全为资料库资源");
  if (first.value.startsWith("tau-resource:")) {
    resourceReferenceId(first.value);
    return [first.value];
  }
  if (
    values.length === 2 &&
    values[1]?.kind === "text" &&
    values[1].value === "remote" &&
    /^https?:\/\//i.test(first.value)
  )
    return [];
  if (values.length === 1 && /^https?:\/\//i.test(first.value)) return [];
  if (values.length !== 1) throw new Error("文件来源尚未保全为资料库资源");
  const location = mediaSourceLocation(readReplicaJson(first.value));
  if (!location) return [];
  if (!location.reference && location.field !== "url") return [];
  if (["url", "value"].includes(location.field) && /^https?:\/\//i.test(location.reference))
    return [];
  resourceReferenceId(location.reference);
  return [location.reference];
}
export function isResourceAppearanceLiteral(value: string): boolean {
  return (
    !value ||
    (/^https?:\/\//i.test(value) && isSafeResource(value)) ||
    (/^(?:#|[a-z-]+$|(?:rgb|hsl)a?\(|(?:repeating-)?(?:linear|radial|conic)-gradient\(|var\(|url\()/i.test(
      value
    ) &&
      isSafeResource(value, "bannerBg"))
  );
}

function appearanceResources(values: readonly SqlValue[]): string[] {
  if (values.length !== 1) throw new Error("资源外观字段列数无效");
  const first = values[0];
  if (first?.kind === "null") return [];
  if (first?.kind !== "text") throw new Error("资源外观字段无效");
  if (first.value.startsWith("tau-resource:")) {
    resourceReferenceId(first.value);
    return [first.value];
  }
  if (isResourceAppearanceLiteral(first.value)) return [];
  throw new Error("资源外观尚未保全为资料库资源");
}

export function createResourceSourceCodec(
  resources: (values: readonly SqlValue[]) => string[]
): ReplicaValueCodec {
  function source(value: unknown): readonly SqlValue[] {
    if (!Array.isArray(value) || !value.length) throw new Error("文件来源字段缺少资源");
    const values = value.map(readSqlValue);
    resources(values);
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

  /** 资源地址及来源属性（或媒体元数据）整体竞争，引用只从规范资源地址提取。 */
  return {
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
      return resources(decode(value)).map(resourceValueReference);
    },
  };
}

export const resourceSourceReplicaCodec = createResourceSourceCodec(mediaResources);
export const resourceSourceWithLegacyReplicaCodec: ReplicaValueCodec = {
  ...createResourceSourceCodec(values => mediaResources(values, true)),
  wireCompatibleWith: ["resource-source@1"],
};
export const resourceAppearanceReplicaCodec = createResourceSourceCodec(appearanceResources);
