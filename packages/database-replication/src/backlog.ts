import localPendingSql from "@tau/db-schema/schema/replica-local-pending.sql?raw";
import { readObject } from "@tau/db-schema/replication";
import { decodeUtf8 } from "./bytes";

export interface RejectedInput {
  readonly reason:
    | "profile-missing"
    | "event-protocol"
    | "publication-protocol"
    | "input-scope"
    | "invalid-input"
    | "input-hash-mismatch"
    | "unsupported-input";
  readonly profileHash?: string;
}
export type ReplicaInputRetryMode = "restart" | "manual" | "continue";
export interface ReplicaInputRetry {
  readonly recovered: number;
  readonly more: boolean;
  readonly rejected: readonly RejectedInput[];
}

// 仅提取定位解码规则的线索，接纳仍须完整验证原件。
export function describeRejectedInput(
  bytes: Uint8Array,
  scope: { source: string; epoch: string }
): RejectedInput {
  try {
    const frame = readObject(JSON.parse(decodeUtf8(bytes)));
    if (frame.kind !== undefined && (frame.kind !== "publication" || frame.protocol !== 2))
      return { reason: "publication-protocol" };
    const event = frame.kind === "publication" ? readObject(frame.event) : frame;
    if (event.protocol !== 1) return { reason: "event-protocol" };
    if (event.source !== scope.source || event.epoch !== scope.epoch)
      return { reason: "input-scope" };
    if (typeof event.profile === "string" && /^[0-9a-f]{64}$/.test(event.profile))
      return { reason: "profile-missing", profileHash: event.profile };
  } catch {
    return { reason: "invalid-input" };
  }
  return { reason: "unsupported-input" };
}

export interface ReplicaBacklog {
  readonly waiting: boolean;
  readonly conflict: boolean;
  readonly incompatible: boolean;
  readonly invalid: boolean;
}

export const replicaBacklogSql = `SELECT
  EXISTS(SELECT 1 FROM replica_applications WHERE status='waiting')
    OR EXISTS(SELECT 1 FROM replica_inbox WHERE status='received') AS waiting,
  EXISTS(SELECT 1 FROM replica_applications WHERE status='conflict') AS conflict,
  EXISTS(SELECT 1 FROM replica_inbox WHERE status='incompatible') AS incompatible,
  EXISTS(SELECT 1 FROM replica_inbox WHERE status='invalid') AS invalid`;

export function readReplicaBacklog(value: unknown): ReplicaBacklog {
  if (!value || typeof value !== "object") throw new Error("复制积压回执无效");
  const flag = (name: keyof ReplicaBacklog) => {
    const result: unknown = Reflect.get(value, name);
    if (result === 0 || result === 0n) return false;
    if (result === 1 || result === 1n) return true;
    throw new Error(`复制积压回执无效: ${name}`);
  };
  return {
    waiting: flag("waiting"),
    conflict: flag("conflict"),
    incompatible: flag("incompatible"),
    invalid: flag("invalid"),
  };
}

export const replicaLocalPendingSql = localPendingSql;
export function readReplicaLocalPending(value: unknown): boolean {
  const flag = value && typeof value === "object" ? Reflect.get(value, "pending") : undefined;
  if (flag === 0 || flag === 0n) return false;
  if (flag === 1 || flag === 1n) return true;
  throw new Error("REPLICA_LOCAL_STATUS_INVALID");
}
