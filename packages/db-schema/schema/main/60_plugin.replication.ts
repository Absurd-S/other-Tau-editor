import type { MainReplicationDeclarations } from "../../main-replication";
import { PLUGIN_REFERENCE_TABLES } from "../../plugin-storage";
import type { TablePolicy } from "../../replication";

const pluginReferences = [...new Set(Object.values(PLUGIN_REFERENCE_TABLES))].map(targetTable => ({
  targetTable,
  required: false,
}));
export const pluginRecordReplicationPolicy = {
  identity: "natural",
  codecGroups: [
    {
      columns: [
        "plugin_id",
        "collection",
        "data",
        "create_time",
        "update_time",
        "storage_contract",
      ],
      codec: "plugin-record-value@1",
      references: [...pluginReferences, { targetTable: "resource_blobs", required: true }],
    },
  ],
  columnScopes: { orphaned_time: "local" },
} satisfies TablePolicy;
export const pluginEntityReplicationPolicy = {
  identity: "keyed",
  identityKey: ["plugin_id", "kind", "key"],
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  codecGroups: [
    {
      columns: ["meta", "storage_contract"],
      codec: "plugin-entity-meta@1",
      references: [...pluginReferences, { targetTable: "resource_blobs", required: true }],
    },
  ],
  codecs: { update_time: "max-integer@1" },
  columnScopes: { orphaned_time: "local" },
} satisfies TablePolicy;
export const pluginLinkReplicationPolicy = {
  identity: "natural",
  references: [{ columns: ["from_id"], targetTable: "plugin_entities", targetColumns: ["id"] }],
  codecGroups: [
    {
      columns: ["to_kind", "to_id", "to_created_at"],
      codec: "plugin-link-target@1",
      references: pluginReferences,
    },
  ],
} satisfies TablePolicy;

export default {
  plugin_kv: {
    policy: { identity: "natural", atomicGroups: [["value", "update_time"]] },
  },
  plugin_records: {
    policy: pluginRecordReplicationPolicy,
  },
  plugin_entity_kinds: {
    policy: { identity: "natural", atomicGroups: [["label", "icon", "update_time"]] },
  },
  plugin_element_resources: {
    policy: { identity: "natural", atomicGroups: [["resources", "update_time"]] },
  },
  plugin_ref_grants: { policy: { scope: "local" } },
  plugin_entities: {
    policy: pluginEntityReplicationPolicy,
  },
  plugin_links: {
    policy: pluginLinkReplicationPolicy,
  },
  plugin_operations: { pending: ["撤销载荷中的稳定引用与本机执行状态尚未分型"] },
  plugin_create_receipts: { pending: ["跨端请求身份与目标生命期回执尚未装配"] },
} satisfies MainReplicationDeclarations;
