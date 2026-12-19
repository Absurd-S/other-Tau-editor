import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import * as Y from "yjs";
import {
  DocumentHistoryStore,
  NodeTree,
  applyContentTitleIntents,
  historyResourcePayloadHash,
  inspectNodeDocumentResources,
  readDocumentIdentity,
  type HistoryResourceVersion,
  type DocumentHistoryActor,
} from "@tau/collaboration";
import { canonicalJson } from "@tau/db-schema/replication";
import documents from "@tau/db-schema/src/history-archive/documents.sql?raw";
import closedInput from "@tau/db-schema/src/history-archive/closed-input.sql?raw";
import resolveVersions from "@tau/db-schema/src/history-archive/resolve-versions.sql?raw";
import capture from "@tau/db-schema/src/history-archive/capture.sql?raw";
import { replicaDatabaseProfile } from "../database-replication/managed";
import { applyNodeTreeContent } from "@tau/editor-collab";
import type { StoredContentDocument } from "@tau/database-replication/main/content-document";
import { findContentTitle, projectContentTitle } from "../collaboration/content-sessions";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import { ContentDocumentIntents } from "../tables/content-document-intents";

const revision = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");

export function sqliteDocumentHistory(
  db: Database.Database,
  inheritedVersions?: (id: string, checkpoint: number) => number
): DocumentHistoryStore {
  return new DocumentHistoryStore({
    inheritedVersions,
    exec: (sql, ...values) => {
      db.prepare(sql).run(...values);
    },
    all: <Row>(sql: string, ...values: (string | number | Uint8Array)[]) =>
      db.prepare(sql).all(...values) as Row[],
  });
}

function withoutResources(doc: Y.Doc) {
  const { resources, unresolved } = inspectNodeDocumentResources(doc, revision);
  return !resources.length && !unresolved.length;
}

/** 只归档刚封口的原件和新起点。前一版须有与本次起点相同的清单，否则保留原来的异步准备。 */
function archiveClosedEdit(
  db: Database.Database,
  document: string,
  sequence: number,
  before: Uint8Array,
  after: Uint8Array,
  update: Uint8Array
) {
  const defer = new Error("历史需要独立核验");
  try {
    db.transaction(() => {
      db.exec(documents);
      db.prepare("INSERT INTO temp.history_documents(document_id,first_sequence) VALUES(?,?)").run(
        document,
        sequence - 1
      );
      db.exec(closedInput);
      db.exec(resolveVersions);
      const entries = db
        .prepare(`SELECT n.sequence,n.metadata,n.version_key,v.id AS saved,v.metadata AS original,
        json_extract(r.data,'$.stateHash') AS hash,v.retired FROM temp.history_input n
        LEFT JOIN content_history_versions v USING(document_id,version_key)
        LEFT JOIN content_history_resources r ON r.version_id=v.id ORDER BY n.sequence`)
        .all() as {
        sequence: number;
        metadata: string;
        version_key: string;
        saved: string | null;
        original: string | null;
        hash: string | null;
        retired: number | null;
      }[];
      const [previous, edit] = entries;
      if (
        entries.length !== 2 ||
        !previous ||
        !edit ||
        previous.sequence !== sequence - 1 ||
        edit.sequence !== sequence ||
        edit.saved ||
        !edit.version_key.startsWith("op:") ||
        JSON.parse(edit.metadata).sealed !== true
      )
        throw defer;
      if (previous.saved) {
        if (
          previous.original !== previous.metadata ||
          previous.retired ||
          previous.hash !== revision(before)
        )
          throw defer;
      } else if (
        JSON.parse(previous.metadata).kind !== "baseline" ||
        !previous.version_key.startsWith("observed-base:")
      )
        throw defer;
      db.exec(capture);
      const read =
        db.prepare(`SELECT id,document_id,version_key,previous_id,target_id,checkpoint,metadata,state,retired
        FROM content_history_versions WHERE document_id=? AND version_key=? AND payload_codec='raw'`);
      const insert = db.prepare(
        "INSERT INTO content_history_resources(version_id,data) VALUES(?,?)"
      );
      let parent = previous.saved;
      for (const entry of entries) {
        if (entry.saved) continue;
        const version = read.get(document, entry.version_key) as HistoryResourceVersion | undefined;
        const state = entry === previous ? before : after;
        if (
          !version?.state ||
          version.retired ||
          version.target_id ||
          version.previous_id !== parent ||
          version.metadata !== entry.metadata ||
          (!version.checkpoint && entry === previous) ||
          !Buffer.from(version.state).equals(version.checkpoint ? state : update)
        )
          throw defer;
        insert.run(
          version.id,
          canonicalJson({
            payloadHash: historyResourcePayloadHash(version, revision),
            stateHash: revision(state),
            resources: [],
            unresolved: [],
          })
        );
        parent = version.id;
      }
      db.exec(
        "DROP VIEW temp.history_payload; DROP VIEW temp.history_input; DROP VIEW temp.history_raw; DROP TABLE temp.history_documents"
      );
    })();
  } catch (error) {
    if (error !== defer) throw error;
  }
}

/** 调用方在提交主库快照的同一 SQLite 事务中记录。 */
export function recordClosedContent(
  db: Database.Database,
  contentId: number,
  before: StoredContentDocument,
  after: StoredContentDocument,
  actor: DocumentHistoryActor
): void {
  if (before.revision === after.revision) return;
  const history = sqliteDocumentHistory(db);
  const id = before.documentId;
  const title = findContentTitle(db, contentId);
  const checkpoint = ContentDocumentStateTable.read(db, contentId);
  const intents = ContentDocumentIntents.read(db, contentId);
  if (!checkpoint || intents.some(intent => intent.kind !== "title")) {
    const sourceId = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
    if (typeof sourceId !== "string") throw new Error("正文缺少资料库来源身份");
    const initial = checkpoint ? undefined : ContentDocumentIntents.initial(db, contentId);
    const projection = (content: StoredContentDocument) => ({
      revision: content.revision,
      content: content.content,
      contracts: content.contracts,
    });
    db.prepare(`INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload)
      VALUES(?,?,?,'snapshot',?)`).run(
      randomUUID().replaceAll("-", ""),
      contentId,
      checkpoint?.hash ?? `initial:${JSON.stringify([sourceId, id])}`,
      JSON.stringify({
        before: projection(before),
        after: projection(after),
        time: Date.now(),
        actor,
        ...(!checkpoint && !initial
          ? { initial: { sourceId, documentId: id, title, ...projection(before) } }
          : {}),
      })
    );
    return;
  }
  if (checkpoint && checkpoint.projectionRevision !== before.revision)
    throw new Error("正文检查点落后于冷写基准，已保留原数据");
  const doc = ContentDocumentStateTable.restore(checkpoint);
  const tree = new NodeTree(doc);
  try {
    const state = Y.encodeStateAsUpdate(doc),
      vector = Y.encodeStateVector(doc);
    const inline =
      !intents.length &&
      state.byteLength <= 64 * 1024 &&
      replicaDatabaseProfile(db)?.tables.some(
        table => table.name === "content_history_resources"
      ) &&
      readDocumentIdentity(doc).documentId === id &&
      withoutResources(doc);
    if (checkpoint) applyContentTitleIntents(doc, checkpoint.hash, intents);
    for (const [id, contract] of Object.entries(after.contracts))
      if (!tree.contracts.has(id)) tree.contracts.set(id, contract);
    applyNodeTreeContent(tree, after.content, {});
    const current = Y.encodeStateAsUpdate(doc);
    const update = Y.encodeStateAsUpdate(doc, vector);
    const operationId = randomUUID();
    history.append(id, {
      operationId,
      actor,
      previousRevision: revision(state),
      revision: revision(current),
      update,
      before: () => state,
      after: () => current,
      sourceRevision: after.revision,
      // 打开正文时按序号游标导入，已导入的记录不能再被合并改写
      mergeable: false,
    });
    if (inline && current.byteLength <= 64 * 1024 && withoutResources(doc)) {
      const entry = history.operation(id, operationId);
      if (entry) archiveClosedEdit(db, id, entry.sequence, state, current, update);
    }
    if (intents.length) {
      projectContentTitle(db, contentId, doc.getText("title").toString());
      ContentDocumentIntents.clear(db, contentId);
    }
    ContentDocumentStateTable.commit(
      db,
      contentId,
      after.revision,
      ContentDocumentStateTable.capture(doc)
    );
  } finally {
    tree.dispose();
    doc.destroy();
  }
}

export function importClosedContentHistory(
  db: Database.Database,
  archiveDb: Database.Database,
  target: DocumentHistoryStore,
  documentId: string,
  historyId: string
): void {
  const source = sqliteDocumentHistory(db);
  const key = `closed-history:${historyId}:${documentId}`;
  const cursor = archiveDb.prepare("SELECT value FROM settings WHERE key=?").get(key) as
    | { value: string }
    | undefined;
  let sequence = cursor ? Number(cursor.value) : -1;
  archiveDb.transaction(() => {
    for (;;) {
      const rows = source.entriesAfter(documentId, sequence);
      if (!rows.length) break;
      for (const row of rows) {
        sequence = row.sequence;
        if (row.kind === "baseline" || target.operation(historyId, row.operationId)) continue;
        const before = source.replay(documentId, row.sequence - 1);
        const after = source.replay(documentId, row.sequence);
        try {
          const state = Y.encodeStateAsUpdate(before),
            current = Y.encodeStateAsUpdate(after);
          target.append(historyId, {
            operationId: row.operationId,
            actor: { actorId: row.actorId, actorName: row.actorName, source: row.source },
            previousRevision: revision(state),
            revision: revision(current),
            update: Y.encodeStateAsUpdate(after, Y.encodeStateVector(before)),
            before: () => state,
            after: () => current,
            time: row.time,
            sourceRevision: row.sourceRevision,
            mergeable: false,
          });
        } finally {
          before.destroy();
          after.destroy();
        }
      }
      archiveDb
        .prepare(
          "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        )
        .run(key, String(sequence));
    }
  })();
}
