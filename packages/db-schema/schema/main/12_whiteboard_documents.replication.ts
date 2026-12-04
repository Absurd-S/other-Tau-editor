import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy } from "../../replication";

export const whiteboardDocumentReplicationPolicy = {
  identity: "natural",
  codecs: { resources: "resource-aliases@1" },
  codecReferences: { resources: [{ targetTable: "resource_blobs", required: true }] },
  codecGroups: [
    {
      columns: ["state", "epoch", "creation_hash"],
      codec: "whiteboard-document@2",
      references: [{ targetTable: "entity_identities", required: false }],
    },
  ],
  atomicGroups: [["source_id", "baseline_id", "create_time"]],
  columnScopes: {
    board_created_at: "projection",
    revision: "projection",
    revision_hash: "projection",
    contracts: "projection",
    snapshot: "projection",
  },
  columnDefaults: {
    revision: sqlValue(0n),
    revision_hash: sqlValue(""),
    contracts: sqlValue("{}"),
    snapshot: sqlValue(""),
  },
} satisfies TablePolicy;

export default {
  whiteboard_documents: {
    storage: "whiteboard",
    policy: whiteboardDocumentReplicationPolicy,
  },
  whiteboard_document_pages: {
    policy: { scope: "projection" },
  },
  whiteboard_entity_relations: {
    policy: { scope: "projection" },
  },
} satisfies MainReplicationDeclarations;
