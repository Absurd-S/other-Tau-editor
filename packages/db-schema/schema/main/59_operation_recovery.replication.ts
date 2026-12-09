import type { MainReplicationDeclarations } from "../../main-replication";
export default {
  operation_recovery: {
    policy: {
      identity: "natural",
      appendOnly: true,
      rowSnapshot: "immutable-physical@1",
      references: [
        { columns: ["record_id"], targetTable: "recovery_records", targetColumns: ["id"] },
      ],
      codecs: { subject: "operation-recovery@1" },
      triggerRoles: { trg_operation_recovery_daily_insert: "projection" },
    },
  },
} satisfies MainReplicationDeclarations;
