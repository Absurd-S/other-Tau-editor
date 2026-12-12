// 待办与日程工具：与桌面同名同义，支持独立待办、周期任务、正文待办、提醒与操作回滚。

import * as tauri from "../tauri";
import { invalidateCalendarQueries } from "../../features/calendar/cache";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import type { TodoItem, TodoPriority } from "../../types";
import { TODO_PRIORITIES } from "../../types";
import type { CalendarEvent } from "../../features/calendar/types";
import { TASK_COMPLETION_TOOLS, recurrenceRuleSchema } from "./taskCompletionTools";
import {
  dateOnlyReminder,
  describeRecurrenceRule,
  formatReminderOffsets,
  type RecurrenceRuleInput,
} from "./taskLabels";
import { assertTaskWrite, guardTaskWrite, recordTaskOperation } from "./taskOperationLog";
import type { ContentWriteContext } from "../content-write-context";
import { resolveContentOwner } from "./readTools";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = { type: "string", description: "YYYY-MM-DD" };
const time = {
  type: "string",
  description: "本地时间：YYYY-MM-DD（全天）或 YYYY-MM-DDTHH:mm（定时）",
};
const prioritySchema = {
  type: "string",
  enum: [...TODO_PRIORITIES],
  description: "优先级：none / low / medium / high",
};
const tagsSchema = {
  type: "array",
  items: { type: "string", maxLength: 64 },
  maxItems: 50,
  description: "标签文本数组",
};
const reminderOffsetsSchema = {
  type: "array",
  items: { type: "integer", minimum: -86399999, maximum: Number.MAX_SAFE_INTEGER },
  maxItems: 10,
  description:
    "提醒偏移毫秒数组。定时事项用非负提前量，900000=提前15分钟。全天按当天零点计算，-32400000=当天09:00。周期待办仅支持当天时刻（-86399999 至 0）。",
};

function parseReminderOffsets(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v));
}

function parsePriority(value: unknown): TodoPriority | undefined {
  if (typeof value !== "string") return undefined;
  return TODO_PRIORITIES.includes(value as TodoPriority) ? (value as TodoPriority) : undefined;
}

function parseTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string");
}

function prevLocalDay(dayMs: number): number {
  const d = new Date(dayMs);
  d.setDate(d.getDate() - 1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function refreshTodos() {
  const qc = getQueryClient();
  void qc.invalidateQueries({ queryKey: ["todo"] });
  void qc.invalidateQueries({ queryKey: ["docTasks"] });
  void qc.invalidateQueries({ queryKey: ["reminders"] });
  void invalidateCalendarQueries();
}

/** 解析本地时间：返回当天 00:00 的毫秒与当天分钟数（全天时为 null） */
export function parseLocal(value: string): { day: number; minutes: number | null } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const [, y, m, d, hh, mm] = match;
  const day = new Date(Number(y), Number(m) - 1, Number(d));
  if (day.getMonth() !== Number(m) - 1 || day.getDate() !== Number(d)) return null;
  const minutes = hh === undefined ? null : Number(hh) * 60 + Number(mm);
  if (minutes !== null && (Number(mm) >= 60 || minutes < 0 || minutes >= 24 * 60)) return null;
  return { day: day.getTime(), minutes };
}

const toEpoch = (value: string) => {
  const parsed = parseLocal(value);
  return parsed ? parsed.day + (parsed.minutes ?? 0) * 60_000 : null;
};

const pad = (value: number) => String(value).padStart(2, "0");
function formatLocal(epoch: number | null | undefined, withTime = true) {
  if (epoch == null) return null;
  const d = new Date(epoch);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return withTime && (d.getHours() || d.getMinutes())
    ? `${day}T${pad(d.getHours())}:${pad(d.getMinutes())}`
    : day;
}
const minutesText = (minutes: number | null) =>
  minutes === null ? null : `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/** 版本：桌面以 revision 防止覆盖他人修改，手机端用 updateTime 承担同一语义 */
const revisionOf = (item: { updateTime: number }) => String(item.updateTime);

export function todoView(item: TodoItem, groups: Map<number, string>, reminderOffsets?: number[]) {
  const recurrence = item.recurrence
    ? {
        type: item.recurrence.type,
        interval: item.recurrence.interval,
        weekdays: item.recurrence.weekdays ?? undefined,
        monthDay: item.recurrence.monthDay ?? undefined,
        yearMonth: item.recurrence.yearMonth ?? undefined,
        yearDay: item.recurrence.yearDay ?? undefined,
        excludeHolidays: item.recurrence.excludeHolidays,
        endDate: formatLocal(item.recurrence.endDate, false),
        maxOccurrences: item.recurrence.maxOccurrences,
      }
    : undefined;
  const recurrenceSummary = recurrence ? describeRecurrenceRule(recurrence) : undefined;
  const reminderSummary = reminderOffsets?.length
    ? formatReminderOffsets(reminderOffsets, undefined, dateOnlyReminder(item.dueAt, !!recurrence))
    : undefined;
  return {
    taskRef: String(item.id),
    revision: revisionOf(item),
    title: item.title,
    completed: item.isCompleted,
    archived: item.isArchived,
    priority: item.priority ?? "none",
    tags: item.tags ?? [],
    dueAt: formatLocal(item.dueAt),
    startAt: formatLocal(item.startAt),
    groupId: String(item.groupId),
    group: groups.get(item.groupId) ?? null,
    parentRef: item.parentId === null ? null : String(item.parentId),
    recurring: !!item.recurrence,
    ...(recurrenceSummary ? { recurrenceSummary, recurrence } : {}),
    ...(reminderOffsets ? { reminderOffsets } : {}),
    ...(reminderSummary ? { reminderSummary } : {}),
    source: "todo",
  };
}

export function eventView(event: CalendarEvent, reminderOffsets?: number[]) {
  const start = formatLocal(event.startDate, false)!;
  const end = formatLocal(event.endDate ?? event.startDate, false)!;
  const reminderSummary = reminderOffsets?.length
    ? formatReminderOffsets(reminderOffsets, undefined, event.allDay)
    : undefined;
  return {
    eventId: String(event.id),
    revision: String(event.updateTime),
    title: event.title,
    allDay: event.allDay,
    start: event.allDay ? start : `${start}T${minutesText(event.startTime)}`,
    end: event.allDay ? end : `${end}T${minutesText(event.endTime ?? event.startTime)}`,
    calendarId: String(event.calendarId),
    calendar: event.calendarTitle,
    ...(event.location ? { location: event.location } : {}),
    ...(event.todoItemId != null ? { todoItemId: String(event.todoItemId) } : {}),
    ...(reminderOffsets ? { reminderOffsets } : {}),
    ...(reminderSummary ? { reminderSummary } : {}),
    system: event.isInSystemEvent,
  };
}

async function loadTodos(includeArchived = false) {
  const [groups, items] = await Promise.all([
    tauri.todoListGroups(),
    tauri.todoListItemsByType({ type: "all", includeArchived }),
  ]);
  return { groups: new Map(groups.map(group => [group.id, group.title])), items };
}

async function findTodo(input: Record<string, unknown>, scope: ContentWriteContext) {
  const id = Number(text(input, "taskRef"));
  if (!Number.isSafeInteger(id)) return { error: failure("TASK_NOT_FOUND", "taskRef 无效") };
  const [groupsList, item] = await Promise.all([
    tauri.todoAssistantGroups(scope),
    tauri.todoGetItemById(id, scope),
  ]);
  const groups = new Map(groupsList.map(group => [group.id, group.title]));
  if (!item)
    return { error: failure("TASK_NOT_FOUND", "待办不存在或已删除", { taskRef: String(id) }) };
  const revision = text(input, "revision");
  if (revision !== revisionOf(item))
    return {
      error: failure("TASK_REVISION_CONFLICT", "待办已被修改，请先用 query_todos 取得最新版本", {
        current: todoView(item, groups),
      }),
    };
  return { item, groups };
}

export const queryTodosTool: HostTool = {
  name: "query_todos",
  risk: "read",
  description:
    "查询独立待办、周期待办及笔记正文待办（source=document），返回可操作身份（taskRef）和版本（revision）。复杂聚合用 sql_query。",
  inputSchema: objectSchema({
    source: {
      type: "string",
      enum: ["all", "todo", "document"],
      description: "来源筛选：todo 独立待办（默认），document 笔记正文勾选框待办，all 两者一起",
    },
    contentId: { type: "integer", minimum: 1, description: "限定正文待办所属 contents.id" },
    keyword: { type: "string", description: "标题或标签关键词" },
    completed: { type: "boolean", description: "按完成状态筛选" },
    archived: { type: "boolean", description: "是否包含归档，默认 false" },
    groupId: { type: "string", description: "清单 id" },
    priority: prioritySchema,
    tags: tagsSchema,
    overdue: { type: "boolean", description: "只看已过期未完成" },
    start: { ...date, description: "截止日期下限（含），YYYY-MM-DD" },
    end: { ...date, description: "截止日期上限（含），YYYY-MM-DD" },
    sort: { type: "string", enum: ["dueAt", "updatedAt", "title"] },
    pageSize: { type: "integer", minimum: 1, maximum: 100 },
  }),
  execute: async input => {
    const source = text(input, "source") ?? (integer(input, "contentId") ? "document" : "todo");
    const keyword = text(input, "keyword")?.trim().toLowerCase();
    const contentIdFilter = integer(input, "contentId");
    const pageSize = Math.min(Math.max(integer(input, "pageSize") ?? 50, 1), 100);

    const loadDocTasks = async () => {
      const raw = await tauri.docTasksList();
      return raw
        .filter(doc => {
          if (contentIdFilter && doc.contentId !== contentIdFilter) return false;
          if (typeof input.completed === "boolean" && doc.checked !== input.completed) return false;
          if (
            keyword &&
            !doc.title.toLowerCase().includes(keyword) &&
            !doc.sourceTitle.toLowerCase().includes(keyword)
          ) {
            return false;
          }
          return true;
        })
        .map(doc => ({
          taskRef: `doc:${doc.contentId}:${doc.taskId}`,
          taskId: doc.taskId,
          contentId: doc.contentId,
          title: doc.title,
          completed: doc.checked,
          source: "document" as const,
          sourceKind: doc.sourceKind,
          sourceId: doc.sourceId,
          sourceTitle: doc.sourceTitle,
        }));
    };

    if (source === "document") {
      const docItems = await loadDocTasks();
      return ok({
        success: true,
        source: "document",
        total: docItems.length,
        items: docItems.slice(0, pageSize),
        truncated: docItems.length > pageSize,
      });
    }

    const { groups, items } = await loadTodos(input.archived === true);
    const wantedPriority = parsePriority(input.priority);
    const wantedTags = parseTags(input.tags) ?? [];
    const start = text(input, "start");
    const end = text(input, "end");
    const startAt = start && DATE.test(start) ? toEpoch(start) : null;
    const endAt = end && DATE.test(end) ? toEpoch(end)! + 86_400_000 - 1 : null;
    const now = Date.now();
    const groupId = Number(text(input, "groupId"));
    let list = items.filter(item => {
      if (input.archived !== true && item.isArchived) return false;
      if (typeof input.completed === "boolean" && item.isCompleted !== input.completed)
        return false;
      if (
        keyword &&
        !item.title.toLowerCase().includes(keyword) &&
        !(item.tags ?? []).some(tag => tag.toLowerCase().includes(keyword))
      )
        return false;
      if (Number.isSafeInteger(groupId) && text(input, "groupId") && item.groupId !== groupId)
        return false;
      if (wantedPriority && (item.priority ?? "none") !== wantedPriority) return false;
      if (wantedTags.length > 0 && !wantedTags.every(tag => (item.tags ?? []).includes(tag)))
        return false;
      if (input.overdue === true && (item.isCompleted || !item.dueAt || item.dueAt >= now))
        return false;
      if (startAt !== null && (!item.dueAt || item.dueAt < startAt)) return false;
      if (endAt !== null && (!item.dueAt || item.dueAt > endAt)) return false;
      return true;
    });
    const sort = text(input, "sort") ?? "dueAt";
    list = [...list].sort((a, b) =>
      sort === "title"
        ? a.title.localeCompare(b.title)
        : sort === "updatedAt"
          ? b.updateTime - a.updateTime
          : (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)
    );
    const todoViews = list.slice(0, pageSize).map(item => todoView(item, groups));
    const docItems = source === "all" ? await loadDocTasks() : [];
    const combined = source === "all" ? [...todoViews, ...docItems].slice(0, pageSize) : todoViews;
    return ok({
      success: true,
      source,
      total: list.length + docItems.length,
      items: combined,
      truncated: list.length + docItems.length > pageSize,
      groups: [...groups].map(([id, title]) => ({ groupId: String(id), title })),
    });
  },
};

const queryCalendarEventsTool: HostTool = {
  name: "query_calendar_events",
  risk: "read",
  description: "查询日期窗口内的日程，返回 eventId 与版本；系统日程（由待办同步）只读。",
  inputSchema: objectSchema(
    {
      start: { ...date, description: "开始日期（含），YYYY-MM-DD" },
      end: { ...date, description: "结束日期（含），YYYY-MM-DD" },
      calendarIds: { type: "array", items: { type: "string" }, maxItems: 100 },
    },
    ["start", "end"]
  ),
  execute: async input => {
    const start = toEpoch(text(input, "start") ?? "");
    const end = toEpoch(text(input, "end") ?? "");
    if (start === null || end === null || end < start)
      return failure("INVALID_RANGE", "start/end 须为 YYYY-MM-DD，且 end 不早于 start");
    const calendars = await tauri.calendarGetAll();
    const wanted = Array.isArray(input.calendarIds) ? new Set(input.calendarIds.map(String)) : null;
    const calendarIds = calendars
      .filter(calendar => !wanted || wanted.has(String(calendar.id)))
      .map(calendar => calendar.id);
    const events = await tauri.calendarEventGetByDateRange({
      startDate: start,
      endDate: end,
      calendarIds,
      timeZone: tauri.localTimeZone(),
    });
    return ok({
      success: true,
      total: events.length,
      events: events.slice(0, 100).map(event => eventView(event)),
      calendars: calendars.map(calendar => ({
        calendarId: String(calendar.id),
        title: calendar.title,
        system: calendar.isInSystemGroup,
      })),
    });
  },
};

export const createTodoTool: HostTool = {
  name: "create_todo",
  risk: "write",
  description:
    "创建独立待办，可设截止时间、优先级、标签、提醒（reminderOffsets）与周期规则（recurrence）。",
  inputSchema: objectSchema(
    {
      title: { type: "string", maxLength: 500 },
      groupId: {
        type: "string",
        description: "清单 id，缺省为第一个清单；用 query_todos 返回的 groups 取得",
      },
      parentRef: { type: "string", description: "父待办 taskRef，创建子待办时填" },
      dueAt: { ...time, description: "截止时间，" + time.description },
      priority: prioritySchema,
      tags: tagsSchema,
      reminderOffsets: reminderOffsetsSchema,
      recurrence: recurrenceRuleSchema,
    },
    ["title"]
  ),
  execute: async (input, context) => {
    const title = text(input, "title")?.trim();
    if (!title) return failure("INVALID_TITLE", "标题不能为空");
    const writeContext = await guardTaskWrite(context);
    const groups = await tauri.todoAssistantGroups(writeContext, false);
    const usable = groups.filter(group => !group.isArchived && !group.isSystem);
    const groupId = text(input, "groupId")
      ? Number(text(input, "groupId"))
      : (usable[0]?.id ?? groups[0]?.id);
    if (!groups.some(group => group.id === groupId))
      return failure("GROUP_NOT_FOUND", "清单不存在", {
        groups: usable.map(group => ({ groupId: String(group.id), title: group.title })),
      });
    const dueText = text(input, "dueAt");
    const dueAt = dueText ? toEpoch(dueText) : null;
    if (dueText && dueAt === null) return failure("INVALID_TIME", "dueAt 格式无效");
    const priority = parsePriority(input.priority);
    if (input.priority !== undefined && !priority)
      return failure("INVALID_PRIORITY", "priority 必须是 none / low / medium / high");
    const tags = parseTags(input.tags);
    const reminderOffsets = parseReminderOffsets(input.reminderOffsets);
    const recurrence =
      input.recurrence && typeof input.recurrence === "object"
        ? (input.recurrence as RecurrenceRuleInput)
        : undefined;
    const parent = text(input, "parentRef") ? Number(text(input, "parentRef")) : null;
    if (parent !== null && (!Number.isSafeInteger(parent) || parent <= 0))
      return failure("INVALID_PARENT", "父待办 ID 无效");
    const payload = {
      groupId: groupId!,
      parentId: parent,
      title,
      type: recurrence ? "recurring" : dueAt != null ? "deadline" : "normal",
      dueAt,
      ...(priority ? { priority } : {}),
      ...(tags ? { tags } : {}),
      descriptionCount: 0,
    } as const;
    let rule;
    if (recurrence) {
      const startEpoch =
        (recurrence.startDate ? toEpoch(recurrence.startDate) : null) ??
        dueAt ??
        new Date(new Date().setHours(0, 0, 0, 0)).getTime();
      const endEpoch = recurrence.endDate ? toEpoch(recurrence.endDate) : null;
      if (
        (recurrence.startDate !== undefined && !parseLocal(recurrence.startDate)) ||
        (recurrence.endDate != null && !parseLocal(recurrence.endDate))
      ) {
        return failure("INVALID_TIME", "周期日期格式无效");
      }
      rule = {
        todoItemId: 0,
        type: recurrence.type,
        interval: recurrence.interval ?? 1,
        weekdays: recurrence.weekdays ?? null,
        monthDay: recurrence.monthDay ?? null,
        yearMonth: recurrence.yearMonth ?? null,
        yearDay: recurrence.yearDay ?? null,
        excludeHolidays: recurrence.excludeHolidays ?? false,
        startDate: startEpoch,
        endDate: endEpoch,
        maxOccurrences: recurrence.maxOccurrences ?? null,
      };
    }
    assertTaskWrite(context, writeContext);
    const {
      value: { item: created, reminders },
      undo,
    } = await tauri.todoAssistantChange(
      "createTodo",
      { payload, recurrence: rule, reminders: reminderOffsets },
      writeContext
    );
    assertTaskWrite(context, writeContext);
    const op = recordTaskOperation({
      databaseName: writeContext.database,
      generation: writeContext.generation,
      toolName: "create_todo",
      kind: "todo",
      entityId: created.id,
      title: created.title,
      summary: `新建待办「${created.title}」`,
      undo,
    });
    refreshTodos();
    const map = new Map(groups.map(group => [group.id, group.title]));
    return ok({
      success: true,
      operation: "create_todo",
      operationId: op.operationId,
      item: todoView(created, map, reminders),
    });
  },
};

export const updateTodoTool: HostTool = {
  name: "update_todo",
  risk: "write",
  description:
    "修改待办标题、截止时间、优先级、标签或提醒（reminderOffsets）。省略不改，dueAt=null 清空。须带 query_todos 返回的 revision。",
  inputSchema: objectSchema(
    {
      taskRef: { type: "string" },
      revision: { type: "string" },
      patch: objectSchema({
        title: { type: "string", maxLength: 500 },
        dueAt: { anyOf: [time, { type: "null" }] },
        priority: prioritySchema,
        tags: tagsSchema,
        reminderOffsets: reminderOffsetsSchema,
      }),
    },
    ["taskRef", "revision", "patch"]
  ),
  execute: async (input, context) => {
    const writeContext = await guardTaskWrite(context);
    const found = await findTodo(input, writeContext);
    if (found.error) return found.error;
    const patch = (input.patch ?? {}) as Record<string, unknown>;
    const next: Parameters<typeof tauri.todoUpdateItem>[0] = { id: found.item.id };
    if (typeof patch.title === "string") {
      if (!patch.title.trim()) return failure("INVALID_TITLE", "标题不能为空");
      next.title = patch.title.trim();
    }
    if (patch.dueAt === null) {
      next.dueAt = null;
      if (found.item.type === "deadline") next.type = "normal";
    } else if (typeof patch.dueAt === "string") {
      const dueAt = toEpoch(patch.dueAt);
      if (dueAt === null) return failure("INVALID_TIME", "dueAt 格式无效");
      next.dueAt = dueAt;
      if (found.item.type === "normal") next.type = "deadline";
    }
    if (patch.priority !== undefined) {
      const priority = parsePriority(patch.priority);
      if (!priority)
        return failure("INVALID_PRIORITY", "priority 必须是 none / low / medium / high");
      next.priority = priority;
    }
    if (patch.tags !== undefined) {
      const tags = parseTags(patch.tags);
      if (!tags) return failure("INVALID_TAGS", "tags 必须是字符串数组");
      next.tags = tags;
    }
    const reminderOffsets = parseReminderOffsets(patch.reminderOffsets);
    assertTaskWrite(context, writeContext);
    const {
      value: { item: updated, reminders },
      undo,
    } = await tauri.todoAssistantChange(
      "updateTodo",
      { payload: next, expectedRevision: found.item.updateTime, reminders: reminderOffsets },
      writeContext
    );
    assertTaskWrite(context, writeContext);
    const op = recordTaskOperation({
      databaseName: writeContext.database,
      generation: writeContext.generation,
      toolName: "update_todo",
      kind: "todo",
      entityId: found.item.id,
      title: updated.title,
      summary: `修改待办「${updated.title}」`,
      undo,
    });
    refreshTodos();
    return ok(
      {
        success: true,
        operation: "update_todo",
        operationId: op.operationId,
        item: todoView(updated, found.groups, reminders),
      },
      { before: todoView(found.item, found.groups, undo.before.reminders) }
    );
  },
};

export const setTodoCompletedTool: HostTool = {
  name: "set_todo_completed",
  risk: "write",
  description:
    "完成或恢复待办。独立与周期待办须传查询返回的 revision，周期单次实例另须传 occurrence（YYYY-MM-DD）。笔记正文待办传 taskRef=doc:<contentId>:<taskId>。",
  inputSchema: objectSchema(
    {
      taskRef: { type: "string" },
      revision: { type: "string" },
      completed: { type: "boolean" },
      occurrence: { type: "string", description: "周期任务单次实例日期 YYYY-MM-DD" },
    },
    ["taskRef", "completed"]
  ),
  execute: async (input, context) => {
    if (typeof input.completed !== "boolean") return failure("INVALID_INPUT", "completed 必填");
    const writeContext = await guardTaskWrite(context);
    const rawRef = text(input, "taskRef") ?? "";
    const docMatch = /^doc:(\d+):(.+)$/.exec(rawRef);
    if (docMatch) {
      const contentId = Number(docMatch[1]);
      const taskId = docMatch[2];
      const binding = await tauri.collabGetBinding(contentId);
      if (binding)
        return failure("COLLAB_DOCUMENT_READ_ONLY", "来源笔记已开启协作共享，不能修改正文待办");
      assertTaskWrite(context, writeContext);
      const [docList, sourceEntity] = await Promise.all([
        tauri.docTasksList(),
        resolveContentOwner(writeContext.database, contentId),
      ]);
      const existingDoc = docList.find(d => d.contentId === contentId && d.taskId === taskId);
      const docTitle = existingDoc?.title?.trim() || "#" + taskId;
      assertTaskWrite(context, writeContext);
      const { undo } = await tauri.todoAssistantChange(
        "toggleDoc",
        { id: contentId, taskId, checked: input.completed },
        writeContext
      );
      assertTaskWrite(context, writeContext);
      const op = recordTaskOperation({
        databaseName: writeContext.database,
        generation: writeContext.generation,
        toolName: "set_todo_completed",
        kind: "doc-task",
        entityId: contentId,
        title: docTitle,
        summary: `${input.completed ? "完成" : "恢复"}正文待办「${docTitle}」`,
        undo,
      });
      refreshTodos();
      return ok({
        success: true,
        operation: "set_todo_completed",
        operationId: op.operationId,
        item: {
          taskRef: rawRef,
          contentId,
          taskId,
          title: docTitle,
          completed: input.completed,
          source: "document",
          sourceEntity,
          ...(existingDoc
            ? {
                sourceKind: existingDoc.sourceKind,
                sourceId: existingDoc.sourceId,
                sourceTitle: existingDoc.sourceTitle,
              }
            : {}),
        },
      });
    }
    const found = await findTodo(input, writeContext);
    if (found.error) return found.error;
    if (found.item.recurrence) {
      const occ = text(input, "occurrence")?.trim();
      if (!occ || !DATE.test(occ)) {
        return failure(
          "OCCURRENCE_REQUIRED",
          "周期任务必须提供 occurrence（YYYY-MM-DD），不会将整个重复系列标为完成"
        );
      }
      assertTaskWrite(context, writeContext);
      const updated = await tauri.todoUpdateOccurrenceOverride(
        {
          todoId: found.item.id,
          expectedRevision: found.item.updateTime,
          occurrenceDate: occ,
          action: "patch",
          completed: input.completed,
        },
        writeContext
      );
      assertTaskWrite(context, writeContext);
      const op = recordTaskOperation({
        databaseName: writeContext.database,
        generation: writeContext.generation,
        toolName: "set_todo_completed",
        kind: "recurrence",
        entityId: found.item.id,
        title: found.item.title,
        summary: `${input.completed ? "完成" : "恢复"}周期实例 ${occ}「${found.item.title}」`,
        undo: {
          type: "restore_occurrence",
          entityId: found.item.id,
          expectedRevision: String(updated.revision),
          before: updated.before,
        },
      });
      refreshTodos();
      return ok({
        success: true,
        operation: "set_todo_completed",
        operationId: op.operationId,
        occurrence: occ,
        item: {
          ...todoView(found.item, found.groups),
          revision: String(updated.revision),
          completed: input.completed,
        },
      });
    }
    assertTaskWrite(context, writeContext);
    const { value: latest, undo } = await tauri.todoAssistantChange(
      "complete",
      { id: found.item.id, completed: input.completed, expectedRevision: found.item.updateTime },
      writeContext
    );
    assertTaskWrite(context, writeContext);
    const op = recordTaskOperation({
      databaseName: writeContext.database,
      generation: writeContext.generation,
      toolName: "set_todo_completed",
      kind: "todo",
      entityId: found.item.id,
      title: found.item.title,
      summary: `${input.completed ? "完成" : "恢复"}待办「${found.item.title}」`,
      undo,
    });
    refreshTodos();
    return ok({
      success: true,
      operation: "set_todo_completed",
      operationId: op.operationId,
      item: { ...todoView(latest, found.groups), completed: input.completed },
    });
  },
};

export const deleteTodoTool: HostTool = {
  name: "delete_todo",
  risk: "write",
  description: "删除待办。有子待办时必须给 children=cascade（连同子待办删除）。",
  inputSchema: objectSchema(
    {
      taskRef: { type: "string" },
      revision: { type: "string" },
      children: { type: "string", enum: ["reject", "cascade"] },
    },
    ["taskRef", "revision"]
  ),
  execute: async (input, context) => {
    const writeContext = await guardTaskWrite(context);
    const found = await findTodo(input, writeContext);
    if (found.error) return found.error;
    const siblings = await tauri.todoListItems({ groupId: found.item.groupId });
    const hasChildren = siblings.some(item => item.parentId === found.item.id);
    if (hasChildren && text(input, "children") !== "cascade")
      return failure("TASK_HAS_CHILDREN", "该待办有子待办，需明确 children=cascade");
    assertTaskWrite(context, writeContext);
    await tauri.todoAssistantChange(
      "deleteTodo",
      {
        id: found.item.id,
        expectedRevision: found.item.updateTime,
        cascade: input.children === "cascade",
      },
      writeContext
    );
    assertTaskWrite(context, writeContext);
    refreshTodos();
    return ok({
      success: true,
      operation: "delete_todo",
      item: todoView(found.item, found.groups),
    });
  },
};

async function findEvent(input: Record<string, unknown>) {
  const id = Number(text(input, "eventId"));
  if (!Number.isSafeInteger(id)) return { error: failure("EVENT_NOT_FOUND", "eventId 无效") };
  const revision = text(input, "revision");
  if (!revision)
    return { error: failure("EVENT_REVISION_REQUIRED", "请先查询日程并提供 revision") };
  try {
    const event = await tauri.calendarEventGetById(id);
    if (event.isInSystemEvent)
      return { error: failure("EVENT_READ_ONLY", "系统日程由待办同步，请改用待办工具") };
    if (event.updateTime === undefined)
      return { error: failure("EVENT_REVISION_REQUIRED", "日程缺少版本，请重新查询") };
    const currentRevision = String(event.updateTime);
    if (revision !== currentRevision) {
      return {
        error: failure(
          "EVENT_REVISION_CONFLICT",
          "日程已被修改，请先用 query_calendar_events 取得最新版本",
          { current: eventView(event) }
        ),
      };
    }
    return { event, revision: event.updateTime };
  } catch {
    return { error: failure("EVENT_NOT_FOUND", "日程不存在或已删除") };
  }
}

function eventRevisionFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("CALENDAR_EVENT_REVISION_CONFLICT")) throw error;
  return failure("EVENT_REVISION_CONFLICT", "日程已被修改，请先查询最新版本后重试");
}

/** 起止解析成原生事件字段；全天日程 end 为不含当天的次日（与桌面一致，日历日减 1 规避 DST 偏移） */
function eventSchedule(startText: string, endText: string, allDay: boolean) {
  const start = parseLocal(startText);
  const end = parseLocal(endText);
  if (!start || !end) return null;
  if (allDay) {
    const lastDay = end.day > start.day ? prevLocalDay(end.day) : start.day;
    return {
      startDate: start.day,
      endDate: lastDay > start.day ? lastDay : null,
      startTime: null,
      endTime: null,
      allDay: true,
    };
  }
  if (start.minutes === null || end.minutes === null) return null;
  if (end.day * 1440 + end.minutes <= start.day * 1440 + start.minutes) return null;
  return {
    startDate: start.day,
    endDate: end.day > start.day ? end.day : null,
    startTime: start.minutes,
    endTime: end.minutes,
    allDay: false,
  };
}

export const createCalendarEventTool: HostTool = {
  name: "create_calendar_event",
  risk: "write",
  description:
    "创建独立日程，必须给明确起止。全天日程 start/end 用 YYYY-MM-DD，end 不含当天（当天全天的 end 为次日）；定时日程用 YYYY-MM-DDTHH:mm。",
  inputSchema: objectSchema(
    {
      title: { type: "string", maxLength: 500 },
      start: time,
      end: time,
      allDay: { type: "boolean" },
      calendarId: { type: "string", description: "缺省为第一个非系统日历" },
      location: { type: "string", maxLength: 500, description: "地点或会议链接" },
      reminderOffsets: reminderOffsetsSchema,
    },
    ["title", "start", "end", "allDay"]
  ),
  execute: async (input, context) => {
    const title = text(input, "title")?.trim();
    if (!title) return failure("INVALID_TITLE", "标题不能为空");
    const location = text(input, "location")?.trim();
    const reminderOffsets = parseReminderOffsets(input.reminderOffsets);
    const schedule = eventSchedule(
      text(input, "start") ?? "",
      text(input, "end") ?? "",
      input.allDay === true
    );
    if (!schedule) return failure("INVALID_TIME", "起止时间无效，或结束不晚于开始");
    const writeContext = await guardTaskWrite(context);
    const calendars = await tauri.calendarGetAll();
    const usable = calendars.filter(calendar => !calendar.isInSystemGroup && !calendar.archived);
    const calendarId = text(input, "calendarId")
      ? Number(text(input, "calendarId"))
      : usable[0]?.id;
    if (!usable.some(calendar => calendar.id === calendarId))
      return failure("CALENDAR_NOT_FOUND", "日历不存在或不可写", {
        calendars: usable.map(calendar => ({
          calendarId: String(calendar.id),
          title: calendar.title,
        })),
      });
    assertTaskWrite(context, writeContext);
    const {
      value: { event: created, reminders },
      undo,
    } = await tauri.todoAssistantChange(
      "createEvent",
      {
        payload: {
          calendarId: calendarId!,
          title,
          ...schedule,
          ...(location ? { location } : {}),
        },
        reminders: reminderOffsets,
      },
      writeContext
    );
    assertTaskWrite(context, writeContext);
    const op = recordTaskOperation({
      databaseName: writeContext.database,
      generation: writeContext.generation,
      toolName: "create_calendar_event",
      kind: "event",
      entityId: created.id,
      title: created.title,
      summary: `新建日程「${created.title}」`,
      undo,
    });
    void invalidateCalendarQueries();
    return ok({
      success: true,
      operation: "create_calendar_event",
      operationId: op.operationId,
      event: eventView(created, reminders),
    });
  },
};

const updateCalendarEventTool: HostTool = {
  name: "update_calendar_event",
  risk: "write",
  description:
    "修改用户日程的标题、起止、地点或提醒；不能修改系统日程。须带查询返回的 revision。改起止时 start、end、allDay 一起给；location 传空字符串清除地点。",
  inputSchema: objectSchema(
    {
      eventId: { type: "string" },
      revision: { type: "string" },
      patch: objectSchema({
        title: { type: "string" },
        start: time,
        end: time,
        allDay: { type: "boolean" },
        location: { type: "string", maxLength: 500 },
        reminderOffsets: reminderOffsetsSchema,
      }),
    },
    ["eventId", "revision", "patch"]
  ),
  execute: async (input, context) => {
    const writeContext = await guardTaskWrite(context);
    const found = await findEvent(input);
    if (found.error) return found.error;
    const { event } = found;
    const patch = (input.patch ?? {}) as Record<string, unknown>;
    let schedule = {
      startDate: event.startDate,
      endDate: event.endDate,
      startTime: event.startTime,
      endTime: event.endTime,
      allDay: event.allDay,
    };
    if (patch.start !== undefined || patch.end !== undefined) {
      const next = eventSchedule(
        String(patch.start ?? ""),
        String(patch.end ?? ""),
        patch.allDay === true
      );
      if (!next) return failure("INVALID_TIME", "起止时间无效，或结束不晚于开始");
      schedule = next;
    }
    const title =
      typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : event.title;
    const reminderOffsets = parseReminderOffsets(patch.reminderOffsets);
    assertTaskWrite(context, writeContext);
    const result = await tauri
      .todoAssistantChange(
        "updateEvent",
        {
          payload: {
            id: event.id,
            expectedUpdateTime: found.revision,
            calendarId: event.calendarId,
            title,
            detailContentId: event.detailContentId,
            color: event.color,
            ...schedule,
            ...(typeof patch.location === "string"
              ? { location: patch.location.trim() || null }
              : {}),
          },
          reminders: reminderOffsets,
        },
        writeContext
      )
      .catch(eventRevisionFailure);
    if ("content" in result) return result;
    assertTaskWrite(context, writeContext);
    const {
      value: { event: updated, reminders },
      undo,
    } = result;
    const op = recordTaskOperation({
      databaseName: writeContext.database,
      generation: writeContext.generation,
      toolName: "update_calendar_event",
      kind: "event",
      entityId: event.id,
      title: updated.title,
      summary: `修改日程「${updated.title}」`,
      undo,
    });
    void invalidateCalendarQueries();
    return ok(
      {
        success: true,
        operation: "update_calendar_event",
        operationId: op.operationId,
        event: eventView(updated, reminders),
      },
      { before: eventView(event, undo.before.reminders) }
    );
  },
};

const deleteCalendarEventTool: HostTool = {
  name: "delete_calendar_event",
  risk: "write",
  description: "删除用户日程，须带查询返回的 revision；系统日程改用待办工具。",
  inputSchema: objectSchema({ eventId: { type: "string" }, revision: { type: "string" } }, [
    "eventId",
    "revision",
  ]),
  execute: async (input, context) => {
    const writeContext = await guardTaskWrite(context);
    const found = await findEvent(input);
    if (found.error) return found.error;
    try {
      assertTaskWrite(context, writeContext);
      await tauri.todoAssistantChange(
        "deleteEvent",
        { id: found.event.id, expectedRevision: found.revision },
        writeContext
      );
      assertTaskWrite(context, writeContext);
    } catch (error) {
      return eventRevisionFailure(error);
    }
    void invalidateCalendarQueries();
    return ok({ success: true, operation: "delete_calendar_event", event: eventView(found.event) });
  },
};

export const TASK_TOOLS: readonly HostTool[] = [
  queryTodosTool,
  queryCalendarEventsTool,
  createTodoTool,
  updateTodoTool,
  setTodoCompletedTool,
  deleteTodoTool,
  createCalendarEventTool,
  updateCalendarEventTool,
  deleteCalendarEventTool,
  ...TASK_COMPLETION_TOOLS,
];
