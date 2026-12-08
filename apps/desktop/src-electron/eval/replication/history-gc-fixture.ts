import {
  contentHistoryReplicationPolicy,
  historyRetirementReplicationPolicy,
} from "@tau/db-schema/schema/main/14_content_history_versions.replication";
import type { ReplicaHistoryGcObservation } from "@tau/database-replication/main/history-gc";
import type { ReplicaPeerView } from "@tau/database-replication/peers";

export const historyGcSql = `CREATE TABLE content_history_versions(id TEXT PRIMARY KEY NOT NULL,document_id TEXT NOT NULL,version_key TEXT NOT NULL,sequence INTEGER NOT NULL DEFAULT -1,previous_id TEXT REFERENCES content_history_versions(id),target_id TEXT REFERENCES content_history_versions(id),checkpoint INTEGER NOT NULL,metadata TEXT NOT NULL,state BLOB,payload_codec TEXT NOT NULL,retired INTEGER NOT NULL);
CREATE TABLE content_history_retirements(version_id TEXT PRIMARY KEY NOT NULL,document_id TEXT NOT NULL,version_key TEXT NOT NULL);`;
export const historyGcPolicies = {
  content_history_versions: contentHistoryReplicationPolicy,
  content_history_retirements: historyRetirementReplicationPolicy,
};

export function historyGcPeers(
  observations: readonly ReplicaHistoryGcObservation[]
): ReplicaPeerView {
  return {
    verified: true,
    devices: observations.map((item, index) => ({
      actor: item.actor,
      name: item.actor,
      current: index === 0,
      state: "active",
      watermark: {
        format: "tau-replica-peer",
        version: 1,
        kind: "watermark",
        issuer: item.actor,
        actor: item.actor,
        name: item.actor,
        sequence: "1",
        updatedAt: 1,
        ...item.scope,
        applied: item.position.applied,
        settled: item.position.settled,
      },
    })),
  };
}
