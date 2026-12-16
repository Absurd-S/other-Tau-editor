import type Database from "better-sqlite3";
import { readReference, referenceKey, resourceValueReference } from "@tau/db-schema/replication";
import { queryReplicaReferenceBasis } from "./reference-storage";
import { decodeStoredKey, encodeStoredReference, storedTextKeySql } from "./stored-values";

type Options = { readonly requireReference?: boolean };
function predicate(idSql: string, options: Options): string {
  const id = "resource_input.id";
  const value = `json_object('kind','text','value',${id})`,
    field = `json_object('kind','values','values',json_array(${value}))`,
    key = `json_array(json_array('id',${field}))`,
    logical = `json_array('resource_blobs',(''||${key}),'keyed')`,
    target = logical;
  const reference = `NOT EXISTS(SELECT 1 FROM replica_reference_index_state WHERE forward_schema=1) OR EXISTS(SELECT 1 FROM replica_reference_index WHERE target_key=${target})`;
  const retained = options.requireReference
    ? `EXISTS(SELECT 1 FROM replica_unknown_state) OR NOT EXISTS(SELECT 1 FROM replica_reference_index_state s WHERE s.forward_schema=1 OR EXISTS(SELECT 1 FROM replica_reference_targets t WHERE t.profile_hash=s.profile_hash AND t.target_table='resource_blobs')) OR EXISTS(SELECT 1 FROM replica_reference_index WHERE target_key=${target})`
    : `resource_fact.baseline IS NOT NULL OR ${reference}`;
  // 先绑定单个输入，再用身份联合索引点查，避免每份资源扫描整个表名范围。
  return `EXISTS(SELECT 1 FROM(SELECT ${idSql} AS id)resource_input CROSS JOIN replica_identity resource_identity ON resource_identity.table_name='resource_blobs' AND resource_identity.local_key=${storedTextKeySql("resource_input.id", 64)} JOIN replica_rows resource_fact ON resource_fact.id=resource_identity.id WHERE COALESCE(resource_fact.materialized,resource_fact.baseline)IS NOT NULL AND (${retained}))`;
}

/** 网络资格来自复制事实及引用见证，物理原件本身不授予传输资格。 */
export function replicaResourceFactSql(
  _db: Database.Database,
  idSql: string,
  options: Options = {}
): string {
  return predicate(idSql, options);
}

export function createReplicaResourceFactReader(
  _query: (sql: string) => Promise<readonly Record<string, unknown>[]>
) {
  return async (idSql: string, options: Options = {}) => predicate(idSql, options);
}

/** 只沿已有反向引用找显示名，不为大文件提醒扫描全库正文或传输本机路径。 */
export async function replicaResourceLabel(
  id: string,
  query: (sql: string) => Promise<Record<string, unknown>[]>
): Promise<string | undefined> {
  const reference = `tau-resource:${id}`;
  const target = referenceKey(resourceValueReference(reference).target);
  const owners = await query(`SELECT owner_key FROM replica_reference_index
    WHERE target_key='${target.replaceAll("'", "''")}' LIMIT 12`);
  if (!owners.length) return;
  const basis = await queryReplicaReferenceBasis(query);
  if (!basis) return;
  for (const row of owners) {
    const [table, key, birth] = JSON.parse(String(row.owner_key));
    if (
      !["video_notes", "audio_note_sources", "pdfs", "ebooks", "content_document_states"].includes(
        table
      )
    )
      continue;
    const owner = encodeStoredReference(readReference({ table, key, birth }), basis);
    const [identity] = await query(
      `SELECT local_key FROM replica_identity WHERE row_key=X'${owner.toString("hex")}'`
    );
    if (!identity?.local_key) continue;
    const [local] = decodeStoredKey(identity.local_key);
    if (local?.kind !== "integer" || !/^\d+$/.test(local.value)) continue;
    const sql =
      table === "content_document_states"
        ? `SELECT coalesce(json_extract(node.value,'$.fileName'),json_extract(node.value,'$.title')) AS label
         FROM content_snapshots c, json_tree(c.content) node WHERE c.id=${local.value}
         AND node.type='object' AND (json_extract(node.value,'$.filePath')='${reference}' OR json_extract(node.value,'$.src')='${reference}') LIMIT 1`
        : table === "pdfs" || table === "ebooks"
          ? `SELECT coalesce(nullif(file_name,''),title) AS label FROM ${table} WHERE id=${local.value} AND file_path='${reference}'`
          : `SELECT title AS label FROM ${table} WHERE id=${local.value} AND json_extract(meta_info,'$.filePath')='${reference}'`;
    const label = (await query(sql))[0]?.label;
    if (typeof label === "string" && label.trim())
      return label.split(/[\\/]/).at(-1)?.slice(0, 180);
  }
}
