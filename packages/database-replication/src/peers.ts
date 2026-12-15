import type Database from "better-sqlite3";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  MAX_COUNTER,
  type ReplicaPeerRecord,
  type ReplicaPeerWatermark,
} from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import type { ReplicaConfiguration } from "./store";

export interface ReplicaPeerDevice {
  readonly actor: string;
  readonly name: string;
  readonly current: boolean;
  readonly state: "active" | "retired" | "unconfirmed";
  readonly watermark?: ReplicaPeerWatermark;
}
export interface ReplicaPeerView {
  readonly devices: readonly ReplicaPeerDevice[];
  readonly verified: boolean;
}
export interface ReplicaPeerPosition {
  readonly localSequence: string;
  readonly applied: Readonly<Record<string, string>>;
  readonly settled: boolean;
}
export interface ReplicaPeerReceipt {
  readonly published: bigint;
  readonly digest: string;
  readonly status: "known" | "invalid";
  readonly actor: string | null;
}
export interface ReplicaPeerEndpoint {
  peerPosition(): ReplicaPeerPosition | Promise<ReplicaPeerPosition>;
  preparePeerWatermark(input: {
    deviceName?: string;
    schemaRevision: number;
    publishedSequence?: string;
    now: number;
  }): Uint8Array | Promise<Uint8Array>;
  peerView(): ReplicaPeerView | Promise<ReplicaPeerView>;
  peerRecords(): readonly Uint8Array[] | Promise<readonly Uint8Array[]>;
  knownPeerRecords(
    hashes: readonly string[]
  ): readonly ReplicaPeerReceipt[] | Promise<readonly ReplicaPeerReceipt[]>;
  receivePeer(bytes: Uint8Array): "known" | "invalid" | Promise<"known" | "invalid">;
  confirmPeer(digest: string): void | Promise<void>;
  retirePeer(actor: string): Uint8Array | Promise<Uint8Array>;
}
const position = (record: ReplicaPeerWatermark) =>
  canonicalJson(
    Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== "sequence" && key !== "updatedAt")
    )
  );

type PeerRow = {
  digest: string;
  payload: Uint8Array;
  actor_id: string;
  issuer_id: string;
  sequence: bigint;
  kind: string;
  published: bigint;
};
const peerRecordsSql =
  "WITH latest AS (SELECT issuer_id,MAX(sequence) AS watermark FROM replica_peer_records WHERE status='known' AND kind='watermark' GROUP BY issuer_id) SELECT digest,payload,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records LEFT JOIN latest USING(issuer_id) WHERE status='known' AND (kind='retirement' OR sequence=watermark) ORDER BY issuer_id,sequence,digest";
const invalidPeerSql = "SELECT 1 FROM replica_peer_records WHERE status='invalid' LIMIT 1";

/** 设备声明是本机耐久元数据；退役不可被后继active声明撤销。 */
export class ReplicaPeers {
  constructor(
    private readonly db: Database.Database,
    private readonly configuration: ReplicaConfiguration
  ) {}

  #page?: { current: () => boolean; rows: PeerRow[]; invalid: boolean };

  private pageRecords() {
    return this.#page?.current() ? this.#page : undefined;
  }

  // 设备水位原包分散在历史页中，按同一原生快照筛选，仍逐份核对摘要、身份和投影。
  async preparePageRecords(
    read: (sql: string) => Promise<readonly Record<string, unknown>[] | undefined>,
    stamp: () => string
  ) {
    if (this.pageRecords()) return;
    const before = stamp();
    const result = await read(`WITH selected AS (${peerRecordsSql} LIMIT 513)
      SELECT 0 AS summary,digest,payload,actor_id,issuer_id,sequence,kind,published FROM selected
      UNION ALL SELECT 1,NULL,NULL,NULL,NULL,count(*),NULL,EXISTS(${invalidPeerSql}) FROM selected
      ORDER BY summary,issuer_id,sequence,digest`);
    const summary = result?.at(-1);
    if (
      !result ||
      !summary ||
      summary.summary !== 1n ||
      summary.sequence !== BigInt(result.length - 1) ||
      result.length > 513 ||
      (summary.published !== 0n && summary.published !== 1n) ||
      stamp() !== before
    )
      return;
    const rows = result.slice(0, -1);
    if (rows.some(row => row.summary !== 0n)) return;
    this.#page = {
      current: () => stamp() === before,
      rows: rows as PeerRow[],
      invalid: summary.published === 1n,
    };
  }

  private record(bytes: Uint8Array, value?: ReplicaPeerRecord, published = false): void {
    this.db
      .prepare(
        "INSERT INTO replica_peer_records(digest,payload,status,actor_id,issuer_id,sequence,kind,published) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO UPDATE SET published=max(published,excluded.published)"
      )
      .run(
        bytesHash(bytes),
        Buffer.from(bytes),
        value ? "known" : "invalid",
        value?.actor ?? null,
        value?.issuer ?? null,
        value ? BigInt(value.sequence) : null,
        value?.kind ?? null,
        Number(published)
      );
    if (value?.issuer === this.configuration.actor)
      this.db
        .prepare(
          "INSERT INTO replica_peer_counter VALUES('main',?) ON CONFLICT(id) DO UPDATE SET sequence=max(sequence,excluded.sequence)"
        )
        .run(BigInt(value.sequence));
  }

  receive(bytes: Uint8Array): "known" | "invalid" {
    if (bytes.byteLength > 1024 * 1024) throw new Error("REPLICA_PEER_CAPACITY");
    let value: ReplicaPeerRecord | undefined;
    try {
      value = decodeReplicaPeerRecord(bytes);
      if (value.source !== this.configuration.source || value.epoch !== this.configuration.epoch)
        value = undefined;
    } catch {
      value = undefined;
    }
    this.db.transaction(() => this.record(bytes, value, true)).immediate();
    return value ? "known" : "invalid";
  }

  private records(): { record: ReplicaPeerRecord; confirmed: boolean }[] {
    const rows = this.pageRecords()?.rows ?? (this.db.prepare(peerRecordsSql).all() as PeerRow[]);
    return rows.map(row => {
      if (bytesHash(row.payload) !== row.digest)
        throw new Error("REPLICA_PEER_INVALID: 本机设备记录损坏，原材料保留");
      const record = decodeReplicaPeerRecord(row.payload);
      if (record.source !== this.configuration.source || record.epoch !== this.configuration.epoch)
        throw new Error("REPLICA_PEER_INVALID");
      if (
        record.actor !== row.actor_id ||
        record.issuer !== row.issuer_id ||
        BigInt(record.sequence) !== row.sequence ||
        record.kind !== row.kind
      )
        throw new Error("REPLICA_PEER_INVALID: 设备投影与原包不符");
      return { record, confirmed: row.published === 1n };
    });
  }

  view(): ReplicaPeerView {
    const envelopes = this.records();
    const records = envelopes.map(item => item.record);
    const confirmed = new Set(envelopes.filter(item => item.confirmed).map(item => item.record));
    const forks = new Set<string>();
    const identities = new Set<string>();
    for (const record of records) {
      const identity = canonicalJson([record.issuer, record.sequence]);
      if (identities.has(identity)) forks.add(record.issuer);
      identities.add(identity);
    }
    for (const row of this.db
      .prepare(
        "SELECT issuer_id FROM replica_peer_records WHERE status='known' GROUP BY issuer_id,sequence HAVING count(*)>1"
      )
      .all() as { issuer_id: string }[])
      forks.add(row.issuer_id);
    const actors = new Set<string>([this.configuration.actor]);
    for (const row of this.db.prepare("SELECT DISTINCT actor FROM replica_events").all() as {
      actor: string;
    }[])
      actors.add(row.actor);
    for (const record of records) {
      actors.add(record.actor);
      actors.add(record.issuer);
    }
    const devices = [...actors].sort().map(actor => {
      const own = records.filter(record => record.actor === actor && record.kind === "watermark");
      const watermark = own.at(-1) as ReplicaPeerWatermark | undefined;
      const retirements = records.filter(
        record => record.actor === actor && record.kind === "retirement"
      );
      const uncertain =
        forks.has(actor) ||
        retirements.some(record => forks.has(record.issuer) || !confirmed.has(record)) ||
        Boolean(watermark && !confirmed.has(watermark));
      const state = uncertain
        ? ("unconfirmed" as const)
        : retirements.length
          ? ("retired" as const)
          : watermark
            ? ("active" as const)
            : ("unconfirmed" as const);
      return {
        actor,
        name: watermark?.name ?? "Tau",
        current: actor === this.configuration.actor,
        state,
        ...(watermark ? { watermark } : {}),
      };
    });
    return {
      devices,
      verified:
        !forks.size &&
        !(this.pageRecords()?.invalid ?? this.db.prepare(invalidPeerSql).get()) &&
        devices.every(device => device.state !== "unconfirmed"),
    };
  }

  confirm(digest: string): void {
    this.db
      .prepare("UPDATE replica_peer_records SET published=1 WHERE digest=? AND published=0")
      .run(digest);
  }

  known(digests: readonly string[]): readonly ReplicaPeerReceipt[] {
    return this.db
      .prepare(
        "SELECT digest,status,actor_id AS actor,published FROM replica_peer_records WHERE digest IN(SELECT value FROM json_each(?))"
      )
      .all(JSON.stringify(digests)) as ReplicaPeerReceipt[];
  }

  outgoing(): readonly Uint8Array[] {
    return this.records().map(item => encodeReplicaPeerRecord(item.record));
  }

  private allocate(make: (sequence: string) => ReplicaPeerRecord): Uint8Array {
    return this.db
      .transaction(() => {
        const local =
          (this.db
            .prepare("SELECT sequence FROM replica_peer_counter WHERE id='main'")
            .pluck()
            .get() as bigint | undefined) ?? 0n;
        const received = this.db
          .prepare(
            "SELECT COALESCE(MAX(sequence),0) FROM replica_peer_records WHERE status='known' AND issuer_id=?"
          )
          .pluck()
          .get(this.configuration.actor) as bigint;
        const current = local > received ? local : received;
        if (current >= MAX_COUNTER) throw new Error("REPLICA_PEER_CAPACITY");
        const record = make((current + 1n).toString());
        const bytes = encodeReplicaPeerRecord(record);
        this.record(bytes, record);
        return bytes;
      })
      .immediate();
  }

  watermark(
    input: Omit<
      ReplicaPeerWatermark,
      | "format"
      | "version"
      | "kind"
      | "source"
      | "epoch"
      | "actor"
      | "issuer"
      | "sequence"
      | "updatedAt"
    >,
    now: number
  ): Uint8Array {
    const records = this.records();
    if (
      records.some(
        item => item.record.kind === "retirement" && item.record.actor === this.configuration.actor
      )
    )
      throw new Error("REPLICA_DEVICE_RETIRED: 本机离线修改已保留，须重新加入");
    const base = {
      ...input,
      format: "tau-replica-peer" as const,
      version: 1 as const,
      kind: "watermark" as const,
      source: this.configuration.source,
      epoch: this.configuration.epoch,
      actor: this.configuration.actor,
      issuer: this.configuration.actor,
    };
    const latest = records
      .map(item => item.record)
      .filter(record => record.kind === "watermark" && record.actor === this.configuration.actor)
      .at(-1) as ReplicaPeerWatermark | undefined;
    if (
      latest &&
      position(latest) ===
        position({ ...base, sequence: latest.sequence, updatedAt: latest.updatedAt })
    )
      return encodeReplicaPeerRecord(latest);
    return this.allocate(sequence => ({ ...base, sequence, updatedAt: now }));
  }

  retire(actor: string, now: number): Uint8Array {
    const view = this.view();
    if (!view.devices.some(device => device.actor === actor))
      throw new Error("REPLICA_PEER_UNKNOWN");
    const previous = this.records()
      .map(item => item.record)
      .find(record => record.kind === "retirement" && record.actor === actor);
    if (previous) return encodeReplicaPeerRecord(previous);
    return this.allocate(sequence => ({
      format: "tau-replica-peer",
      version: 1,
      kind: "retirement",
      source: this.configuration.source,
      epoch: this.configuration.epoch,
      actor,
      issuer: this.configuration.actor,
      sequence,
      updatedAt: now,
    }));
  }
}
