import type { RowReference, VersionedField } from "@tau/db-schema/replication";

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
