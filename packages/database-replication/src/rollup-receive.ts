import {
  canonicalJson,
  readObject,
  readReplicaCheckpointIdentity,
} from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import type { ReplicaFieldObjects } from "./large-field-transport";
import { receiveReplicaFieldClosure } from "./large-field-transport";
import { bytesHash, libraryObjectRoot } from "./objects";
import { downloadProgress, type ReplicaProgressListener } from "./progress";
import type { ReplicaRollupEndpoint, ReplicaRollupWitness } from "./rollup-installation";
import {
  encodeReplicaRollupPage,
  type ReplicaRollupPart,
  readReplicaRollupPage,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import { decodeStoredNativeValues } from "./stored-values";
import type { ReplicaEndpoint, ReplicaObjectProvider } from "./transport";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";

function schema(bytes: Uint8Array): ReplicaSchemaAnnouncement | undefined {
  const pair = decodeStoredNativeValues(bytes),
    [name, payload] = pair;
  if (pair.length !== 2 || typeof name !== "string" || !isReplicaBytes(payload))
    throw new Error("REPLICA_ROLLUP_INVALID: 协议原件结构不符");
  if (name !== "replica_schema_versions") return undefined;
  const values = decodeStoredNativeValues(payload),
    [profile, epoch, revision, material] = values;
  if (
    values.length !== 4 ||
    typeof profile !== "string" ||
    typeof epoch !== "bigint" ||
    typeof revision !== "bigint" ||
    !isReplicaBytes(material)
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 规则原件结构不符");
  return {
    profileHash: profile,
    protocolEpoch: Number(epoch),
    schemaRevision: Number(revision),
    material,
  };
}

// 只向前扫描一次。缺整页时保留已匹配的后续页，不用本地顺序推断事件身份。
function localFrameReader(
  endpoint: ReplicaEndpoint,
  parts: readonly ReplicaRollupPart[],
  check?: () => void
) {
  const hashes = new Set(parts.map(part => part.hash));
  let ahead: { hash: string; bytes: Uint8Array } | undefined;
  let cursor: string | undefined,
    exhausted = false,
    mismatch = false;
  let frames: readonly Uint8Array[] = [],
    offset = 0;
  const seen = new Set<string>();
  return async (part: ReplicaRollupPart) => {
    if (ahead) {
      if (ahead.hash !== part.hash) return;
      const { bytes } = ahead;
      ahead = undefined;
      return bytes;
    }
    if (mismatch) return;
    const page: Uint8Array[] = [];
    let size = 0;
    mismatch = true;
    while (page.length < part.items) {
      if (offset === frames.length) {
        if (exhausted) return;
        check?.();
        const next = await endpoint.framesPage(cursor);
        if (next.restarted || !next.frames.length || next.cursor === cursor) return;
        cursor = next.cursor;
        exhausted = !next.hasMore;
        frames = next.frames;
        offset = 0;
      }
      const frame = frames[offset++],
        hash = bytesHash(frame);
      if (seen.has(hash)) continue;
      if (seen.size >= 65536) return;
      seen.add(hash);
      size += frame.byteLength;
      if (size > Math.max(part.rawBytes, 4 * 1024 * 1024)) return;
      page.push(frame);
    }
    const { bytes } = encodeReplicaRollupPage(page);
    const hash = bytesHash(bytes);
    if (!hashes.has(hash)) return;
    mismatch = false;
    if (hash === part.hash) return bytes;
    ahead = { hash, bytes };
  };
}

export async function receiveReplicaRollup(
  endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
  rollup: VerifiedReplicaRollup,
  schemaRevision: number,
  check?: () => void
) {
  const scan = receiveReplicaRollupPages(endpoint, rollup, schemaRevision, check);
  for (;;) {
    const step = await scan.next();
    if (step.done) return step.value;
  }
}

/** 既有设备只补齐原包；当前SQL、原基线、本机执行身份和未确认队列继续原地保留。 */
export async function* receiveReplicaRollupPages(
  endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
  rollup: VerifiedReplicaRollup,
  schemaRevision: number,
  check?: () => void,
  incremental?: {
    provider: ReplicaObjectProvider;
    progress: ReplicaProgressListener;
  }
): AsyncGenerator<void | "events", { witness: ReplicaRollupWitness; adopted: boolean }> {
  const { manifest } = rollup;
  const witness = { id: rollup.id, manifest: canonicalJson(manifest) };
  const historical = endpoint.compatibleReadEpochs?.includes(manifest.protocolEpoch);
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
  const parts = manifest.parts.filter(part => part.kind === "frames");
  const total = parts.length;
  let completed = 0;
  const report = downloadProgress(parts, progress =>
    incremental?.progress({ ...progress, stage: "verifying-rollup" })
  );
  if (incremental) yield "events";
  report();
  // 已接纳但缺索引时只核对原包页。分叉补齐与维护核验仍须读取完整材料。
  const receipt =
    incremental && manifest.protocolEpoch === endpoint.protocolEpoch
      ? await endpoint.rollupReceipt()
      : undefined;
  if (receipt?.id === witness.id && receipt.manifest === witness.manifest) {
    const local = localFrameReader(endpoint, parts, check);
    for await (const { part, bytes } of rollup.parts("frames", { check, local })) {
      check?.();
      await endpoint.indexRollupPart({ witness, part, bytes });
      report(part);
      if (++completed < total) yield;
    }
    check?.();
    return { witness, adopted: true };
  }
  if (!endpoint.acceptSchema) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  const objects =
    endpoint.readFieldObject && endpoint.writeFieldObject
      ? (endpoint as ReplicaEndpoint & ReplicaFieldObjects)
      : undefined;
  const fast = incremental && !historical && manifest.current.profile === endpoint.profile.hash;
  if (fast) {
    for (const hash of manifest.fieldRoots ?? []) {
      check?.();
      if (!objects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
      await receiveReplicaFieldClosure(
        incremental.provider,
        libraryObjectRoot(manifest.source, manifest.epoch),
        objects,
        hash,
        manifest.protocolEpoch
      );
      yield;
    }
  } else if (rollup.fields) {
    if (!objects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
    for (const kind of ["current", "origins"] as const)
      for await (const page of rollup.pages(kind)) {
        for (const item of page) {
          check?.();
          await rollup.fields(item, kind, objects);
        }
        yield;
      }
  }
  const acceptSchema = endpoint.acceptSchema.bind(endpoint);
  async function* readSchemas() {
    for await (const { part, bytes } of rollup.parts("metadata", incremental && { check })) {
      check?.();
      for (const item of readReplicaRollupPage(bytes, part)) {
        await rollup.fields?.(item, "metadata", objects);
        const announcement = schema(item);
        if (announcement) await acceptSchema(announcement);
      }
      yield;
    }
  }
  let schemasRead = !fast;
  if (schemasRead) yield* readSchemas();
  const options = incremental && {
    check,
    local: fast ? localFrameReader(endpoint, parts, check) : undefined,
  };
  for await (const { part, bytes } of rollup.parts("frames", options)) {
    const page = readReplicaRollupPage(bytes, part);
    const known = new Set(await endpoint.knownEncodings(page.map(bytesHash)));
    check?.();
    for (const frame of page) {
      check?.();
      await rollup.fields?.(frame, "frames", objects);
      if (known.has(bytesHash(frame))) continue;
      if (!schemasRead) {
        const input = readObject(JSON.parse(decodeUtf8(frame)));
        const body = input.kind === "publication" ? readObject(input.event) : input;
        if (body.profile !== endpoint.profile.hash) {
          yield* readSchemas();
          schemasRead = true;
        }
      }
      if (
        (await endpoint.receive(
          frame,
          (await rollup.frameProtocolEpoch?.(frame)) ?? manifest.protocolEpoch
        )) !== "known"
      )
        throw new Error("REPLICA_ROLLUP_INVALID: 原包未被接纳，原材料保留");
    }
    await endpoint.indexRollupPart({ witness, part, bytes });
    completed++;
    report(part);
    if (completed < total) yield;
  }
  check?.();
  incremental?.progress({ stage: "applying" });
  if (endpoint.reconcileRemote) await endpoint.reconcileRemote({ retryFailed: true });
  else await endpoint.reconcile();
  check?.();
  if (!historical && manifest.current.profile === endpoint.profile.hash) {
    try {
      await endpoint.preparePeerHorizon?.();
      check?.();
      await endpoint.adoptRollup({ witness, schemaRevision });
      return { witness, adopted: true };
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (!error.message.startsWith("REPLICA_ROLLUP_WAITING") &&
          !error.message.startsWith("REPLICA_PLAN_STALE"))
      )
        throw error;
    }
  }
  return { witness, adopted: false };
}
