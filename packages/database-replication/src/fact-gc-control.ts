import { canonicalJson, readObject, replicaVectorCovers } from "@tau/db-schema/replication";
import { encodeUtf8 } from "./bytes";
import { bytesHash, libraryObjectRoot } from "./objects";
import { decodeReplicaFactGcMark } from "./fact-gc-mark";
import {
  readReplicaGcControlFields,
  readReplicaGcMaterial,
  publishReplicaGcMaterial,
  replicaGcReplies,
  type ReplicaGcControl,
  type ReplicaGcMaterial,
} from "./gc-control";
import { replicaResourceGcMembership } from "./resource-gc-control";
import type { ReplicaPeerView } from "./peers";
import type { ReplicaObjectProvider } from "./transport";

type Tagged<T> = T extends unknown
  ? T & { readonly format: "tau-replica-fact-gc"; readonly version: 1 }
  : never;
export type ReplicaFactGcControl = Tagged<ReplicaGcControl>;
const invalid = (): never => {
  throw new Error("REPLICA_FACT_GC_INVALID: 事实回收许可不完整，原件保留");
};
export function readReplicaFactGcControl(
  bytes: Uint8Array,
  id = bytesHash(bytes)
): ReplicaGcMaterial<ReplicaFactGcControl> {
  return readReplicaGcMaterial(
    bytes,
    id,
    raw => {
      const input = readObject(raw);
      if (input.format !== "tau-replica-fact-gc" || input.version !== 1) return invalid();
      return { format: "tau-replica-fact-gc", version: 1, ...readReplicaGcControlFields(input) };
    },
    invalid
  );
}
export function factGcControlMaterial(value: ReplicaFactGcControl) {
  return readReplicaFactGcControl(encodeUtf8(canonicalJson(value)));
}
export function factGcControlRoot(scope: { source: string; epoch: string }) {
  return `${libraryObjectRoot(scope.source, scope.epoch)}facts/gc/`;
}
export async function publishReplicaFactGcControl(
  provider: ReplicaObjectProvider,
  scope: { source: string; epoch: string },
  value: ReplicaFactGcControl,
  check: () => void
) {
  const material = factGcControlMaterial(value);
  return publishReplicaGcMaterial(
    provider,
    `${factGcControlRoot(scope)}records/${value.subject}/${material.id}.json`,
    material,
    check,
    invalid
  );
}
export interface ReplicaFactGcAuthorization {
  readonly plan: Uint8Array;
  readonly quarantine: Uint8Array;
  readonly held: readonly Uint8Array[];
  readonly confirmed: readonly Uint8Array[];
}

/** 只验证共同控制事实；新鲜成员检查仅用于发起删除，不阻止接纳已经核准的迟到事实。 */
export function verifyReplicaFactGcAuthorization(
  input: ReplicaFactGcAuthorization,
  scope: { source: string; epoch: string },
  peers?: ReplicaPeerView
) {
  const materials = [input.plan, input.quarantine, ...input.held, ...input.confirmed];
  if (
    materials.some(bytes => !(bytes instanceof Uint8Array)) ||
    materials.reduce((sum, bytes) => sum + bytes.length, 0) > 16 * 1024 * 1024
  )
    return invalid();
  if (input.held.length > 256 || input.confirmed.length > 256) return invalid();
  const { id, mark } = decodeReplicaFactGcMark(input.plan, { ...scope, id: bytesHash(input.plan) }),
    round = readReplicaFactGcControl(input.quarantine),
    actors = mark.participants.map(member => member.actor);
  if (
    round.value.kind !== "quarantine" ||
    round.value.subject !== id ||
    !actors.includes(round.value.issuer)
  )
    return invalid();
  if (input.held.length !== actors.length || input.confirmed.length !== actors.length)
    return invalid();
  const held = replicaGcReplies(
      input.held.map(bytes => readReplicaFactGcControl(bytes)),
      "held",
      actors,
      mark.horizon
    ),
    confirmed = replicaGcReplies(
      input.confirmed.map(bytes => readReplicaFactGcControl(bytes)),
      "confirm",
      actors,
      mark.horizon
    );
  if (
    !held ||
    !confirmed ||
    held.some(
      (receipt, at) =>
        receipt.value.subject !== id || receipt.value.roots !== mark.participants[at]!.roots
    ) ||
    confirmed.some(
      (receipt, at) =>
        receipt.value.subject !== round.id || receipt.value.roots !== mark.participants[at]!.roots
    ) ||
    canonicalJson(round.value.held) !==
      canonicalJson(held.map(receipt => ({ actor: receipt.value.actor, receipt: receipt.id })))
  )
    return invalid();
  if (peers) {
    const membership = replicaResourceGcMembership(peers, mark.scope);
    if (
      !membership ||
      canonicalJson(membership.actors) !== canonicalJson(actors) ||
      !replicaVectorCovers(membership.horizon, mark.horizon)
    )
      return invalid();
  }
  return { id, mark, issuer: round.value.issuer, round: round.id };
}
