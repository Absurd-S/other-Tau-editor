import type { MainReplicationDeclarations } from "../../main-replication";
import type { TablePolicy } from "../../replication";

const recoveryRowsPolicy = (partsTable: string) =>
  ({
    appendOnly: true,
    rowSnapshot: "immutable-physical@1",
    chunkedBlob: {
      partsTable,
      owner: "record_id",
      index: "part_index",
      data: "data",
      hash: "id",
      byteLength: "byte_length",
      partCount: "part_count",
      chunkBytes: 16384,
      format: {
        type: "sqlite-row@1",
        source: "source_id",
        component: "component_id",
        reason: "reason_code",
        table: "table_name",
      },
    },
    identity: "natural",
    atomicGroups: [
      ["source_id", "component_id", "reason_code", "table_name", "byte_length", "part_count"],
    ],
  }) satisfies TablePolicy;

export default {
  local_recovery_records: {
    policy: { ...recoveryRowsPolicy("local_recovery_record_parts"), scope: "local" },
  },
  local_recovery_record_parts: { policy: { scope: "local" } },
  recovery_records: {
    policy: recoveryRowsPolicy("recovery_record_parts"),
  },
  recovery_record_parts: {
    policy: {
      appendOnly: true,
      rowSnapshot: "immutable-physical@1",
      identity: "natural",
      references: [
        { columns: ["record_id"], targetTable: "recovery_records", targetColumns: ["id"] },
      ],
    },
  },
} satisfies MainReplicationDeclarations;
