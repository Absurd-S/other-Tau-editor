import { projectDescriptionPolicy } from "./30_project.replication";
import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy } from "../../replication";

export const databaseItemReplicationPolicy = {
  ...projectDescriptionPolicy,
  allocator: "project",
  references: [
    {
      columns: ["data_table_id"],
      targetTable: "data_tables",
      targetColumns: ["id"],
      retains: true,
      emptyValues: [[sqlValue(0n)]],
    },
  ],
} satisfies TablePolicy;

export const vibeLearningProjectReplicationPolicy = {
  ...projectDescriptionPolicy,
  allocator: "project",
  references: [
    {
      columns: ["last_open_item_id"],
      targetTable: "vibe_learning_resources",
      targetColumns: ["id"],
      discriminator: "last_open_kind",
      variants: { resource: "vibe_learning_resources", note: "vl_note" },
      required: false,
    },
  ],
  atomicGroups: [["last_open_time", "last_open_kind", "last_open_item_id"]],
} satisfies TablePolicy;

export default {
  database_item: {
    policy: databaseItemReplicationPolicy,
  },
  vibe_learning_project: {
    policy: vibeLearningProjectReplicationPolicy,
  },
} satisfies MainReplicationDeclarations;
