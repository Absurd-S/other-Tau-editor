import {
  readChunkManifest,
  rootPayload,
  MANIFEST_BYTES,
  type ChunkManifest,
} from "../chunked-storage";
import { canonicalJson, readObject, sqlValue, type ValueReference } from "./value";

export const RESOURCE_REFERENCE_PREFIX = "tau-resource:";
export function isRemoteFileWithoutSnapshot(source: {
  filePath: string | null;
  isLocal: boolean;
  remoteUrl: string;
}): boolean {
  return (
    !source.isLocal &&
    /^https?:\/\//i.test(source.remoteUrl) &&
    (!source.filePath || /^https?:\/\//i.test(source.filePath))
  );
}

export function resourceReferenceId(reference: string): string {
  const id = reference.slice(RESOURCE_REFERENCE_PREFIX.length);
  if (!reference.startsWith(RESOURCE_REFERENCE_PREFIX) || !/^[a-f0-9]{64}$/.test(id))
    throw new Error("资料库资源身份无效");
  return id;
}

export function resourceValueReference(reference: string): ValueReference {
  return {
    required: true,
    target: {
      table: "resource_blobs",
      birth: "keyed",
      key: canonicalJson([
        ["id", { kind: "values", values: [sqlValue(resourceReferenceId(reference))] }],
      ]),
    },
  };
}

/** 同一清单身份须已进入事实，物理表里的本机原件不授予网络传输资格。 */
export function replicaResourceFactSql(
  idSql: string,
  options: { readonly requireReference?: boolean } = {}
): string {
  const value = `json_object('kind','text','value',${idSql})`,
    field = `json_object('kind','values','values',json_array(${value}))`,
    key = `json_array(json_array('id',${field}))`;
  const reference = `NOT EXISTS(SELECT 1 FROM replica_reference_index_state WHERE forward_schema=1) OR EXISTS(SELECT 1 FROM replica_reference_index WHERE target_key=resource_fact.row_key)`;
  const retained = options.requireReference
    ? `EXISTS(SELECT 1 FROM replica_unknown_state) OR NOT EXISTS(SELECT 1 FROM replica_reference_index_state s WHERE s.forward_schema=1 OR EXISTS(SELECT 1 FROM replica_reference_targets t WHERE t.profile_hash=s.profile_hash AND t.target_table='resource_blobs')) OR EXISTS(SELECT 1 FROM replica_reference_index WHERE target_key=resource_fact.row_key)`
    : `baseline IS NOT NULL OR ${reference}`;
  return `EXISTS(SELECT 1 FROM replica_rows AS resource_fact WHERE row_key=json_array('resource_blobs',(''||${key}),'keyed') AND (${retained}))`;
}

/** 资源身份按分片长度和摘要决定，名称与本机路径不参与共同材料。 */
export function readResourceManifest(
  input: unknown,
  digest: (bytes: Uint8Array) => string
): ChunkManifest {
  const manifest = readChunkManifest(input);
  if (
    manifest.name !== "resource" ||
    new TextEncoder().encode(canonicalJson(input)).length > MANIFEST_BYTES ||
    canonicalJson(input) !== canonicalJson(manifest) ||
    digest(rootPayload(manifest)) !== manifest.rootHash
  )
    throw new Error("资料库资源清单身份或摘要无效");
  return manifest;
}

export interface UnavailableResource {
  readonly format: "tau-resource-unavailable";
  readonly version: 1;
  readonly sourceId: string;
  readonly referenceHash: string;
  readonly reason: "legacy-original-missing" | "legacy-source-unresolved";
  readonly rootHash: string;
}
export type ResourceMaterial = ChunkManifest | UnavailableResource;
export const isUnavailableResource = (value: ResourceMaterial): value is UnavailableResource =>
  value.format === "tau-resource-unavailable";

export function createUnavailableResource(
  sourceId: string,
  reference: string,
  digest: (bytes: Uint8Array) => string,
  reason: UnavailableResource["reason"] = "legacy-original-missing"
): UnavailableResource {
  if (!reference) throw new Error("RESOURCE_INVALID: 历史缺件引用为空");
  const payload = {
    format: "tau-resource-unavailable" as const,
    version: 1 as const,
    sourceId,
    referenceHash: digest(new TextEncoder().encode(reference)),
    reason,
  };
  const material: UnavailableResource = {
    ...payload,
    rootHash: digest(new TextEncoder().encode(canonicalJson(payload))),
  };
  readResourceMaterial(material, digest);
  return material;
}

/** 缺件身份只证明旧引用，不能作为原字节、长度或本机就绪的证明。 */
export function readResourceMaterial(
  input: unknown,
  digest: (bytes: Uint8Array) => string
): ResourceMaterial {
  const value = readObject(input);
  if (value.format !== "tau-resource-unavailable") return readResourceManifest(input, digest);
  const { rootHash, ...payload } = value;
  if (
    Object.keys(value).sort().join(",") !==
      "format,reason,referenceHash,rootHash,sourceId,version" ||
    value.version !== 1 ||
    !["legacy-original-missing", "legacy-source-unresolved"].includes(String(value.reason)) ||
    typeof value.sourceId !== "string" ||
    !value.sourceId ||
    value.sourceId.length > 4096 ||
    value.sourceId.includes("\0") ||
    typeof value.referenceHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.referenceHash) ||
    typeof rootHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(rootHash) ||
    digest(new TextEncoder().encode(canonicalJson(payload))) !== rootHash
  )
    throw new Error("RESOURCE_INVALID: 历史缺件描述身份或摘要无效");
  return value as unknown as UnavailableResource;
}
