import type Database from "better-sqlite3";
import { canonicalJson, replicaVectorCovers } from "@tau/db-schema/replication";
import { readReplicaAppliedHorizon } from "./applied-horizon";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { decodeReplicaRollupManifest, type ReplicaRollupManifest } from "./rollup-transfer";
import { REPLICA_ROLLUP_METADATA } from "./rollup-state";

export interface ReplicaRollupWitness {
  readonly id: string;
  readonly manifest: string;
}
export const REPLICA_ROLLUP_INSTALL_METADATA: readonly string[] = [
  ...REPLICA_ROLLUP_METADATA,
  "replica_rollup_state",
];
function invalid(): never {
  throw new Error("REPLICA_ROLLUP_INVALID: 滚动接纳与实际安装不符");
}
export function readReplicaRollupWitness(
  witness: ReplicaRollupWitness,
  scope: { source: string; epoch: string; profile: string; protocolEpoch?: number }
): ReplicaRollupManifest {
  if (scope.protocolEpoch === undefined) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  const manifest = decodeReplicaRollupManifest(encodeUtf8(witness.manifest), {
    ...scope,
    id: witness.id,
    protocolEpoch: scope.protocolEpoch,
  });
  if (manifest.current.profile !== scope.profile)
    throw new Error("REPLICA_ROLLUP_INVALID: 滚动当前规则与候选不符");
  return manifest;
}

/** 最终CAS再次核对滚动见证与实际安装；只有完整无待发状态可成为新加入基线。 */
export function assertReplicaRollupInstallation(
  db: Database.Database,
  witness: ReplicaRollupWitness,
  manifest: ReplicaRollupManifest
): void {
  const saved = db
    .prepare("SELECT manifest_hash,manifest FROM replica_rollup_state WHERE id='main'")
    .get() as { manifest_hash: string; manifest: Uint8Array } | undefined;
  const state = db
    .prepare("SELECT checkpoint,lamport,next_sequence,actor_id FROM replica_state WHERE id='main'")
    .get() as
    | { checkpoint: Uint8Array; lamport: bigint; next_sequence: bigint; actor_id: string }
    | undefined;
  if (
    !saved ||
    saved.manifest_hash !== witness.id ||
    decodeUtf8(saved.manifest) !== witness.manifest ||
    !state ||
    canonicalJson(JSON.parse(decodeUtf8(state.checkpoint)) as unknown) !==
      canonicalJson(manifest.original) ||
    state.lamport.toString() !== manifest.clock
  )
    invalid();
  const count = (condition = "") =>
    Number(db.prepare(`SELECT count(*) FROM replica_rows ${condition}`).pluck().get());
  if (
    count() !== manifest.currentRowCount ||
    count("WHERE baseline IS NOT NULL") !== manifest.baselineRowCount
  )
    invalid();
  const sequence = db
    .prepare("SELECT COALESCE(MAX(sequence),0) FROM replica_events WHERE actor=?")
    .pluck()
    .get(state.actor_id);
  if (sequence !== state.next_sequence) invalid();
  for (const table of [
    "replica_outbox",
    "replica_capture_batches",
    "replica_publication_pending",
    "replica_publication_links",
    "replica_publication_disputes",
    "replica_unknown_state",
  ])
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) invalid();
  if (
    db
      .prepare(
        "SELECT 1 FROM replica_inbox i WHERE status<>'known' OR detail IS NOT NULL OR event_id IS NULL OR NOT EXISTS(SELECT 1 FROM replica_events e WHERE e.id=i.event_id) LIMIT 1"
      )
      .get()
  )
    invalid();
  const horizon = readReplicaAppliedHorizon(db);
  if (
    !horizon.complete ||
    !replicaVectorCovers(horizon.applied, manifest.covered) ||
    !replicaVectorCovers(manifest.covered, horizon.applied)
  )
    invalid();
}
