import type Database from "better-sqlite3";
import metadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { storeDocumentState } from "@tau/collaboration";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import { preparePacket } from "./packet-storage";
import { packReplicaMetadata, replicaMetadataStorageReady } from "./metadata-maintenance";
import { damagedReplicaStorage } from "./stored-values";
export { readPacket } from "./packet-storage";

const key = "replica:compression-cursor-v1";

function compactIdentity(db: Database.Database) {
  const definition = metadataSql.match(/CREATE TABLE IF NOT EXISTS replica_identity \([^;]+;/)?.[0];
  if (!definition) throw damagedReplicaStorage();
  const original = db
    .prepare("SELECT sql FROM sqlite_schema WHERE name='replica_identity'")
    .pluck()
    .get();
  if (original !== definition.replace(" IF NOT EXISTS", "").slice(0, -1) + " WITHOUT ROWID")
    return false;
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE tbl_name='replica_identity' AND type<>'table' AND sql IS NOT NULL"
      )
      .get()
  )
    return false;
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema s,pragma_foreign_key_list(s.name) f WHERE s.type='table' AND f.[table]='replica_identity' COLLATE NOCASE LIMIT 1"
      )
      .get()
  )
    return false;
  const cookie = db.pragma("schema_version", { simple: true });
  db.exec(`CREATE TEMP TABLE tau_identity_copy AS SELECT * FROM main.replica_identity;
 DROP TABLE main.replica_identity;
 ${definition}
 INSERT INTO main.replica_identity SELECT * FROM temp.tau_identity_copy;
 DROP TABLE temp.tau_identity_copy;`);
  db.prepare(
    "UPDATE replica_capture_state SET schema_cookie=? WHERE id='main' AND schema_cookie=?"
  ).run(db.pragma("schema_version", { simple: true }), cookie);
  return true;
}

const sources = [
  ["replica_events", "payload", "equivocated=0", "id"],
  ["replica_inbox", "payload", "status='known' AND event_id IS NOT NULL", "encoding_id"],
  ["content_document_states", "state", "1", "state_hash"],
] as const;
type Row = { pos: bigint; raw: Buffer; identity: string };
type Result = "reclaim" | "more" | "idle" | "defer" | "done";
export function replicaCompactionSafe(db: Database.Database) {
  return db
    .prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM replica_install_context WHERE id='main' AND active=0)
 AND NOT EXISTS(SELECT 1 FROM replica_capture_batches) AND NOT EXISTS(SELECT 1 FROM replica_capture_parts)
 AND NOT EXISTS(SELECT 1 FROM content_document_intents)
 AND NOT EXISTS(SELECT 1 FROM replica_capture_state WHERE schema_cookie<>(SELECT schema_version FROM pragma_schema_version))
 AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica:metadata-pack')
 AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('replica_events','replica_inbox','replica_payload_chunks','content_document_states') AND name<>'content_document_state_established')`)
    .get();
}

// data_version 只在同一条专用连接上比较。压缩期间业务连接提交过任何写入都丢弃本批。
export function compactLocalReplica(
  db: Database.Database,
  idle = false,
  cancelled: () => boolean = () => false,
  canRebuild: (bytes: number) => boolean = () => true
): Result {
  if (db.inTransaction) return "defer";
  return compactBatch(db, idle, cancelled, canRebuild);
}

/** 手动维护持有外层写事务，批次只能建立保存点，不单独提交或改变表结构。 */
export function compactReplicaPayloads(
  db: Database.Database,
  cancelled: () => boolean,
  progress: (completed: number) => void
) {
  if (!db.inTransaction || !replicaCompactionSafe(db) || !replicaMetadataStorageReady(db))
    throw damagedReplicaStorage();
  const previous = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key);
  if (
    previous !== undefined &&
    (typeof previous !== "string" || !/^([0-4]):(\d{1,19}):(\d{1,19})$/.test(previous))
  )
    throw damagedReplicaStorage();
  db.prepare("DELETE FROM schema_meta WHERE key=?").run(key);
  for (let count = 1; ; count++) {
    const result = compactBatch(db, false, cancelled, () => false);
    if (count % 8 === 1 || result === "idle") progress(count);
    if (result === "idle") return;
    if (result !== "more") throw new Error("REPLICA_COMPACTION_DEFERRED");
  }
}
function compactBatch(
  db: Database.Database,
  idle: boolean,
  cancelled: () => boolean,
  canRebuild: (bytes: number) => boolean
): Result {
  if (db.readonly || cancelled()) return "defer";
  const version = () => db.pragma("data_version", { simple: true });
  const start = version();
  if (
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='replica_payload_chunks'").get() ||
    !replicaMetadataStorageReady(db)
  )
    return "defer";
  const revision = db
    .prepare("SELECT CAST(revision AS TEXT) FROM replica_state WHERE id='main'")
    .pluck()
    .get() as string;
  const cursor = () => db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key);
  const before = cursor();
  if (
    before !== undefined &&
    (typeof before !== "string" || !/^([0-4]):(\d{1,19}):(\d{1,19})$/.test(before))
  )
    throw damagedReplicaStorage();
  let [phase, position, watermark] = String(before ?? `0:0:${revision}`).split(":") as [
    string,
    string,
    string,
  ];
  const mode = () => Number(db.pragma("main.auto_vacuum", { simple: true }));
  if (
    phase === "4" &&
    (watermark === revision || mode() === 2) &&
    (mode() !== 2 ||
      Number(db.pragma("main.freelist_count", { simple: true })) *
        Number(db.pragma("main.page_size", { simple: true })) >=
        1024 * 1024)
  )
    phase = "3";
  if (phase === "4") {
    if (watermark === revision) return "done";
    const last = Number(
      db.prepare("SELECT updated_at FROM schema_meta WHERE key=?").pluck().get(key)
    );
    const elapsed = Date.now() - last;
    if (elapsed >= 0 && elapsed < 120000 && BigInt(revision) - BigInt(watermark) < 32n)
      return "done";
    phase = "0";
    position = "0";
    watermark = revision;
  }
  if (
    phase === "3" &&
    idle &&
    db.prepare("SELECT 1 FROM schema_meta WHERE key='replica:metadata-pack'").get()
  ) {
    packReplicaMetadata(db);
    return "defer";
  }
  if (!replicaCompactionSafe(db)) return "defer";
  const stale = () => cancelled() || version() !== start || cursor() !== before;
  const advance = db.prepare(
    "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
  );
  if (phase === "3") {
    if (!idle) return "idle";
    const pageSize = Number(db.pragma("main.page_size", { simple: true }));
    if (
      mode() === 0 &&
      !canRebuild(Number(db.pragma("main.page_count", { simple: true })) * pageSize * 2)
    )
      return "defer";
    if (
      !db
        .transaction(() => {
          if (stale() || !replicaCompactionSafe(db)) return false;
          compactIdentity(db);
          return true;
        })
        .immediate() ||
      cancelled()
    )
      return "defer";
    const free = () => Number(db.pragma("main.freelist_count", { simple: true }));
    if (mode() === 0) {
      const required = Number(db.pragma("main.page_count", { simple: true })) * pageSize * 2;
      if (!canRebuild(required) || stale() || !replicaCompactionSafe(db)) return "defer";
      if (!packReplicaMetadata(db, true, true) || mode() !== 2) return "defer";
    } else if (mode() === 1) {
      if (stale()) return "defer";
      db.pragma("main.auto_vacuum=INCREMENTAL");
      if (mode() !== 2) return "defer";
    }
    // 空闲页计数就是可恢复进度，PRAGMA 必须执行至最后一行才能完成这批。
    if (free() * pageSize >= 1024 * 1024) {
      const limit = Math.min(128, Math.max(1, Math.floor(524288 / pageSize)));
      if (
        !db
          .transaction(() => {
            if (stale() || !replicaCompactionSafe(db) || mode() !== 2) return false;
            db.exec(`PRAGMA main.incremental_vacuum(${limit})`);
            if (cancelled()) throw new Error("REPLICA_COMPACTION_CANCELLED");
            return true;
          })
          .immediate()
      )
        return "defer";
      if (free() * pageSize >= 1024 * 1024) return "reclaim";
    }
    if (cancelled()) return "defer";
    if (db.pragma("journal_mode", { simple: true }) === "wal") {
      const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number | bigint }[];
      if (!result || Number(result.busy) !== 0) return "defer";
    }
    db.prepare("UPDATE schema_meta SET value=?,updated_at=? WHERE key=? AND value=?").run(
      "4:0:" + watermark,
      Date.now(),
      key,
      before
    );
    return "done";
  }
  const index = Number(phase);
  const [table, column, filter, identity] = sources[index]!;
  const document = index === 2;
  const predicate = document
    ? "length(state) BETWEEN 512 AND 8388608 AND substr(state,1,13)<>x'ffffffffffffffffffff544401'"
    : "length(payload) BETWEEN 4096 AND 16777216 AND substr(payload,1,1)=x'7b'";
  const next = db
    .prepare(
      `SELECT rowid AS pos,${column} AS raw,${identity} AS identity FROM ${table} WHERE rowid>? AND ${filter} AND ${predicate} ORDER BY rowid LIMIT 1`
    )
    .safeIntegers();
  let after = BigInt(position),
    bytes = 0,
    finished = false;
  const pending = new Map<string, Buffer>();
  const updates: { row: Row; stored: Uint8Array }[] = [];
  for (let count = 0; count < 32 && bytes < 512 * 1024; count++) {
    if (cancelled()) return "defer";
    const row = next.get(after) as Row | undefined;
    if (!row) {
      finished = true;
      break;
    }
    if (count && bytes + row.raw.length > 512 * 1024) break;
    bytes += row.raw.length;
    after = row.pos;
    if (index !== 0 && bytesHash(row.raw) !== row.identity) throw damagedReplicaStorage();
    const stored = document ? storeDocumentState(row.raw) : preparePacket(db, row.raw, pending);
    if (stored !== row.raw) updates.push({ row, stored });
  }
  if (stale()) return "defer";
  return db
    .transaction((): Result => {
      if (stale() || !replicaCompactionSafe(db)) return "defer";
      const insert = db.prepare("INSERT INTO replica_payload_chunks(hash,bytes) VALUES(?,?)");
      for (const [hash, data] of pending) insert.run(Buffer.from(hash, "hex"), data);
      const update = db.prepare(
        `UPDATE ${table} SET ${column}=? WHERE rowid=? AND ${identity}=? AND ${column}=? AND ${filter}`
      );
      for (const { row, stored } of updates) {
        if (update.run(stored, row.pos, row.identity, row.raw).changes !== 1)
          throw damagedReplicaStorage();
      }
      if (cancelled()) throw new Error("REPLICA_COMPACTION_CANCELLED");
      const stage = finished ? index + 1 : index;
      advance.run(key, `${stage}:${finished ? 0 : after}:${watermark}`, Date.now());
      return stage === 3 ? "idle" : "more";
    })
    .immediate();
}
