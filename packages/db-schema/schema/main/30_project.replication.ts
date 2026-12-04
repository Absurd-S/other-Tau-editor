import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy } from "../../replication";

export const projectDescriptionPolicy = {
  codecGroups: [
    {
      columns: ["desc", "desc_contracts"],
      codec: "inline-document@1",
      references: [
        { targetTable: "resource_blobs", required: true },
        { targetTable: "entity_identities", required: false },
      ],
    },
  ],
} satisfies TablePolicy;

export const projectReferenceTargets = {
  "": null,
  card: "cards",
  article: "articles",
  "white-board": "white_boards",
  "video-note": "video_notes",
  "audio-note": "audio_note_sources",
  "web-link": "web_link",
  "data-table": "data_tables",
  "table-view": "data_tables",
  pdf: "pdfs",
} as const;

export default {
  project: {
    policy: {
      ...projectDescriptionPolicy,
      allocator: "project",
      codecs: { children: "project-items@1" },
      codecReferences: { children: [{ targetTable: "project_item", required: false }] },
      atomicGroups: [["last_open_time", "last_open_item_id"]],
      references: [
        {
          columns: ["last_open_item_id"],
          targetTable: "project_item",
          targetColumns: ["id"],
          required: false,
          emptyValues: [[sqlValue(null)], [sqlValue(0n)]],
        },
        {
          columns: ["data_table_id"],
          targetTable: "data_tables",
          targetColumns: ["id"],
          retains: true,
          emptyValues: [[sqlValue(0n)]],
        },
      ],
    },
  },
  project_item: {
    policy: {
      codecs: {
        children: "project-items@1",
        parents: "project-items@1",
        projects: "project-roots@1",
        tags: "set@1",
        title: "project-item-title@1",
      },
      codecReferences: {
        children: [{ targetTable: "project_item", required: false }],
        parents: [{ targetTable: "project_item", required: false }],
        projects: [{ targetTable: "project", required: false }],
      },
      references: [
        {
          columns: ["content_id"],
          targetTable: "contents",
          targetColumns: ["id"],
          retains: true,
          emptyValues: [[sqlValue(null)], [sqlValue(0n)]],
        },
        {
          columns: ["ref_id"],
          targetTable: "cards",
          targetColumns: ["id"],
          discriminator: "ref_type",
          variants: projectReferenceTargets,
          required: false,
          emptyValues: [[sqlValue(null)], [sqlValue(0n)]],
        },
        {
          columns: ["white_board_content_id"],
          targetTable: "white_board_contents",
          targetColumns: ["id"],
          retains: true,
          emptyValues: [[sqlValue(null)], [sqlValue(0n)]],
        },
      ],
      triggerRoles: {
        content_project_initial_title_intent: "projection",
        content_project_title_intent: "projection",
        dc_task_source_project_item_insert: "notification",
        dc_task_source_project_item_update: "notification",
        dc_task_source_project_item_delete: "notification",
        trg_entity_identity_project_item_delete: "fact",
        linked_tags_project_item_insert: "fact",
        linked_tags_project_item_update: "fact",
        linked_tags_project_item_identity: "fact",
        linked_tags_board_item_insert: "fact",
        linked_tags_board_item_update: "fact",
        linked_tags_board_item_identity: "fact",
      },
    },
  },
  migration_meta: { policy: { scope: "local" } },
} satisfies MainReplicationDeclarations;
