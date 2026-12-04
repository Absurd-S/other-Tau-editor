import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { readObject } from "@tau/db-schema/replication";
import type { SqlRowRestoration } from "@tau/database-replication/sql-snapshots";
import { pinSnapshot, restoreSnapshot, releasePins, type Snapshot } from "./snapshots";
import { prepareAssistantOrigin, readAssistantOrigin } from "./ownership";
import { revision } from "./common";

export function preparePluginTaskRestore(db: Database.Database, operation: number): string {
  const row = db
    .prepare(
      "SELECT plugin_id,entity,payload,create_time FROM plugin_operations WHERE id=? AND action='delete' AND restored_time IS NULL"
    )
    .get(operation) as
    | { plugin_id: string; entity: string; payload: string; create_time: number }
    | undefined;
  if (!row || !["todo", "event"].includes(row.entity)) throw new Error("待办恢复记录不存在");
  const payload = readObject(JSON.parse(row.payload));
  const origin = prepareAssistantOrigin(db);
  const owned =
    typeof payload.operationId === "string"
      ? (db
          .prepare(
            "SELECT before_json,after_json,status FROM task_assistant_operation WHERE id=? AND conversation_key=? AND execution_origin=?"
          )
          .get(payload.operationId, `plugin:${row.plugin_id}`, origin) as
          | { before_json: string; after_json: string; status: string }
          | undefined)
      : undefined;
  if (owned && owned.status !== "succeeded") throw new Error("原删除尚未就绪或已撤销");
  if (!owned && !payload.history) throw new Error("旧操作缺少可移植恢复材料，原日志保留");
  const history = owned
      ? { before: JSON.parse(owned.before_json), after: JSON.parse(owned.after_json) }
      : readObject(payload.history),
    before = readObject(history.before),
    after = readObject(history.after);
  const oldRows = readObject(before.rows) as Snapshot,
    currentRows = readObject(after.rows) as Snapshot;
  restoreSnapshot(db, oldRows, currentRows, true);
  const request = `plugin-restore:${operation}`,
    hash = revision(history);
  const existing = db
    .prepare(
      "SELECT id,request_hash FROM task_assistant_operation WHERE execution_origin=? AND request_id=?"
    )
    .get(origin, request) as { id: string; request_hash: string } | undefined;
  if (existing) {
    if (existing.request_hash !== hash) throw new Error("恢复材料已有变化，原请求保留");
    return existing.id;
  }
  const id = randomUUID(),
    now = Date.now();
  db.prepare(
    "INSERT INTO task_assistant_operation(id,batch_id,request_id,execution_origin,tool_name,request_hash,request_json,conversation_key,status,phase,before_json,after_json,create_time,update_time,undo_until) VALUES(?,?,?,?,?,?,?,?,'succeeded','restore-prepared',?,?,?,?,?)"
  ).run(
    id,
    id,
    request,
    origin,
    row.entity === "todo" ? "delete_todo" : "delete_calendar_event",
    hash,
    JSON.stringify({ pluginRestore: { operationId: operation } }),
    `plugin:${row.plugin_id}`,
    JSON.stringify(before),
    JSON.stringify(after),
    now,
    now,
    row.create_time + 7 * 86_400_000
  );
  pinSnapshot(db, id, oldRows);
  return id;
}

export function finishPluginTaskRestore(
  db: Database.Database,
  request: string,
  rows: readonly SqlRowRestoration[]
) {
  const context = readObject(JSON.parse(request)).pluginRestore;
  if (!context) return;
  const id = readObject(context).operationId;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new Error("手动恢复凭据无效");
  if (
    db
      .prepare(
        "UPDATE plugin_operations SET restored_time=?,payload=json_set(payload,'$.restoredRows',json(?)) WHERE id=? AND action='delete' AND restored_time IS NULL"
      )
      .run(Date.now(), JSON.stringify(rows), id).changes !== 1
  )
    throw new Error("删除记录已变化，恢复事务已回滚");
  const original = db
    .prepare("SELECT json_extract(payload,'$.operationId') FROM plugin_operations WHERE id=?")
    .pluck()
    .get(id);
  const origin = readAssistantOrigin(db);
  if (
    typeof original === "string" &&
    origin &&
    db
      .prepare("SELECT 1 FROM task_assistant_operation WHERE id=? AND execution_origin=?")
      .get(original, origin)
  )
    releasePins(db, original);
}
