import type Database from "better-sqlite3";
import { queryReplicaReferenceBasis, usesIntegerReplicaRows } from "./reference-storage";
import { storedTextKeySql } from "./stored-values";

type Options = { readonly requireReference?: boolean };
function predicate(integer: boolean, idSql: string, options: Options): string {
  const id = integer ? "resource_input.id" : idSql;
  const value = `json_object('kind','text','value',${id})`,
    field = `json_object('kind','values','values',json_array(${value}))`,
    key = `json_array(json_array('id',${field}))`,
    logical = `json_array('resource_blobs',(''||${key}),'keyed')`,
    target = integer ? logical : "resource_fact.row_key";
  const reference = `NOT EXISTS(SELECT 1 FROM replica_reference_index_state WHERE forward_schema=1) OR EXISTS(SELECT 1 FROM replica_reference_index WHERE target_key=${target})`;
  const retained = options.requireReference
    ? `EXISTS(SELECT 1 FROM replica_unknown_state) OR NOT EXISTS(SELECT 1 FROM replica_reference_index_state s WHERE s.forward_schema=1 OR EXISTS(SELECT 1 FROM replica_reference_targets t WHERE t.profile_hash=s.profile_hash AND t.target_table='resource_blobs')) OR EXISTS(SELECT 1 FROM replica_reference_index WHERE target_key=${target})`
    : `resource_fact.baseline IS NOT NULL OR ${reference}`;
  // 先绑定单个输入，再用身份联合索引点查，避免每份资源扫描整个表名范围。
  return integer
    ? `EXISTS(SELECT 1 FROM(SELECT ${idSql} AS id)resource_input CROSS JOIN replica_identity resource_identity ON resource_identity.table_name='resource_blobs' AND resource_identity.local_key=${storedTextKeySql("resource_input.id", 64)} JOIN replica_rows resource_fact ON resource_fact.id=resource_identity.id WHERE COALESCE(resource_fact.materialized,resource_fact.baseline)IS NOT NULL AND (${retained}))`
    : `EXISTS(SELECT 1 FROM replica_rows AS resource_fact WHERE row_key=${logical} AND (${retained}))`;
}

/** 网络资格来自复制事实及引用见证，物理原件本身不授予传输资格。 */
export function replicaResourceFactSql(
  db: Database.Database,
  idSql: string,
  options: Options = {}
): string {
  return predicate(usesIntegerReplicaRows(db), idSql, options);
}

export function createReplicaResourceFactReader(
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>
) {
  let layout: Promise<boolean> | undefined;
  return async (idSql: string, options: Options = {}) => {
    layout ??= queryReplicaReferenceBasis(query)
      .then(basis => basis !== undefined)
      .catch(error => {
        layout = undefined;
        throw error;
      });
    return predicate(await layout, idSql, options);
  };
}
