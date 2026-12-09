import type Database from "better-sqlite3";
import { canonicalJson, type LogicalRow } from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8, Buffer } from "./bytes";
import { decodeStoredRow, encodeStoredRow, type StoredReplicaRow } from "./row-encoding";
import { decodeStoredKey, encodeStoredKey } from "./stored-values";
import {
  LEGACY_ROW_STORAGE_FORMAT,
  PACKED_ROW_STORAGE_FORMAT,
  ROW_STORAGE_FORMAT,
  replicaRowsRange,
} from "./rows";
import { readReplicaRowWitness, replicaRowWitnesses } from "./row-witness";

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
  const updateRow = db.prepare("UPDATE replica_rows SET baseline=?,materialized=? WHERE row_key=?");
  type Record = Omit<StoredReplicaRow, "payload"> & {
    baseline: Uint8Array | null;
    materialized: Uint8Array | null;
  };
  const select =
    "SELECT row_key,table_name,global_key,birth,baseline,materialized FROM replica_rows";
  const nextRow = db.prepare(`${select} WHERE row_key>? ORDER BY row_key LIMIT 1`);
  let record = db.prepare(`${select} ORDER BY row_key LIMIT 1`).get() as Record | undefined;
  while (record) {
    const selected = record;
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
    const baseline = convert(record.baseline),
      materialized = convert(record.materialized);
    if (baseline !== record.baseline || materialized !== record.materialized)
      updateRow.run(baseline, materialized, record.row_key);
    record = nextRow.get(record.row_key) as Record | undefined;
  }
  const updateKey = db.prepare(
    "UPDATE replica_identity SET local_key=? WHERE table_name=? AND global_key=? AND birth=?"
  );
  type Identity = {
    table_name: string;
    global_key: string;
    birth: string;
    local_key: string | Uint8Array;
  };
  const keys = "SELECT table_name,global_key,birth,local_key FROM replica_identity";
  const nextKey = db.prepare(
    `${keys} WHERE (table_name,global_key,birth)>(?,?,?) ORDER BY table_name,global_key,birth LIMIT 1`
  );
  let identity = db.prepare(`${keys} ORDER BY table_name,global_key,birth LIMIT 1`).get() as
    | Identity
    | undefined;
  while (identity) {
    const compact = encodeStoredKey(decodeStoredKey(identity.local_key));
    if (typeof identity.local_key === "string" || !Buffer.from(identity.local_key).equals(compact))
      updateKey.run(compact, identity.table_name, identity.global_key, identity.birth);
    identity = nextKey.get(identity.table_name, identity.global_key, identity.birth) as
      | Identity
      | undefined;
  }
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
  type Record = Omit<StoredReplicaRow, "payload"> & {
    baseline: Uint8Array | null;
    materialized: Uint8Array | null;
  };
  const first = db.prepare(
    "SELECT * FROM replica_rows WHERE row_key>=? AND row_key<? ORDER BY row_key LIMIT 64"
  );
  const next = db.prepare(
    "SELECT * FROM replica_rows WHERE row_key>=? AND row_key<? AND row_key>? ORDER BY row_key LIMIT 64"
  );
  const update = db.prepare("UPDATE replica_rows SET baseline=?,materialized=? WHERE row_key=?");
  let rows = 0,
    payloads = 0;
  for (const table of witnesses.tables) {
    const range = replicaRowsRange(table);
    let page = first.all(...range) as Record[];
    while (page.length) {
      for (const record of page) {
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
          update.run(baseline, materialized, record.row_key);
          rows++;
        }
      }
      page = next.all(...range, page.at(-1)!.row_key) as Record[];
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
