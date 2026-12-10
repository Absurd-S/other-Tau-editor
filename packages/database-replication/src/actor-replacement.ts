import {
  canonicalJson,
  decodeReplicaPeerRecord,
  MAX_COUNTER,
  readObject,
  readText,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { createHash } from "./crypto";
import type { ReplicaDriver } from "./driver";
import { bytesHash } from "./objects";
import type { ReplicaRegistrationScope } from "./registration";

export interface ReplicaActorReplacement extends ReplicaRegistrationScope {
  readonly format: "tau-replica-actor-replacement";
  readonly version: 1;
  readonly epoch: string;
  readonly previousActor: string;
  readonly actor: string;
  readonly retirement: string;
  readonly id: string;
  readonly phase: "pending" | "complete";
}
export function replicaActorReplacementKey(scope: ReplicaRegistrationScope): string {
  return createHash("sha256")
    .update(canonicalJson(["tau-replica-actor-replacement", scope.sourceId, scope.generation]))
    .digest("hex");
}
export function readReplicaActorReplacement(
  raw: string,
  scope: ReplicaRegistrationScope
): ReplicaActorReplacement {
  try {
    return decode(raw, scope);
  } catch {
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID: 本机重新加入意图损坏，原材料保留");
  }
}
function decode(raw: string, scope: ReplicaRegistrationScope): ReplicaActorReplacement {
  if (new TextEncoder().encode(raw).byteLength > 4096)
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
  const value = readObject(JSON.parse(raw));
  const result: ReplicaActorReplacement = {
    format: "tau-replica-actor-replacement",
    version: 1,
    sourceId: readText(value.sourceId),
    generation: readText(value.generation),
    epoch: readText(value.epoch),
    previousActor: readText(value.previousActor),
    actor: readText(value.actor),
    retirement: readText(value.retirement),
    id: readText(value.id),
    phase: value.phase === "pending" ? "pending" : "complete",
  };
  if (
    result.sourceId !== scope.sourceId ||
    result.generation !== scope.generation ||
    result.previousActor === result.actor ||
    [
      result.sourceId,
      result.generation,
      result.epoch,
      result.previousActor,
      result.actor,
      result.id,
    ].some(text => text.includes("\0") || new TextEncoder().encode(text).byteLength > 256) ||
    result.previousActor.includes("#") ||
    result.actor.includes("#") ||
    !/^[a-f0-9]{64}$/.test(result.retirement) ||
    canonicalJson(result) !== raw
  )
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID: 本机重新加入意图损坏，原材料保留");
  return result;
}

function retirement(
  db: Database.Database,
  digest: string,
  scope: { source: string; epoch: string },
  actor: string
): void {
  const row = db
    .prepare(
      "SELECT payload,status,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records WHERE digest=?"
    )
    .safeIntegers(true)
    .get(digest) as
    | {
        payload: Uint8Array;
        status: string;
        actor_id: string;
        issuer_id: string;
        sequence: bigint;
        kind: string;
        published: bigint;
      }
    | undefined;
  if (!row || row.status !== "known" || row.published !== 1n || bytesHash(row.payload) !== digest)
    throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 退役原件尚未确认，原队列保留");
  const record = decodeReplicaPeerRecord(row.payload);
  if (
    record.kind !== "retirement" ||
    record.source !== scope.source ||
    record.epoch !== scope.epoch ||
    record.actor !== actor ||
    row.actor_id !== record.actor ||
    row.issuer_id !== record.issuer ||
    row.sequence !== BigInt(record.sequence) ||
    row.kind !== record.kind
  )
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID: 退役原件与当前来源不符");
}
export function replicaActorRetirement(
  db: Database.Database,
  scope: { source: string; epoch: string; actor: string }
): string | undefined {
  const rows = db
    .prepare(
      "SELECT digest FROM replica_peer_records WHERE actor_id=? AND kind='retirement' AND status='known' AND published=1 ORDER BY issuer_id,sequence,digest"
    )
    .all(scope.actor) as { digest: string }[];
  for (const row of rows) {
    retirement(db, row.digest, scope, scope.actor);
    return row.digest;
  }
  return undefined;
}

/** 只切换本机写入身份；原事件、队列、事实和逻辑时钟均留在原处。 */
export function replaceReplicaActor(
  driver: Pick<ReplicaDriver, "db" | "stamp">,
  scope: {
    source: string;
    epoch: string;
    actor: string;
    profile: string;
    generation: string;
    protocolEpoch: number;
  },
  input: {
    intent: ReplicaActorReplacement;
    expected: string;
    rebind?: (database: Database.Database, currentActor: string) => void;
  }
): "applied" | "known" | "stale" {
  const intent = readReplicaActorReplacement(canonicalJson(input.intent), {
    sourceId: scope.source,
    generation: scope.generation,
  });
  if (scope.protocolEpoch < 1) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  if (intent.epoch !== scope.epoch || ![intent.previousActor, intent.actor].includes(scope.actor))
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
  if (driver.db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  return driver.db
    .transaction(() => {
      const state = driver.db
        .prepare(
          "SELECT source_id,epoch,actor_id,profile_hash,revision FROM replica_state WHERE id='main'"
        )
        .safeIntegers(true)
        .get() as
        | {
            source_id: string;
            epoch: string;
            actor_id: string;
            profile_hash: string;
            revision: bigint;
          }
        | undefined;
      if (
        !state ||
        state.source_id !== scope.source ||
        state.epoch !== scope.epoch ||
        state.profile_hash !== scope.profile ||
        ![intent.previousActor, intent.actor].includes(state.actor_id)
      )
        throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
      retirement(driver.db, intent.retirement, scope, intent.previousActor);
      const capture = driver.db
        .prepare("SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'")
        .safeIntegers(true)
        .get() as { configuration: string; schema_cookie: bigint } | undefined;
      let configuration: Record<string, unknown> | undefined;
      if (capture) {
        configuration = readObject(JSON.parse(capture.configuration));
        if (
          configuration.sourceId !== scope.source ||
          configuration.generation !== scope.generation ||
          configuration.epoch !== scope.epoch ||
          configuration.actor !== state.actor_id ||
          configuration.profileHash !== scope.profile ||
          capture.schema_cookie !==
            BigInt(driver.db.pragma("schema_version", { simple: true }) as bigint | number)
        )
          throw new Error("REPLICA_CAPTURE_CONFLICT");
      }
      if (state.actor_id === intent.actor) {
        input.rebind?.(driver.db, state.actor_id);
        return "known" as const;
      }
      if (driver.stamp() !== input.expected) return "stale" as const;
      for (const table of [
        "replica_capture_batches",
        "replica_capture_parts",
        "replica_publication_pending",
      ])
        if (driver.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
          throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 原增量尚未封口，保留原配置与队列");
      if (
        driver.db
          .prepare(
            "SELECT 1 FROM replica_events WHERE actor=? UNION ALL SELECT 1 FROM replica_peer_records WHERE actor_id=? OR issuer_id=? LIMIT 1"
          )
          .get(intent.actor, intent.actor, intent.actor)
      )
        throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID: 新身份已被使用");
      if (state.revision >= MAX_COUNTER) throw new Error("REPLICA_CAPACITY");
      input.rebind?.(driver.db, state.actor_id);
      driver.db
        .prepare(
          "UPDATE replica_state SET actor_id=?,next_sequence=0,revision=revision+1 WHERE id='main'"
        )
        .run(intent.actor);
      if (configuration)
        driver.db
          .prepare("UPDATE replica_capture_state SET configuration=? WHERE id='main'")
          .run(canonicalJson({ ...configuration, actor: intent.actor }));
      return "applied" as const;
    })
    .immediate();
}
