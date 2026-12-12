// 回执绑定生成它的资料库代次，撤销所需的真实快照和后置修订由原生事务生成。
import type { AiToolExecutionContext } from "@tau/ai/contracts";
import * as tauri from "../tauri";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../content-write-context";

export type TaskOperationKind =
  | "todo"
  | "doc-task"
  | "event"
  | "todo-list"
  | "calendar"
  | "recurrence"
  | "relation";
type OccurrenceUndo = {
  type: "restore_occurrence";
  entityId: number;
  expectedRevision: string;
  before: tauri.OccurrenceBefore;
};
export interface TaskOperationRecord {
  operationId: string;
  databaseName: string;
  generation: string;
  toolName: string;
  kind: TaskOperationKind;
  entityId: number;
  title: string;
  summary: string;
  createdAt: number;
  undone: boolean;
  undoneAt?: number;
  undo: tauri.NativeTaskUndo | OccurrenceUndo;
}

const MAX_RECORDS = 100;
const STORAGE_PREFIX = "tau:ai:task-ops:v2:";
const store = new Map<string, TaskOperationRecord[]>();
const inFlight = new Set<string>();
const keyOf = (database: string, generation: string) =>
  STORAGE_PREFIX + JSON.stringify([database, generation]);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const kinds: Record<tauri.NativeTaskUndo["before"]["type"], TaskOperationKind> = {
  restore_todo: "todo",
  delete_created_todo: "todo",
  restore_completion: "todo",
  restore_doc_task: "doc-task",
  restore_event: "event",
  delete_created_event: "event",
  restore_todo_group: "todo-list",
  delete_created_group: "todo-list",
  delete_created_calendar: "calendar",
  restore_calendar: "calendar",
  detach_note: "relation",
};

function validOccurrenceState(state: unknown) {
  if (state === null) return true;
  if (!object(state)) return false;
  const { scheduledAt, completedAt, skipped } = state;
  return (
    (skipped === undefined || typeof skipped === "boolean") &&
    (completedAt == null || Number.isSafeInteger(completedAt)) &&
    (scheduledAt == null ||
      (typeof scheduledAt === "string" && Number.isFinite(Date.parse(scheduledAt))))
  );
}

function isRecord(
  item: unknown,
  database: string,
  generation: string
): item is TaskOperationRecord {
  if (
    !object(item) ||
    item.databaseName !== database ||
    item.generation !== generation ||
    typeof item.operationId !== "string" ||
    !item.operationId.startsWith("op_") ||
    typeof item.toolName !== "string" ||
    typeof item.title !== "string" ||
    typeof item.summary !== "string" ||
    typeof item.undone !== "boolean" ||
    !Number.isSafeInteger(item.createdAt) ||
    !Number.isSafeInteger(item.entityId) ||
    Number(item.entityId) <= 0
  )
    return false;
  const undo = item.undo;
  if (
    !object(undo) ||
    undo.entityId !== item.entityId ||
    typeof undo.expectedRevision !== "string" ||
    !object(undo.before)
  )
    return false;
  const before = undo.before;
  if (undo.type === "restore_occurrence") {
    return (
      item.kind === "recurrence" &&
      /^\d+$/.test(undo.expectedRevision) &&
      Number.isSafeInteger(Number(undo.expectedRevision)) &&
      typeof before.seriesId === "string" &&
      !!before.seriesId &&
      typeof before.occurrenceDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(before.occurrenceDate) &&
      validOccurrenceState(before.beforeState)
    );
  }
  // 详细快照的结构由原生 serde 及包含前后状态的指纹在写入前再次验证。
  return (
    undo.type === undefined &&
    /^[a-f0-9]{64}$/.test(undo.expectedRevision) &&
    typeof before.type === "string" &&
    Object.hasOwn(kinds, before.type) &&
    kinds[before.type as keyof typeof kinds] === item.kind
  );
}

function listFor(database: string, generation: string) {
  if (!database || !generation) throw new Error("DATABASE_REPLACED: 缺少资料库代次");
  const key = keyOf(database, generation);
  const cached = store.get(key);
  if (cached) return cached;
  let list: TaskOperationRecord[] = [];
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed))
      list = parsed
        .filter((v): v is TaskOperationRecord => isRecord(v, database, generation))
        .slice(0, MAX_RECORDS);
  } catch {
    console.warn("[ai-chat] 无法读取任务操作回执");
  }
  store.set(key, list);
  return list;
}

function persist(record: TaskOperationRecord) {
  const { databaseName, generation } = record;
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(
        keyOf(databaseName, generation),
        JSON.stringify(listFor(databaseName, generation))
      );
  } catch {
    console.warn("[ai-chat] 任务回执暂存于内存，无法持久化");
  }
}

export function recordTaskOperation(
  record: Omit<TaskOperationRecord, "operationId" | "createdAt" | "undone">
) {
  const entry: TaskOperationRecord = {
    ...record,
    operationId: "op_" + crypto.randomUUID(),
    createdAt: Date.now(),
    undone: false,
  };
  const list = listFor(record.databaseName, record.generation);
  list.unshift(entry);
  if (list.length > MAX_RECORDS) list.length = MAX_RECORDS;
  persist(entry);
  return entry;
}

export function listTaskOperations(
  context: ContentWriteContext,
  filter: { operationId?: string; toolName?: string; limit?: number } = {}
) {
  assertContentWriteContext(context);
  return listFor(context.database, context.generation)
    .filter(
      item =>
        (!filter.operationId || filter.operationId === item.operationId) &&
        (!filter.toolName || item.toolName === filter.toolName)
    )
    .slice(0, Math.min(Math.max(filter.limit ?? 20, 1), MAX_RECORDS));
}

export function getTaskOperation(context: ContentWriteContext, operationId: string) {
  return listTaskOperations(context, { operationId, limit: 1 })[0] as
    | TaskOperationRecord
    | undefined;
}

export function releaseTaskOperationCache(database: string) {
  for (const [key, list] of store) {
    if (list[0]?.databaseName === database) store.delete(key);
  }
}

export function clearTaskOperationLog() {
  store.clear();
  if (typeof localStorage === "undefined") return;
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key?.startsWith(STORAGE_PREFIX)) localStorage.removeItem(key);
  }
}

export async function guardTaskWrite(context: AiToolExecutionContext) {
  context.signal.throwIfAborted();
  const writeContext = await captureContentWriteContext(context.session.databaseName);
  assertTaskWrite(context, writeContext);
  return writeContext;
}

export function assertTaskWrite(
  context: AiToolExecutionContext,
  writeContext: ContentWriteContext
) {
  context.signal.throwIfAborted();
  assertContentWriteContext(writeContext);
}

export async function checkTaskUndoConflict(
  record: TaskOperationRecord,
  context: ContentWriteContext
): Promise<{ conflict: boolean; reason?: string }> {
  if (record.undone) return { conflict: true, reason: "该操作已经撤销" };
  if (record.databaseName !== context.database || record.generation !== context.generation)
    return { conflict: true, reason: "资料库已变化" };
  const undo = record.undo;
  try {
    if ("type" in undo) {
      const item = await tauri.todoGetItemById(undo.entityId, context);
      if (!item || String(item.updateTime) !== undo.expectedRevision)
        return { conflict: true, reason: "周期待办已变化" };
    } else {
      await tauri.todoAssistantChange("undo", { undo, checkOnly: true }, context);
    }
    assertContentWriteContext(context);
    return { conflict: false };
  } catch (error) {
    return { conflict: true, reason: String(error) };
  }
}

type UndoResult =
  | { ok: true; record: TaskOperationRecord; restoredSummary: string; deleted: boolean }
  | { ok: false; code: string; message: string };
export async function executeTaskOperationUndo(
  context: AiToolExecutionContext,
  operationId: string
): Promise<UndoResult> {
  if (inFlight.has(operationId))
    return { ok: false, code: "UNDO_CONFLICT", message: "该操作正在撤销" };
  inFlight.add(operationId);
  try {
    const writeContext = await guardTaskWrite(context);
    const record = getTaskOperation(writeContext, operationId);
    if (!record)
      return {
        ok: false,
        code: "OPERATION_NOT_FOUND",
        message: "当前资料库未找到可验证的操作回执",
      };
    if (record.undone) return { ok: false, code: "ALREADY_UNDONE", message: "该操作已经撤销" };
    const undo = record.undo;
    assertTaskWrite(context, writeContext);
    let deleted = false;
    if ("type" in undo) {
      await tauri.todoUpdateOccurrenceOverride(
        {
          todoId: undo.entityId,
          expectedRevision: Number(undo.expectedRevision),
          action: "undo",
          seriesId: undo.before.seriesId,
          occurrenceDate: undo.before.occurrenceDate,
          beforeState: undo.before.beforeState,
        },
        writeContext
      );
    } else {
      await tauri.todoAssistantChange("undo", { undo, checkOnly: false }, writeContext);
      deleted = undo.before.type.startsWith("delete_created_");
    }
    record.undone = true;
    record.undoneAt = Date.now();
    persist(record);
    assertTaskWrite(context, writeContext);
    return {
      ok: true,
      record,
      deleted,
      restoredSummary: deleted ? "已删除新建的事项" : "已撤销" + record.summary,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.includes("DATABASE_REPLACED")
      ? "DATABASE_REPLACED"
      : /CONFLICT/.test(message)
        ? "UNDO_CONFLICT"
        : "UNDO_FAILED";
    return { ok: false, code, message };
  } finally {
    inFlight.delete(operationId);
  }
}
