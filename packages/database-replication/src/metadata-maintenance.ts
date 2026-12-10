import type Database from "better-sqlite3";
import metadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { canonicalJson, type LogicalRow } from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8, Buffer } from "./bytes";
import { decodeStoredRow, encodeStoredRow, type StoredReplicaRow } from "./row-encoding";
import { ReplicaRowRecords } from "./row-records";
import { LEGACY_ROW_STORAGE_FORMAT, PACKED_ROW_STORAGE_FORMAT, ROW_STORAGE_FORMAT } from "./rows";
import {
  readReplicaRowWitness,
  replicaRowWitnesses,
  REPLICA_ROW_WITNESS_PREFIX,
} from "./row-witness";
import { upgradeReplicaReferenceStorage } from "./reference-migration";
import {
  completeReplicaReferenceStorage,
  replicaReferenceStorageCompleted,
} from "./reference-storage";

export function replicaMetadataStorageReady(db: Database.Database): boolean {
  return replicaRowStorageReady(db) && replicaReferenceStorageCompleted(db);
}

/** 原JSON表示须先接管，二进制旧行可以等profile转换后再一次性瘦身。 */
export function canDeferReplicaMetadataCompaction(db: Database.Database): boolean {
  const format = db.prepare("SELECT materialized FROM replica_state WHERE id='main'").pluck().get();
  return (
    format instanceof Uint8Array &&
    (Buffer.from(format).equals(PACKED_ROW_STORAGE_FORMAT) ||
      Buffer.from(format).equals(ROW_STORAGE_FORMAT))
  );
}

export function replicaMetadataPayloadCounts(db: Database.Database): {
  payloads: number;
  witnesses: number;
} {
  const prefix = REPLICA_ROW_WITNESS_PREFIX;
  const row = db
    .prepare(`SELECT count(baseline)+count(materialized) AS payloads,
    COALESCE(SUM(substr(baseline,1,?)=?),0)+COALESCE(SUM(substr(materialized,1,?)=?),0) AS witnesses FROM replica_rows`)
    .get(prefix.length, prefix, prefix.length, prefix) as {
    payloads: number | bigint;
    witnesses: number | bigint;
  };
  return { payloads: Number(row.payloads), witnesses: Number(row.witnesses) };
}

/** 旧源的隔离观察只补齐引擎本机表，原业务结构和捕获材料继续按旧规则读取。 */
export function initializeReplicaMetadata(db: Database.Database): void {
  db.transaction(() => {
    const cookie = db.pragma("schema_version", { simple: true });
    db.exec(metadataSql);
    const next = db.pragma("schema_version", { simple: true });
    if (next !== cookie)
      db.prepare(
        "UPDATE replica_capture_state SET schema_cookie=? WHERE id='main' AND schema_cookie=?"
      ).run(next, cookie);
  })();
}

/** 调用方冻结开库并在成功后关闭旧规划会话，后继会话按新布局重新装配。 */
export function completeReplicaMetadataStorage(db: Database.Database): void {
  if (!db.inTransaction) throw new Error("复制存储升级需要外层事务");
  const ready = replicaRowStorageReady(db);
  compactReplicaMetadataPayloads(db);
  if (!replicaRowStorageReady(db)) throw new Error("复制旧行格式尚未接续，原材料保留");
  if (ready) compactReplicaImmutableRows(db);
  upgradeReplicaReferenceStorage(db);
  completeReplicaReferenceStorage(db);
}

export function finalizeReplicaBootstrapStorage(db: Database.Database): void {
  if (!db.inTransaction || !replicaRowStorageReady(db))
    throw new Error("复制首次存储接纳需要已核验基线及外层事务");
  upgradeReplicaReferenceStorage(db);
  completeReplicaReferenceStorage(db);
  db.prepare(
    "UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)WHERE id='main'"
  ).run();
}

/** 旧私有表示原位升级；事件、检查点和未确认队列均不改写。 */
export function compactReplicaMetadataPayloads(db: Database.Database): void {
  if (!db.inTransaction) throw new Error("复制元数据转换需要外层事务");
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='replica_state'").get()) return;
  const format = db.prepare("SELECT materialized FROM replica_state WHERE id='main'").pluck().get();
  const witnesses = replicaRowWitnesses(db);
  if (format instanceof Uint8Array && Buffer.from(format).equals(PACKED_ROW_STORAGE_FORMAT)) {
    if (witnesses) {
      compactReplicaImmutableRows(db);
      db.prepare("UPDATE replica_state SET materialized=? WHERE id='main'").run(ROW_STORAGE_FORMAT);
    }
    return;
  }
  if (
    !(format instanceof Uint8Array || Buffer.isBuffer(format)) ||
    !Buffer.from(format).equals(LEGACY_ROW_STORAGE_FORMAT)
  )
    return;
  const checkpoint = db
    .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
    .pluck()
    .get();
  if (checkpoint === undefined) return;
  let shared: Buffer | undefined;
  const dictionary = () => {
    if (shared) return shared;
    if (!(checkpoint instanceof Uint8Array || Buffer.isBuffer(checkpoint)))
      throw new Error("复制检查点头部损坏");
    const header: unknown = JSON.parse(decodeUtf8(checkpoint));
    const id = header && typeof header === "object" ? Reflect.get(header, "id") : undefined;
    if (typeof id !== "string" || !id) throw new Error("复制检查点身份缺失");
    return (shared = encodeUtf8(id));
  };
  const records = new ReplicaRowRecords(db);
  type Record = StoredReplicaRow & { baseline: Uint8Array | null; materialized: Uint8Array | null };
  for (const page of records.pages(
    "COALESCE(materialized,baseline)",
    64,
    undefined,
    undefined,
    true
  ))
    for (const selected of page as Record[]) {
      const convert = (payload: Uint8Array | null) => {
        if (
          payload === null ||
          readReplicaRowWitness(payload) ||
          (payload[0] === 0x54 && payload[1] === 0x52)
        )
          return payload;
        const original = decodeStoredRow({ ...selected, payload }, dictionary);
        const bytes = encodeStoredRow(original as LogicalRow, dictionary());
        if (
          canonicalJson(decodeStoredRow({ ...selected, payload: bytes }, dictionary)) !==
          canonicalJson(original)
        )
          throw new Error("复制元数据不能无损转换，原材料保留");
        return bytes;
      };
      const baseline = convert(selected.baseline),
        materialized = convert(selected.materialized);
      if (baseline !== selected.baseline || materialized !== selected.materialized)
        records.update(
          { table: selected.table_name, key: selected.global_key, birth: selected.birth },
          baseline as Buffer | null,
          materialized as Buffer | null
        );
    }
  records.identities.compactKeys();
  if (witnesses) compactReplicaImmutableRows(db);
  db.prepare("UPDATE replica_state SET materialized=? WHERE id='main'").run(
    witnesses ? ROW_STORAGE_FORMAT : PACKED_ROW_STORAGE_FORMAT
  );
}

export function replicaRowStorageReady(db: Database.Database): boolean {
  const marker = db.prepare("SELECT materialized FROM replica_state WHERE id='main'").pluck().get();
  return marker instanceof Uint8Array && Buffer.from(marker).equals(ROW_STORAGE_FORMAT);
}

/** 保留原包与队列，只有完整原逻辑行和实际SQL逐类型相等才转换。 */
export function compactReplicaImmutableRows(db: Database.Database): {
  rows: number;
  payloads: number;
} {
  if (!db.inTransaction) throw new Error("复制行见证转换需要外层事务");
  const witnesses = replicaRowWitnesses(db);
  if (!witnesses) throw new Error("复制行见证未装配");
  witnesses.retainUnknownRows();
  const checkpoint = db
    .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
    .pluck()
    .get();
  if (checkpoint === undefined) return { rows: 0, payloads: 0 };
  if (!(checkpoint instanceof Uint8Array)) throw new Error("复制检查点头部损坏");
  const value: unknown = JSON.parse(decodeUtf8(checkpoint));
  const id = value && typeof value === "object" && Reflect.get(value, "id");
  if (typeof id !== "string") throw new Error("复制检查点身份缺失");
  const dictionary = encodeUtf8(id);
  type Record = StoredReplicaRow & {
    baseline: Uint8Array | null;
    materialized: Uint8Array | null;
  };
  const records = new ReplicaRowRecords(db);
  let rows = 0,
    payloads = 0;
  for (const table of witnesses.tables)
    for (const page of records.pages("COALESCE(materialized,baseline)", 64, table, undefined, true))
      for (const record of page as Record[]) {
        let changed = false;
        const convert = (payload: Uint8Array | null, kind: "baseline" | "current") => {
          if (payload === null || readReplicaRowWitness(payload)) return payload;
          const original = decodeStoredRow(
            { ...record, payload },
            () => dictionary,
            0xffffffff,
            witnesses.restore
          ) as LogicalRow;
          const packed = witnesses.encode(original, kind);
          if (!packed) return payload;
          if (
            canonicalJson(
              decodeStoredRow(
                { ...record, payload: packed },
                () => dictionary,
                0xffffffff,
                witnesses.restore
              )
            ) !== canonicalJson(original)
          )
            throw new Error("复制行见证不能无损转换，原材料保留");
          changed = true;
          payloads++;
          return packed;
        };
        const baseline = convert(record.baseline, "baseline"),
          materialized = convert(record.materialized, "current");
        if (changed) {
          records.update(
            { table: record.table_name, key: record.global_key, birth: record.birth },
            baseline as Buffer | null,
            materialized as Buffer | null
          );
          rows++;
        }
      }
  return { rows, payloads };
}

const intentKey = "replica:metadata-pack";
const packedCookies = new WeakMap<Database.Database, { before: number; after: number }>();
export function replicaSchemaCookieMatches(db: Database.Database, expected: string): boolean {
  const actual = String(db.pragma("schema_version", { simple: true }));
  const packed = packedCookies.get(db);
  return (
    actual === expected ||
    Boolean(packed && String(packed.before) === expected && String(packed.after) === actual)
  );
}
const catalog = (db: Database.Database) =>
  canonicalJson(
    db.prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name").all()
  );
type PackIntent = { catalog: string; cookie: number; configuration: string | null };
const capture = (db: Database.Database) =>
  db
    .prepare("SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'")
    .get() as { configuration: string; schema_cookie: number | bigint } | undefined;

/** VACUUM后只在完整结构见证不变时重接捕获cookie；中断留下的意图在冷开库恢复。 */
export function packReplicaMetadata(db: Database.Database, start = false): boolean {
  if (db.inTransaction) throw new Error("复制元数据整理需要事务外边界");
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schema_meta'").get()) return false;
  const pendingIntent = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck();
  if (!start && pendingIntent.get(intentKey) === undefined) return false;
  // OPFS 规划文件已由独占 VFS 句柄持有；主库在独立 SQLite 连接上跨 VACUUM 保持写租约。
  if (db.memory || Reflect.get(db, "betterSqlite3") === false) return packUnderLease(db, start);
  const filename = db
    .prepare("SELECT file FROM pragma_database_list WHERE name='main'")
    .pluck()
    .get();
  if (typeof filename !== "string" || !filename) throw new Error("复制压页租约缺少文件身份");
  const NativeDatabase = db.constructor as typeof Database;
  const separator = filename.startsWith("/")
    ? filename.lastIndexOf("/")
    : Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\"));
  const lease = new NativeDatabase(filename.slice(0, separator + 1) + ".tau-replica-pack.lock", {
    timeout: 0,
  });
  try {
    try {
      lease.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        ["SQLITE_BUSY", "SQLITE_LOCKED"].includes(String(error.code))
      )
        throw new Error("REPLICA_UPGRADE_STALE: 另一连接正在整理原库");
      throw error;
    }
    return packUnderLease(db, start);
  } finally {
    lease.close();
  }
}

function packUnderLease(db: Database.Database, start: boolean): boolean {
  const pending = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(intentKey);
  let intent: PackIntent;
  if (pending === undefined) {
    if (!start || db.memory) return false;
    // SQLite会保留有索引或INTEGER主键表的隐藏rowid；未知无索引表留待宿主处理。
    for (const table of db.pragma("main.table_list") as {
      schema: string;
      name: string;
      type: string;
      wr: number | bigint;
    }[]) {
      if (
        table.schema !== "main" ||
        table.type !== "table" ||
        table.name.startsWith("sqlite_") ||
        Number(table.wr)
      )
        continue;
      const quoted = `"${table.name.replaceAll('"', '""')}"`;
      if ((db.pragma(`main.index_list(${quoted})`) as unknown[]).length) continue;
      const columns = db.pragma(`main.table_xinfo(${quoted})`) as {
        type: string;
        pk: number | bigint;
      }[];
      if (!columns.some(column => Number(column.pk) > 0 && column.type.toUpperCase() === "INTEGER"))
        return false;
    }
    const current = capture(db),
      cookie = Number(db.pragma("schema_version", { simple: true }));
    if (current && Number(current.schema_cookie) !== cookie)
      throw new Error("复制捕获结构已变化，未整理原库");
    intent = { catalog: catalog(db), cookie, configuration: current?.configuration ?? null };
    db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?)").run(
      intentKey,
      canonicalJson(intent),
      Date.now()
    );
  } else {
    if (typeof pending !== "string") throw new Error("复制元数据整理意图损坏");
    intent = JSON.parse(pending) as PackIntent;
    if (
      typeof intent.catalog !== "string" ||
      !Number.isSafeInteger(intent.cookie) ||
      !(intent.configuration === null || typeof intent.configuration === "string")
    )
      throw new Error("复制元数据整理意图损坏");
  }
  const check = () => {
    if (
      catalog(db) !== intent.catalog ||
      (capture(db)?.configuration ?? null) !== intent.configuration
    )
      throw new Error("复制元数据整理期间结构或捕获登记变化，原材料保留");
    const cookie = Number(db.pragma("schema_version", { simple: true }));
    if (cookie !== intent.cookie && cookie !== intent.cookie + 1)
      throw new Error("复制元数据整理结构见证不符");
    return cookie;
  };
  const before = check();
  if (before === intent.cookie) db.exec("VACUUM main");
  if (db.pragma("journal_mode", { simple: true }) === "wal") {
    const checkpoint = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number | bigint }[];
    if (!checkpoint.length || Number(checkpoint[0]?.busy) !== 0)
      throw new Error("REPLICA_UPGRADE_STALE: 旧读取事务结束后可继续压页，原材料保留");
  }
  db.transaction(() => {
    const cookie = check();
    if (intent.configuration !== null) {
      const result = db
        .prepare(
          "UPDATE replica_capture_state SET schema_cookie=? WHERE id='main' AND configuration=? AND schema_cookie=?"
        )
        .run(cookie, intent.configuration, intent.cookie);
      if (result.changes !== 1) throw new Error("复制元数据整理捕获见证已变化");
    }
    db.prepare("DELETE FROM schema_meta WHERE key=?").run(intentKey);
  }).immediate();
  packedCookies.set(db, {
    before: intent.cookie,
    after: Number(db.pragma("schema_version", { simple: true })),
  });
  return true;
}

export { upgradeReplicaReferenceStorage } from "./reference-migration";
