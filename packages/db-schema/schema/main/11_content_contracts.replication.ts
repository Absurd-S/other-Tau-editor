import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy } from "../../replication";
import { CONTENT_ENTITY_TABLES } from "../../content-identities";

export const libraryIdentityReplicationPolicy = {
  identity: "natural",
  appendOnly: true,
  rowSnapshot: "immutable-physical@1",
  columnScopes: { confirmed_snapshot: "local" },
  atomicGroups: [["source_id", "baseline_id", "create_time"]],
} satisfies TablePolicy;

export const contentDocumentReplicationPolicy = {
  identity: "natural",
  triggerRoles: {
    dc_content_documents_insert: "notification",
    dc_content_documents_update: "notification",
    dc_content_documents_delete: "notification",
  },
  columnScopes: {
    format_version: "projection",
    contract_ids: "projection",
    revision: "projection",
    state_established: "projection",
  },
  columnDefaults: {
    format_version: sqlValue(4n),
    contract_ids: sqlValue("[]"),
    revision: sqlValue(""),
    state_established: sqlValue(1n),
  },
} satisfies TablePolicy;

export const contentStateReplicationPolicy = {
  identity: "natural",
  codecs: { state: "node-document@3" },
  codecReferences: {
    state: [
      { targetTable: "entity_identities", required: false },
      { targetTable: "resource_blobs", required: true },
    ],
  },
  columnScopes: { projection_revision: "projection", state_hash: "projection" },
  columnDefaults: { projection_revision: sqlValue(""), state_hash: sqlValue("") },
  triggerRoles: { content_document_state_established: "projection" },
} satisfies TablePolicy;

export const entityIdentityReplicationPolicy = {
  identity: "natural",
  codecs: { created_at: "entity-birth@1" },
  atomicGroups: [["entity_kind", "local_id", "created_at"]],
  references: [
    {
      columns: ["local_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      discriminator: "entity_kind",
      required: false,
      variants: CONTENT_ENTITY_TABLES,
    },
  ],
} satisfies TablePolicy;

export default {
  library_identity: {
    policy: libraryIdentityReplicationPolicy,
  },
  content_documents: {
    localScope: { aliases: [{ column: "content_id", identity: ["document_id"] }] },
    policy: contentDocumentReplicationPolicy,
  },
  content_document_states: {
    storage: "content",
    policy: contentStateReplicationPolicy,
  },
  entity_identities: {
    localScope: {
      aliases: [
        {
          column: "local_id",
          matches: { created_at: "create_time" },
          when: { retired_at: sqlValue(null) },
        },
      ],
    },
    policy: entityIdentityReplicationPolicy,
  },
  content_entity_relations: {
    policy: { scope: "projection" },
  },
} satisfies MainReplicationDeclarations;
