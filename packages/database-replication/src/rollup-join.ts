import {
  canonicalJson,
  readReplicaAppliedVector,
  replicaVectorCovers,
  type ReplicationProfile,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import { readReplicaJoinCheckpoint, type ReplicaJoinOrigin } from "./checkpoint-transfer";
import type { ReplicaObjectProvider } from "./transport";
import type { ReplicaBootstrapJoinSource } from "./bootstrap";
import {
  readReplicaRollup,
  replicaRollupObjectRoot,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";

export type ReplicaJoinObjectProvider = Pick<ReplicaObjectProvider, "get"> &
  Partial<Pick<ReplicaObjectProvider, "list">>;
export async function listReplicaRollupManifests(
  provider: ReplicaJoinObjectProvider,
  scope: { source: string; epoch: string; protocolEpoch: number }
): Promise<readonly string[]> {
  if (!Number.isSafeInteger(scope.protocolEpoch) || scope.protocolEpoch < 2 || !provider.list)
    throw new Error("REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE: 滚动资料须提供有界列举，原请求保留");
  const prefix = `${replicaRollupObjectRoot(scope)}manifests/`,
    names = new Set<string>(),
    cursors = new Set<string>();
  let after: string | undefined;
  do {
    const page = await provider.list(prefix, after);
    if (
      !page ||
      !Array.isArray(page.names) ||
      page.names.length > 256 ||
      (page.next !== undefined && (typeof page.next !== "string" || page.next.length > 4096))
    )
      throw new Error("REPLICA_ROLLUP_INVALID: 滚动列举回执无效");
    for (const name of page.names) {
      if (
        typeof name !== "string" ||
        !name.startsWith(prefix) ||
        !/^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)) ||
        names.has(name)
      )
        throw new Error("REPLICA_ROLLUP_INVALID: 滚动列举越界或重复");
      names.add(name);
      if (names.size > 256)
        throw new Error("REPLICA_ROLLUP_CAPACITY: 滚动清单超过有界预算，原材料保留");
    }
    after = page.next || undefined;
    if (after && (!page.names.length || cursors.has(after)))
      throw new Error("REPLICA_ROLLUP_INVALID: 滚动列举游标未前进");
    if (after) cursors.add(after);
  } while (after);
  return [...names].sort();
}

/** 原检查点头固定配对身份；只有覆盖完整可比水位的当前规则滚动材料能替代分页接纳。 */
export async function readReplicaJoinSource(
  provider: ReplicaJoinObjectProvider,
  origin: ReplicaJoinOrigin,
  current: ReplicationProfile,
  schemaRevision: number,
  protocolEpoch?: number
): Promise<ReplicaBootstrapJoinSource> {
  if (protocolEpoch !== undefined && (!Number.isSafeInteger(protocolEpoch) || protocolEpoch < 1))
    throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  const baseline = await readReplicaJoinCheckpoint(provider, origin, current, schemaRevision);
  if (protocolEpoch === undefined || protocolEpoch < 2) return baseline;
  const scope = { source: origin.sourceId, epoch: origin.epoch, protocolEpoch };
  const names = await listReplicaRollupManifests(provider, scope);
  const selected = await selectReplicaRollup(provider, names, {
    ...scope,
    profile: current.hash,
    schemaRevision,
    original: baseline.header,
    profiles: baseline.profileHistory?.map(step => step.profile.hash),
    joining: true,
  });
  return selected
    ? { rollup: selected, schemaRevision, profileHistory: baseline.profileHistory }
    : baseline;
}

export async function selectReplicaRollup(
  provider: ReplicaJoinObjectProvider,
  names: readonly string[],
  scope: {
    source: string;
    epoch: string;
    protocolEpoch: number;
    profile: string;
    schemaRevision: number;
    original: ReplicaCheckpoint;
    profiles?: readonly string[];
    joining?: boolean;
  }
): Promise<VerifiedReplicaRollup | undefined> {
  let selected: VerifiedReplicaRollup | undefined;
  let eligible = false;
  let required: Readonly<Record<string, string>> = {};
  for (const name of names) {
    const rollup = await readReplicaRollup(provider, {
      ...scope,
      id: name.slice(name.lastIndexOf("/") + 1, -5),
    });
    const manifest = rollup.manifest;
    if (canonicalJson(manifest.original) !== canonicalJson(scope.original))
      throw new Error("REPLICA_ROLLUP_INVALID: 滚动原基线与配对不符");
    if (manifest.schemaRevision > scope.schemaRevision) {
      if (scope.joining) throw new Error("REPLICA_PROFILE_CHANGED: 滚动状态要求更新软件");
      continue;
    }
    if (
      scope.joining &&
      manifest.schemaRevision === scope.schemaRevision &&
      manifest.current.profile !== scope.profile
    )
      throw new Error("REPLICA_PROFILE_CHANGED: 当前结构版本的滚动规则与本机不符");
    if (scope.joining && manifest.current.profile !== scope.profile) continue;
    if (scope.profiles && canonicalJson(scope.profiles) !== canonicalJson(manifest.profiles))
      throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 滚动规则路径与配对见证不符");
    eligible = true;
    const union: Record<string, string> = { ...required };
    for (const [actor, sequence] of Object.entries(manifest.covered))
      if (BigInt(sequence) > BigInt(union[actor] ?? "0")) union[actor] = sequence;
    required = readReplicaAppliedVector(union);
    if (replicaVectorCovers(manifest.covered, required)) selected = rollup;
    else if (selected && !replicaVectorCovers(selected.manifest.covered, required))
      selected = undefined;
  }
  if (eligible && !selected && scope.joining)
    throw new Error("REPLICA_ROLLUP_WAITING: 并发滚动水位尚待合并，原请求保留");
  return selected;
}
