import {
  canonicalJson,
  readLogicalRows,
  referenceKey,
  replicaVectorCovers,
  type LogicalRow,
  type ReplicaCheckpointSource,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { decodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import { bytesHash } from "./objects";
import { readPacket } from "./packet-storage";
import { readReplicaRollupPage, type VerifiedReplicaRollup } from "./rollup-transfer";
import { ReplicaProviderSessionChanged } from "./transport";

/** 仅由本机隔离恢复成功后交回，不从远端清单或接纳回执构造。 */
export interface RollupReplayProof {
  readonly id: string;
  readonly inputs: string;
  readonly pages?: string;
}

export interface RollupVerification {
  /** 只在本轮新清单完整恢复并封口后交回，不进入持久证明。 */
  restoredId?: string;
  previous?: RollupReplayProof;
  confirmed?: RollupReplayProof;
  replayed?: number;
  reused?: number;
  reusedPages?: number;
}

export interface RollupReplayPrefix {
  readonly applied: ReadonlySet<string>;
  readonly rows: ReadonlyMap<string, LogicalRow>;
}

export async function baselineDigest(source: ReplicaCheckpointSource): Promise<string> {
  const hash = createHash("sha256");
  hash.update(canonicalJson(source.header));
  for await (const page of source.pages)
    for (const row of page) hash.update(canonicalJson(row)).update("\n");
  return hash.digest("hex");
}

// 旧发布组跨过其他事件时，原裁决可能经过多轮依赖排队，不能直接拼接尾段。
export function replayEvidence(
  db: Database.Database,
  rollup: VerifiedReplicaRollup,
  baseline: string,
  currentMaterial: string,
  prior?: { proof: RollupReplayProof; material: VerifiedReplicaRollup }
) {
  const manifest = rollup.manifest;
  if (db.prepare("SELECT 1 FROM replica_applications WHERE status<>'applied' LIMIT 1").get())
    return;
  const scope = canonicalJson([
    baseline,
    manifest.source,
    manifest.epoch,
    manifest.protocolEpoch,
    manifest.schemaRevision,
    manifest.profiles,
    manifest.current.profile,
    manifest.parts.filter(part => part.kind === "profiles"),
    db
      .prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name")
      .all(),
  ]);
  const all = createHash("sha256").update(rollup.id).update(scope);
  const prefix = createHash("sha256")
    .update(prior?.proof.id ?? "")
    .update(scope);
  for (const row of db
    .prepare("SELECT * FROM replica_schema_versions ORDER BY profile_hash")
    .iterate() as Iterable<{
    profile_hash: string;
    protocol_epoch: bigint;
    schema_revision: bigint;
    material: Uint8Array;
  }>) {
    // 首次收回本机规则声明会补登记同一份已验材料，规则身份和实际规则页仍须完全一致。
    if (
      row.profile_hash === manifest.current.profile &&
      row.protocol_epoch === BigInt(manifest.protocolEpoch) &&
      row.schema_revision === BigInt(manifest.schemaRevision) &&
      bytesHash(row.material) === currentMaterial
    )
      continue;
    const entry = canonicalJson([
      row.profile_hash,
      String(row.protocol_epoch),
      String(row.schema_revision),
      bytesHash(row.material),
    ]);
    all.update(entry);
    prefix.update(entry);
  }
  const old = prior?.material.manifest;
  let eligible =
    !!old &&
    prior?.proof.id === prior?.material.id &&
    replicaVectorCovers(manifest.covered, old.covered) &&
    BigInt(manifest.clock) > BigInt(old.clock);
  let appended = false;
  const applied = new Set<string>();
  const seen = new Set<string>();
  let lastGroup: string | null = null;
  let lastClock = 0n;
  let reusable = true;
  const publication = db.prepare("SELECT manifest FROM replica_publications WHERE id=?").pluck();
  const records = db.prepare(`
    SELECT e.id,e.actor,e.sequence,e.lamport,e.payload,a.detail,m.publication_id AS group_id
    FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id
    LEFT JOIN replica_publication_members m ON m.event_id=e.id
    ORDER BY e.lamport,e.actor,e.sequence`);
  for (const row of records.iterate() as Iterable<{
    id: string;
    actor: string;
    sequence: bigint;
    lamport: bigint;
    payload: Uint8Array;
    detail: string | null;
    group_id: string | null;
  }>) {
    if (row.detail === null) return;
    const group = row.group_id;
    if (group !== lastGroup) {
      if (row.lamport === lastClock || (group && seen.has(group))) reusable = false;
      if (group) seen.add(group);
    }
    const entry = canonicalJson([
      row.id,
      bytesHash(readPacket(db, row.payload)),
      row.detail,
      group,
      group && group !== lastGroup ? publication.get(group) : null,
    ]);
    all.update(entry);
    if (eligible && old) {
      if (
        row.sequence <= BigInt(Object.hasOwn(old.covered, row.actor) ? old.covered[row.actor] : "0")
      ) {
        if (row.lamport > BigInt(old.clock)) eligible = false;
        applied.add(row.id);
        prefix.update(entry);
      } else if (row.lamport <= BigInt(old.clock)) eligible = false;
      else appended = true;
    }
    lastClock = row.lamport;
    lastGroup = group;
  }
  return {
    proof: reusable ? { id: rollup.id, inputs: all.digest("hex") } : undefined,
    applied:
      reusable &&
      eligible &&
      appended &&
      applied.size &&
      prefix.digest("hex") === prior?.proof.inputs
        ? applied
        : undefined,
  };
}

/** 只读上次封口清单承诺的页；同摘要的页复用本轮已回读的原件。 */
export async function recoverReplayPrefix(
  previous: VerifiedReplicaRollup,
  profile: ReplicationProfile,
  applied: ReadonlySet<string>,
  touched: ReadonlySet<string>,
  local: (hash: string) => Uint8Array | undefined,
  inflate: (bytes: Uint8Array) => Uint8Array
): Promise<RollupReplayPrefix | undefined> {
  const rows = new Map<string, LogicalRow>();
  try {
    for await (const { part, bytes } of previous.parts("current", {
      local: async part => local(part.hash),
    })) {
      for (const item of readReplicaRollupPage(bytes, part)) {
        const [row] = readLogicalRows([JSON.parse(decodeUtf8(inflate(item)))], profile);
        const key = referenceKey(row.ref);
        if (touched.has(key)) {
          if (rows.has(key)) return;
          rows.set(key, row);
        }
      }
    }
  } catch (error) {
    if (
      error instanceof ReplicaProviderSessionChanged ||
      (error instanceof DOMException && error.name === "AbortError")
    )
      throw error;
    // 旧页或旧大字段已不可读时，仍可独立验证本轮完整归档。
    return;
  }
  if (rows.size !== touched.size) return;
  return { applied, rows };
}
