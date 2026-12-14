import { readReplicaJson } from "@tau/collaboration/replication";
import {
  codecSqlDefinitions,
  mapJsonPath,
  forEachJsonPath,
  canonicalJson,
  sqlValue,
  type ReplicaCodecs,
  type ReplicaLocalScope,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { ReplicaReferenceMissing } from "../diagnostics";
import type { ReplicaDriver } from "../driver";
import { preserveLegacyMutation } from "../legacy-references";
import { LocalRows } from "../local-rows";
import { RecoveryRowStore } from "../recovery-rows";

/** 仅退役证据明确的行详情可置空。富文本插件会过滤空地址，必须保留整个条目。 */
export function prepareLegacyTableContents(
  driver: ReplicaDriver,
  source: string,
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  localScope: ReplicaLocalScope,
  check: () => void
) {
  const table = profile.tables.find(item => item.name === "data_tables");
  const field = table?.fields.find(item => item.codec === "data-table@2");
  const codec = codecs["data-table@2"];
  if (!table || !field || !codec?.sqlReferences) return;
  const db = driver.db;
  const tables = profile.tables.map(item => item.name);
  const originals = new RecoveryRowStore(db, source, new Set(tables));
  let scope: { stamp: string; local: LocalRows } | undefined;
  const next = db
    .prepare("SELECT id FROM data_tables WHERE id>? ORDER BY id LIMIT 1")
    .safeIntegers(true)
    .pluck();
  const present = db.prepare("SELECT 1 FROM contents WHERE id=?");
  const retired = db.prepare(`SELECT count(*) FROM entity_identities
    WHERE entity_kind='content' AND local_id=?
    HAVING count(*)=1 AND typeof(min(retired_at))='integer' AND typeof(min(created_at))='integer'
      AND min(retired_at)>=min(created_at)`);
  const material = db.prepare(`SELECT 1 FROM content_documents WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_blocks WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_states WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_intents WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_cache_receipts WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_history_receipts WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_node_blocks WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_document_block_counts WHERE content_id=@id
    UNION ALL SELECT 1 FROM collaboration_bindings WHERE content_id=@id
    UNION ALL SELECT 1 FROM content_import_origins WHERE content_id=@id
    UNION ALL SELECT 1 FROM recovery_records WHERE component_id='content:'||@id
    UNION ALL SELECT 1 FROM local_recovery_records WHERE component_id='content:'||@id LIMIT 1`);
  // 孤立历史只剩文档身份，无法证明与待修复的本机编号无关。
  const orphanHistory = db.prepare(`SELECT 1 FROM content_history_versions v
    WHERE NOT EXISTS(SELECT 1 FROM content_documents d WHERE d.document_id=v.document_id)
    UNION ALL SELECT 1 FROM document_history_entries h
    WHERE NOT EXISTS(SELECT 1 FROM content_documents d WHERE d.document_id=h.document_id)
    UNION ALL SELECT 1 FROM document_history_payloads p
    WHERE NOT EXISTS(SELECT 1 FROM content_documents d WHERE d.document_id=p.document_id) LIMIT 1`);
  const update = db.prepare(`UPDATE data_tables SET rows=? WHERE id=?
    AND CAST(rows AS BLOB)=CAST(? AS BLOB) AND CAST(columns AS BLOB)=CAST(? AS BLOB)`);
  const first = db
    .prepare("SELECT id FROM data_tables ORDER BY id LIMIT 1")
    .safeIntegers(true)
    .pluck();
  for (let cursor = first.get(); cursor !== undefined; cursor = next.get(cursor)) {
    check();
    if (typeof cursor !== "bigint") throw new Error("旧表格主键无效，原行保留");
    const id = cursor;
    const plan = db
      .transaction(() => {
        const stamp = driver.stamp();
        if (scope?.stamp !== stamp)
          scope = { stamp, local: new LocalRows(db, profile, codecs, undefined, localScope) };
        const { local } = scope;
        const row = local.read(table, [id]);
        if (!row || local.isLocal(table, row)) return;
        if (typeof row.rows !== "string" || typeof row.columns !== "string")
          throw new Error("旧表格行无效，原行保留");
        const groups = codecSqlDefinitions(
          field,
          codec,
          field.columns.map(name => {
            const value = row[name];
            if (value === undefined) throw new Error("旧表格字段缺失，原行保留");
            return sqlValue(value);
          })
        );
        const group = groups.find(item => field.columns[item.column] === "rows");
        if (!group) return;
        const original = readReplicaJson(row.rows);
        const known = new Set<number>();
        const missing = new Set<number>();
        for (const ref of group.definitions) {
          if (ref.targetTable !== "contents" || ref.required === false || ref.variants) continue;
          const detail =
            ref.path.length === 2 && ref.path[0] === "*" && ref.path[1] === "detailContentId";
          forEachJsonPath(original, ref.path, value => {
            if (value === null || ref.emptyValues?.some(empty => empty === value)) return;
            if (typeof value !== "number" && typeof value !== "string")
              throw new Error("旧表格正文引用无效，原行保留");
            if (typeof value === "number" && (known.has(value) || (detail && missing.has(value))))
              return;
            if (present.get(value)) {
              if (typeof value === "number" && known.size < 8192) known.add(value);
              return;
            }
            if (
              !detail ||
              typeof value !== "number" ||
              !Number.isSafeInteger(value) ||
              value <= 0 ||
              !retired.get(value) ||
              material.get({ id: value })
            ) {
              throw new ReplicaReferenceMissing(
                table.name,
                "rows",
                canonicalJson([sqlValue(id)]),
                "contents",
                canonicalJson([
                  sqlValue(
                    typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value
                  ),
                ])
              );
            }
            missing.add(value);
          });
        }
        if (!missing.size) return;
        if (orphanHistory.get()) throw new Error("旧表格存在未确认归属的历史，原行保留");
        // 完整往返必须逐字节相同，避免重复键、数值精度或文本解码改变无关字段。
        const originalRows = JSON.stringify(original);
        const originalColumns = JSON.stringify(readReplicaJson(row.columns));
        if (originalRows !== row.rows || originalColumns !== row.columns)
          throw new Error("旧表格 JSON 无法无损改写，原行保留");
        const saved = JSON.stringify(
          mapJsonPath(original, ["*", "detailContentId"], value =>
            typeof value === "number" && missing.has(value) ? null : value
          )
        );
        return { stamp, missing, originalRows, originalColumns, saved };
      })
      .deferred();
    if (!plan) continue;
    check();
    // 只读事务结束后可能有新的编辑或恢复材料。取写锁后复核快照和候选目标。
    db.transaction(() => {
      const { stamp, missing, originalRows, originalColumns, saved } = plan;
      if (driver.stamp() !== stamp) throw new Error("旧表格修复期间资料库已变化，原行保留");
      for (const value of missing) {
        if (present.get(value) || !retired.get(value) || material.get({ id: value }))
          throw new Error("旧表格修复期间正文已变化，原行保留");
      }
      const writes = preserveLegacyMutation(
        driver,
        {
          tables,
          originals,
          reason: "legacy-missing-reference",
          component: `data_tables:${id}`,
          check,
        },
        () => {
          if (update.run(saved, id, originalRows, originalColumns).changes !== 1)
            throw new Error("旧表格修复期间已变化，原行保留");
        }
      );
      if (!writes.some(write => write.table === table.name))
        throw new Error("旧表格未能保全，原行保留");
    }).immediate();
  }
}
