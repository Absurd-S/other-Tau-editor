import type { MainReplicationDeclarations } from "../../main-replication";
export default {
  operation_recovery: {
    pending: ["旧活动原始行恢复包的来源证明、分片完整性和两端准备／确认入口尚需逐项对账"],
    policy: {
      identity: "natural",
      appendOnly: true,
      references: [
        { columns: ["record_id"], targetTable: "recovery_records", targetColumns: ["id"] },
      ],
      codecs: { subject: "operation-subject@2" },
      triggerRoles: { trg_operation_recovery_daily_insert: "projection" },
    },
  },
} satisfies MainReplicationDeclarations;
