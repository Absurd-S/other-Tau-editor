import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy } from "../../replication";
import { CONTENT_ENTITY_TABLES } from "../../content-identities";

export const libraryIdentityReplicationPolicy = {
  identity: "natural",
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
    pending: ["旧库来源／基线保全，以及复制／分支资料库时来源与本机代次的分离尚未闭环"],
  },
  content_documents: {
    pending: ["正文创建／替换／删除的协同状态、持有投影与历史附件发布，以及旧正文起点准备尚未闭环"],
    policy: contentDocumentReplicationPolicy,
  },
  content_document_states: {
    storage: "content",
    pending: ["协同状态内嵌实体／资源的依赖、原位接收投影及旧状态与未归档输入的接纳尚未闭环"],
    policy: contentStateReplicationPolicy,
  },
  entity_identities: {
    pending: ["实体目录的逐类型目标适配、旧同号名称的出生证明与退役引用转换尚未闭环"],
    policy: entityIdentityReplicationPolicy,
  },
  content_entity_relations: {
    policy: { scope: "projection" },
    pending: ["正文协同引用的完整目标持有与接收投影尚未装配"],
  },
} satisfies MainReplicationDeclarations;
