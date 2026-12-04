import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue } from "../../replication";

export default {
  project: {
    policy: {
      references: [
        {
          columns: ["data_table_id"],
          targetTable: "data_tables",
          targetColumns: ["id"],
          retains: true,
          emptyValues: [[sqlValue(0n)]],
        },
      ],
    },
    pending: ["共享分配器、项目关系／最近位置与表引用尚未接线"],
  },
  project_item: {
    policy: {
      references: [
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
    pending: ["共享分配器、树关系与类型化正文／白板引用尚未接线"],
  },
  migration_meta: { policy: { scope: "local" } },
} satisfies MainReplicationDeclarations;
