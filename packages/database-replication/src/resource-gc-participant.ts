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
import {
  inspectReplicaResourceGcInventory,
  type ReplicaResourceGcCandidate,
  type ReplicaResourceGcScope,
} from "./resource-gc";
import { readReplicaResourceGcProbe } from "./resource-gc-control";
import type { ReplicaRetentionRoots } from "./retention-roots";
import type { ReplicaResourceLifecycle } from "./resource-gc-lifecycle";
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

function resourceRootId(ref: ReplicaRetentionRoots["roots"][number]): string {
  const key = JSON.parse(ref.key),
    id = key?.[0]?.[1]?.values?.[0]?.value;
  if (
    canonicalJson(resourceValueReference(`tau-resource:${String(id)}`).target) !==
    canonicalJson(ref)
  )
    return invalid();
  return String(id);
}
function inspectResourceFacts(
  store: ReplicaStore,
  material: {
    readonly scope: ReplicaResourceGcScope;
    readonly horizon: Readonly<Record<string, string>>;
    readonly objects: readonly ReplicaResourceGcCandidate[];
  },
  schemaRevision: number,
  local?: ReplicaRootContributor
) {
  const stamp = store.driver.stamp(),
    roots = store.retentionRoots("resource_blobs", local),
    position = store.peerPosition(),
    { db } = store.driver;
  if (material.scope.checkpoint !== store.publicationCheckpointSource().header.id) return invalid();
  const wanted = new Map(material.objects.map(item => [item.sha256, item])),
    needed = new Map<string, ReplicaResourceGcCandidate>();
  let materialComplete = true;
  try {
    for (const ref of roots.roots) {
      const id = resourceRootId(ref),
        raw = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
      if (typeof raw !== "string") return invalid();
      const value = readResourceMaterial(JSON.parse(raw), bytesHash);
      if (value.rootHash !== id) return invalid();
      if (isUnavailableResource(value)) continue;
      for (const part of value.chunks) {
        const object = wanted.get(part.sha256);
        if (!object) continue;
        if (object.declaredBytes !== part.size) return invalid();
        needed.set(part.sha256, object);
      }
    }
  } catch {
    materialComplete = false;
  }
  if (!roots.complete || !materialComplete)
    for (const object of material.objects) needed.set(object.sha256, object);
  return {
    roots: roots.digest,
    position,
    resources: [...needed.values()],
    ready:
      material.scope.profile === store.profile.hash &&
      material.scope.protocolEpoch === store.protocolEpoch &&
      material.scope.schemaRevision === schemaRevision &&
      store.driver.stamp() === stamp &&
      roots.complete &&
      materialComplete &&
      position.settled &&
      replicaVectorCovers(position.applied, material.horizon) &&
      !needed.size,
  };
}

/** 私有根只在本机求交；对端只能得到摘要、候选交集和就绪状态。 */
export function inspectReplicaResourceGcProbe(
  store: ReplicaStore,
  bytes: Uint8Array,
  schemaRevision: number,
  local?: ReplicaRootContributor
) {
  const { id, value } = readReplicaResourceGcProbe(bytes, store.configuration),
    facts = inspectResourceFacts(store, value, schemaRevision, local);
  return { id, roots: facts.roots, ready: facts.ready, position: facts.position };
}
export type ReplicaResourceGcProbeInspection = ReturnType<typeof inspectReplicaResourceGcProbe>;

export function inspectReplicaResourceGc(
  store: ReplicaStore,
  bytes: Uint8Array,
  schemaRevision: number,
  local?: ReplicaRootContributor
) {
  const id = bytesHash(bytes),
    { mark } = decodeReplicaResourceGcMark(bytes, { ...store.configuration, id }),
    facts = inspectResourceFacts(store, mark, schemaRevision, local),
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
  const plans = [...replicaLocalResourceGcPlans(db, store.configuration)];
  if (!plans.some(plan => plan.id === id)) plans.push({ id, bytes });
  const lifecycle = readReplicaResourceLifecycle(store.configuration, plans),
    resources = facts.resources
      .map(object => ({ ...object, name: lifecycle.object(object.sha256) }))
      .sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  return {
    id,
    phase: (saved?.phase ?? "absent") as ReplicaResourceGcPhase,
    roots: facts.roots,
    lifecycle: lifecycle.digest,
    resources,
    resourcesDigest: digest({ id, roots: facts.roots, lifecycle: lifecycle.digest, resources }),
    position: facts.position,
    ready: facts.ready,
    initial: mark.participants.some(
      participant =>
        participant.actor === store.configuration.actor && participant.roots === facts.roots
    ),
  };
}

/** 只在显式整理时流式读取清单；不把其他设备的根伪装成本机观察。 */
export function inspectReplicaResourceGcCandidates(
  store: ReplicaStore,
  names: readonly string[],
  lifecycle: ReplicaResourceLifecycle,
  schemaRevision: number,
  local?: ReplicaRootContributor
) {
  const stamp = store.driver.stamp(),
    roots = store.retentionRoots("resource_blobs", local),
    scope: ReplicaResourceGcScope = {
      source: store.configuration.source,
      epoch: store.configuration.epoch,
      profile: store.profile.hash,
      checkpoint: store.publicationCheckpointSource().header.id,
      protocolEpoch: store.protocolEpoch ?? 0,
      schemaRevision,
    };
  const materials = (function* () {
    for (const row of store.driver.db
      .prepare("SELECT id,manifest FROM resource_blobs ORDER BY id")
      .iterate() as Iterable<{ id: string; manifest: string }>)
      yield { id: row.id, manifest: JSON.parse(row.manifest) };
  })();
  const result = inspectReplicaResourceGcInventory({
      scope,
      retained: roots.roots.map(resourceRootId),
      materials,
      names,
      lifecycle,
    }),
    complete = result.complete && roots.complete && store.driver.stamp() === stamp;
  return {
    ...result,
    scope,
    complete,
    candidates: complete ? result.candidates : [],
    declaredBytes: complete ? result.declaredBytes : 0,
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
