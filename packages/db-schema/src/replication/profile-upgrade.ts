import type { LogicalRow, ReplicaCheckpoint, ReplicaEvent, Stamp, VersionedField } from "./model";
import type { ReplicationField, ReplicationProfile, ReplicationTable } from "./profile";
import { replicationTable } from "./profile";
import { canonicalSql } from "./schema-shape";
import type { FieldValue, RowReference } from "./value";
import { canonicalJson } from "./value";
import {
  decodeReplicaCheckpoint,
  decodeReplicaEvent,
  encodeReplicaCheckpoint,
  encodeReplicaEvent,
  type ReplicaDecodeLimits,
} from "./codec";

export interface ReplicaUpgradeOrigin {
  readonly row: RowReference;
  readonly stamp: Stamp;
  readonly event: string;
}

/** 只转换已证明的字段扩展；身份、既有类型或原子组变化必须由拥有者显式迁移。 */
export function replicaProfileUpgrade(
  previous: ReplicationProfile,
  next: ReplicationProfile,
  initialize: (
    table: ReplicationTable,
    field: ReplicationField,
    origin: ReplicaUpgradeOrigin
  ) => FieldValue
) {
  const additions = new Map<string, readonly ReplicationField[]>();
  const requireMigration = (table: string): never => {
    throw new Error(`REPLICA_PROFILE_MIGRATION_REQUIRED: 既有存储契约变化需要显式迁移: ${table}`);
  };
  for (const old of previous.tables) {
    const current =
      next.tables.find(table => table.name === old.name) ?? requireMigration(old.name);
    for (const key of [
      "identity",
      "primaryKey",
      "keyFields",
      "slotKey",
      "allocator",
      "appendOnly",
      "unorderedReferences",
    ] as const)
      if (canonicalJson(old[key] ?? null) !== canonicalJson(current[key] ?? null))
        requireMigration(old.name);
    const oldIds = new Set(old.fields.map(field => field.id));
    for (const field of old.fields)
      if (
        canonicalJson(field) !==
        canonicalJson(current.fields.find(item => item.id === field.id) ?? null)
      )
        requireMigration(old.name);
    for (const column of old.columns.filter(
      column =>
        old.primaryKey.includes(column.name) ||
        old.fields.some(field => field.columns.includes(column.name))
    )) {
      const target = current.columns.find(item => item.name === column.name);
      if (
        !target ||
        canonicalJson(canonicalSql(column.type)) !== canonicalJson(canonicalSql(target.type))
      )
        requireMigration(`${old.name}.${column.name}`);
    }
    const groups = current.groups.filter(group => group.some(id => oldIds.has(id)));
    if (
      groups.some(group => group.some(id => !oldIds.has(id))) ||
      canonicalJson(groups) !== canonicalJson(old.groups)
    )
      requireMigration(old.name);
    const added = current.fields.filter(field => !oldIds.has(field.id));
    if (
      added.some(field =>
        field.columns.some(name => old.columns.some(column => column.name === name))
      )
    )
      requireMigration(old.name);
    additions.set(old.name, added);
  }
  const fields = (origin: ReplicaUpgradeOrigin): Record<string, FieldValue> => {
    const table = replicationTable(next, origin.row.table);
    return Object.fromEntries(
      (additions.get(table.name) ?? []).map(field => [field.id, initialize(table, field, origin)])
    );
  };
  return {
    checkpoint(bytes: Uint8Array): ReplicaCheckpoint {
      const checkpoint = decodeReplicaCheckpoint(bytes, previous);
      const stamp = { clock: "0", actor: "seed", sequence: "0" };
      const rows: LogicalRow[] = checkpoint.rows.map(row => ({
        ...row,
        fields: {
          ...row.fields,
          ...Object.fromEntries(
            Object.entries(fields({ row: row.ref, stamp, event: checkpoint.id })).map(
              ([id, value]): [string, VersionedField] => [
                id,
                { value, stamp, event: checkpoint.id },
              ]
            )
          ),
        },
      }));
      return decodeReplicaCheckpoint(
        encodeReplicaCheckpoint({ ...checkpoint, profile: next.hash, rows }),
        next
      );
    },
    event(bytes: Uint8Array, limits: ReplicaDecodeLimits): ReplicaEvent {
      const event = decodeReplicaEvent(bytes, previous, limits);
      const stamp = { actor: event.actor, clock: event.clock, sequence: event.sequence };
      return decodeReplicaEvent(
        encodeReplicaEvent({
          ...event,
          profile: next.hash,
          mutations: event.mutations.map(mutation =>
            mutation.kind === "delete" || mutation.kind === "update"
              ? mutation
              : {
                  ...mutation,
                  fields: {
                    ...mutation.fields,
                    ...fields({ row: mutation.row, stamp, event: event.id }),
                  },
                }
          ),
        }),
        next,
        limits
      );
    },
  };
}
