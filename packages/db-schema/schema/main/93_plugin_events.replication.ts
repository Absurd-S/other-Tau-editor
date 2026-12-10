import type { MainReplicationDeclarations } from "../../main-replication";

export default {
  plugin_event_log: { policy: { scope: "local" } },
  plugin_event_state: { policy: { scope: "local" } },
} satisfies MainReplicationDeclarations;
