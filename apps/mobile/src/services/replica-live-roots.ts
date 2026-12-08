import * as Y from "yjs";
import { inspectNodeDocumentResources } from "@tau/collaboration";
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
  let complete =
    contentWritesSettled() && !manager.opening.size && !manager.leaves.size && !manager.starting;
  for (const [id, session] of [...manager.sessions].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    if (session.doc.isDestroyed || session.doc.store.pendingStructs || session.doc.store.pendingDs)
      throw new Error("REPLICA_ROOTS_INVALID");
    if (
      session.pendingUpdates.length ||
      session.saveError ||
      session.resourceTask ||
      session.assetsPending ||
      session.resourcesDirty
    )
      complete = false;
    const resources = inspectNodeDocumentResources(session.doc, bytesHash);
    if (resources.unresolved.length) complete = false;
    for (const id of resources.resources) {
      const target = resourceValueReference(`tau-resource:${id}`).target;
      roots.set(canonicalJson(target), target);
    }
    states.push([id, bytesHash(Y.encodeStateAsUpdate(session.doc))]);
  }
  return {
    complete,
    roots: [...roots.values()],
    stamp: bytesHash(new TextEncoder().encode(canonicalJson({ complete, states }))),
  };
}
