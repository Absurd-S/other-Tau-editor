import {
  contentHistoryReplicationPolicy,
  historyRetirementReplicationPolicy,
} from "@tau/db-schema/schema/main/14_content_history_versions.replication";
import type { ReplicaHistoryGcObservation } from "@tau/database-replication/main/history-gc";
import type { ReplicaPeerView } from "@tau/database-replication/peers";
import type { ReplicaDriver } from "@tau/database-replication/driver";
import * as Y from "yjs";
import { canonicalJson } from "@tau/db-schema/replication";

export const historyGcSql = `CREATE TABLE content_history_versions(id TEXT PRIMARY KEY NOT NULL,document_id TEXT NOT NULL,version_key TEXT NOT NULL,sequence INTEGER NOT NULL DEFAULT -1,previous_id TEXT REFERENCES content_history_versions(id),target_id TEXT REFERENCES content_history_versions(id),checkpoint INTEGER NOT NULL,metadata TEXT NOT NULL,state BLOB,payload_codec TEXT NOT NULL,retired INTEGER NOT NULL);
CREATE TABLE content_history_retirements(version_id TEXT PRIMARY KEY NOT NULL,document_id TEXT NOT NULL,version_key TEXT NOT NULL);`;
export const historyGcPolicies = {
  content_history_versions: contentHistoryReplicationPolicy,
  content_history_retirements: historyRetirementReplicationPolicy,
};
export function seedHistoryGc(db: ReplicaDriver["db"]) {
  const doc = new Y.Doc({ gc: false }),
    states: Uint8Array[] = [];
  let previous: Uint8Array | undefined;
  try {
    for (const [at, text] of ["起点", "旧编辑", "检查点", "当前编辑"].entries()) {
      doc.getText("text").insert(doc.getText("text").length, text);
      states.push(Y.encodeStateAsUpdate(doc, at % 2 === 0 ? undefined : previous));
      previous = Y.encodeStateVector(doc);
      db.prepare("INSERT INTO content_history_versions VALUES(?,?,?,?,?,NULL,?,?,?,'raw',0)").run(
        canonicalJson(["document", `v${at}`]),
        "document",
        `v${at}`,
        at,
        at ? canonicalJson(["document", `v${at - 1}`]) : null,
        at % 2 === 0 ? 1 : 0,
        canonicalJson({
          kind: at ? "edit" : "baseline",
          time: at + 10,
          sealed: true,
          operationId: `operation-${at}`,
          detail: { original: "元数据完整保留" },
        }),
        states[at]
      );
    }
    db.prepare(
      "INSERT INTO content_history_versions VALUES(?,'document','unused',4,NULL,NULL,1,?,?,'raw',0)"
    ).run(
      canonicalJson(["document", "unused"]),
      canonicalJson({ kind: "baseline", time: 9, detail: "没有迟到引用的退役载荷" }),
      states[0]
    );
    return states;
  } finally {
    doc.destroy();
  }
}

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
