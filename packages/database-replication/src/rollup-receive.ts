import { canonicalJson, readReplicaCheckpointIdentity } from "@tau/db-schema/replication";
import { Buffer, encodeUtf8 } from "./bytes";
import type { ReplicaEndpoint } from "./transport";
import type { ReplicaRollupEndpoint, ReplicaRollupWitness } from "./rollup-installation";
import type { VerifiedReplicaRollup } from "./rollup-transfer";
import { decodeStoredKey } from "./stored-values";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";

function schema(bytes: Uint8Array): ReplicaSchemaAnnouncement | undefined {
  const pair = decodeStoredKey(bytes),
    [name, payload] = pair;
  if (pair.length !== 2 || name?.kind !== "text" || payload?.kind !== "blob")
    throw new Error("REPLICA_ROLLUP_INVALID: 协议原件结构不符");
  if (name.value !== "replica_schema_versions") return undefined;
  const values = decodeStoredKey(Buffer.from(payload.value, "hex")),
    [profile, epoch, revision, material] = values;
  if (
    values.length !== 4 ||
    profile?.kind !== "text" ||
    epoch?.kind !== "integer" ||
    revision?.kind !== "integer" ||
    material?.kind !== "blob"
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 规则原件结构不符");
  return {
    profileHash: profile.value,
    protocolEpoch: Number(epoch.value),
    schemaRevision: Number(revision.value),
    material: Buffer.from(material.value, "hex"),
  };
}

/** 既有设备只补齐原包；当前SQL、原基线、本机执行身份和未确认队列继续原地保留。 */
export async function receiveReplicaRollup(
  endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
  rollup: VerifiedReplicaRollup,
  schemaRevision: number,
  check?: () => void
): Promise<ReplicaRollupWitness> {
  const { manifest } = rollup;
  const witness = { id: rollup.id, manifest: canonicalJson(manifest) };
  if (
    manifest.source !== endpoint.configuration.source ||
    manifest.epoch !== endpoint.configuration.epoch ||
    manifest.protocolEpoch !== endpoint.protocolEpoch ||
    manifest.current.profile !== endpoint.profile.hash ||
    manifest.schemaRevision > schemaRevision
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 滚动接纳范围不符");
  const baseline = await (endpoint.publicationCheckpointSource?.() ?? endpoint.checkpointSource());
  if (
    canonicalJson(manifest.original) !==
    canonicalJson({
      ...readReplicaCheckpointIdentity(encodeUtf8(canonicalJson(baseline.header))),
      rows: [],
    })
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 原基线不符");
  if ((await endpoint.rollupReceipt())?.id === rollup.id) return witness;
  if (!endpoint.acceptSchema) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  for await (const page of rollup.pages("metadata")) {
    check?.();
    for (const bytes of page) {
      const announcement = schema(bytes);
      if (announcement) await endpoint.acceptSchema(announcement);
    }
  }
  for await (const page of rollup.pages("frames")) {
    check?.();
    for (const frame of page) {
      check?.();
      if ((await endpoint.receive(frame)) !== "known")
        throw new Error("REPLICA_ROLLUP_INVALID: 原包未被接纳，原材料保留");
    }
  }
  check?.();
  await endpoint.reconcile();
  await endpoint.adoptRollup({ witness, schemaRevision });
  return witness;
}
