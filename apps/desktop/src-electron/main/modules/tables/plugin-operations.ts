import Database from "better-sqlite3";
import { readObject } from "@tau/db-schema/replication";
import { ContentDocumentTable } from "./content-document";

/** 可恢复操作的保留期，与正文延迟回收的宽限期一致 */
export const PLUGIN_OPERATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function pluginTaskHistory(db: Database.Database, plugin: string, id: string) {
  const source = db
    .prepare(
      "SELECT before_json,after_json FROM task_assistant_operation WHERE id=? AND conversation_key=? AND status='succeeded' AND execution_origin=(SELECT value FROM schema_meta WHERE key='assistant_execution_origin')"
    )
    .get(id, `plugin:${plugin}`) as { before_json: string; after_json: string } | undefined;
  if (!source?.before_json || !source.after_json)
    throw new Error("删除操作的来源或恢复材料不可用，原材料保留");
  const portable = (raw: string) => {
    const state = readObject(JSON.parse(raw)),
      rows = { ...readObject(state.rows) };
    for (const table of ["todo_recurrence", "todo_recurrence_completion", "todo_calendar_mapping"])
      delete rows[table];
    if (state.document) {
      const doc = readObject(state.document),
        ref = readObject(doc.ref);
      if (ref.kind !== "document" || !Number.isSafeInteger(ref.contentId))
        throw new Error("正文恢复身份无效");
      const content = ContentDocumentTable.read(db, ref.contentId as number);
      if (!content) throw new Error("正文恢复契约不可用，原材料保留");
      state.document = { ...doc, contracts: content.contracts };
    }
    return { ...state, rows };
  };
  return { before: portable(source.before_json), after: portable(source.after_json) };
}

/** 登记一次插件删除：payload 是恢复所需的快照或撤销凭据；顺带清掉超过保留期的记录 */
export function insertPluginOperation(
  db: Database.Database,
  operation: {
    pluginId: string;
    entity: string;
    entityId: string;
    title: string;
    payload: unknown;
  }
) {
  const now = Date.now();
  db.prepare(`DELETE FROM plugin_operations WHERE create_time < ?
    AND action IN ('delete','update','cancelled','expired')
    AND NOT EXISTS(SELECT 1 FROM task_assistant_operation
      WHERE (id=json_extract(plugin_operations.payload,'$.operationId')
        OR json_extract(request_json,'$.externalExecution.operationId')=plugin_operations.id)
      AND (status='pending' OR phase='restore-prepared'))`).run(
    now - PLUGIN_OPERATION_RETENTION_MS
  );
  db.prepare(
    `INSERT INTO plugin_operations (plugin_id, action, entity, entity_id, title, payload, create_time)
     VALUES (?, 'delete', ?, ?, ?, ?, ?)`
  ).run(
    operation.pluginId,
    operation.entity,
    operation.entityId,
    operation.title,
    JSON.stringify(operation.payload),
    now
  );
}
