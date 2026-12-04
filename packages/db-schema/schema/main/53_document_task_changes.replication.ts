import type { MainReplicationDeclarations } from "../../main-replication";

export default {
  document_task_identities: {
    policy: { scope: "local" },
  },
  document_task_projection_state: { policy: { scope: "local" } },
  document_task_projection_errors: { policy: { scope: "local" } },
} satisfies MainReplicationDeclarations;
