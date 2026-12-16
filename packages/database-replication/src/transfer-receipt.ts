import { canonicalJson } from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import { validReplicaFrameCursor } from "./frame-pages";

export interface ReplicaIndexCursor {
  readonly binding: string;
  readonly cursor: string;
}

export interface ReplicaTransferReceipt extends ReplicaIndexCursor {
  readonly frameCursor: string;
  readonly maintenance: boolean;
}

export interface ReplicaIndex {
  readonly binding: string;
  readonly cursor: string;
  readonly names: readonly string[];
  readonly baseline: boolean;
  readonly rebuild?: "initial" | "binding" | "expired" | "deleted";
  readonly changesMs?: number;
  readonly pages?: number;
}

export function sealTransferReceipt(value: ReplicaTransferReceipt) {
  return { value, hash: createHash("sha256").update(canonicalJson(value)).digest("hex") };
}

export function readTransferReceipt(input: unknown): ReplicaTransferReceipt | undefined {
  if (!input || typeof input !== "object") return;
  const value: unknown = Reflect.get(input, "value");
  if (!value || typeof value !== "object") return;
  const { binding, cursor, frameCursor, maintenance } = value as ReplicaTransferReceipt;
  if (
    typeof binding !== "string" ||
    !/^[a-f0-9]{64}$/.test(binding) ||
    typeof cursor !== "string" ||
    !cursor ||
    cursor.length > 4096 ||
    typeof frameCursor !== "string" ||
    !validReplicaFrameCursor(frameCursor) ||
    typeof maintenance !== "boolean"
  )
    return;
  const receipt = { binding, cursor, frameCursor, maintenance };
  if (sealTransferReceipt(receipt).hash === Reflect.get(input, "hash")) return receipt;
}
