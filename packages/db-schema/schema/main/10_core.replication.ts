import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy } from "../../replication";

export const whiteboardPageReplicationPolicy = {
  slotKey: "page_key",
  columnScopes: {
    name: "projection",
    data: "projection",
    ref_count: "projection",
    img_url: "local",
  },
  triggerRoles: { trg_entity_identity_white_board_contents_delete: "fact" },
} satisfies TablePolicy;

export const whiteboardDirectoryReplicationPolicy = {
  columnScopes: {
    title: "projection",
    snapshot: "projection",
    white_board_content_ids: "projection",
    active_white_board_content_id: "local",
  },
  triggerRoles: {
    trg_entity_identity_white_boards_delete: "fact",
    linked_tags_white_boards_update: "fact",
  },
} satisfies TablePolicy;

export const cardReplicationPolicy = {
  references: [
    {
      columns: ["content_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      retains: true,
      emptyValues: [[sqlValue(null)]],
    },
  ],
  codecs: { tags: "set@1" },
  triggerRoles: {
    dc_task_source_cards_insert: "notification",
    dc_task_source_cards_update: "notification",
    dc_task_source_cards_delete: "notification",
    trg_entity_identity_cards_delete: "fact",
    linked_tags_cards_insert: "fact",
    linked_tags_cards_update: "fact",
    linked_tags_cards_identity: "fact",
  },
} satisfies TablePolicy;

export const articleReplicationPolicy = {
  references: [
    {
      columns: ["content_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      retains: true,
      emptyValues: [[sqlValue(null)]],
    },
  ],
  codecs: { tags: "set@1", banner_bg: "resource-appearance@1" },
  codecReferences: { banner_bg: [{ targetTable: "resource_blobs", required: true }] },
  columnScopes: { title: "projection" },
  columnDefaults: { title: sqlValue("") },
  triggerRoles: {
    dc_task_source_articles_insert: "notification",
    dc_task_source_articles_update: "notification",
    dc_task_source_articles_delete: "notification",
    trg_entity_identity_articles_delete: "fact",
    content_article_title_intent: "projection",
    content_article_initial_title_intent: "projection",
    linked_tags_articles_insert: "fact",
    linked_tags_articles_update: "fact",
    linked_tags_articles_identity: "fact",
  },
} satisfies TablePolicy;

const mediaSourceReplicationPolicy = {
  codecs: { meta_info: "resource-source@1", speakers: "json-object@1" },
  codecReferences: { meta_info: [{ targetTable: "resource_blobs", required: true }] },
  atomicGroups: [["transcript", "transcript_segments", "transcript_word_segments"]],
} satisfies TablePolicy;
export const videoSourceReplicationPolicy = {
  ...mediaSourceReplicationPolicy,
  triggerRoles: { trg_entity_identity_video_notes_delete: "fact" },
} satisfies TablePolicy;
export const audioSourceReplicationPolicy = {
  ...mediaSourceReplicationPolicy,
  columnScopes: { duration_ms: "local" },
  triggerRoles: { trg_entity_identity_audio_note_sources_delete: "fact" },
} satisfies TablePolicy;

export const pdfReplicationPolicy = {
  columnScopes: { page_count: "local" },
  codecs: { tags: "set@1" },
  triggerRoles: { trg_entity_identity_pdfs_delete: "fact" },
  codecGroups: [
    {
      columns: ["file_path", "is_local", "remote_url"],
      codec: "resource-source@1",
      references: [{ targetTable: "resource_blobs", required: true }],
    },
  ],
} satisfies TablePolicy;
export const pdfAnnotationReplicationPolicy = {
  slotKey: "annotation_key",
  references: [{ columns: ["pdf_id"], targetTable: "pdfs", targetColumns: ["id"], retains: true }],
  atomicGroups: [["pdf_id", "page_num", "annotation_payload", "type", "area_data"]],
  codecs: { notes: "inline-notes@1", area_data: "area-capture@1" },
  codecReferences: {
    notes: [
      { targetTable: "resource_blobs", required: true },
      { targetTable: "entity_identities", required: false },
    ],
    area_data: [{ targetTable: "resource_blobs", required: true }],
  },
} satisfies TablePolicy;
export const pdfBookmarkReplicationPolicy = {
  references: [{ columns: ["pdf_id"], targetTable: "pdfs", targetColumns: ["id"], retains: true }],
  atomicGroups: [["pdf_id", "bookmark_payload"]],
} satisfies TablePolicy;

export const dailyNoteReplicationPolicy = {
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
} satisfies TablePolicy;
export const diaryEntryReplicationPolicy = {
  identity: "keyed",
  identityKey: ["date"],
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  codecs: { weather: "resource-source@1", mood: "resource-source@1" },
  codecReferences: {
    weather: [{ targetTable: "resource_blobs", required: true }],
    mood: [{ targetTable: "resource_blobs", required: true }],
  },
  columnScopes: { word_count: "projection" },
  atomicGroups: [["type", "date"]],
  triggerRoles: {
    dc_task_source_diary_entries_insert: "notification",
    dc_task_source_diary_entries_update: "notification",
    dc_task_source_diary_entries_delete: "notification",
  },
} satisfies TablePolicy;
export const diarySegmentReplicationPolicy = {
  references: [
    { columns: ["diary_id"], targetTable: "diary_entries", targetColumns: ["id"] },
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [["diary_id", "content_id"]],
  triggerRoles: {
    dc_task_source_diary_segments_insert: "notification",
    dc_task_source_diary_segments_update: "notification",
    dc_task_source_diary_segments_delete: "notification",
    trg_entity_identity_diary_segments_delete: "fact",
  },
} satisfies TablePolicy;

export default {
  white_board_contents: {
    policy: whiteboardPageReplicationPolicy,
    pending: ["旧非文档页面、页面投影和全部持有者尚未接通"],
  },
  contents: {
    policy: {
      columnScopes: { content: "projection", count: "projection", ref_count: "projection" },
      triggerRoles: {
        content_document_blocks_reset: "projection",
        dc_contents_update: "notification",
        dc_contents_delete: "notification",
        dc_task_contents_insert: "notification",
        dc_task_contents_update: "notification",
        dc_task_contents_split: "notification",
        dc_task_contents_delete: "notification",
        dc_task_content_identity: "notification",
        trg_entity_identity_contents_delete: "projection",
      },
    },
  },
  content_ai_meta: {
    policy: {
      identity: "natural",
      references: [{ columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] }],
      atomicGroups: [["schema_ver", "text_digest", "meta", "model"]],
      triggerRoles: {
        dc_task_source_content_ai_meta_insert: "notification",
        dc_task_source_content_ai_meta_update: "notification",
        dc_task_source_content_ai_meta_delete: "notification",
      },
    },
  },
  content_ai_insights: {
    pending: ["洞见状态与载荷内引用的合并规则待核验"],
    policy: {
      identity: "natural",
      references: [{ columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] }],
      atomicGroups: [["schema_ver", "text_digest", "result", "model"]],
    },
  },
  content_pending_releases: { policy: { scope: "local" } },
  compose_boards: {
    policy: {
      identity: "natural",
      references: [
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] },
        {
          columns: ["page_id"],
          targetTable: "white_board_contents",
          targetColumns: ["id"],
          retains: true,
        },
      ],
      codecs: { dismissed: "set@1" },
      jsonReferences: {
        dismissed: [
          {
            path: ["*"],
            keyPrefix: true,
            targetTable: "cards",
            required: false,
            variants: {
              card: "cards",
              article: "articles",
              "project-item": "project_item",
              "diary-moment": "diary_segments",
              "plugin-entity": "plugin_entities",
            },
          },
        ],
      },
    },
  },
  knowledge_ai_insights: { pending: ["成员／父级／项目引用与生成快照待接线"] },
  white_board_content_pending_releases: { policy: { scope: "local" } },
  white_boards: {
    policy: whiteboardDirectoryReplicationPolicy,
    pending: ["白板目录的页面集合、活动页更换及目录删除时的页面持有尚未闭环"],
  },
  cards: {
    pending: [
      "真实隔离副本683张旧卡片中2张引用已缺失的正文，且没有对应正文元数据或分块；保留原行，等待可归属旧缓存／备份核验，不补造空正文",
    ],
    policy: cardReplicationPolicy,
  },
  articles: {
    policy: articleReplicationPolicy,
  },
  collaboration_bindings: { pending: ["外部共享绑定、出生保护与本机连接职责尚未接线"] },
  pdfs: { policy: pdfReplicationPolicy },
  pdf_annotations: { policy: pdfAnnotationReplicationPolicy },
  pdf_bookmarks: { policy: pdfBookmarkReplicationPolicy },
  daily_notes: {
    policy: dailyNoteReplicationPolicy,
  },
  diary_entries: {
    policy: diaryEntryReplicationPolicy,
  },
  diary_segments: {
    policy: diarySegmentReplicationPolicy,
  },
  diary_tag_settings: { policy: {} },
  home_panel_layout: { policy: {} },
  workspace_preferences: { pending: ["不同偏好键的集合／寄存器类型尚未分型"] },
  operation: {
    pending: ["不可变事件、历史目标引用与出生保护尚未接线"],
    policy: {
      appendOnly: true,
      codecs: { subject: "operation-subject@2" },
      jsonReferences: {
        subject: [
          {
            path: ["target"],
            targetTable: "contents",
            required: false,
            discriminator: "table",
            targetCatalog: "single-key-facts",
          },
        ],
      },
      triggerRoles: {
        trg_operation_subject: "fact",
        trg_operation_daily_insert: "projection",
        trg_operation_daily_update: "projection",
        trg_operation_daily_delete: "projection",
      },
    },
  },
  operation_daily_counts: {
    pending: ["统计触发器与接收后重算的活动计数口径尚需对账"],
    policy: { scope: "projection" },
  },
  statistic: { pending: ["历史统计快照载荷与唯一性待核验"] },
  video_note_item: {
    policy: {
      columnScopes: { title: "projection" },
      columnDefaults: { title: sqlValue("") },
      triggerRoles: {
        content_video_title_intent: "projection",
        content_video_initial_title_intent: "projection",
      },
      references: [
        { columns: ["video_note_id"], targetTable: "video_notes", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
    },
  },
  video_notes: {
    policy: videoSourceReplicationPolicy,
  },
  audio_note_sources: {
    policy: audioSourceReplicationPolicy,
  },
  audio_note_entries: {
    policy: {
      columnScopes: { title: "projection" },
      columnDefaults: { title: sqlValue("") },
      triggerRoles: {
        content_audio_title_intent: "projection",
        content_audio_initial_title_intent: "projection",
      },
      references: [
        { columns: ["source_id"], targetTable: "audio_note_sources", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
    },
  },
} satisfies MainReplicationDeclarations;
