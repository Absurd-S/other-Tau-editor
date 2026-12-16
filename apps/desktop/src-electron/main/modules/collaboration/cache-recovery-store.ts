import type Database from "better-sqlite3";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { RECOVERY_PART_BYTES } from "@tau/db-schema/recovery";
import {
  cacheRecoverySourceKey,
  CacheRecoveryMaterialError,
  readCacheRecoveryMaterial,
  readDocumentIdentity,
  type CacheRecoveryPort,
  type CacheRecoveryBatch,
  type CacheRecoveryMaterial,
  type CacheRecoveryAdoption,
  type CacheRecoveryAdoptionWrite,
  type CollaborationSession,
  type CacheRecoverySource,
  type CacheRecoveryDiscoveryPort,
} from "@tau/collaboration";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const columns = `r.id,r.component_id AS batchId,r.table_name AS "table",r.source_id AS source,
  r.reason_code AS reason,r.byte_length AS bytes,r.part_count AS parts`;
// 新归档可能尚未建索引，仍须从原件核验归属。
const witnesses = `FROM cache_recovery_members m
  JOIN recovery_records r ON r.id=m.record_id JOIN cache_recovery_batches b ON b.id=m.batch_id
  LEFT JOIN cache_recovery_sources s ON s.record_id=r.id
  WHERE b.status='pending' AND r.table_name='sessions' AND r.component_id=m.batch_id
    AND (s.record_id IS NULL OR s.source_key=?)`;

/** 只提供保全原件和原子接纳回执，不能释放恢复持有。 */
export class SqliteCacheRecovery implements CacheRecoveryPort, CacheRecoveryDiscoveryPort {
  constructor(private readonly db: Database.Database) {}

  // 首次保全缓存时才建 recovery_records，空缓存不能直接联查。
  private hasPendingBatches() {
    return this.db
      .prepare("SELECT 1 FROM cache_recovery_batches WHERE status='pending' LIMIT 1")
      .get();
  }

  hasMaterials(info: CollaborationSession, doc: Y.Doc): boolean {
    const sourceKey = cacheRecoverySourceKey(info);
    if (this.hasPendingBatches() && this.db.prepare(`SELECT 1 ${witnesses} LIMIT 1`).get(sourceKey))
      return true;
    const identity = readDocumentIdentity(doc);
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM cache_recovery_adoptions WHERE source_key=? AND baseline_id=? AND epoch=? LIMIT 1"
        )
        .get(sourceKey, identity.baselineId, identity.epoch)
    );
  }

  async unindexed(after: string, limit: number) {
    if (!this.hasPendingBatches()) return { entries: [], after, hasMore: false };
    const entries = this.db
      .prepare(`SELECT ${columns} FROM cache_recovery_members m
      JOIN recovery_records r ON r.id=m.record_id JOIN cache_recovery_batches b ON b.id=m.batch_id
      LEFT JOIN cache_recovery_sources s ON s.record_id=r.id
      WHERE b.status='pending' AND r.table_name='sessions'
      AND r.component_id=m.batch_id AND s.record_id IS NULL AND r.id>? ORDER BY r.id LIMIT ?`)
      .all(after, limit + 1) as CacheRecoveryMaterial[];
    const hasMore = entries.length > limit;
    entries.length = Math.min(entries.length, limit);
    return { entries, after: entries.at(-1)?.id ?? after, hasMore };
  }
  async index(material: CacheRecoveryMaterial, source: CacheRecoverySource) {
    this.db
      .transaction(() => {
        const member = this.db
          .prepare(`SELECT 1 FROM cache_recovery_members m
        JOIN recovery_records r ON r.id=m.record_id JOIN cache_recovery_batches b ON b.id=m.batch_id
        WHERE m.batch_id=? AND m.record_id=? AND r.table_name='sessions' AND r.component_id=m.batch_id
        AND b.status='pending'`)
          .get(material.batchId, material.id);
        if (!member) throw new Error("缓存来源索引的原件已变化");
        this.db
          .prepare(`INSERT INTO cache_recovery_sources(record_id,batch_id,source_key,library_source_id,document_id,created_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(record_id) DO NOTHING`)
          .run(
            material.id,
            material.batchId,
            source.sourceKey,
            source.librarySourceId,
            source.documentId,
            source.createdAt
          );
        const stored = this.db
          .prepare(`SELECT source_key AS sourceKey,library_source_id AS librarySourceId,
        document_id AS documentId,created_at AS createdAt FROM cache_recovery_sources WHERE record_id=?`)
          .get(material.id) as CacheRecoverySource | undefined;
        if (
          !stored ||
          stored.sourceKey !== source.sourceKey ||
          stored.librarySourceId !== source.librarySourceId ||
          stored.documentId !== source.documentId ||
          stored.createdAt !== source.createdAt
        )
          throw new Error("缓存来源索引与原件冲突");
      })
      .immediate();
  }

  async batches(_cacheId: string, sourceKey: string, after: string) {
    if (!this.hasPendingBatches()) return { entries: [], after, hasMore: false };
    const rows = this.db
      .prepare(`SELECT ${columns},b.scope_kind AS scope,b.document_id AS scopeId ${witnesses}
      AND r.id>? ORDER BY r.id LIMIT 17`)
      .all(sourceKey, after) as (CacheRecoveryMaterial & {
      scope: "document" | "workspace";
      scopeId: string;
    })[];
    const hasMore = rows.length > 16;
    if (hasMore) rows.pop();
    const entries: CacheRecoveryBatch[] = rows.map(({ scope, scopeId, ...witness }) => ({
      id: witness.batchId,
      scope,
      scopeId,
      witness,
    }));
    return { entries, after: rows.at(-1)?.id ?? after, hasMore };
  }

  async materials(batchId: string, after: string, table: string) {
    const rows = this.db
      .prepare(`SELECT ${columns},m.position FROM cache_recovery_members m
      JOIN recovery_records r ON r.id=m.record_id WHERE m.batch_id=? AND m.position>?
      AND r.table_name=? ORDER BY m.position LIMIT 17`)
      .safeIntegers()
      .all(batchId, after ? BigInt(after) : -1n, table) as (Omit<
      CacheRecoveryMaterial,
      "bytes" | "parts"
    > & { bytes: bigint; parts: bigint; position: bigint })[];
    const hasMore = rows.length > 16;
    if (hasMore) rows.pop();
    return {
      entries: rows.map(row => ({ ...row, bytes: Number(row.bytes), parts: Number(row.parts) })),
      after: rows.at(-1)?.position.toString() ?? after,
      hasMore,
    };
  }

  async parts(material: CacheRecoveryMaterial, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("缓存材料分片游标无效");
    if (after > 0) await setImmediate();
    const rows = this.db
      .prepare(`SELECT p.part_index,CASE WHEN typeof(p.data)='blob' AND length(p.data)<=? THEN p.data END AS data FROM recovery_record_parts p
      JOIN cache_recovery_members m ON m.record_id=p.record_id
      WHERE m.batch_id=? AND m.record_id=? AND p.part_index>=? ORDER BY p.part_index LIMIT 16`)
      .all(RECOVERY_PART_BYTES, material.batchId, material.id, after) as {
      part_index: number;
      data: Buffer | null;
    }[];
    return rows.map((row, index) => {
      if (row.part_index !== after + index || !Buffer.isBuffer(row.data))
        throw new CacheRecoveryMaterialError("缓存材料分片有缺口");
      return row.data;
    });
  }

  async setting(batchId: string, key: string) {
    if (!key.startsWith("input-base:")) throw new Error("缓存恢复禁止读取执行权或凭据设置");
    let after = "";
    do {
      const page = await this.materials(batchId, after, "settings");
      for (const material of page.entries) {
        try {
          const row = await readCacheRecoveryMaterial(this, material, () => undefined);
          if (row.key === key) return material;
        } catch (error) {
          if (!(error instanceof CacheRecoveryMaterialError)) throw error;
        }
      }
      after = page.after;
      if (!page.hasMore) return;
    } while (true);
  }
  async inputSequence(
    cacheId: string,
    baselineId: string,
    epoch: number,
    view: string,
    node: string,
    field: string
  ) {
    const row = this.db
      .prepare(
        "SELECT sequence FROM input_drafts WHERE document_id=? AND baseline_id=? AND epoch=? AND view_id=? AND node_id=? AND field=?"
      )
      .safeIntegers(true)
      .get(cacheId, baselineId, epoch, view, node, field) as { sequence: bigint } | undefined;
    return row?.sequence.toString();
  }

  async *adoptions(
    _cacheId: string,
    sourceKey: string,
    baselineId: string,
    epoch: number
  ): AsyncIterable<CacheRecoveryAdoption> {
    let after = "";
    for (;;) {
      const row = this.db
        .prepare(`SELECT id,batch_id AS batchId,state,state_hash AS hash,paths
        FROM cache_recovery_adoptions WHERE source_key=? AND baseline_id=? AND epoch=? AND id>?
        ORDER BY id LIMIT 1`)
        .get(sourceKey, baselineId, epoch, after) as
        | (Omit<CacheRecoveryAdoption, "records" | "paths"> & { paths: string })
        | undefined;
      if (!row) return;
      const records = this.db
        .prepare(
          "SELECT record_id FROM cache_recovery_adoption_materials WHERE adoption_id=? ORDER BY record_id"
        )
        .pluck()
        .all(row.id) as string[];
      let paths: Map<string, string>;
      try {
        const entries: unknown = JSON.parse(row.paths);
        if (
          !Array.isArray(entries) ||
          entries.some(
            value =>
              !Array.isArray(value) ||
              value.length !== 2 ||
              value.some(item => typeof item !== "string")
          )
        )
          throw new Error("invalid recovery paths");
        paths = new Map(entries);
      } catch {
        yield { ...row, paths: undefined, hash: "", records };
        after = row.id;
        continue;
      }
      yield { ...row, paths, records };
      after = row.id;
    }
  }

  commit(
    info: CollaborationSession,
    adoption: CacheRecoveryAdoptionWrite,
    candidate: Y.Doc,
    paths: ReadonlyMap<string, string>
  ) {
    if (!this.db.inTransaction) throw new Error("缓存接纳回执必须与增量在同一事务提交");
    const saved = this.db.prepare("SELECT metadata FROM sessions WHERE id=?").pluck().get(info.id);
    const identity = readDocumentIdentity(candidate);
    if (
      typeof saved !== "string" ||
      cacheRecoverySourceKey(JSON.parse(saved)) !== adoption.sourceKey ||
      cacheRecoverySourceKey(info) !== adoption.sourceKey ||
      identity.baselineId !== adoption.baselineId ||
      identity.epoch !== adoption.epoch
    )
      throw new Error("缓存接纳来源在写入期间已变化");
    const records = [...new Set(adoption.records)].sort();
    if (
      !records.length ||
      hash(
        Buffer.from(
          JSON.stringify([
            adoption.batchId,
            adoption.sourceKey,
            adoption.baselineId,
            adoption.epoch,
            records,
          ])
        )
      ) !== adoption.id
    )
      throw new Error("缓存接纳材料身份无效");
    const state = Buffer.from(Y.encodeStateAsUpdate(candidate));
    this.db
      .prepare(`INSERT INTO cache_recovery_adoptions(id,batch_id,cache_id,source_key,baseline_id,epoch,state,state_hash,paths)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(
        adoption.id,
        adoption.batchId,
        info.id,
        adoption.sourceKey,
        adoption.baselineId,
        adoption.epoch,
        state,
        hash(state),
        JSON.stringify([...paths])
      );
    const save = this.db
      .prepare(`INSERT INTO cache_recovery_adoption_materials(adoption_id,record_id)
      SELECT ?,record_id FROM cache_recovery_members WHERE batch_id=? AND record_id=?`);
    for (const id of records) {
      if (save.run(adoption.id, adoption.batchId, id).changes !== 1)
        throw new Error("缓存接纳原件已变化");
    }
  }
}
