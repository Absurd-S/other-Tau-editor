// 待办与日程补全工具（第二批 9 个新工具）：
// 目录管理、任务关联与流转、单对象查询、周期规则、单次实例控制、操作回执与一键撤销。

import * as tauri from "../tauri";
import {
  dateOnlyReminder,
  describeRecurrenceRule,
  formatReminderOffsets,
  type RecurrenceRuleInput,
} from "./taskLabels";
import { assertContentWriteContext, type ContentWriteContext } from "../content-write-context";
import { invalidateCalendarQueries } from "../../features/calendar/cache";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import type { RecurrenceType, TodoPriority } from "../../types";
import { TODO_PRIORITIES } from "../../types";
import { resolveContentOwner } from "./readTools";
import {
  executeTaskOperationUndo,
  assertTaskWrite,
  guardTaskWrite,
  listTaskOperations,
  recordTaskOperation,
} from "./taskOperationLog";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RECURRENCE_TYPES: readonly RecurrenceType[] = [
  "daily",
  "weekly",
  "monthly",
  "yearly",
  "weekdays",
];

function refreshTasksAndCalendar() {
  const qc = getQueryClient();
  void qc.invalidateQueries({ queryKey: ["todo"] });
  void qc.invalidateQueries({ queryKey: ["docTasks"] });
  void qc.invalidateQueries({ queryKey: ["reminders"] });
  void invalidateCalendarQueries();
}

function localRuleDate(epoch: number) {
  const date = new Date(epoch);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function parseDateEpoch(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, y, m, d] = match;
  const dt = new Date(Number(y), Number(m) - 1, Number(d));
  if (dt.getMonth() !== Number(m) - 1 || dt.getDate() !== Number(d)) return null;
  return dt.getTime();
}

export const recurrenceRuleSchema = {
  type: "object",
  properties: {
    type: { type: "string", enum: [...RECURRENCE_TYPES] },
    interval: { type: "integer", minimum: 1, maximum: 365 },
    weekdays: {
      type: "array",
      items: { type: "integer", minimum: 0, maximum: 6 },
      description: "0=周日, 1=周一 ... 6=周六",
    },
    monthDay: { type: "integer", minimum: 1, maximum: 31 },
    yearMonth: { type: "integer", minimum: 1, maximum: 12 },
    yearDay: { type: "integer", minimum: 1, maximum: 31 },
    excludeHolidays: { type: "boolean" },
    startDate: { type: "string", description: "YYYY-MM-DD" },
    endDate: { anyOf: [{ type: "string" }, { type: "null" }] },
    maxOccurrences: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
  },
  required: ["type"],
  additionalProperties: false,
};

export const queryTaskDirectoriesTool: HostTool = {
  name: "query_task_directories",
  risk: "read",
  description: "列出待办清单（todo-list）或日历（calendar）及其颜色、条数与可写状态。",
  inputSchema: objectSchema(
    {
      kind: { type: "string", enum: ["todo-list", "calendar"] },
      archived: { type: "boolean", description: "是否包含已归档目录，默认 false" },
    },
    ["kind"]
  ),
  execute: async (input, context) => {
    const kind = text(input, "kind");
    const includeArchived = input.archived === true;
    if (kind === "todo-list") {
      const [groups, stats] = await Promise.all([
        tauri.todoAssistantGroups(await guardTaskWrite(context), includeArchived),
        tauri.todoGetGroupStats(),
      ]);
      const statMap = new Map(stats.map(s => [s.groupId, s]));
      const items = groups
        .filter(g => includeArchived || !g.isArchived)
        .map(g => {
          const st = statMap.get(g.id);
          return {
            id: String(g.id),
            kind: "todo-list",
            title: g.title,
            color: g.color ?? null,
            archived: g.isArchived,
            system: g.isSystem,
            writable: !g.isSystem && !g.isArchived,
            totalCount: st?.total ?? 0,
            uncompletedCount: st?.uncompleted ?? 0,
            overdueCount: st?.overdue ?? 0,
          };
        });
      return ok({ success: true, kind, total: items.length, items });
    }
    if (kind === "calendar") {
      const calendars = await tauri.calendarGetAll();
      const items = calendars
        .filter(c => includeArchived || !c.archived)
        .map(c => ({
          id: String(c.id),
          kind: "calendar",
          title: c.title,
          color: c.color ?? null,
          visible: c.visible,
          archived: c.archived,
          system: c.isInSystemGroup,
          writable: !c.isInSystemGroup && !c.archived,
        }));
      return ok({ success: true, kind, total: items.length, items });
    }
    return failure("INVALID_ARGUMENTS", "kind 必须是 todo-list 或 calendar");
  },
};

type DeletePlan = {
  signal: AbortSignal;
  context: ContentWriteContext;
  id: number;
  calendar: boolean;
  preview: tauri.GroupDeletePreview;
};
const groupDeletes = new Map<string, DeletePlan>();

export function getGroupDeletePreview(executionId: string, databaseName: string) {
  const plan = groupDeletes.get(executionId);
  if (!plan || plan.context.database !== databaseName) return;
  try {
    assertContentWriteContext(plan.context);
    return plan.preview;
  } catch {
    return undefined;
  }
}

export const manageTaskDirectoryTool: HostTool = {
  name: "manage_task_directory",
  risk: "write",
  description:
    "新建、修改、归档或删除待办清单（todo-list）与用户日历（calendar）。系统清单和系统日历不可删除。",
  inputSchema: objectSchema(
    {
      kind: { type: "string", enum: ["todo-list", "calendar"] },
      action: { type: "string", enum: ["create", "update", "archive", "delete"] },
      id: { type: "string", description: "除 create 外必填的目录 ID" },
      title: { type: "string", maxLength: 100, description: "清单或日历名称" },
      color: { type: "string", description: "可选颜色名称" },
      archived: { type: "boolean", description: "action=archive 时必填：true 归档，false 恢复" },
      visible: { type: "boolean", description: "kind=calendar 且 action=update 时可选" },
    },
    ["kind", "action"]
  ),
  approvalPolicy: async (raw, context) => {
    const input = raw as Record<string, unknown>;
    if (input.action !== "delete") return { scopeKey: String(input.action) };
    {
      const calendar = input.kind === "calendar";
      const id = Number(input.id);
      if (!Number.isSafeInteger(id) || id <= 0)
        return { blockedResult: failure("INVALID_ARGUMENTS", "清单 ID 无效") };
      try {
        const scope = await guardTaskWrite(context);
        const preview = await tauri.todoAssistantGroupPreview(id, scope, calendar);
        assertTaskWrite(context, scope);
        if (groupDeletes.has(context.executionId))
          return { blockedResult: failure("DIRECTORY_CONFLICT", "目录预演身份重复") };
        groupDeletes.set(context.executionId, {
          signal: context.signal,
          context: scope,
          id,
          calendar,
          preview,
        });
        context.signal.addEventListener("abort", () => groupDeletes.delete(context.executionId), {
          once: true,
        });
      } catch (error) {
        return { blockedResult: failure("DIRECTORY_ERROR", String(error)) };
      }
    }
    return { forceAsk: true, allowSession: false };
  },
  execute: async (input, context) => {
    const plan = groupDeletes.get(context.executionId);
    if (plan?.signal === context.signal) groupDeletes.delete(context.executionId);
    const kind = text(input, "kind");
    const action = text(input, "action");
    const id = Number(input.id);
    const title = text(input, "title")?.trim();
    const color = text(input, "color")?.trim();
    const creating = action === "create";
    if (kind !== "todo-list" && kind !== "calendar")
      return failure("INVALID_ARGUMENTS", "未知目录类型");
    if (creating && !title) return failure("INVALID_TITLE", "目录名称不能为空");
    if (!creating && (!Number.isSafeInteger(id) || id <= 0))
      return failure("INVALID_ARGUMENTS", "目录 ID 无效");
    if (action === "archive" && typeof input.archived !== "boolean")
      return failure("INVALID_ARGUMENTS", "请明确归档或恢复");
    try {
      const scope = plan?.context ?? (await guardTaskWrite(context));
      if (scope.database !== context.session.databaseName)
        return failure("DATABASE_REPLACED", "资料库已切换");
      const existing = creating
        ? undefined
        : kind === "todo-list"
          ? (await tauri.todoAssistantGroups(scope)).find(g => g.id === id)
          : (await tauri.calendarGetAll()).find(c => c.id === id);
      assertTaskWrite(context, scope);
      if (!creating && !existing) return failure("DIRECTORY_NOT_FOUND", "目录不存在");
      if (existing && ("isSystem" in existing ? existing.isSystem : existing.isInSystemGroup))
        return failure("DIRECTORY_READ_ONLY", "系统目录不支持修改或删除");
      if (action === "delete" && existing) {
        let removedItems: number | undefined;
        if (
          !plan ||
          plan.signal !== context.signal ||
          plan.id !== id ||
          plan.calendar !== (kind === "calendar")
        )
          return failure("DIRECTORY_CONFLICT", "请先重新确认删除范围");
        if (kind === "todo-list") {
          removedItems = await tauri.todoDeleteGroup(id, plan.preview.revision, scope);
        } else {
          await tauri.todoAssistantChange(
            "deleteCalendar",
            { id, expectedRevision: plan.preview.revision },
            scope
          );
          removedItems = plan.preview.count;
        }
        assertTaskWrite(context, scope);
        refreshTasksAndCalendar();
        return ok({
          success: true,
          kind,
          action,
          removedItems,
          directory: { id: String(id), title: existing.title, color: existing.color ?? null },
        });
      }
      if (action !== "update" && action !== "archive" && !creating)
        return failure("INVALID_ARGUMENTS", "未知目录操作");
      const fields = {
        ...(existing ? { id, expectedRevision: existing.updateTime } : {}),
        ...(action === "archive"
          ? { archived: input.archived === true }
          : {
              title: title || undefined,
              color: color || undefined,
              visible: typeof input.visible === "boolean" ? input.visible : undefined,
            }),
      };
      const { value, undo } = await tauri.todoAssistantChange(
        kind === "todo-list" ? "saveGroup" : "saveCalendar",
        fields,
        scope
      );
      assertTaskWrite(context, scope);
      const summary =
        (creating ? "新建" : action === "archive" ? (input.archived ? "归档" : "恢复") : "修改") +
        (kind === "todo-list" ? "清单" : "日历") +
        "「" +
        value.title +
        "」";
      const op = recordTaskOperation({
        databaseName: scope.database,
        generation: scope.generation,
        toolName: "manage_task_directory",
        kind,
        entityId: value.id,
        title: value.title,
        summary,
        undo,
      });
      refreshTasksAndCalendar();
      return ok(
        {
          success: true,
          kind,
          action,
          operationId: op.operationId,
          directory: {
            id: String(value.id),
            title: value.title,
            color: value.color ?? null,
            ...("isArchived" in value
              ? { archived: value.isArchived }
              : { archived: value.archived, visible: value.visible }),
          },
        },
        existing ? { before: { title: existing.title, color: existing.color ?? null } } : undefined
      );
    } catch (error) {
      return failure("DIRECTORY_ERROR", String(error));
    }
  },
};

export async function resolveTaskNoteLink(
  scope: ContentWriteContext,
  linkId: number,
  expectedTodo?: number
) {
  const { rows } = await tauri.aiSqlQuery(scope.database, {
    sql: "SELECT l.todo_id,l.content_id,l.title,t.title AS todo_title FROM todo_note_link l JOIN todo_item t ON t.id=l.todo_id WHERE l.id=:linkId",
    params: { linkId },
  });
  assertContentWriteContext(scope);
  const row = rows[0];
  if (
    !row ||
    typeof row.todo_id !== "number" ||
    typeof row.content_id !== "number" ||
    (expectedTodo !== undefined && row.todo_id !== expectedTodo)
  )
    return;
  const owner = await resolveContentOwner(scope.database, row.content_id);
  assertContentWriteContext(scope);
  return {
    todo: { id: row.todo_id, title: String(row.todo_title ?? "") },
    note: {
      contentId: row.content_id,
      title: owner?.title || String(row.title ?? ""),
      type: owner?.type,
      id: owner?.id,
    },
  };
}

export const manageTaskRelationTool: HostTool = {
  name: "manage_task_relation",
  approvalPolicy: raw => ({ scopeKey: String((raw as Record<string, unknown>).action) }),
  risk: "write",
  description:
    "管理待办与笔记/日程的关联关系：attach_note（待办关联笔记）、detach_note（解除关联）、convert_event_to_todo（日程转为待办）、unlink_schedule（解除日程与待办排期绑定）。",
  inputSchema: objectSchema(
    {
      action: {
        type: "string",
        enum: ["attach_note", "detach_note", "convert_event_to_todo", "unlink_schedule"],
      },
      todoId: { type: "integer", minimum: 1, description: "attach_note 必填的待办 ID" },
      contentId: { type: "integer", minimum: 1, description: "attach_note 必填的 contents.id" },
      noteTitle: { type: "string", description: "attach_note 可选的笔记标题快照" },
      linkId: { type: "integer", minimum: 1, description: "detach_note 必填的关联记录 ID" },
      eventId: {
        type: "integer",
        minimum: 1,
        description: "convert_event_to_todo / unlink_schedule 必填的日程 ID",
      },
      groupId: {
        type: "integer",
        minimum: 1,
        description: "convert_event_to_todo 必填的目标清单 ID",
      },
      priority: { type: "string", enum: [...TODO_PRIORITIES] },
    },
    ["action"]
  ),
  execute: async (input, context) => {
    const action = text(input, "action");
    try {
      const writeContext = await guardTaskWrite(context);
      if (action === "attach_note") {
        const todoId = integer(input, "todoId");
        const contentId = integer(input, "contentId");
        if (!todoId || !contentId) {
          return failure("INVALID_ARGUMENTS", "attach_note 必须提供 todoId 和 contentId");
        }
        const [todo, owner] = await Promise.all([
          tauri.todoGetItemById(todoId, writeContext),
          resolveContentOwner(context.session.databaseName, contentId),
        ]);
        if (!todo) return failure("TASK_NOT_FOUND", `待办 ${todoId} 不存在`);
        const noteTitle = text(input, "noteTitle")?.trim() || owner?.title || `笔记 #${contentId}`;
        assertTaskWrite(context, writeContext);
        const { value: link, undo } = await tauri.todoAssistantChange(
          "attachNote",
          {
            payload: {
              ownerId: todoId,
              contentId,
              title: noteTitle,
              type: owner?.type ?? null,
            },
          },
          writeContext
        );
        assertTaskWrite(context, writeContext);
        const op = recordTaskOperation({
          databaseName: context.session.databaseName,
          toolName: "manage_task_relation",
          generation: writeContext.generation,
          kind: "relation",
          entityId: link.id,
          title: `${todo.title} ⇄ ${noteTitle}`,
          summary: `为待办「${todo.title}」关联笔记「${noteTitle}」`,
          undo,
        });
        refreshTasksAndCalendar();
        return ok({
          success: true,
          action,
          operationId: op.operationId,
          linkId: link.id,
          todo: { id: todo.id, title: todo.title },
          note: {
            contentId,
            title: noteTitle,
            type: owner?.type ?? "card",
            id: owner?.id,
          },
        });
      }

      if (action === "detach_note") {
        const linkId = integer(input, "linkId");
        const todoId = integer(input, "todoId");
        if (!linkId) return failure("INVALID_ARGUMENTS", "detach_note 必须提供 linkId");
        const link = await resolveTaskNoteLink(writeContext, linkId, todoId);
        if (!link) return failure("RELATION_NOT_FOUND", "关联不存在或不属于该待办");
        assertTaskWrite(context, writeContext);
        await tauri.todoAssistantChange(
          "detachNote",
          { id: linkId, ownerId: link.todo.id, contentId: link.note.contentId },
          writeContext
        );
        assertTaskWrite(context, writeContext);
        refreshTasksAndCalendar();
        return ok({ success: true, action, linkId, detached: true, ...link });
      }

      if (action === "convert_event_to_todo") {
        const eventId = integer(input, "eventId");
        const groupId = integer(input, "groupId");
        if (!eventId || !groupId) {
          return failure("INVALID_ARGUMENTS", "convert_event_to_todo 必须提供 eventId 和 groupId");
        }
        const priority = text(input, "priority") as TodoPriority | undefined;
        const groups = await tauri.todoAssistantGroups(writeContext);
        const groupTitle = groups.find(g => g.id === groupId)?.title ?? null;
        assertTaskWrite(context, writeContext);
        const result = await tauri.todoConvertEventToTodo(
          {
            eventId,
            groupId,
            ...(priority && TODO_PRIORITIES.includes(priority) ? { priority } : {}),
          },
          writeContext
        );
        assertTaskWrite(context, writeContext);
        refreshTasksAndCalendar();
        return ok({
          success: true,
          action,
          item: {
            taskRef: String(result.item.id),
            title: result.item.title,
            groupId: String(result.item.groupId),
            group: groupTitle,
            priority: result.item.priority ?? "none",
          },
          event: {
            eventId: String(result.event.id),
            title: result.event.title,
            todoItemId: String(result.item.id),
          },
        });
      }

      if (action === "unlink_schedule") {
        const eventId = integer(input, "eventId");
        if (!eventId) return failure("INVALID_ARGUMENTS", "unlink_schedule 必须提供 eventId");
        assertTaskWrite(context, writeContext);
        const updated = await tauri.todoUnlinkSchedule(eventId, writeContext);
        assertTaskWrite(context, writeContext);
        refreshTasksAndCalendar();
        return ok({
          success: true,
          action,
          event: {
            eventId: String(updated.id),
            title: updated.title,
            calendar: updated.calendarTitle,
          },
        });
      }

      return failure("INVALID_ARGUMENTS", `不支持的关联操作：${String(action)}`);
    } catch (error) {
      return failure("RELATION_ERROR", error instanceof Error ? error.message : String(error));
    }
  },
};

export const getTaskObjectTool: HostTool = {
  name: "get_task_object",
  risk: "read",
  description: "按稳定身份读取单个待办、日程、清单或日历的完整属性（含提醒、周期规则与关联笔记）。",
  inputSchema: objectSchema(
    {
      kind: { type: "string", enum: ["todo", "event", "todo-list", "calendar"] },
      taskRef: { type: "string", description: "kind=todo 时传入" },
      id: { type: "string", description: "kind=event / todo-list / calendar 时传入" },
    },
    ["kind"]
  ),
  execute: async (input, context) => {
    const kind = text(input, "kind");
    const rawId = text(input, "taskRef") ?? text(input, "id");
    const id = rawId ? Number(rawId) : null;
    if (!id || !Number.isSafeInteger(id)) {
      return failure("INVALID_ARGUMENTS", "请提供有效的 taskRef 或 id");
    }
    try {
      if (kind === "todo") {
        const [item, groups, reminders, noteLinks, recurrence] = await Promise.all([
          tauri.todoGetItemById(id),
          tauri.todoListGroups(),
          tauri.reminderList("todo", id).catch(() => []),
          tauri.todoNoteLinkList(id).catch(() => []),
          tauri.todoGetRecurrenceByItem(id).catch(() => null),
        ]);
        if (!item) return failure("TASK_NOT_FOUND", `待办 ${id} 不存在`);
        const groupTitle = groups.find(g => g.id === item.groupId)?.title ?? null;
        return ok({
          success: true,
          kind,
          object: {
            taskRef: String(item.id),
            revision: String(item.updateTime),
            title: item.title,
            completed: item.isCompleted,
            archived: item.isArchived,
            priority: item.priority ?? "none",
            tags: item.tags ?? [],
            groupId: String(item.groupId),
            group: groupTitle,
            dueAt: item.dueAt ?? null,
            reminderOffsets: reminders,
            reminderSummary: formatReminderOffsets(
              reminders,
              undefined,
              dateOnlyReminder(item.dueAt, !!recurrence)
            ),
            recurrence: recurrence
              ? {
                  id: recurrence.id,
                  type: recurrence.type,
                  interval: recurrence.interval,
                  weekdays: recurrence.weekdays ?? [],
                  monthDay: recurrence.monthDay,
                  yearMonth: recurrence.yearMonth,
                  yearDay: recurrence.yearDay,
                  excludeHolidays: recurrence.excludeHolidays,
                  maxOccurrences: recurrence.maxOccurrences,
                  endDate: recurrence.endDate ? localRuleDate(recurrence.endDate) : null,
                  summary: describeRecurrenceRule({
                    type: recurrence.type,
                    interval: recurrence.interval,
                    weekdays: recurrence.weekdays ?? undefined,
                    monthDay: recurrence.monthDay ?? undefined,
                    yearMonth: recurrence.yearMonth ?? undefined,
                    yearDay: recurrence.yearDay ?? undefined,
                    excludeHolidays: recurrence.excludeHolidays,
                  }),
                }
              : null,
            noteLinks: await Promise.all(
              noteLinks.map(async l => ({
                linkId: l.id,
                contentId: l.contentId,
                title: l.title,
                type: l.type ?? null,
                entity: await resolveContentOwner(context.session.databaseName, l.contentId),
              }))
            ),
          },
        });
      }
      if (kind === "event") {
        const [event, reminders, noteLinks] = await Promise.all([
          tauri.calendarEventGetById(id),
          tauri.reminderList("event", id).catch(() => []),
          tauri.calendarNoteLinkList(id).catch(() => []),
        ]);
        return ok({
          success: true,
          kind,
          object: {
            eventId: String(event.id),
            revision: String(event.updateTime),
            title: event.title,
            allDay: event.allDay,
            startDate: event.startDate,
            endDate: event.endDate ?? event.startDate,
            startTime: event.startTime,
            endTime: event.endTime,
            calendarId: String(event.calendarId),
            calendar: event.calendarTitle,
            location: event.location ?? null,
            todoItemId: event.todoItemId != null ? String(event.todoItemId) : null,
            reminderOffsets: reminders,
            reminderSummary: formatReminderOffsets(reminders, undefined, event.allDay),
            noteLinks: await Promise.all(
              noteLinks.map(async l => ({
                linkId: l.id,
                contentId: l.contentId,
                title: l.title,
                type: l.type ?? null,
                entity: await resolveContentOwner(context.session.databaseName, l.contentId),
              }))
            ),
          },
        });
      }
      if (kind === "todo-list") {
        const groups = await tauri.todoAssistantGroups(await guardTaskWrite(context));
        const found = groups.find(g => g.id === id);
        if (!found) return failure("DIRECTORY_NOT_FOUND", `待办清单 ${id} 不存在`);
        return ok({ success: true, kind, object: found });
      }
      if (kind === "calendar") {
        const calendars = await tauri.calendarGetAll();
        const found = calendars.find(c => c.id === id);
        if (!found) return failure("DIRECTORY_NOT_FOUND", `日历 ${id} 不存在`);
        return ok({ success: true, kind, object: found });
      }
      return failure("INVALID_ARGUMENTS", `不支持的 kind：${String(kind)}`);
    } catch (error) {
      return failure("OBJECT_QUERY_FAILED", error instanceof Error ? error.message : String(error));
    }
  },
};

export const queryTodoOccurrenceStatesTool: HostTool = {
  name: "query_todo_occurrence_states",
  risk: "read",
  description: "分页读取周期待办已持久化的实例状态（已完成 / 已跳过 / 已改期），不展开无限序列。",
  inputSchema: objectSchema(
    {
      taskRef: { type: "string", description: "周期待办 taskRef" },
      pageSize: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["taskRef"]
  ),
  execute: async (input, context) => {
    const todoId = Number(text(input, "taskRef"));
    if (!Number.isSafeInteger(todoId) || todoId <= 0) {
      return failure("INVALID_ARGUMENTS", "taskRef 无效");
    }
    const scope = await guardTaskWrite(context);
    const [item, statesMap] = await Promise.all([
      tauri.todoGetItemById(todoId, scope),
      tauri.todoGetAssistantStates([todoId], scope),
    ]);
    if (!item) return failure("TASK_NOT_FOUND", `待办 ${todoId} 不存在`);
    const stateEntry = statesMap[String(todoId)] ?? { segments: [], occurrenceState: {} };
    const entries = Object.entries(stateEntry.occurrenceState ?? {})
      .map(([compositeKey, val]) => {
        const slash = compositeKey.lastIndexOf("/");
        const seriesId = slash > 0 ? compositeKey.slice(0, slash) : "default";
        const occurrenceDate = slash > 0 ? compositeKey.slice(slash + 1) : compositeKey;
        const status = val.skipped
          ? "skipped"
          : val.completedAt
            ? "completed"
            : val.scheduledAt
              ? "rescheduled"
              : "active";
        return {
          seriesId,
          occurrenceDate,
          status,
          completedAt: val.completedAt ?? null,
          skipped: Boolean(val.skipped),
          scheduledAt: val.scheduledAt ?? null,
        };
      })
      .sort((a, b) => a.occurrenceDate.localeCompare(b.occurrenceDate));
    const pageSize = Math.min(Math.max(integer(input, "pageSize") ?? 30, 1), 100);
    return ok({
      success: true,
      taskRef: String(todoId),
      title: item.title,
      segments: stateEntry.segments ?? [],
      total: entries.length,
      items: entries.slice(-pageSize),
    });
  },
};

export const setTodoRecurrenceTool: HostTool = {
  name: "set_todo_recurrence",
  risk: "write",
  description:
    "从 effectiveDate 起为待办设置、修改或停止重复规则（rule=null 停止并保留历史完成记录）。须带待办 revision。effectiveDate 不得晚于今天，首次重复可用 rule.startDate 指定未来日期。",
  inputSchema: objectSchema(
    {
      taskRef: { type: "string" },
      revision: { type: "string" },
      effectiveDate: { type: "string", description: "YYYY-MM-DD，只支持今天或更早生效" },
      rule: { anyOf: [recurrenceRuleSchema, { type: "null" }] },
    },
    ["taskRef", "revision", "effectiveDate", "rule"]
  ),
  execute: async (input, context) => {
    const todoId = Number(text(input, "taskRef"));
    if (!Number.isSafeInteger(todoId) || todoId <= 0) {
      return failure("TASK_NOT_FOUND", "taskRef 无效");
    }
    const effectiveDate = text(input, "effectiveDate")?.trim() ?? "";
    const startEpoch = parseDateEpoch(effectiveDate);
    if (startEpoch !== null && startEpoch > Date.now())
      return failure(
        "INVALID_ARGUMENTS",
        "effectiveDate 不得晚于今天，首次重复可用 rule.startDate 指定未来日期"
      );
    if (!DATE_RE.test(effectiveDate) || startEpoch === null) {
      return failure("INVALID_ARGUMENTS", "effectiveDate 须为 YYYY-MM-DD");
    }
    let writeContext;
    try {
      writeContext = await guardTaskWrite(context);
    } catch (error) {
      return failure("DATABASE_REPLACED", error instanceof Error ? error.message : String(error));
    }
    const item = await tauri.todoGetItemById(todoId, writeContext);
    assertContentWriteContext(writeContext);
    if (!item) return failure("TASK_NOT_FOUND", `待办 ${todoId} 不存在`);
    const revision = text(input, "revision");
    if (!revision || revision !== String(item.updateTime)) {
      return failure("TASK_REVISION_CONFLICT", "待办已被修改，请先重新查询最新版本");
    }

    const existing = item.recurrence;
    const beforeSummary = existing
      ? describeRecurrenceRule({
          type: existing.type,
          interval: existing.interval,
          weekdays: existing.weekdays ?? undefined,
          monthDay: existing.monthDay ?? undefined,
          yearMonth: existing.yearMonth ?? undefined,
          yearDay: existing.yearDay ?? undefined,
          excludeHolidays: existing.excludeHolidays,
        })
      : describeRecurrenceRule(null);

    const rule = input.rule as RecurrenceRuleInput | null;
    if (rule !== null && (!rule || !RECURRENCE_TYPES.includes(rule.type))) {
      return failure("INVALID_ARGUMENTS", "rule.type 无效");
    }
    const startDate =
      rule?.startDate === undefined
        ? startEpoch
        : typeof rule.startDate === "string"
          ? parseDateEpoch(rule.startDate)
          : null;
    const endDate = typeof rule?.endDate === "string" ? parseDateEpoch(rule.endDate) : null;
    if (startDate === null || (rule?.endDate != null && endDate === null)) {
      return failure("INVALID_ARGUMENTS", "规则起止日期须为 YYYY-MM-DD");
    }
    assertContentWriteContext(writeContext);
    context.signal.throwIfAborted();
    try {
      const updated = await tauri.todoSetAssistantRecurrence(
        {
          todoId,
          expectedRevision: item.updateTime,
          effectiveDate,
          rule: rule && { ...rule, todoItemId: todoId, startDate, endDate },
        },
        writeContext
      );
      assertTaskWrite(context, writeContext);
      refreshTasksAndCalendar();
      return ok(
        {
          success: true,
          taskRef: String(todoId),
          title: item.title,
          revision: String(updated.revision),
          effectiveDate,
          stopped: rule === null,
          rule,
          recurrenceSummary: describeRecurrenceRule(rule),
        },
        { before: { recurrenceSummary: beforeSummary } }
      );
    } catch (error) {
      return recurrenceFailure(error);
    }
  },
};

function recurrenceFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = ["TASK_REVISION_CONFLICT", "DATABASE_REPLACED", "TASK_NOT_FOUND"].find(value =>
    message.includes(value)
  );
  return failure(
    code ??
      (message.includes("INVALID_ARGUMENT") ? "INVALID_ARGUMENTS" : "OCCURRENCE_UPDATE_FAILED"),
    message
  );
}

export const updateTodoOccurrenceTool: HostTool = {
  name: "update_todo_occurrence",
  risk: "write",
  description:
    "仅对周期待办的某一次实例（occurrenceDate）执行 skip（跳过）/ restore（恢复）/ reschedule（单次改期）/ patch，不改变后续重复规律。",
  inputSchema: objectSchema(
    {
      taskRef: { type: "string" },
      revision: { type: "string" },
      seriesId: { type: "string", description: "指定原始实例所属的规则分段" },
      occurrenceDate: { type: "string", description: "原始实例日期 YYYY-MM-DD" },
      action: { type: "string", enum: ["skip", "restore", "reschedule", "patch"] },
      scheduledAt: {
        anyOf: [{ type: "string", pattern: DATE_RE.source }, { type: "null" }],
        description: "仅支持 YYYY-MM-DD，reschedule 必填，patch 传 null 清除改期",
      },
      completed: { type: "boolean" },
      skipped: { type: "boolean" },
    },
    ["taskRef", "revision", "occurrenceDate", "action"]
  ),
  execute: async (input, context) => {
    const todoId = Number(text(input, "taskRef"));
    if (!Number.isSafeInteger(todoId) || todoId <= 0) {
      return failure("TASK_NOT_FOUND", "taskRef 无效");
    }
    const occurrenceDate = text(input, "occurrenceDate")?.trim() ?? "";
    if (!DATE_RE.test(occurrenceDate) || parseDateEpoch(occurrenceDate) === null) {
      return failure("INVALID_ARGUMENTS", "occurrenceDate 须为 YYYY-MM-DD");
    }
    const action = text(input, "action") as "skip" | "restore" | "reschedule" | "patch" | undefined;
    if (!action || !["skip", "restore", "reschedule", "patch"].includes(action)) {
      return failure("INVALID_ARGUMENTS", "action 无效");
    }
    const { scheduledAt } = input;
    if (
      input.seriesId !== undefined &&
      (typeof input.seriesId !== "string" || !input.seriesId.trim())
    ) {
      return failure("INVALID_ARGUMENTS", "seriesId 无效");
    }
    if (
      (action === "reschedule" && scheduledAt == null) ||
      (scheduledAt != null &&
        (typeof scheduledAt !== "string" ||
          !DATE_RE.test(scheduledAt) ||
          parseDateEpoch(scheduledAt) === null))
    ) {
      return failure("INVALID_ARGUMENTS", "scheduledAt 仅支持 YYYY-MM-DD");
    }
    let writeContext;
    try {
      writeContext = await guardTaskWrite(context);
    } catch (error) {
      return failure("DATABASE_REPLACED", error instanceof Error ? error.message : String(error));
    }
    const item = await tauri.todoGetItemById(todoId, writeContext);
    assertContentWriteContext(writeContext);
    if (!item) return failure("TASK_NOT_FOUND", `待办 ${todoId} 不存在`);
    const revision = text(input, "revision");
    if (!revision || revision !== String(item.updateTime)) {
      return failure("TASK_REVISION_CONFLICT", "待办已被修改，请先重新查询最新版本");
    }

    assertContentWriteContext(writeContext);
    context.signal.throwIfAborted();
    try {
      const updated = await tauri.todoUpdateOccurrenceOverride(
        {
          todoId,
          expectedRevision: item.updateTime,
          occurrenceDate,
          action,
          ...(typeof input.seriesId === "string" ? { seriesId: input.seriesId } : {}),
          ...(scheduledAt !== undefined ? { scheduledAt } : {}),
          ...(typeof input.completed === "boolean" ? { completed: input.completed } : {}),
          ...(typeof input.skipped === "boolean" ? { skipped: input.skipped } : {}),
        },
        writeContext
      );
      assertTaskWrite(context, writeContext);
      const op = recordTaskOperation({
        databaseName: context.session.databaseName,
        generation: writeContext.generation,
        toolName: "update_todo_occurrence",
        kind: "recurrence",
        entityId: todoId,
        title: item.title,
        summary: `${action} ${occurrenceDate} 实例`,
        undo: {
          type: "restore_occurrence",
          entityId: todoId,
          expectedRevision: String(updated.revision),
          before: updated.before,
        },
      });
      refreshTasksAndCalendar();
      return ok({
        success: true,
        operationId: op.operationId,
        taskRef: String(todoId),
        title: item.title,
        occurrenceDate,
        action,
        seriesId: updated.seriesId,
        revision: String(updated.revision),
        state: updated.state,
      });
    } catch (error) {
      return recurrenceFailure(error);
    }
  },
};

export const queryTaskOperationsTool: HostTool = {
  name: "query_task_operations",
  risk: "read",
  description: "查询近期 AI 待办/日程操作回执与撤销状态，用于定位可撤销的 operationId。",
  inputSchema: objectSchema({
    operationId: { type: "string" },
    toolName: { type: "string" },
    pageSize: { type: "integer", minimum: 1, maximum: 100 },
  }),
  execute: async (input, context) => {
    const items = listTaskOperations(await guardTaskWrite(context), {
      operationId: text(input, "operationId"),
      toolName: text(input, "toolName"),
      limit: integer(input, "pageSize"),
    });
    return ok({
      success: true,
      total: items.length,
      items: items.map(item => ({
        operationId: item.operationId,
        toolName: item.toolName,
        kind: item.kind,
        entityId: String(item.entityId),
        title: item.title,
        summary: item.summary,
        createdAt: item.createdAt,
        undone: item.undone,
        canUndo: !item.undone && Boolean(item.undo),
      })),
    });
  },
};

export const undoTaskOperationTool: HostTool = {
  name: "undo_task_operation",
  approvalPolicy: () => ({ forceAsk: true, allowSession: false }),
  risk: "write",
  description:
    "按 operationId 撤销此前的 AI 待办或日程写入；若对象随后被用户手工修改过，会返回 UNDO_CONFLICT 拒绝覆盖。",
  inputSchema: objectSchema(
    {
      operationId: {
        type: "string",
        description: "从先前写入结果或 query_task_operations 取得的回执 ID",
      },
    },
    ["operationId"]
  ),
  execute: async (input, context) => {
    const operationId = text(input, "operationId")?.trim();
    if (!operationId) return failure("INVALID_ARGUMENTS", "operationId 不能为空");
    const result = await executeTaskOperationUndo(context, operationId);
    if (!result.ok) return failure(result.code, result.message);
    refreshTasksAndCalendar();
    return ok({
      success: true,
      operationId,
      restoredKind: result.record.kind,
      toolName: result.record.toolName,
      deleted: result.deleted,
      entityId: String(result.record.entityId),
      title: result.record.title,
      restoredSummary: result.restoredSummary,
    });
  },
};

export const TASK_COMPLETION_TOOLS: readonly HostTool[] = [
  queryTaskDirectoriesTool,
  manageTaskDirectoryTool,
  manageTaskRelationTool,
  getTaskObjectTool,
  queryTodoOccurrenceStatesTool,
  setTodoRecurrenceTool,
  updateTodoOccurrenceTool,
  queryTaskOperationsTool,
  undoTaskOperationTool,
];
