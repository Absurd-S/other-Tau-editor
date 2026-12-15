import { readActiveDocumentResources } from "@tau/database-replication/main/content-cache-roots";
import {
  canonicalJson,
  resourceValueReference,
  type RowReference,
} from "@tau/db-schema/replication";
import { bytesHash } from "@tau/database-replication/transport";
import { contentWritesSettled } from "./contentWriteCoordinator";
import { collaborationManager as manager } from "../features/collaboration/core/manager";

/** 本机编辑未保存时只报告等待，不替用户冲洗或改变编辑会话。 */
export function readMobileLiveReplicaRoots() {
  const roots = new Map<string, RowReference>(),
    states: unknown[] = [];
  const waiting = () => ({ complete: false, roots: [], stamp: "" });
  if (!contentWritesSettled() || manager.opening.size || manager.leaves.size || manager.starting)
    return waiting();
  for (const session of manager.sessions.values()) {
    if (
      session.pendingUpdates.length ||
      session.saveError ||
      session.resourceTask ||
      session.assetsPending ||
      session.resourcesDirty
    )
      return waiting();
  }
  for (const [id, session] of [...manager.sessions].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    const resources = readActiveDocumentResources(session.doc, true);
    if (!resources?.complete || !resources.stamp) return waiting();
    for (const id of resources.resources) {
      const target = resourceValueReference(`tau-resource:${id}`).target;
      roots.set(canonicalJson(target), target);
    }
    states.push([id, resources.stamp]);
  }
  return {
    complete: true,
    roots: [...roots.values()],
    stamp: bytesHash(new TextEncoder().encode(canonicalJson({ complete: true, states }))),
  };
}
