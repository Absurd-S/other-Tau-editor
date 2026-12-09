import type { MainReplicationDeclarations } from "../../main-replication";
import { TABLE_CONTENT_LINK_TARGETS } from "../../content-identities";
import { sqlValue, type TablePolicy } from "../../replication";

export const chatSessionOwnerTables = {
  "pdf-chat": "pdfs",
  "video-note-chat": "video_notes",
  "audio-note-chat": "audio_note_sources",
  "vibe-learning-chat": "vibe_learning_project",
  "content-chat": "contents",
} as const;

export const chatSessionOwnerSqlReferences = [
  {
    path: ["target"],
    targetTable: "contents",
    required: false,
    discriminator: "scope",
    variants: { ...chatSessionOwnerTables, "main-chat": null },
  },
] as const;

export const chatSessionReplicationPolicy = {
  identity: "natural",
  references: [
    { columns: ["group_id"], targetTable: "chat_group", targetColumns: ["id"], required: false },
  ],
  codecGroups: [
    {
      columns: ["scope", "domain_ref"],
      codec: "chat-owner@1",
      references: Object.values(chatSessionOwnerTables).map(targetTable => ({
        targetTable,
        required: false,
      })),
    },
  ],
  columnScopes: { session_file: "projection", cwd: "local", message_count: "projection" },
  columnDefaults: { session_file: sqlValue("") },
} satisfies TablePolicy;

export const dataTableReplicationPolicy = {
  codecGroups: [
    {
      columns: ["columns", "rows"],
      codec: "data-table@2",
      references: [
        { targetTable: "contents", required: true, retains: true },
        { targetTable: "data_tables", required: false },
        { targetTable: "resource_blobs", required: true },
        ...Object.values(TABLE_CONTENT_LINK_TARGETS).map(targetTable => ({
          targetTable,
          required: false,
        })),
      ],
    },
  ],
  columnScopes: { ref_count: "projection", active_view_id: "local" },
  triggerRoles: { trg_entity_identity_data_tables_delete: "fact" },
} satisfies TablePolicy;

export const contentLinkReplicationPolicy = {
  references: ["content_id", "target_content_id"].map(column => ({
    columns: [column],
    targetTable: "contents",
    targetColumns: ["id"],
  })),
  unorderedReferences: [["content_id", "target_content_id"]],
} satisfies TablePolicy;

export default {
  chat_group: { policy: {} },
  chat_session: {
    storage: "chat-sessions",
    policy: chatSessionReplicationPolicy,
  },
  chat_session_records: {
    policy: {
      identity: "natural",
      appendOnly: true,
      rowSnapshot: "immutable-physical@1",
      references: [
        {
          columns: ["session_id"],
          targetTable: "chat_session",
          targetColumns: ["id"],
          required: false,
        },
      ],
      codecs: { material: "session-record@1" },
      codecReferences: {
        material: [
          { targetTable: "resource_blobs", required: true },
          { targetTable: "chat_session_records", required: true },
        ],
      },
    },
  },
  chat_session_file_archives: {
    policy: { identity: "natural", appendOnly: true },
  },
  content_links: { policy: contentLinkReplicationPolicy },
  data_tables: { localScope: { owned: true }, policy: dataTableReplicationPolicy },
  data_table_views: {
    policy: {
      references: [{ columns: ["table_id"], targetTable: "data_tables", targetColumns: ["id"] }],
      atomicGroups: [["type", "config"]],
    },
  },
  data_table_pending_releases: { policy: { scope: "local" } },
  data_table_queries: {
    storage: "tables",
    policy: {
      identity: "natural",
      references: [{ columns: ["table_id"], targetTable: "data_tables", targetColumns: ["id"] }],
      columnScopes: { revision: "projection" },
      columnDefaults: { revision: sqlValue(1n) },
      triggerRoles: { trg_data_table_query_revision: "projection" },
    },
  },
} satisfies MainReplicationDeclarations;
