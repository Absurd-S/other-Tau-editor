import {
  canonicalJson,
  isUnavailableResource,
  readObject,
  readReplicaAppliedVector,
  readResourceMaterial,
  replicaVectorCovers,
  resourceValueReference,
  type ResourceMaterial,
} from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { bytesHash, libraryObjectRoot } from "./objects";
import type { ReplicaPeerPosition, ReplicaPeerView } from "./peers";
import type { ReplicaResourceLifecycle } from "./resource-gc-lifecycle";
import type { ReplicaRetentionRoots } from "./retention-roots";

export interface ReplicaResourceGcScope {
  readonly source: string;
  readonly epoch: string;
  readonly profile: string;
  readonly checkpoint: string;
  readonly protocolEpoch: number;
  readonly schemaRevision: number;
}
export function readReplicaResourceGcScope(input: unknown): ReplicaResourceGcScope {
  const { source, epoch, profile, checkpoint, protocolEpoch, schemaRevision } = readObject(input);
  if (
    typeof source !== "string" ||
    typeof epoch !== "string" ||
    typeof checkpoint !== "string" ||
    [source, epoch, checkpoint].some(
      value => !value || value.length > 4096 || value.includes("\0")
    ) ||
    typeof profile !== "string" ||
    !/^[a-f0-9]{64}$/.test(profile) ||
    typeof protocolEpoch !== "number" ||
    !Number.isSafeInteger(protocolEpoch) ||
    protocolEpoch < 1 ||
    typeof schemaRevision !== "number" ||
    !Number.isSafeInteger(schemaRevision) ||
    schemaRevision < 1
  )
    throw new Error("REPLICA_RESOURCE_GC_INVALID: 回收范围无效，原材料保留");
  return { source, epoch, profile, checkpoint, protocolEpoch, schemaRevision };
}
export interface ReplicaResourceRootObservation {
  readonly roots: ReplicaRetentionRoots;
  readonly position: ReplicaPeerPosition;
}
export interface ReplicaResourceGcCandidate {
  readonly name: string;
  readonly sha256: string;
  readonly declaredBytes: number;
}
export type ReplicaResourceGcBlocker =
  | "peer-unconfirmed"
  | "roots-unconfirmed"
  | "state-not-converged"
  | "invalid-material"
  | "invalid-inventory";

export function inspectReplicaResourceGcInventory(input: {
  readonly scope: ReplicaResourceGcScope;
  readonly retained: Iterable<string>;
  readonly materials: Iterable<{ readonly id: string; readonly manifest: unknown }>;
  readonly names: readonly string[];
  readonly lifecycle?: ReplicaResourceLifecycle;
}) {
  if (input.names.length > 256)
    throw new Error("REPLICA_RESOURCE_GC_CAPACITY: 试算对象批次超过预算");
  const scope = readReplicaResourceGcScope(input.scope),
    retained = new Set(input.retained),
    blockers = new Set<ReplicaResourceGcBlocker>();
  const resourceRoot = `${libraryObjectRoot(scope.source, scope.epoch)}resources/`,
    prefix = `${resourceRoot}chunks/`;
  const listed = new Map<
    string,
    { name: string; sha256: string; size?: number; held: boolean; known: boolean }
  >();
  const byHash = new Map<
    string,
    Array<{ name: string; sha256: string; size?: number; held: boolean; known: boolean }>
  >();
  let unknownObjects = 0,
    unavailableMaterials = 0;
  if (new Set(input.names).size !== input.names.length) blockers.add("invalid-inventory");
  for (const name of input.names) {
    let hash = name.startsWith(prefix)
      ? name.slice(prefix.length).match(/^([a-f0-9]{64})\.bin$/)?.[1]
      : undefined;
    if (!hash && input.lifecycle && name.startsWith(`${resourceRoot}incarnations/`)) {
      const parts = /^([a-f0-9]{64})\/([a-f0-9]{64})\.bin$/.exec(
        name.slice(`${resourceRoot}incarnations/`.length)
      );
      if (
        parts?.[2] &&
        (input.lifecycle.object(parts[2]) === name || input.lifecycle.retired(name))
      )
        hash = parts[2];
    }
    if (!hash) {
      unknownObjects++;
      continue;
    }
    const item = { name, sha256: hash, held: false, known: false };
    listed.set(name, item);
    const same = byHash.get(hash) ?? [];
    same.push(item);
    byHash.set(hash, same);
  }
  const missingRoots = new Set(retained);
  try {
    for (const item of input.materials) {
      const material: ResourceMaterial = readResourceMaterial(item.manifest, bytesHash);
      if (material.rootHash !== item.id) throw new Error("invalid resource identity");
      missingRoots.delete(item.id);
      if (isUnavailableResource(material)) {
        unavailableMaterials++;
        continue;
      }
      for (const chunk of material.chunks) {
        for (const candidate of byHash.get(chunk.sha256) ?? []) {
          if (candidate.size !== undefined && candidate.size !== chunk.size)
            throw new Error("inconsistent chunk size");
          candidate.size = chunk.size;
          candidate.known = true;
          candidate.held ||= retained.has(item.id);
        }
      }
    }
    if (missingRoots.size) blockers.add("invalid-material");
  } catch {
    blockers.add("invalid-material");
  }
  unknownObjects += [...listed.values()].filter(candidate => !candidate.known).length;
  const candidates: ReplicaResourceGcCandidate[] = blockers.size
    ? []
    : [...listed]
        .filter(([, item]) => item.known && !item.held)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, item]) => ({ name: item.name, sha256: item.sha256, declaredBytes: item.size! }));
  return {
    complete: blockers.size === 0,
    blockers: [...blockers].sort(),
    candidates,
    declaredBytes: candidates.reduce((sum, item) => sum + item.declaredBytes, 0),
    retainedObjects: [...listed.values()].filter(item => item.held).length,
    unknownObjects,
    unavailableMaterials,
  };
}

/** 全成员和已接纳向量缺任一见证即跳过，不用更新时间推断离线设备已退役。 */
function inspectMembership(peers: ReplicaPeerView, scope: ReplicaResourceGcScope) {
  if (
    !peers.verified ||
    peers.devices.some(device => device.state === "unconfirmed") ||
    new Set(peers.devices.map(device => device.actor)).size !== peers.devices.length
  )
    return "peer-unconfirmed" as const;
  const active = peers.devices.filter(device => device.state === "active"),
    horizon: Record<string, string> = Object.create(null);
  if (!active.length || active.length > 256 || !active.some(device => device.current))
    return "peer-unconfirmed" as const;
  for (const device of active) {
    const watermark = device.watermark;
    if (
      !watermark ||
      !watermark.settled ||
      watermark.source !== scope.source ||
      watermark.epoch !== scope.epoch ||
      watermark.profile !== scope.profile ||
      watermark.checkpoint !== scope.checkpoint ||
      watermark.protocolEpoch !== scope.protocolEpoch ||
      watermark.schemaRevision !== scope.schemaRevision
    )
      return "peer-unconfirmed" as const;
    for (const [key, sequence] of Object.entries(readReplicaAppliedVector(watermark.applied)))
      if (BigInt(sequence) > BigInt(horizon[key] ?? "0")) horizon[key] = sequence;
  }
  if (active.some(device => !replicaVectorCovers(device.watermark!.applied, horizon)))
    return "state-not-converged" as const;
  return { actors: active.map(device => device.actor).sort(), horizon };
}
export function replicaResourceGcMembership(peers: ReplicaPeerView, scope: ReplicaResourceGcScope) {
  const membership = inspectMembership(peers, scope);
  if (typeof membership !== "string") return membership;
}

/** 只读试算不授予删除资格；共享分片按全部清单的持有并集保护，未知原件不猜归属。 */
export function planReplicaResourceGc(input: {
  readonly scope: ReplicaResourceGcScope;
  readonly peers: ReplicaPeerView;
  readonly observations: readonly ReplicaResourceRootObservation[];
  readonly materials: Iterable<{ readonly id: string; readonly manifest: unknown }>;
  readonly names: readonly string[];
  readonly lifecycle?: ReplicaResourceLifecycle;
}) {
  if (input.names.length > 256)
    throw new Error("REPLICA_RESOURCE_GC_CAPACITY: 试算对象批次超过预算");
  const { source, epoch, profile, checkpoint, protocolEpoch, schemaRevision } = input.scope;
  const scope = { source, epoch, profile, checkpoint, protocolEpoch, schemaRevision },
    peers = input.peers,
    blockers = new Set<ReplicaResourceGcBlocker>();
  const retained = new Set<string>(),
    observations = new Map<string, ReplicaResourceRootObservation>();
  const horizon: Record<string, string> = Object.create(null);
  const active = peers.devices.filter(device => device.state === "active");
  const digest = (value: unknown) => bytesHash(Buffer.from(canonicalJson(value)));
  try {
    readReplicaResourceGcScope(scope);
    const membership = inspectMembership(peers, scope);
    if (typeof membership === "string") blockers.add(membership);
    else Object.assign(horizon, membership.horizon);
    for (const observation of input.observations) {
      const { roots } = observation,
        { digest: hash, ...body } = roots;
      if (
        observations.has(roots.actor) ||
        hash !== digest(body) ||
        !roots.complete ||
        roots.blockers.length ||
        roots.target !== "resource_blobs" ||
        roots.source !== scope.source ||
        roots.epoch !== scope.epoch ||
        roots.profile !== scope.profile ||
        !observation.position.settled
      )
        blockers.add("roots-unconfirmed");
      observations.set(roots.actor, observation);
    }
    for (const device of active) {
      const watermark = device.watermark,
        observation = observations.get(device.actor);
      if (!watermark) continue;
      const applied = readReplicaAppliedVector(watermark.applied);
      if (
        !observation ||
        canonicalJson(readReplicaAppliedVector(observation.position.applied)) !==
          canonicalJson(applied) ||
        BigInt(observation.position.localSequence) !==
          BigInt(Object.hasOwn(applied, device.actor) ? applied[device.actor]! : "0")
      )
        blockers.add("state-not-converged");
    }
    for (const device of active) {
      const observation = observations.get(device.actor);
      if (!observation) {
        blockers.add("roots-unconfirmed");
        continue;
      }
      if (!replicaVectorCovers(observation.position.applied, horizon))
        blockers.add("state-not-converged");
      for (const ref of observation.roots.roots) {
        const key = JSON.parse(ref.key),
          id = key?.[0]?.[1]?.values?.[0]?.value;
        if (
          canonicalJson(ref) !==
          canonicalJson(resourceValueReference(`tau-resource:${String(id)}`).target)
        )
          throw new Error("invalid resource root");
        retained.add(String(id));
      }
    }
  } catch {
    blockers.add("roots-unconfirmed");
  }
  const inventory = inspectReplicaResourceGcInventory({ ...input, retained });
  for (const blocker of inventory.blockers) blockers.add(blocker);
  const candidates = blockers.size ? [] : inventory.candidates;
  const result = {
    mode: "dry-run" as const,
    scope,
    horizon,
    complete: blockers.size === 0,
    blockers: [...blockers].sort(),
    observations: active
      .map(device => ({
        actor: device.actor,
        roots: observations.get(device.actor)?.roots.digest ?? null,
      }))
      .sort((a, b) => (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0)),
    candidates,
    declaredBytes: candidates.reduce((sum, item) => sum + item.declaredBytes, 0),
    retainedObjects: inventory.retainedObjects,
    unknownObjects: inventory.unknownObjects,
    unavailableMaterials: inventory.unavailableMaterials,
  };
  return { ...result, digest: digest(result) };
}
