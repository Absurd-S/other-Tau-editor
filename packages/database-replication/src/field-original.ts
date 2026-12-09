import {
  canonicalJson,
  readObject,
  readReference,
  readText,
  type RowReference,
  type VersionedField,
} from "@tau/db-schema/replication";

export interface ReplicaFieldOriginalRequest {
  readonly source: string;
  readonly epoch: string;
  readonly row: RowReference;
  readonly field: string;
  readonly origin:
    | { readonly kind: "baseline"; readonly checkpoint: string }
    | { readonly kind: "event"; readonly id: string };
  /** 完整逻辑字段值的规范编码摘要，不是当前物理列的摘要。 */
  readonly sha256: string;
}

export interface ReplicaFieldOriginal {
  readonly originalProfile: string;
  readonly field: VersionedField;
}

export function readReplicaFieldOriginalRequest(raw: unknown): ReplicaFieldOriginalRequest {
  const input = readObject(raw),
    origin = readObject(input.origin);
  if (
    typeof input.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.sha256) ||
    !["baseline", "event"].includes(origin.kind as string)
  )
    throw new Error("REPLICA_FIELD_ORIGINAL_INVALID");
  const value: ReplicaFieldOriginalRequest = {
    source: readText(input.source),
    epoch: readText(input.epoch),
    row: readReference(input.row),
    field: readText(input.field),
    sha256: input.sha256,
    origin:
      origin.kind === "baseline"
        ? { kind: "baseline", checkpoint: readText(origin.checkpoint) }
        : { kind: "event", id: readText(origin.id) },
  };
  if (canonicalJson(value) !== canonicalJson(input))
    throw new Error("REPLICA_FIELD_ORIGINAL_INVALID");
  return value;
}
