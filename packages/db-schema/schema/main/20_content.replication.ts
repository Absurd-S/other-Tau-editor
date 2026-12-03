import type { MainReplicationDeclarations } from "../../main-replication";
import type { TablePolicy } from "../../replication";

export const dataTableReplicationPolicy = {
  codecGroups: [
    {
      columns: ["columns", "rows"],
      codec: "data-table@2",
      references: [{ targetTable: "contents", required: true, retains: true }],
    },
  ],
  columnScopes: { ref_count: "projection", active_view_id: "local" },
  triggerRoles: { trg_entity_identity_data_tables_delete: "fact" },
} satisfies TablePolicy;

export default {
  chat_group: { policy: {} },
  chat_session: {
    pending: ["会话 JSONL 完整生产者与接收、类型化来源及本机路径尚未闭环"],
  },
  chat_session_records: {
    policy: {
      identity: "natural",
      appendOnly: true,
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
  content_links: { pending: ["无向边的全局规范化与本机端点顺序尚未接线"] },
  data_tables: {
    policy: dataTableReplicationPolicy,
    pending: ["表内富文本／行详情的动态正文持有、字段类型切换及附件投影尚未闭环"],
  },
  data_table_views: { pending: ["表引用、视图配置及行列身份待核验"] },
  data_table_pending_releases: { policy: { scope: "local" } },
  data_table_queries: { pending: ["查询定义引用与本机修订职责尚未接线"] },
} satisfies MainReplicationDeclarations;
