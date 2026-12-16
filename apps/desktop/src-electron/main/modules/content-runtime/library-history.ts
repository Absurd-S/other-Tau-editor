import type Database from "better-sqlite3";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import policy from "@tau/db-schema/document-history-policy.json";
import { HistoryResourceSets } from "./history-resources";
import { type DocumentHistoryEntry, type DocumentHistoryReader } from "@tau/collaboration";
import backup from "@tau/db-schema/src/history-archive/backup.sql?raw";
import retirementsBackup from "@tau/db-schema/src/history-archive/retirements-backup.sql?raw";
import recoverRetirements from "@tau/db-schema/src/history-archive/recover-retirements.sql?raw";
import preserveRetirements from "@tau/db-schema/src/history-archive/preserve-retirements.sql?raw";
import { upgradeHistoryBackup } from "../main-history-payload";
import { decodeHistoryPayload } from "../history-payload";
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

// 同一连接上的两个 data_version 覆盖其他连接对缓存头、前驱及任一祖先的修改。
function historyVersions(db: Database.Database) {
  return `${db.pragma("main.data_version", { simple: true })}:${db.pragma("history_cache.data_version", { simple: true })}`;
}

function prepareHistoryPredecessor(db: Database.Database, document: string) {
  if (db.inTransaction) return;
  const versions = historyVersions(db);
  const seed = db
    .prepare(`SELECT e.document_id AS cacheId,e.sequence,e.revision,v.id,v.version_key,
    (SELECT sum(length(state)) FROM history_cache.document_history_payloads
     WHERE document_id=e.document_id AND sequence=n.sequence) AS bytes
    FROM library_identity l
    JOIN history_cache.document_history_entries e ON e.document_id=json_array(l.source_id,@document)
    JOIN history_cache.document_history_entries n ON n.document_id=e.document_id AND n.sequence=e.sequence+1
    JOIN content_history_versions v ON v.document_id=@document
      AND v.sequence=(SELECT MAX(sequence) FROM content_history_versions WHERE document_id=@document)
    JOIN content_history_resources r ON r.version_id=v.id
    WHERE l.id=1 AND n.sequence=(SELECT MAX(sequence) FROM history_cache.document_history_entries WHERE document_id=e.document_id)
      AND e.checkpoint=e.sequence AND json_extract(e.metadata,'$.kind')='baseline'
      AND json_extract(n.metadata,'$.kind')='edit' AND n.checkpoint=e.sequence
      AND v.retired=0 AND v.sequence>=0 AND json_extract(v.metadata,'$.sealed')=1
      AND json_extract(r.data,'$.stateHash')=e.revision
      AND NOT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=v.id)
      AND NOT EXISTS(SELECT 1 FROM content_history_versions WHERE document_id=@document
        AND version_key='op:'||coalesce(json_extract(n.metadata,'$.groupOperationId'),n.operation_id))`)
    .get({ document }) as
    | {
        cacheId: string;
        sequence: number;
        revision: string;
        id: string;
        version_key: string;
        bytes: number | null;
      }
    | undefined;
  if (!seed?.bytes || seed.bytes >= policy.checkpointReplayBytes) return;
  const parts = db
    .prepare(`SELECT part,state FROM history_cache.document_history_payloads
    WHERE document_id=? AND sequence=? ORDER BY part`)
    .iterate(seed.cacheId, seed.sequence) as Iterable<{ part: number; state: Buffer }>;
  const hash = createHash("sha256");
  let next = 0;
  for (const part of parts) {
    if (part.part !== next++) return;
    hash.update(part.state);
  }
  if (!next || hash.digest("hex") !== seed.revision) return;
  const budget = { versions: 0, bytes: 0 };
  const proof = new HistoryResourceSets(db).verify(seed.id, budget);
  if (
    proof.stateHash !== seed.revision ||
    budget.versions + 1 >= policy.checkpointVersions ||
    budget.bytes + seed.bytes >= policy.checkpointReplayBytes
  )
    return;
  return {
    versions,
    seed,
    inheritedVersions: budget.versions,
    replayBytes: budget.bytes + seed.bytes,
  };
}

function reuseHistoryPredecessor(
  db: Database.Database,
  document: string,
  prepared: NonNullable<ReturnType<typeof prepareHistoryPredecessor>>
) {
  const { seed, inheritedVersions, replayBytes } = prepared;
  const used = db
    .prepare(`INSERT INTO temp.history_predecessor
    SELECT b.document_id,b.sequence,? FROM temp.history_input b
    JOIN temp.history_input n ON n.document_id=b.document_id AND n.sequence=b.sequence+1
    WHERE b.document_id=? AND b.native_id=? AND b.sequence=?
      AND NOT EXISTS(SELECT 1 FROM content_history_versions WHERE document_id=b.document_id AND version_key IN (b.version_key,n.version_key))`)
    .run(seed.version_key, document, seed.cacheId, seed.sequence);
  if (!used.changes) return;
  // 缓存自身仍可从原始基线回放，后续输入按主库实际链长和解码字节建立检查点。
  db.prepare(
    "UPDATE history_cache.document_history_entries SET byte_count=? WHERE document_id=? AND sequence=?"
  ).run(replayBytes, seed.cacheId, seed.sequence + 1);
  db.prepare("INSERT OR REPLACE INTO history_cache.settings(key,value) VALUES(?,?)").run(
    `history-predecessor:${seed.cacheId}`,
    JSON.stringify({ checkpoint: seed.sequence, versions: inheritedVersions })
  );
}

// 缓存快照只在压缩时替换，增量仅追加。尾序号可能在清空后复用，须连同摘要核对。
export function historyCachePrefix(
  db: Database.Database,
  session: string,
  history: string,
  schema: "main" | "history_cache" = "main"
) {
  const stamp = db
    .prepare(`SELECT json_array(
    (SELECT state_hash FROM ${schema}.sessions WHERE id=@session),
    (SELECT json_array(id,hash) FROM ${schema}.updates WHERE document_id=@session ORDER BY id DESC LIMIT 1),
    (SELECT json_array(sequence,operation_id,revision) FROM ${schema}.document_history_entries
      WHERE document_id=@history ORDER BY sequence DESC LIMIT 1))`)
    .pluck()
    .get({ session, history }) as string;
  return { session, history, stamp };
}

export function captureLibraryHistory(
  db: Database.Database,
  store: CollaborationLocalStore,
  id?: string,
  replacing = false,
  preview?: number,
  publication?: {
    contentId: number;
    stateHash: string;
    legacyBaseline?: Uint8Array;
    cachePrefix?: ReturnType<typeof historyCachePrefix>;
  }
) {
  prepareHistoryBackup(store.db);
  const evidence = {
    baselines: 0,
    digestMatches: 0,
    byteMatches: 0,
    added: 0,
    retired: 0,
    pending: false,
  };
  db.prepare("ATTACH DATABASE ? AS history_cache").run(store.db.name);
  try {
    const predecessor =
      id && publication && !publication.legacyBaseline
        ? prepareHistoryPredecessor(db, id)
        : undefined;
    db.transaction(() => {
      if (
        publication &&
        (!id || !historyCheckpointCurrent(db, publication.contentId, id, publication.stateHash))
      )
        throw new Error("历史归档期间正文检查点已变化，原材料保留");
      const prefix = publication?.cachePrefix;
      if (
        prefix &&
        historyCachePrefix(db, prefix.session, prefix.history, "history_cache").stamp !==
          prefix.stamp
      ) {
        // 新输入不在正文覆盖证明内，不能连同旧正文一起封口或确认。
        evidence.pending = true;
        return;
      }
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
        return;
      }
      // 本连接随后的恢复和闭库历史归档也可能改写祖先，发生任何写入即保留原始基线。
      const changes = () => db.prepare("SELECT total_changes()").safeIntegers(true).pluck().get();
      const verified =
        predecessor && predecessor.versions === historyVersions(db) ? changes() : undefined;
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
        if (
          input === desktopInput &&
          id &&
          predecessor &&
          verified !== undefined &&
          verified === changes()
        )
          reuseHistoryPredecessor(db, id, predecessor);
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
      db.exec("DROP TABLE temp.history_predecessor");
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
