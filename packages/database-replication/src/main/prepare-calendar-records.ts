import type Database from "better-sqlite3";
import { quoteIdentifier } from "../catalog";
import { RecoveryRowStore } from "../recovery-rows";
import { TaskPreparationIssue, refuseTaskPreparation as refuse } from "./task-preparation-values";

/** 原映射和读取快照共同证明自动标记；孤立旧来源留在原处等待处置。 */
export function prepareLegacyCalendarRecords(
  db: Database.Database,
  input: { source: string; after?: bigint; limit?: number }
) {
  const limit = input.limit ?? 16;
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error("日程准备分页预算无效");
  const uninitialized = () => {
    if (db.prepare("SELECT 1 FROM replica_state LIMIT 1").get())
      throw new Error("已有复制会话需显式迁移，旧日程和队列保留");
  };
  uninitialized();
  const archive = new RecoveryRowStore(
    db,
    input.source,
    new Set([
      "calendar_event",
      "calendar_event_records",
      "calendar_event_origins",
      "todo_calendar_mapping",
    ])
  );
  const columns = (
    db.prepare("PRAGMA table_info(calendar_event_records)").all() as { name: string }[]
  ).map(column => column.name);
  if (!columns.length) throw new Error("日程规范存储尚未建立");
  const equal = db.prepare(
    `SELECT 1 FROM calendar_event e JOIN calendar_event_records r ON r.id=e.id WHERE e.id=? AND NOT (${columns.map(column => `r.${quoteIdentifier(column)} IS NOT e.${quoteIdentifier(column)}`).join(" OR ")})`
  );
  const ids = db
    .prepare(
      "SELECT calendar_event_id FROM calendar_event_origins WHERE kind='legacy' AND (? IS NULL OR calendar_event_id>?) ORDER BY calendar_event_id LIMIT ?"
    )
    .safeIntegers(true)
    .pluck()
    .all(input.after ?? null, input.after ?? null, limit + 1) as bigint[];
  const unresolved: { event: bigint; reason: string }[] = [];
  for (const id of ids.slice(0, limit)) {
    try {
      db.transaction(() => {
        uninitialized();
        if (!equal.get(id)) refuse("旧日程与规范原件缺失或不一致，原行保留");
        const mappings = db
          .prepare(
            "SELECT id,todo_item_id,sync_type,recurrence_date FROM todo_calendar_mapping WHERE calendar_event_id=?"
          )
          .safeIntegers(true)
          .all(id) as {
          id: bigint;
          todo_item_id: bigint;
          sync_type: string;
          recurrence_date: bigint | null;
        }[];
        if (mappings.length !== 1) refuse("旧日程缺少唯一可证明的来源映射，原行保留");
        const mapping = mappings[0]!;
        const owner = db
          .prepare("SELECT create_time,description_content_id FROM todo_item WHERE id=?")
          .safeIntegers(true)
          .get(mapping.todo_item_id) as
          | { create_time: bigint; description_content_id: bigint | null }
          | undefined;
        if (!owner) refuse("旧标记缺少原待办，原行保留");
        const event = db
          .prepare(
            "SELECT e.todo_item_id,e.detail_content_id,c.system_key FROM calendar_event e JOIN calendar c ON c.id=e.calendar_id WHERE e.id=?"
          )
          .safeIntegers(true)
          .get(id) as
          | {
              todo_item_id: bigint | null;
              detail_content_id: bigint | null;
              system_key: string | null;
            }
          | undefined;
        if (
          !event ||
          !["deadline", "recurring"].includes(mapping.sync_type) ||
          event.system_key !== `todo:${mapping.sync_type}` ||
          (event.todo_item_id !== null && event.todo_item_id !== mapping.todo_item_id) ||
          (event.detail_content_id ?? 0n) !== (owner.description_content_id ?? 0n) ||
          (mapping.sync_type === "recurring" && typeof mapping.recurrence_date !== "bigint")
        )
          refuse("旧标记的日历、正文或发生身份不能证明，原行保留");
        if (
          db
            .prepare(
              "SELECT 1 FROM pomodoro_calendar_mapping WHERE calendar_event_id=? UNION ALL SELECT 1 FROM doc_task_calendar_link WHERE calendar_event_id=? UNION ALL SELECT 1 FROM todo_schedule_occurrence WHERE calendar_event_id=? UNION ALL SELECT 1 FROM item_reminder WHERE owner_type='event' AND owner_id=? LIMIT 1"
            )
            .get(id, id, id, id)
        )
          refuse("旧标记混有用户安排、番茄钟或提醒来源，原行保留");
        for (const ref of [
          { table: "calendar_event", key: [id] },
          { table: "calendar_event_records", key: [id] },
          { table: "calendar_event_origins", key: [id] },
          { table: "todo_calendar_mapping", key: [mapping.id] },
        ])
          archive.capture(ref, "todo-calendar-provenance", `todo-calendar:${mapping.todo_item_id}`);
        db.prepare(
          "UPDATE calendar_event_origins SET kind='todo' WHERE calendar_event_id=? AND kind='legacy'"
        ).run(id);
        db.prepare("DELETE FROM calendar_event_records WHERE id=?").run(id);
      }).immediate();
    } catch (error) {
      if (!(error instanceof TaskPreparationIssue)) throw error;
      unresolved.push({ event: id, reason: error.message });
    }
  }
  return {
    after: ids.slice(0, limit).at(-1) ?? input.after,
    hasMore: ids.length > limit,
    unresolved,
  };
}
