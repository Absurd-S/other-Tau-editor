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
  readonly resources?: { readonly scope: string; readonly chunks: readonly string[] };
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

export function sealTransferReceipt({ archive, resources, ...value }: ReplicaTransferReceipt) {
  const hash = digest(value);
  // 独立封存可丢弃的证明，任何一项损坏都不影响原游标和其他证明。
  return {
    value,
    hash,
    ...(archive && { archive, archiveHash: digest([hash, archive]) }),
    ...(resources && { resources, resourceHash: digest([hash, resources]) }),
  };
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
  const receipt: ReplicaTransferReceipt = { binding, cursor, frameCursor, maintenance };
  const hash = digest(receipt);
  if (hash !== Reflect.get(input, "hash")) return;
  let resources: ReplicaTransferReceipt["resources"];
  const saved: unknown = Reflect.get(input, "resources");
  if (saved && typeof saved === "object") {
    const { scope, chunks } = saved as Record<string, unknown>;
    if (
      typeof scope === "string" &&
      /^[a-f0-9]{64}$/.test(scope) &&
      Array.isArray(chunks) &&
      chunks.length > 0 &&
      chunks.length <= 4096 &&
      chunks.every(chunk => typeof chunk === "string" && /^[a-f0-9]{64}$/.test(chunk)) &&
      new Set(chunks).size === chunks.length &&
      digest([hash, { scope, chunks }]) === Reflect.get(input, "resourceHash")
    )
      resources = { scope, chunks };
  }
  const restored = resources ? { ...receipt, resources } : receipt;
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
      return { ...restored, archive: { id, names, collection } };
  }
  return restored;
}
