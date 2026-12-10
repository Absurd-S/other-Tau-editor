import type Database from "better-sqlite3";
import * as encoding from "lib0/encoding";
import {
  canonicalJson,
  type LogicalRow,
  type RowReference,
  type Stamp,
} from "@tau/db-schema/replication";
import { Buffer, decodeUtf8, encodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import { StoredValueReader, damagedReplicaStorage } from "./stored-values";
import type { ReplicaPhysicalRows } from "./physical-rows";
import type { StoredReplicaRow } from "./row-encoding";

export const REPLICA_ROW_WITNESS_PREFIX = Buffer.from([0x54, 0x57, 1, 0]);
export interface ReplicaRowWitness {
  readonly origin: number;
  readonly sha256: string;
  readonly bytes: number;
}
export function readReplicaRowWitness(payload: Uint8Array): ReplicaRowWitness | undefined {
  if (payload[0] !== 0x54 || payload[1] !== 0x57) return;
  if (!REPLICA_ROW_WITNESS_PREFIX.every((value, index) => payload[index] === value))
    throw damagedReplicaStorage();
  const end = payload.subarray(4, 15).indexOf(124);
  if (end < 1) throw damagedReplicaStorage();
  const length = decodeUtf8(payload.subarray(4, 4 + end));
  if (!/^[1-9]\d{0,9}$/.test(length)) throw damagedReplicaStorage();
  const bytes = Number(length),
    reader = new StoredValueReader(payload.subarray(4 + end + 1)),
    origin = reader.uint(),
    hash = reader.data();
  reader.end();
  if (bytes > 0xffffffff || !origin || hash.length !== 32) throw damagedReplicaStorage();
  return { origin, sha256: Buffer.from(hash).toString("hex"), bytes };
}

interface Origin {
  readonly profile_hash: string;
  readonly event_id: string;
  readonly actor: string;
  readonly clock: string;
  readonly sequence: string;
}
type PhysicalProfile = { hash: string; rows: ReplicaPhysicalRows };

/** 共享规则与版本仅保存一次；每行完整摘要仍由实际SQL和共同codec复核。 */
export class ReplicaRowWitnesses {
  private readonly find: Database.Statement;
  private readonly insert: Database.Statement;
  private readonly origin: Database.Statement;
  constructor(
    private readonly db: Database.Database,
    readonly tables: readonly string[],
    private readonly profile: (kind: "baseline" | "current") => PhysicalProfile,
    private readonly physical: (hash: string) => ReplicaPhysicalRows,
    private readonly retain: (ref: RowReference) => void
  ) {
    this.find = db
      .prepare(
        "SELECT id FROM replica_row_origins WHERE profile_hash=? AND event_id=? AND actor=? AND clock=? AND sequence=?"
      )
      .pluck();
    this.insert = db.prepare(
      "INSERT INTO replica_row_origins(profile_hash,event_id,actor,clock,sequence) VALUES(?,?,?,?,?)"
    );
    this.origin = db.prepare(
      "SELECT profile_hash,event_id,actor,clock,sequence FROM replica_row_origins WHERE id=?"
    );
  }
  encode(row: LogicalRow, kind: "baseline" | "current"): Buffer | undefined {
    if (!this.tables.includes(row.ref.table)) return;
    const profile = this.profile(kind);
    if (!profile.rows.proves(row)) return;
    if (!this.db.inTransaction) throw new Error("复制行见证写入需要外层事务");
    const values = [
      profile.hash,
      row.lifecycleEvent,
      row.lifecycle.actor,
      row.lifecycle.clock,
      row.lifecycle.sequence,
    ];
    const known = this.find.get(...values),
      origin = Number(known ?? this.insert.run(...values).lastInsertRowid);
    if (!Number.isSafeInteger(origin) || origin < 1) throw damagedReplicaStorage();
    const canonical = canonicalJson(row),
      length = encodeUtf8(canonical).byteLength,
      hash = createHash("sha256").update(canonical).digest("hex"),
      encoder = encoding.createEncoder();
    if (length < 1 || length > 0xffffffff) throw damagedReplicaStorage();
    encoding.writeUint8Array(encoder, REPLICA_ROW_WITNESS_PREFIX);
    encoding.writeUint8Array(encoder, encodeUtf8(String(length) + "|"));
    encoding.writeVarUint(encoder, origin);
    encoding.writeVarUint8Array(encoder, Buffer.from(hash, "hex"));
    return Buffer.from(encoding.toUint8Array(encoder));
  }
  pageReader(records: readonly StoredReplicaRow[]) {
    const origins = new Map<number, Origin>();
    const groups = new Map<string, RowReference[]>();
    let bytes = 0;
    for (const record of records) {
      const witness = readReplicaRowWitness(record.payload);
      if (!witness) continue;
      bytes += witness.bytes;
      if (records.length > 1000 || bytes > 4 * 1024 * 1024) return this.restore;
      let origin = origins.get(witness.origin);
      if (!origin) {
        origin = this.origin.get(witness.origin) as Origin | undefined;
        if (!origin) throw damagedReplicaStorage();
        origins.set(witness.origin, origin);
      }
      const group = groups.get(origin.profile_hash) ?? [];
      group.push({ table: record.table_name, key: record.global_key, birth: record.birth });
      groups.set(origin.profile_hash, group);
    }
    const budget = { bytes: 4 * 1024 * 1024 };
    const pages = new Map(
      [...groups].map(([hash, refs]) => [hash, this.physical(hash).page(refs, budget)])
    );
    return (ref: RowReference, witness: ReplicaRowWitness): LogicalRow => {
      const origin = origins.get(witness.origin);
      if (!origin) throw damagedReplicaStorage();
      return this.restoreOrigin(ref, witness, origin, pages.get(origin.profile_hash));
    };
  }
  restore = (ref: RowReference, witness: ReplicaRowWitness): LogicalRow =>
    this.restoreOrigin(ref, witness, this.origin.get(witness.origin) as Origin | undefined);
  private restoreOrigin(
    ref: RowReference,
    witness: ReplicaRowWitness,
    origin: Origin | undefined,
    physical?: ReplicaPhysicalRows
  ): LogicalRow {
    if (!origin) throw damagedReplicaStorage();
    const lifecycle: Stamp = {
      actor: origin.actor,
      clock: origin.clock,
      sequence: origin.sequence,
    };
    const row = (physical ?? this.physical(origin.profile_hash)).reconstruct(
      ref,
      lifecycle,
      origin.event_id
    );
    if (!row) throw damagedReplicaStorage();
    const bytes = encodeUtf8(canonicalJson(row));
    if (
      bytes.byteLength !== witness.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== witness.sha256
    )
      throw damagedReplicaStorage();
    return row;
  }
  retainUnknownRows(
    source: "replica_unknown_state" | "temp.replica_upgrade_unknown_refs" = "replica_unknown_state"
  ): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='replica_unknown_state'").get())
      return;
    type Ref = { table_name: string; global_key: string; birth: string };
    const select = `SELECT DISTINCT table_name,global_key,birth FROM ${source}`;
    const first = this.db.prepare(`${select} ORDER BY table_name,global_key,birth LIMIT 64`);
    const next = this.db.prepare(
      `${select} WHERE (table_name,global_key,birth)>(?,?,?) ORDER BY table_name,global_key,birth LIMIT 64`
    );
    let page = first.all() as Ref[];
    while (page.length) {
      for (const row of page)
        this.retain({ table: row.table_name, key: row.global_key, birth: row.birth });
      const last = page.at(-1)!;
      page = next.all(last.table_name, last.global_key, last.birth) as Ref[];
    }
  }
}

const material = new WeakMap<Database.Database, ReplicaRowWitnesses>();
export function bindReplicaRowWitnesses(
  db: Database.Database,
  witnesses: ReplicaRowWitnesses
): void {
  material.set(db, witnesses);
}
export function replicaRowWitnesses(db: Database.Database): ReplicaRowWitnesses | undefined {
  return material.get(db);
}

/** 原生安装验证需要完整逻辑行，包括本次升级中已经销盒的行。 */
export function retainNativeUpgradeUnknownRows(db: Database.Database): () => void {
  if (!db.prepare("SELECT 1 FROM replica_unknown_state LIMIT 1").get()) return () => {};
  db.exec(
    "CREATE TEMP TABLE replica_upgrade_unknown_refs(table_name TEXT,global_key TEXT,birth TEXT,PRIMARY KEY(table_name,global_key,birth)) WITHOUT ROWID"
  );
  db.exec(
    "INSERT INTO temp.replica_upgrade_unknown_refs SELECT DISTINCT table_name,global_key,birth FROM main.replica_unknown_state"
  );
  return () => {
    const witnesses = replicaRowWitnesses(db);
    if (!witnesses) throw new Error("REPLICA_UPGRADE_INVALID: 缺少升级行核验");
    db.transaction(() => {
      witnesses.retainUnknownRows("temp.replica_upgrade_unknown_refs");
      db.exec("DROP TABLE temp.replica_upgrade_unknown_refs");
    }).immediate();
  };
}
