import { canonicalJson, replicaVectorCovers } from "@tau/db-schema/replication";
import { encodeUtf8 } from "../bytes";
import { bytesHash } from "../objects";
import { decodeReplicaFactGcMark, encodeReplicaFactGcMark } from "../fact-gc-mark";
import { replicaCollectionGcPhase, transitionReplicaCollectionGc } from "../resource-gc-fence";
import { readReplicaFactGcProbe } from "../fact-gc-control";
import type { ReplicaStore } from "../store";
import {
  observeReplicaHistoryGc,
  planReplicaHistoryGc,
  replicaHistoryPayloadDependencies,
} from "./history-gc";

type Local = Parameters<typeof observeReplicaHistoryGc>[2];
const digest = (value: unknown) => bytesHash(encodeUtf8(canonicalJson(value)));
export const replicaHistoryGcRootsDigest = (
  observation: ReturnType<typeof observeReplicaHistoryGc>
) => digest({ inventory: observation.inventory, roots: observation.roots });
export interface ReplicaHistoryGcRequest {
  readonly action: "inspect" | "remember" | "hold" | "release";
  readonly plan: Uint8Array;
  readonly verified?: { readonly roots: string; readonly payloads: string };
}

export function prepareReplicaHistoryGcMark(
  input: Parameters<typeof planReplicaHistoryGc>[0],
  nonce: string
) {
  const plan = planReplicaHistoryGc(input);
  if (!plan.complete || plan.blockers.length || !plan.candidates.length)
    throw new Error("REPLICA_HISTORY_GC_INVALID: 缺少完整候选证明");
  return encodeReplicaFactGcMark({
    format: "tau-replica-fact-gc",
    version: 1,
    kind: "mark",
    handler: "history-payload@1",
    scope: plan.scope,
    nonce,
    horizon: plan.horizon,
    participants: input.observations
      .map(item => ({ actor: item.actor, roots: replicaHistoryGcRootsDigest(item) }))
      .sort((left, right) => (left.actor < right.actor ? -1 : left.actor > right.actor ? 1 : 0)),
    entries: plan.candidates,
  });
}

export function inspectReplicaHistoryGc(
  store: ReplicaStore,
  bytes: Uint8Array,
  schemaRevision: number,
  local?: Local
) {
  const id = bytesHash(bytes),
    { mark } = decodeReplicaFactGcMark(bytes, { ...store.configuration, id });
  if (
    mark.handler !== "history-payload@1" ||
    mark.scope.checkpoint !== store.publicationCheckpointSource().header.id
  )
    throw new Error("REPLICA_HISTORY_GC_INVALID: 历史处理器或原基线不符");
  const observation = observeReplicaHistoryGc(store, schemaRevision, local),
    roots = replicaHistoryGcRootsDigest(observation),
    versions = new Map(observation.versions.map(version => [version.id, version])),
    dependencies = replicaHistoryPayloadDependencies(versions, observation.roots);
  const all =
    local?.complete !== true ||
    observation.blockers.length > 0 ||
    dependencies.blockers.has("invalid-history-chain");
  const needed = mark.entries.filter(entry => all || dependencies.needed.has(entry.id));
  const protectedPayloads = needed.every(
    entry => versions.get(entry.id)?.payload === entry.payload
  );
  const eligible = mark.entries.every(entry => {
    const version = versions.get(entry.id);
    return (
      version?.marked &&
      version.original !== undefined &&
      !dependencies.needed.has(entry.id) &&
      version.payload === entry.payload &&
      (entry.guards === undefined ||
        canonicalJson(entry.guards) === canonicalJson(version.guards)) &&
      canonicalJson(version.original) === canonicalJson(entry.original)
    );
  });
  const initial = mark.participants.some(
    member => member.actor === store.configuration.actor && member.roots === roots
  );
  return {
    id,
    phase: replicaCollectionGcPhase(store, id),
    roots,
    initial,
    position: observation.position,
    ready:
      local?.complete === true &&
      !observation.blockers.length &&
      !dependencies.blockers.size &&
      eligible &&
      initial &&
      canonicalJson(observation.scope) === canonicalJson(mark.scope) &&
      observation.position.settled &&
      replicaVectorCovers(observation.position.applied, mark.horizon),
    needed: needed.map(entry => entry.id),
    protected: protectedPayloads,
    payloadsDigest: digest({
      id,
      roots,
      needed: needed.map(entry => ({
        id: entry.id,
        payload: versions.get(entry.id)?.payload ?? null,
      })),
    }),
  };
}

export function canTransitionReplicaHistoryGc(
  request: ReplicaHistoryGcRequest,
  inspection: ReturnType<typeof inspectReplicaHistoryGc>
) {
  if (request.action === "remember") return true;
  if (request.action === "hold") return inspection.ready && inspection.initial;
  return (
    request.action === "release" &&
    inspection.phase !== "absent" &&
    inspection.protected &&
    request.verified?.roots === inspection.roots &&
    request.verified.payloads === inspection.payloadsDigest
  );
}

/** 与附件复用同一短事务参与状态；历史载荷的删除和网络发送不在此端口内。 */
export function transitionReplicaHistoryGc(
  store: ReplicaStore,
  request: ReplicaHistoryGcRequest,
  schemaRevision: number,
  local?: Local
) {
  const stamp = store.driver.stamp(),
    inspection = inspectReplicaHistoryGc(store, request.plan, schemaRevision, local);
  if (request.action === "inspect" || !canTransitionReplicaHistoryGc(request, inspection))
    return { applied: false as const };
  return transitionReplicaCollectionGc(
    store,
    { action: request.action, plan: request.plan },
    inspection,
    stamp
  );
}

export function inspectReplicaHistoryGcProbe(
  store: ReplicaStore,
  bytes: Uint8Array,
  schemaRevision: number,
  local?: Local
) {
  const { value: probe } = readReplicaFactGcProbe(bytes, store.configuration);
  if (probe.handler !== "history-payload@1") throw new Error("REPLICA_HISTORY_GC_INVALID");
  const observation = observeReplicaHistoryGc(store, schemaRevision, local),
    versions = new Map(observation.versions.map(version => [version.id, version])),
    dependencies = replicaHistoryPayloadDependencies(versions, observation.roots);
  return {
    roots: replicaHistoryGcRootsDigest(observation),
    position: observation.position,
    ready:
      local?.complete === true &&
      !observation.blockers.length &&
      !dependencies.blockers.size &&
      observation.position.settled &&
      canonicalJson(observation.scope) === canonicalJson(probe.scope) &&
      replicaVectorCovers(observation.position.applied, probe.horizon) &&
      probe.entries.every(entry => {
        const version = versions.get(entry.id);
        return (
          version?.marked &&
          version.original &&
          !dependencies.needed.has(entry.id) &&
          version.payload === entry.payload &&
          canonicalJson(version.original) === canonicalJson(entry.original) &&
          entry.guards !== undefined &&
          canonicalJson(version.guards) === canonicalJson(entry.guards)
        );
      }),
  };
}
