import {
  canonicalJson,
  isUnavailableResource,
  readResourceMaterial,
  replicaVectorCovers,
  resourceValueReference,
} from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import { decodeReplicaResourceGcMark, readReplicaResourceLifecycle } from "./resource-gc-lifecycle";
import { replicaLocalResourceGcPlans } from "./resource-gc-fence";
import type { ReplicaResourceGcCandidate } from "./resource-gc";
import type { ReplicaRootContributor } from "./retention-roots";
import type { ReplicaStore } from "./store";

export type ReplicaResourceGcPhase = "absent" | "observed" | "held" | "released";
export type ReplicaResourceGcAction = "remember" | "hold" | "release";
export interface ReplicaResourceGcTransition {
  readonly action: ReplicaResourceGcAction;
  readonly plan: Uint8Array;
  readonly roots: string;
}
export type ReplicaResourceGcTransitionResult =
  | { readonly applied: false }
  | {
      readonly applied: true;
      readonly phase: Exclude<ReplicaResourceGcPhase, "absent">;
      readonly held: boolean;
      readonly token?: string;
    };
export interface ReplicaResourceGcRequest {
  readonly plan: Uint8Array;
  readonly action: "inspect" | ReplicaResourceGcAction;
  readonly verified?: { readonly roots: string; readonly resources: string };
}
const invalid = (): never => {
  throw new Error("REPLICA_RESOURCE_GC_INVALID: 回收参与见证无效，原件与队列保留");
};
const digest = (value: unknown) => bytesHash(Buffer.from(canonicalJson(value)));

/** 私有根只在本机求交；对端只能得到摘要、候选交集和就绪状态。 */
export function inspectReplicaResourceGc(
  store: ReplicaStore,
  bytes: Uint8Array,
  schemaRevision: number,
  local?: ReplicaRootContributor
) {
  const stamp = store.driver.stamp();
  const id = bytesHash(bytes),
    { mark } = decodeReplicaResourceGcMark(bytes, { ...store.configuration, id }),
    roots = store.retentionRoots("resource_blobs", local),
    position = store.peerPosition(),
    { db } = store.driver;
  const saved = db
    .prepare(
      "SELECT f.plan,COALESCE(r.phase,'held') AS phase FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE f.plan_hash=?"
    )
    .get(Buffer.from(id, "hex")) as { plan: Uint8Array; phase: string } | undefined;
  if (
    saved &&
    (!(saved.plan instanceof Uint8Array) ||
      bytesHash(saved.plan) !== id ||
      !["observed", "held", "released"].includes(saved.phase))
  )
    return invalid();
  const checkpoint = store.publicationCheckpointSource().header.id;
  if (mark.scope.checkpoint !== checkpoint) return invalid();
  const plans = [...replicaLocalResourceGcPlans(db, store.configuration)];
  if (!plans.some(plan => plan.id === id)) plans.push({ id, bytes });
  const lifecycle = readReplicaResourceLifecycle(store.configuration, plans);
  const wanted = new Map(mark.objects.map(item => [item.sha256, item])),
    needed = new Map<string, ReplicaResourceGcCandidate>();
  let materialComplete = true;
  try {
    for (const ref of roots.roots) {
      const key = JSON.parse(ref.key),
        value = key?.[0]?.[1]?.values?.[0]?.value,
        target = resourceValueReference(`tau-resource:${String(value)}`).target;
      if (canonicalJson(target) !== canonicalJson(ref)) return invalid();
      const raw = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(value);
      if (typeof raw !== "string") return invalid();
      const material = readResourceMaterial(JSON.parse(raw), bytesHash);
      if (material.rootHash !== value) return invalid();
      if (isUnavailableResource(material)) continue;
      for (const part of material.chunks) {
        const object = wanted.get(part.sha256);
        if (!object) continue;
        if (object.declaredBytes !== part.size) return invalid();
        needed.set(part.sha256, object);
      }
    }
  } catch {
    materialComplete = false;
  }
  // 未封口的本机输入不能证明零引用；解除时保守核验整批新路径。
  if (!roots.complete || !materialComplete)
    for (const object of mark.objects) needed.set(object.sha256, object);
  const resources = [...needed.values()]
    .map(object => ({ ...object, name: lifecycle.object(object.sha256) }))
    .sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  const current =
    mark.scope.profile === store.profile.hash &&
    mark.scope.protocolEpoch === store.protocolEpoch &&
    mark.scope.schemaRevision === schemaRevision;
  return {
    id,
    phase: (saved?.phase ?? "absent") as ReplicaResourceGcPhase,
    roots: roots.digest,
    lifecycle: lifecycle.digest,
    resources,
    resourcesDigest: digest({ id, roots: roots.digest, lifecycle: lifecycle.digest, resources }),
    position,
    ready:
      current &&
      store.driver.stamp() === stamp &&
      roots.complete &&
      materialComplete &&
      position.settled &&
      replicaVectorCovers(position.applied, mark.horizon) &&
      !resources.length,
    initial: mark.participants.some(
      participant =>
        participant.actor === store.configuration.actor && participant.roots === roots.digest
    ),
  };
}
export type ReplicaResourceGcInspection = ReturnType<typeof inspectReplicaResourceGc>;
export interface ReplicaResourceGcParticipation {
  readonly inspection: ReplicaResourceGcInspection;
  readonly transition: ReplicaResourceGcTransitionResult;
  readonly valid: boolean;
}
export function canTransitionReplicaResourceGc(
  request: ReplicaResourceGcRequest,
  inspection: ReplicaResourceGcInspection
): boolean {
  if (request.action === "remember") return true;
  if (request.action === "hold") return inspection.ready && inspection.initial;
  if (request.action === "release")
    return (
      inspection.phase !== "absent" &&
      request.verified?.roots === inspection.roots &&
      request.verified?.resources === inspection.resourcesDigest
    );
  return false;
}

/** Node的同连接短事务；移动端使用同一规划结果，由原生Retention租约安装。 */
export function transitionReplicaResourceGc(
  store: ReplicaStore,
  request: ReplicaResourceGcRequest,
  schemaRevision: number,
  local?: ReplicaRootContributor
): ReplicaResourceGcTransitionResult {
  const stamp = store.driver.stamp();
  const inspection = inspectReplicaResourceGc(store, request.plan, schemaRevision, local);
  if (!canTransitionReplicaResourceGc(request, inspection)) return { applied: false };
  const { db } = store.driver,
    key = Buffer.from(inspection.id, "hex");
  return db
    .transaction(() => {
      if (store.driver.stamp() !== stamp) return { applied: false as const };
      if (inspection.phase === "absent") {
        db.prepare("INSERT INTO replica_resource_gc_fences VALUES(?,?)").run(
          key,
          Buffer.from(request.plan)
        );
        if (request.action === "remember")
          db.prepare("INSERT INTO replica_resource_gc_releases VALUES(?,'observed')").run(key);
      } else if (request.action === "hold" && inspection.phase === "observed") {
        db.prepare("DELETE FROM replica_resource_gc_releases WHERE plan_hash=?").run(key);
      } else if (request.action === "release") {
        db.prepare(
          "INSERT INTO replica_resource_gc_releases VALUES(?,'released') ON CONFLICT(plan_hash) DO UPDATE SET phase='released' WHERE phase<>'released'"
        ).run(key);
      }
      const phase = db
        .prepare(
          "SELECT COALESCE((SELECT phase FROM replica_resource_gc_releases WHERE plan_hash=?),'held')"
        )
        .pluck()
        .get(key);
      if (!["observed", "held", "released"].includes(phase as string)) return invalid();
      return {
        applied: true as const,
        phase: phase as Exclude<ReplicaResourceGcPhase, "absent">,
        held: store.resourceCollectionHeld(),
      };
    })
    .immediate();
}
