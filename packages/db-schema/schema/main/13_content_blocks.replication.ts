import type { MainReplicationDeclarations } from "../../main-replication";

export default {
  content_document_blocks: {
    policy: { scope: "projection" },
    pending: ["旧分块可能是唯一当前正文，全部来源建立权威协同检查点前不能只作投影接管"],
  },
  content_document_node_blocks: { policy: { scope: "projection" } },
  content_document_block_counts: { policy: { scope: "projection" } },
  document_history_entries: {
    policy: { scope: "local" },
  },
  document_history_payloads: {
    policy: { scope: "local" },
  },
} satisfies MainReplicationDeclarations;
