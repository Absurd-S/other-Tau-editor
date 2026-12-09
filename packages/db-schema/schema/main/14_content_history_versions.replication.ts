import type { MainReplicationDeclarations } from "../../main-replication";
import type { TablePolicy } from "../../replication";

export const contentHistoryReplicationPolicy = {
  identity: "natural",
  columnScopes: { sequence: "projection" },
  codecGroups: [{ columns: ["state", "payload_codec"], codec: "history-payload@1" }],
  atomicGroups: [
    [
      "document_id",
      "version_key",
      "previous_id",
      "target_id",
      "checkpoint",
      "metadata",
      "state",
      "payload_codec",
      "retired",
    ],
  ],
} satisfies TablePolicy;

export const historyRetirementReplicationPolicy = {
  identity: "natural",
  appendOnly: true,
  rowSnapshot: "immutable-physical@1",
  references: [
    {
      columns: ["version_id"],
      targetTable: "content_history_versions",
      targetColumns: ["id"],
      required: false,
    },
  ],
  atomicGroups: [["document_id", "version_key"]],
} satisfies TablePolicy;

export default {
  content_history_retirements: {
    policy: historyRetirementReplicationPolicy,
  },
  content_history_resources: {
    policy: {
      identity: "natural",
      codecs: { data: "history-resources@1" },
      jsonReferences: { data: [{ path: ["resources", "*"], targetTable: "resource_blobs" }] },
    },
  },
  content_document_history_receipts: { policy: { scope: "local" } },
  content_history_versions: {
    policy: contentHistoryReplicationPolicy,
  },
} satisfies MainReplicationDeclarations;
