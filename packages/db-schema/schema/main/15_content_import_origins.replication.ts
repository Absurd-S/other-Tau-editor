import type { MainReplicationDeclarations } from "../../main-replication";

export default {
  content_import_origins: {
    policy: {
      identity: "natural",
      codecs: { properties: "json-value@1" },
      atomicGroups: [["importer_id", "source_id", "created_at", "updated_at", "properties"]],
    },
  },
} satisfies MainReplicationDeclarations;
