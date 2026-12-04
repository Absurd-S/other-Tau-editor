import type { MainReplicationDeclarations } from "../../main-replication";

export default {
  content_document_blocks: {
    policy: { scope: "projection" },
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
