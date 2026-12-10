import { canonicalJson, readReplicaCheckpointIdentity } from "@tau/db-schema/replication";
import { Buffer, encodeUtf8 } from "./bytes";
import type { ReplicaFieldObjects } from "./large-field-transport";
import type { ReplicaEndpoint } from "./transport";
import type { ReplicaRollupEndpoint, ReplicaRollupWitness } from "./rollup-installation";
import { readReplicaRollupPage, type VerifiedReplicaRollup } from "./rollup-transfer";
import { decodeStoredKey } from "./stored-values";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";
import { bytesHash } from "./objects";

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
): Promise<{ witness: ReplicaRollupWitness; adopted: boolean }> {
  const { manifest } = rollup;
  const witness = { id: rollup.id, manifest: canonicalJson(manifest) };
  const historical =
    endpoint.protocolEpoch === 3 &&
    endpoint.compatibleReadEpochs?.includes(2) &&
    manifest.protocolEpoch === 2;
  if (
    manifest.source !== endpoint.configuration.source ||
    manifest.epoch !== endpoint.configuration.epoch ||
    (manifest.protocolEpoch !== endpoint.protocolEpoch && !historical) ||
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
  if (!endpoint.acceptSchema) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  const objects =
    endpoint.readFieldObject && endpoint.writeFieldObject
      ? (endpoint as ReplicaEndpoint & ReplicaFieldObjects)
      : undefined;
  if (rollup.fields) {
    if (!objects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
    for (const kind of ["current", "origins"] as const)
      for await (const page of rollup.pages(kind))
        for (const item of page) {
          check?.();
          await rollup.fields(item, kind, objects);
        }
  }
  for await (const page of rollup.pages("metadata")) {
    check?.();
    for (const bytes of page) {
      await rollup.fields?.(bytes, "metadata", objects);
      const announcement = schema(bytes);
      if (announcement) await endpoint.acceptSchema(announcement);
    }
  }
  for await (const { part, bytes } of rollup.parts("frames")) {
    const page = readReplicaRollupPage(bytes, part);
    const known = new Set(await endpoint.knownEncodings(page.map(bytesHash)));
    check?.();
    for (const frame of page) {
      check?.();
      await rollup.fields?.(frame, "frames", objects);
      if (
        !known.has(bytesHash(frame)) &&
        (await endpoint.receive(
          frame,
          (await rollup.frameProtocolEpoch?.(frame)) ?? manifest.protocolEpoch
        )) !== "known"
      )
        throw new Error("REPLICA_ROLLUP_INVALID: 原包未被接纳，原材料保留");
    }
    await endpoint.indexRollupPart({ witness, part, bytes });
  }
  check?.();
  await endpoint.reconcile();
  if (!historical && manifest.current.profile === endpoint.profile.hash) {
    try {
      await endpoint.adoptRollup({ witness, schemaRevision });
      return { witness, adopted: true };
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("REPLICA_ROLLUP_WAITING"))
        throw error;
    }
  }
  return { witness, adopted: false };
}
