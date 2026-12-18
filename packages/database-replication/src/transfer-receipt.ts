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
  readonly archive?: { readonly id: string; readonly names: string; readonly collection: boolean };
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

const digest = (input: unknown) => createHash("sha256").update(canonicalJson(input)).digest("hex");

export function sealTransferReceipt({ archive, ...value }: ReplicaTransferReceipt) {
  const hash = digest(value);
  // 旧客户端仍能读取原游标。附加摘要失效只需重新检查归档目录。
  return archive ? { value, hash, archive, archiveHash: digest([hash, archive]) } : { value, hash };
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
  const hash = digest(receipt);
  if (hash !== Reflect.get(input, "hash")) return;
  const archive: unknown = Reflect.get(input, "archive");
  if (maintenance && archive && typeof archive === "object") {
    const { id, names, collection } = archive as Record<string, unknown>;
    if (
      typeof id === "string" &&
      /^[a-f0-9]{64}$/.test(id) &&
      typeof names === "string" &&
      /^[a-f0-9]{64}$/.test(names) &&
      typeof collection === "boolean" &&
      digest([hash, { id, names, collection }]) === Reflect.get(input, "archiveHash")
    )
      return { ...receipt, archive: { id, names, collection } };
  }
  return receipt;
}
