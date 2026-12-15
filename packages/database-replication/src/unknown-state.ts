import type Database from "better-sqlite3";
import {
  canonicalJson,
  classifyReplicaSchemaChange,
  UnsupportedReplicaProtocol,
  type EventOutcome,
  type ReplicaEvent,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { Buffer, decodeUtf8 } from "./bytes";
import { decodeReplicaProfileMaterial } from "./schema-history";
import type { ReplicaProfileHistory } from "./profile-history";
import type { CapturedRow } from "./driver";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import { ReplicaRows } from "./rows";

export interface ReplicaSchemaAnnouncement {
  readonly protocolEpoch: number;
  readonly schemaRevision: number;
  readonly profileHash: string;
  readonly material: Uint8Array;
}

export function isAdditiveReplicaMaterialization(
  previous: ReplicationProfile,
  current: ReplicationProfile,
  changes: readonly CapturedRow[],
  materializingUnknown: boolean
): boolean {
  if (classifyReplicaSchemaChange(previous, current).kind !== "additive") return false;
  // 已核验旧SQL后，新表约束可以让旧端已应用的删除在完整重放中成为冲突。
  if (materializingUnknown) return true;
  return changes.every(change => {
    const old = previous.tables.find(table => table.name === change.table);
    if (!old) return change.operation === "insert";
    if (change.operation !== "update") return false;
    const table = current.tables.find(table => table.name === change.table);
    return (
      table !== undefined &&
      table.columns.every(
        (column, index) =>
          !old.columns.some(before => before.name === column.name) ||
          change.newValues[index] === undefined ||
          change.oldValues[index] === change.newValues[index]
      )
    );
  });
}

/** 原包承担完整历史；此索引持有尚不能物化的字段及引用，直到同事务解包成功。 */
export class ReplicaUnknownState {
  get materializable(): boolean {
    const entries = this.db
      .prepare("SELECT DISTINCT table_name,field_id FROM replica_unknown_state")
      .iterate() as Iterable<{
      table_name: string;
      field_id: string;
    }>;
    for (const entry of entries) {
      const table = this.current.tables.find(table => table.name === entry.table_name);
      if (
        table &&
        (entry.field_id === "*" || table.fields.some(field => field.id === entry.field_id))
      )
        return true;
    }
    return false;
  }
  constructor(
    private readonly db: Database.Database,
    private readonly current: ReplicationProfile,
    private readonly history: ReplicaProfileHistory,
    readonly protocolEpoch: number,
    private readonly compatibleReadEpochs: readonly number[] = []
  ) {
    const epochs = replicaReadProtocolEpochs(protocolEpoch, compatibleReadEpochs);
    const versions = db
      .prepare("SELECT profile_hash,protocol_epoch,material FROM replica_schema_versions")
      .iterate() as Iterable<{
      profile_hash: string;
      protocol_epoch: bigint;
      material: Buffer;
    }>;
    for (const version of versions) {
      if (!epochs.some(epoch => version.protocol_epoch === BigInt(epoch)))
        throw new UnsupportedReplicaProtocol(
          "REPLICA_PROTOCOL_EPOCH_MIGRATION_REQUIRED: 原规则和队列保留"
        );
      const profile = decodeReplicaProfileMaterial(version.material, version.profile_hash);
      history.registerSchema(profile, version.material.byteLength);
    }
  }

  accept(input: ReplicaSchemaAnnouncement): void {
    if (
      !replicaReadProtocolEpochs(this.protocolEpoch, this.compatibleReadEpochs).includes(
        input.protocolEpoch
      )
    )
      throw new UnsupportedReplicaProtocol(
        "REPLICA_PROTOCOL_EPOCH_REQUIRED: 请升级到兼容软件，原队列保留"
      );
    if (!Number.isSafeInteger(input.schemaRevision) || input.schemaRevision < 1)
      throw new Error("REPLICA_SCHEMA_REVISION_INVALID");
    const profile = decodeReplicaProfileMaterial(input.material, input.profileHash);
    if (!this.history.canReadSchema(profile))
      throw new UnsupportedReplicaProtocol(
        "REPLICA_PROTOCOL_EPOCH_REQUIRED: 新规则改变既有存储契约"
      );
    this.db
      .transaction(() => {
        const saved = this.db
          .prepare(
            "SELECT material,protocol_epoch,schema_revision FROM replica_schema_versions WHERE profile_hash=?"
          )
          .get(input.profileHash) as
          | {
              material: Buffer;
              protocol_epoch: bigint;
              schema_revision: bigint;
            }
          | undefined;
        if (saved) {
          if (
            !saved.material.equals(Buffer.from(input.material)) ||
            !replicaReadProtocolEpochs(this.protocolEpoch, this.compatibleReadEpochs).some(
              epoch => saved.protocol_epoch === BigInt(epoch)
            )
          )
            throw new Error("REPLICA_SCHEMA_MATERIAL_CONFLICT");
          return;
        }
        this.db
          .prepare(
            "INSERT INTO replica_schema_versions(profile_hash,protocol_epoch,schema_revision,material) VALUES(?,?,?,?)"
          )
          .run(
            input.profileHash,
            input.protocolEpoch,
            input.schemaRevision,
            Buffer.from(input.material)
          );
      })
      .immediate();
    this.history.registerSchema(profile, input.material.byteLength);
  }

  retain(event: ReplicaEvent, original?: Uint8Array): void {
    let packet: { mutations: readonly { fields?: Record<string, unknown> }[] } | undefined;
    let rows: ReplicaRows | undefined;
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO replica_unknown_state(table_name,global_key,birth,field_id,event_id,profile_hash,payload) VALUES(?,?,?,?,?,?,?)"
    );
    for (const [index, mutation] of event.mutations.entries()) {
      const table = this.current.tables.find(table => table.name === mutation.row.table);
      const entries = !table
        ? [["*", mutation] as const]
        : mutation.kind === "delete"
          ? []
          : Object.entries(mutation.fields).filter(
              ([id]) => !table.fields.some(field => field.id === id)
            );
      if (entries.length)
        (rows ??= new ReplicaRows(this.db, this.current)).retainFullSnapshot(mutation.row);
      for (const [field, value] of entries) {
        // 未知字段归档引用和原帧相同的已核验字节，升级后从原事件重放。
        if (original) packet ??= JSON.parse(decodeUtf8(original));
        const raw = packet?.mutations[index];
        insert.run(
          mutation.row.table,
          mutation.row.key,
          mutation.row.birth,
          field,
          event.id,
          event.profile,
          Buffer.from(canonicalJson(raw ? (field === "*" ? raw : raw.fields?.[field]) : value))
        );
      }
    }
  }

  materialized(outcomes: readonly EventOutcome[]): void {
    if (!outcomes.length || !this.db.prepare("SELECT 1 FROM replica_unknown_state LIMIT 1").get())
      return;
    const entries = this.db.prepare(
      "SELECT table_name,global_key,birth,field_id FROM replica_unknown_state WHERE event_id=?"
    );
    const read = this.db
      .prepare(
        "SELECT payload FROM replica_unknown_state WHERE table_name=? AND global_key=? AND birth=? AND field_id=? AND event_id=?"
      )
      .pluck();
    const remove = this.db.prepare(
      "DELETE FROM replica_unknown_state WHERE table_name=? AND global_key=? AND birth=? AND field_id=? AND event_id=?"
    );
    for (const outcome of outcomes) {
      if (outcome.status !== "applied") continue;
      for (const entry of entries.all(outcome.event) as {
        table_name: string;
        global_key: string;
        birth: string;
        field_id: string;
      }[]) {
        const table = this.current.tables.find(table => table.name === entry.table_name);
        if (
          !table ||
          (entry.field_id !== "*" && !table.fields.some(field => field.id === entry.field_id))
        )
          continue;
        const key = [
          entry.table_name,
          entry.global_key,
          entry.birth,
          entry.field_id,
          outcome.event,
        ];
        const payload = JSON.parse(decodeUtf8(read.get(...key) as Buffer)) as {
          kind: string;
          fields?: object;
        };
        const known =
          entry.field_id === "*" && ["create", "update", "delete", "restore"].includes(payload.kind)
            ? Object.keys(payload.fields ?? {}).every(id =>
                table.fields.some(field => field.id === id)
              )
            : table.fields.some(field => field.id === entry.field_id);
        if (known) remove.run(...key);
      }
    }
  }
}
