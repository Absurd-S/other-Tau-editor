import type Database from "better-sqlite3";
import * as Y from "yjs";
import { type DocumentHistoryEntry, type DocumentHistoryReader } from "@tau/collaboration";
import backup from "@tau/db-schema/src/history-archive/backup.sql?raw";
import retirementsBackup from "@tau/db-schema/src/history-archive/retirements-backup.sql?raw";
import recoverRetirements from "@tau/db-schema/src/history-archive/recover-retirements.sql?raw";
import preserveRetirements from "@tau/db-schema/src/history-archive/preserve-retirements.sql?raw";
import { upgradeHistoryBackup } from "../main-history-payload";
import { decodeHistoryPayload } from "../history-payload";
import { requestHistoryCompression } from "./history-compression";
import { hydrateHistoryDependencies, retainDocumentHistory } from "./history-retention";
import recover from "@tau/db-schema/src/history-archive/recover.sql?raw";
import preserve from "@tau/db-schema/src/history-archive/preserve.sql?raw";
import fixVersions from "@tau/db-schema/src/history-archive/fix-versions.sql?raw";
import capture from "@tau/db-schema/src/history-archive/capture.sql?raw";
import closedInput from "@tau/db-schema/src/history-archive/closed-input.sql?raw";
import desktopInput from "@tau/db-schema/src/history-archive/desktop-input.sql?raw";
import documents from "@tau/db-schema/src/history-archive/documents.sql?raw";
import selectDocuments from "@tau/db-schema/src/history-archive/select-documents.sql?raw";
import entries from "@tau/db-schema/src/history-archive/entries.sql?raw";
import resolveVersions from "@tau/db-schema/src/history-archive/resolve-versions.sql?raw";
import listVersions from "@tau/db-schema/src/history-archive/list.sql?raw";
import read from "@tau/db-schema/src/history-archive/read.sql?raw";
import entrySql from "@tau/db-schema/src/history-archive/entry.sql?raw";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import { prepareHistoryBackup } from "./history-backup";

function captureLegacyBaseline(
  db: Database.Database,
  document: string,
  hash: string,
  state: Uint8Array,
  detail: {
    baselines: number;
    digestMatches: number;
    byteMatches: number;
    added: number;
    retired: number;
  }
) {
  const candidates = db
    .prepare(`SELECT n.version_key,n.metadata,
    n.version_key='observed-base:'||json_array(n.native_id,@hash,n.metadata) AS matched,
    CASE WHEN n.version_key='observed-base:'||json_array(n.native_id,@hash,n.metadata)
      THEN (SELECT p.state=@state FROM temp.history_payload p
        WHERE p.document_id=n.document_id AND p.sequence=n.sequence) END AS identical
    FROM temp.history_input n WHERE n.document_id=@document AND n.checkpoint=n.sequence
      AND json_extract(n.metadata,'$.kind')='baseline' ORDER BY n.sequence`)
    .all({ document, hash, state }) as {
    version_key: string;
    metadata: string;
    matched: number;
    identical: number | null;
  }[];
  for (const candidate of candidates) {
    detail.baselines++;
    if (!candidate.matched) continue;
    detail.digestMatches++;
    if (!candidate.identical) continue;
    detail.byteMatches++;
    const key = candidate.version_key;
    const id = JSON.stringify([document, key]);
    const saved = db
      .prepare(
        "SELECT checkpoint,metadata,state,payload_codec,retired,previous_id,target_id FROM content_history_versions WHERE id=?"
      )
      .get(id) as
      | {
          checkpoint: number;
          metadata: string;
          state: Buffer | null;
          payload_codec: string;
          retired: number;
          previous_id: string | null;
          target_id: string | null;
        }
      | undefined;
    const retired =
      saved?.retired ||
      db.prepare("SELECT 1 FROM content_history_retirements WHERE version_id=?").get(id);
    if (retired) {
      detail.retired++;
      if (!saved?.state) continue;
    }
    if (saved) {
      if (
        !saved.checkpoint ||
        saved.previous_id !== null ||
        saved.target_id !== null ||
        saved.metadata !== candidate.metadata ||
        !saved.state ||
        !decodeHistoryPayload(saved.payload_codec, saved.state).equals(state)
      ) {
        activationDiagnostics()?.at("history-baseline-conflict", detail);
        throw new Error(
          "REPLICA_CONTENT_HISTORY_HASH_MISMATCH: 同一历史身份对应不同原件，原输入保留"
        );
      }
      continue;
    }
    // 只复制原始历史分片，禁止从当前正文反向生成证明。
    const inserted = db
      .prepare(`INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state)
      SELECT ?,n.document_id,n.version_key,1,n.metadata,p.state FROM temp.history_input n
      JOIN temp.history_payload p USING(document_id,sequence) WHERE n.document_id=? AND n.version_key=? AND p.state=?`)
      .run(id, document, key, state);
    detail.added += inserted.changes;
  }
}

export function historyCheckpointCurrent(
  db: Database.Database,
  contentId: number,
  document: string,
  hash: string
) {
  return !!db
    .prepare(`SELECT 1 FROM content_document_states s JOIN content_documents d USING(content_id)
    WHERE s.content_id=? AND d.document_id=? AND s.state_hash=? AND s.projection_revision=d.revision
    AND NOT EXISTS(SELECT 1 FROM content_document_intents i WHERE i.content_id=s.content_id)`)
    .get(contentId, document, hash);
}

// The cache is attached only while the synchronous transfer holds both SQLite write locks.
export function captureLibraryHistory(
  db: Database.Database,
  store: CollaborationLocalStore,
  id?: string,
  replacing = false,
  preview?: number,
  publication?: { contentId: number; stateHash: string; legacyBaseline?: Uint8Array }
) {
  prepareHistoryBackup(store.db);
  let receiptOnly = false;
  const evidence = { baselines: 0, digestMatches: 0, byteMatches: 0, added: 0, retired: 0 };
  db.prepare("ATTACH DATABASE ? AS history_cache").run(store.db.name);
  try {
    db.transaction(() => {
      if (
        publication &&
        (!id || !historyCheckpointCurrent(db, publication.contentId, id, publication.stateHash))
      )
        throw new Error("历史归档期间正文检查点已变化，原材料保留");
      db.exec(documents);
      db.prepare(selectDocuments.replaceAll("?1", "@id")).run({ id: id ?? null });
      db.exec(backup);
      upgradeHistoryBackup(db);
      db.exec(retirementsBackup);
      const confirmPublication = () => {
        if (publication)
          db.prepare(
            `INSERT INTO content_document_history_receipts(content_id,state_hash)VALUES(?,?) ON CONFLICT(content_id) DO UPDATE SET state_hash=excluded.state_hash WHERE state_hash<>excluded.state_hash`
          ).run(publication.contentId, publication.stateHash);
      };
      // 独立的初始快照没有后继版本，不进入历史归档。两库写锁内同时排除旧历史与备份。
      if (
        publication &&
        !publication.legacyBaseline &&
        id &&
        !replacing &&
        preview === undefined &&
        db
          .prepare(`SELECT 1 FROM temp.history_documents d WHERE d.document_id=?
          AND NOT EXISTS(SELECT 1 FROM main.document_history_entries WHERE document_id=d.document_id)
          AND NOT EXISTS(SELECT 1 FROM main.content_history_versions WHERE document_id=d.document_id)
          AND NOT EXISTS(SELECT 1 FROM history_cache.library_history_backup WHERE cache_id=d.cache_id)
          AND NOT EXISTS(SELECT 1 FROM history_cache.library_history_retirement_backup WHERE cache_id=d.cache_id)
          AND NOT EXISTS(SELECT 1 FROM history_cache.document_history_entries WHERE document_id=d.cache_id
            AND json_extract(metadata,'$.kind') IS NOT 'baseline')
          AND NOT EXISTS(SELECT 1 FROM history_cache.document_history_entries WHERE document_id=d.cache_id LIMIT 1 OFFSET 1)`)
          .get(id)
      ) {
        confirmPublication();
        db.exec("DROP TABLE temp.history_documents");
        receiptOnly = true;
        return;
      }
      db.exec(recoverRetirements);
      db.exec(recover);
      const selectedDocuments = () =>
        db
          .prepare(
            "SELECT d.document_id FROM temp.history_documents d WHERE EXISTS(SELECT 1 FROM content_history_versions v WHERE v.document_id=d.document_id)"
          )
          .all() as { document_id: string }[];
      for (const input of [closedInput, desktopInput]) {
        db.exec(input);
        db.exec(resolveVersions);
        db.exec(capture);
        if (publication?.legacyBaseline && id)
          captureLegacyBaseline(
            db,
            id,
            publication.stateHash,
            publication.legacyBaseline,
            evidence
          );
        for (const { document_id } of selectedDocuments())
          hydrateHistoryDependencies(db, document_id);
        db.exec(
          "DROP VIEW temp.history_payload; DROP VIEW temp.history_input; DROP VIEW temp.history_raw"
        );
      }
      if (!id || preview !== undefined || publication)
        db.prepare(`UPDATE history_cache.document_history_entries AS e SET metadata=json_set(metadata,'$.sealed',json('true'))
        WHERE document_id IN (SELECT cache_id FROM temp.history_documents) AND sequence=(
          SELECT MAX(sequence) FROM history_cache.document_history_entries WHERE document_id=e.document_id
        ) AND json_extract(metadata,'$.kind')='edit' AND json_extract(metadata,'$.sealed') IS NOT 1
        AND (@all OR EXISTS(SELECT 1 FROM content_history_versions v JOIN temp.history_documents d USING(document_id) WHERE d.cache_id=e.document_id AND v.sequence=@seq AND json_extract(v.metadata,'$.operationId')=e.operation_id))`).run(
          { all: !id || publication ? 1 : 0, seq: preview ?? -1 }
        );
      if (!id || preview !== undefined || publication)
        db.prepare(fixVersions.replaceAll("?1", "@seq")).run({ seq: preview ?? null });
      confirmPublication();
      for (const { document_id } of selectedDocuments())
        retainDocumentHistory(db, document_id, !!publication?.legacyBaseline);
      if (replacing) {
        db.exec(preserve);
        db.exec(preserveRetirements);
      }
      db.exec("DROP TABLE temp.history_documents");
    }).immediate();
  } finally {
    db.prepare("DETACH DATABASE history_cache").run();
    // 新设备逐篇补本机回执时没有新增历史，不重复唤醒整库清理。
    if (!receiptOnly) requestHistoryCompression(db);
  }
  return evidence;
}

export class LibraryHistory implements DocumentHistoryReader {
  constructor(private readonly db: Database.Database) {
    db.exec(entries.replace("CREATE TEMP VIEW", "CREATE TEMP VIEW IF NOT EXISTS"));
  }
  private row(id: string, sequence: number, dependency: number | null = null) {
    const row = this.db.prepare(entrySql).get({ document: id, sequence, dependency }) as
      | { metadata: string; version_key: string; previous_sequence: number | null; undone: number }
      | undefined;
    if (!row) throw new Error("该历史版本不存在");
    return row;
  }
  entry(id: string, sequence: number): DocumentHistoryEntry {
    return JSON.parse(this.row(id, sequence).metadata);
  }
  versionKey(id: string, sequence: number) {
    return this.row(id, sequence).version_key;
  }
  previousSequence(id: string, sequence: number) {
    const previous = this.row(id, sequence).previous_sequence;
    if (previous === null) throw new Error("历史版本缺少前一条记录");
    return previous;
  }
  previousVersion(id: string, sequence: number) {
    const previous = this.previousSequence(id, sequence);
    return { sequence: previous, versionKey: this.row(id, previous, sequence).version_key };
  }
  undone(id: string, sequence: number) {
    return !!this.row(id, sequence).undone;
  }
  list(id: string, before?: number): DocumentHistoryEntry[] {
    const rows = this.db
      .prepare(listVersions.replaceAll("?1", "@id").replaceAll("?2", "@before"))
      .all({ id, before: before ?? null }) as { metadata: string }[];
    return rows.map(row => JSON.parse(row.metadata));
  }
  replay(id: string, sequence: number) {
    const rows = this.db
      .prepare(read.replaceAll("?1", "@id").replaceAll("?2", "@sequence"))
      .all({ id, sequence }) as { state: Buffer; checkpoint: number; payload_codec: string }[];
    if (!rows[0]?.checkpoint) throw new Error("历史版本缺少起点");
    const doc = new Y.Doc({ gc: false });
    try {
      for (const row of rows)
        Y.applyUpdate(doc, decodeHistoryPayload(row.payload_codec, row.state));
      if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("历史版本缺少先行增量");
      return doc;
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }
}
