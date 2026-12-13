import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import * as Y from "yjs";
import type { ContentSessionRuntime, ContentDatabase } from ".";
import type { ContentPreparationResult } from "./prepare";
import { readDocumentIdentity, validateNodeDocument } from "@tau/collaboration";
import { contentDemotionKey } from "./local-content-demotion";
import type { RuntimeSession } from "../collaboration/types";
import { localContentHistoryId } from "../collaboration/session-identity";
import type Database from "better-sqlite3";
import type { ContentDocumentState } from "../tables/content-document-state";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import { captureLibraryHistory } from "./library-history";
import { HistoryResourceSets } from "./history-resources";
import databaseModule from "../database";

/** 状态向量不包含删除；合入后完整编码不变才证明已覆盖耐久缓存输入。 */
export function prepareContentHistory(
  runtime: ContentSessionRuntime,
  db: Database.Database,
  session: RuntimeSession,
  documentId: string,
  contentId: number,
  checkpoint: ContentDocumentState
): boolean {
  const current = ContentDocumentStateTable.restore(checkpoint),
    cached = runtime.store.load(session.info.id);
  try {
    const before = Y.encodeStateAsUpdate(current);
    Y.applyUpdate(current, Y.encodeStateAsUpdate(cached.doc));
    if (
      current.store.pendingStructs ||
      current.store.pendingDs ||
      !Buffer.from(Y.encodeStateAsUpdate(current)).equals(Buffer.from(before))
    )
      return false;
    const identity = readDocumentIdentity(current);
    activationDiagnostics()?.at("history-archive");
    captureLibraryHistory(db, runtime.store, documentId, false, undefined, {
      contentId,
      stateHash: checkpoint.hash,
      legacyBaseline:
        identity.documentId !== documentId && /^local:[a-f0-9]{64}$/.test(identity.documentId)
          ? checkpoint.state
          : undefined,
    });
    activationDiagnostics()?.at("history-inventory");
    return databaseModule.replicaIncludes(
      session.info.source?.databaseName ?? "",
      "content_history_resources"
    )
      ? new HistoryResourceSets(db).prepare(documentId)
      : true;
  } finally {
    current.destroy();
    cached.doc.destroy();
  }
}

/** 新设备只缺本机历史回执时，验证已安装的检查点，不为每篇正文创建编辑缓存。 */
export async function prepareInstalledHistory(
  runtime: ContentSessionRuntime,
  { db, name }: ContentDatabase,
  contentId: number,
  check: () => void
): Promise<ContentPreparationResult | undefined> {
  const source = runtime.storage.source(db, name, contentId);
  const head = source.head();
  if (!head?.documentId || !head.librarySourceId || !head.revision || source.shared()) return;
  const { documentId, revision } = head;
  const id = runtime.sessionId(db, contentId, head.createdAt);
  // 会话清理后仍可能有迟到的本机历史，须在归档前与当前检查点对齐。
  const history = localContentHistoryId({
    librarySourceId: head.librarySourceId,
    contentDocumentId: documentId,
  });
  if (!history) return;
  const hasLocalInput = () =>
    runtime.sessions.has(id) ||
    runtime.findContent(name.replace(/\.db$/, ""), contentId) ||
    runtime.contentState.hasPendingDrafts(id) ||
    runtime.store.db
      .prepare(`SELECT 1 FROM sessions WHERE id=@id
      UNION ALL SELECT 1 FROM updates WHERE document_id=@id
      UNION ALL SELECT 1 FROM document_history_entries WHERE document_id=@history
      UNION ALL SELECT 1 FROM settings WHERE key=@demotion
      UNION ALL SELECT 1 FROM cache_recovery_batches WHERE status='pending'
      UNION ALL SELECT 1 FROM cache_recovery_adoptions WHERE cache_id=@id
      LIMIT 1`)
      .get({ id, history, demotion: contentDemotionKey(id) });
  if (hasLocalInput() || source.pendingIntents().length) return;
  const checkpoint = source.checkpoint();
  if (!checkpoint || checkpoint.projectionRevision !== revision) return;
  const doc = ContentDocumentStateTable.restore(checkpoint);
  try {
    if (readDocumentIdentity(doc).documentId !== documentId) return;
    await validateNodeDocument(doc, undefined, undefined, { allowLocalResources: true });
  } finally {
    doc.destroy();
  }
  check();
  const current = source.head();
  if (
    current?.librarySourceId !== head.librarySourceId ||
    current.documentId !== documentId ||
    current.createdAt !== head.createdAt ||
    current.revision !== revision ||
    source.shared() ||
    hasLocalInput() ||
    source.pendingIntents().length ||
    source.checkpoint()?.hash !== checkpoint.hash
  )
    return;
  captureLibraryHistory(db, runtime.store, documentId, false, undefined, {
    contentId,
    stateHash: checkpoint.hash,
  });
  const pending =
    databaseModule.replicaIncludes(name, "content_history_resources") &&
    !new HistoryResourceSets(db).prepare(documentId);
  return {
    status: "prepared",
    contentId,
    documentId,
    revision,
    stateHash: checkpoint.hash,
    pending,
  };
}
