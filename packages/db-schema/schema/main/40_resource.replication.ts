import type { MainReplicationDeclarations } from "../../main-replication";
import type { TablePolicy } from "../../replication";

export const lineageTargetTables = {
  card: "cards",
  article: "articles",
  "project-item": "project_item",
  project_item: "project_item",
  "diary-moment": "diary_segments",
  "plugin-entity": "plugin_entities",
  excerpt: "excerpt",
  pdf: "pdfs",
  "pdf-annotation": "pdf_annotations",
  ebook: "ebooks",
  "ebook-annotation": "ebook_annotations",
  "web-clip": "web_clip",
  "chat-session": "chat_session",
  "vl-note": "vl_note",
  flashcard: "flashcards",
  "vl-project": "vibe_learning_project",
  "vl-resource": "vibe_learning_resources",
  "video-note": "video_notes",
  "audio-note": "audio_note_sources",
  "video-note-item": "video_note_item",
  "audio-note-item": "audio_note_entries",
  "web-page": null,
} as const;
export const entityLineageReplicationPolicy = {
  identity: "keyed",
  identityKey: ["src_kind", "src_id", "dst_kind", "dst_id", "relation"],
  references: [
    {
      columns: ["src_id"],
      targetTable: "cards",
      targetColumns: ["id"],
      discriminator: "src_kind",
      variants: lineageTargetTables,
      required: false,
    },
    {
      columns: ["dst_id"],
      targetTable: "cards",
      targetColumns: ["id"],
      discriminator: "dst_kind",
      variants: lineageTargetTables,
      required: false,
    },
  ],
  atomicGroups: [
    ["src_kind", "src_id", "src_anchor", "dst_kind", "dst_id", "relation", "create_time"],
  ],
} satisfies TablePolicy;
export const webLinkReplicationPolicy = {
  codecGroups: [
    {
      columns: ["url", "source_type"],
      codec: "resource-source@1",
      references: [{ targetTable: "resource_blobs", required: true }],
    },
  ],
} satisfies TablePolicy;
export const webClipReplicationPolicy = {
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [["content_id", "url"]],
} satisfies TablePolicy;
export const webNoteReplicationPolicy = {
  references: [
    { columns: ["project_item_id"], targetTable: "project_item", targetColumns: ["id"] },
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [["project_item_id", "content_id"]],
} satisfies TablePolicy;
export const webViewPreferenceReplicationPolicy = {
  identity: "natural",
  references: [
    { columns: ["project_item_id"], targetTable: "project_item", targetColumns: ["id"] },
    {
      columns: ["preferred_content_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      required: false,
    },
  ],
} satisfies TablePolicy;

export default {
  resource_blobs: {
    localScope: { owned: true },
    policy: {
      identity: "natural",
      appendOnly: true,
      rowSnapshot: "immutable-physical@1",
      codecs: { manifest: "resource-manifest@2" },
    },
  },
  resource_local_files: { policy: { scope: "local" } },
  web_link: {
    policy: webLinkReplicationPolicy,
  },
  web_clip: {
    policy: webClipReplicationPolicy,
  },
  web_note: {
    policy: webNoteReplicationPolicy,
  },
  web_view_preference: {
    policy: webViewPreferenceReplicationPolicy,
  },
  entity_lineage: {
    policy: entityLineageReplicationPolicy,
  },
  publish_selections: {
    policy: {
      identity: "keyed",
      identityKey: ["content_type", "content_id"],
      references: [
        {
          columns: ["content_id"],
          targetTable: "cards",
          targetColumns: ["id"],
          discriminator: "content_type",
          variants: { card: "cards", article: "articles", project: "project" },
          required: false,
        },
      ],
      atomicGroups: [["parent_path", "selected", "update_time"]],
    },
  },
  publish_history: {
    policy: {
      identity: "keyed",
      identityKey: ["file_path"],
      references: [
        {
          columns: ["source_id"],
          targetTable: "cards",
          targetColumns: ["id"],
          discriminator: "source_type",
          variants: { card: "cards", article: "articles", project: "project" },
          required: false,
          unknownVariant: "literal",
        },
      ],
      atomicGroups: [["content_hash", "source_type", "source_id", "publish_time"]],
    },
  },
  resource_sync_blacklist: {
    policy: {
      identity: "keyed",
      identityKey: ["file_name"],
      references: [
        {
          columns: ["resource_id"],
          targetTable: "resource_blobs",
          targetColumns: ["id"],
          required: false,
        },
      ],
      atomicGroups: [["file_name", "resource_id"]],
    },
  },
  transcriptions: {
    policy: {
      codecs: { source_path: "resource-source@1" },
      columnScopes: { ref_count: "local" },
      codecReferences: { source_path: [{ targetTable: "resource_blobs", required: true }] },
      references: [
        {
          columns: ["source_id"],
          targetTable: "audio_note_sources",
          targetColumns: ["id"],
          discriminator: "source_type",
          variants: { audio: "audio_note_sources", video: "video_notes" },
          required: false,
        },
      ],
      atomicGroups: [
        ["source_type", "source_id", "source_path"],
        ["text", "segments", "word_segments"],
      ],
    },
  },
} satisfies MainReplicationDeclarations;
