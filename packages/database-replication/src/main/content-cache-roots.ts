import * as Y from "yjs";
import { inspectNodeDocumentResources } from "@tau/collaboration";
import {
  canonicalJson,
  resourceValueReference,
  type RowReference,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import type { DocumentHistoryReader, CollaborationSession } from "@tau/collaboration";
import { bytesHash } from "../objects";

export function readContentCacheDocument(db: Database.Database, id: string) {
  const row = db.prepare("SELECT state,state_hash,metadata FROM sessions WHERE id=?").get(id) as
    | { state: Uint8Array; state_hash: string | null; metadata: string }
    | undefined;
  if (!row) throw new Error("协作内容本地缓存不存在");
  const doc = new Y.Doc({ gc: false });
  try {
    if (!(row.state instanceof Uint8Array) || bytesHash(row.state) !== row.state_hash)
      throw new Error("协作缓存快照摘要不匹配");
    Y.applyUpdate(doc, row.state);
    let replayedUpdates = 0;
    const updates = db
      .prepare("SELECT state,hash FROM updates WHERE document_id=? ORDER BY id")
      .iterate(id) as Iterable<{ state: Uint8Array; hash: string | null }>;
    for (const update of updates) {
      if (!(update.state instanceof Uint8Array) || bytesHash(update.state) !== update.hash)
        throw new Error("协作缓存增量摘要不匹配");
      Y.applyUpdate(doc, update.state);
      replayedUpdates++;
    }
    const info = JSON.parse(row.metadata) as CollaborationSession;
    if (!info || info.id !== id) throw new Error("协作缓存元数据身份不匹配");
    return { doc, info, replayedUpdates, snapshotBytes: row.state.byteLength };
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

/** 读取现有缓存与历史回放；检查不能触发损坏材料归档或草稿恢复。 */
export function readContentCacheRoots(
  store: {
    readonly db: Database.Database;
    load(id: string): { doc: Y.Doc };
  } & (
    | { readonly history: Pick<DocumentHistoryReader, "replay"> }
    | { readonly historyDocuments: Iterable<Y.Doc> }
  ),
  active: Iterable<{ readonly doc: Y.Doc; readonly complete: boolean }>
) {
  const db = store.db,
    roots = new Map<string, RowReference>();
  let complete = true;
  const collect = (doc: Y.Doc) => {
    if (doc.isDestroyed || doc.store.pendingStructs || doc.store.pendingDs)
      throw new Error("REPLICA_ROOTS_INVALID");
    const resources = inspectNodeDocumentResources(doc, bytesHash);
    if (resources.unresolved.length) complete = false;
    for (const id of resources.resources) {
      const target = resourceValueReference(`tau-resource:${id}`).target;
      roots.set(canonicalJson(target), target);
    }
  };
  if (db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  const readOnly = Boolean(db.pragma("query_only", { simple: true }));
  try {
    if (!readOnly) db.pragma("query_only=ON");
    db.transaction(() => {
      if (
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name='recovery_records' AND type='table'")
          .get() &&
        db.prepare("SELECT 1 FROM recovery_records LIMIT 1").get()
      )
        complete = false;
      for (const sql of [
        "SELECT 1 FROM input_drafts WHERE applied=0 LIMIT 1",
        "SELECT 1 FROM document_drafts WHERE applied=0 LIMIT 1",
        "SELECT 1 FROM migrations WHERE json_extract(record,'$.phase') NOT IN ('COMPLETE','ABORTED','EXPIRED') LIMIT 1",
      ])
        if (db.prepare(sql).get()) complete = false;
      for (const id of db.prepare("SELECT id FROM sessions ORDER BY id").pluck().iterate()) {
        if (typeof id !== "string") throw new Error("REPLICA_ROOTS_INVALID");
        const { doc } = store.load(id);
        try {
          collect(doc);
        } finally {
          doc.destroy();
        }
      }
      if ("historyDocuments" in store) {
        for (const doc of store.historyDocuments) collect(doc);
      } else {
        const versions = db
          .prepare(
            "SELECT document_id,sequence,revision FROM document_history_entries ORDER BY document_id,sequence"
          )
          .iterate() as Iterable<{ document_id: string; sequence: number; revision: string }>;
        for (const version of versions) {
          const doc = store.history.replay(version.document_id, version.sequence);
          try {
            if (bytesHash(Y.encodeStateAsUpdate(doc)) !== version.revision)
              throw new Error("REPLICA_ROOTS_INVALID: 历史摘要不符");
            collect(doc);
          } finally {
            doc.destroy();
          }
        }
      }
      for (const session of active) {
        collect(session.doc);
        if (!session.complete) complete = false;
      }
    })();
    return { complete, roots: [...roots.values()] };
  } finally {
    if (!readOnly) db.pragma("query_only=OFF");
  }
}
