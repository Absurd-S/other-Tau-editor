import { beforeEach, expect, it, vi } from "vitest";
import { setActiveDatabase } from "../../database-runtime";
import type { AiToolExecutionContext } from "@tau/ai/contracts";

const tauri = vi.hoisted(() => ({
  todoListGroups: vi.fn(),
  todoAssistantChange: vi.fn(),
  todoListItems: vi.fn(),
  todoListItemsByType: vi.fn(),
  todoGetItemById: vi.fn(),
  todoUpdateOccurrenceOverride: vi.fn(),
  calendarGetAll: vi.fn(),
  calendarEventGetByDateRange: vi.fn(),
  calendarEventGetById: vi.fn(),
  localTimeZone: () => "Asia/Shanghai",
}));
vi.mock("../../tauri", () => ({ ...tauri, todoAssistantGroups: tauri.todoListGroups }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => "gen" }));
vi.mock("../../../features/calendar/cache", () => ({ invalidateCalendarQueries: vi.fn() }));
vi.mock("../../../router/query/PageQueryProvider", () => ({
  getQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import {
  createCalendarEventTool,
  createTodoTool,
  deleteTodoTool,
  parseLocal,
  queryTodosTool,
  setTodoCompletedTool,
  updateTodoTool,
  TASK_TOOLS,
} from "../taskTools";
import type { HostTool } from "../tool";

const context = {
  session: { databaseName: "data.db", sessionId: "s" },
  signal: new AbortController().signal,
} as AiToolExecutionContext;
const run = async (tool: HostTool, input: Record<string, unknown>) =>
  JSON.parse((await tool.execute(input, context)).content);

const day = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min).getTime();
const item = (id: number, patch: object = {}) => ({
  id,
  groupId: 1,
  parentId: null,
  title: `待办 ${id}`,
  type: "normal",
  isCompleted: false,
  isArchived: false,
  dueAt: null,
  sortIndex: id,
  createTime: 1,
  updateTime: 100 + id,
  recurrence: null,
  ...patch,
});

it("日程更新与删除拒绝省略版本，并将并发版本冲突返回为可重试结果", async () => {
  const event = {
    id: 7,
    title: "会议",
    calendarId: 1,
    calendarTitle: "工作",
    isInSystemEvent: false,
    startDate: day(2026, 12, 5),
    endDate: null,
    startTime: 540,
    endTime: 600,
    allDay: false,
    detailContentId: 0,
    color: null,
    updateTime: 123,
  };
  tauri.calendarEventGetById.mockResolvedValue(event);
  for (const name of ["update_calendar_event", "delete_calendar_event"]) {
    const tool = TASK_TOOLS.find(tool => tool.name === name);
    if (!tool) throw new Error("缺少日程写入工具");
    expect(await run(tool, { eventId: "7", patch: { title: "新会议" } })).toMatchObject({
      errorCode: "EVENT_REVISION_REQUIRED",
    });
    expect(
      await run(tool, { eventId: "7", revision: "122", patch: { title: "新会议" } })
    ).toMatchObject({ errorCode: "EVENT_REVISION_CONFLICT" });
    tauri.todoAssistantChange.mockRejectedValueOnce("CALENDAR_EVENT_REVISION_CONFLICT: 已修改");
    expect(
      await run(tool, { eventId: "7", revision: "123", patch: { title: "新会议" } })
    ).toMatchObject({ errorCode: "EVENT_REVISION_CONFLICT" });
  }
  expect(tauri.todoAssistantChange).toHaveBeenCalledWith(
    "updateEvent",
    expect.objectContaining({ payload: expect.objectContaining({ expectedUpdateTime: 123 }) }),
    expect.objectContaining({ database: "data.db", generation: "gen" })
  );
  expect(tauri.todoAssistantChange).toHaveBeenCalledWith(
    "deleteEvent",
    { id: 7, expectedRevision: 123 },
    expect.objectContaining({ database: "data.db", generation: "gen" })
  );
});

beforeEach(() => {
  vi.clearAllMocks();
  setActiveDatabase("data.db");
  tauri.todoAssistantChange.mockReset();
  tauri.todoListGroups.mockResolvedValue([
    { id: 9, title: "全部", isSystem: true, isArchived: false },
    { id: 1, title: "工作", isSystem: false, isArchived: false },
  ]);
  const seed = [
    item(1, { dueAt: day(2026, 10, 29, 18) }),
    item(2, { title: "写周报", dueAt: day(2026, 11, 2) }),
    item(3, { parentId: 2 }),
    item(4, { isArchived: true }),
  ];
  tauri.todoListItemsByType.mockResolvedValue(seed);
  tauri.todoListItems.mockResolvedValue(seed);
  tauri.todoGetItemById.mockImplementation(
    async (id: number) => seed.find(v => v.id === id) ?? null
  );
});

it("解析本地时间：全天与定时，拒绝非法日期", () => {
  expect(parseLocal("2026-10-30")).toEqual({ day: day(2026, 10, 30), minutes: null });
  expect(parseLocal("2026-10-30T09:30")).toEqual({ day: day(2026, 10, 30), minutes: 570 });
  expect(parseLocal("2026-02-30")).toBeNull();
  expect(parseLocal("2026-10-30T25:00")).toBeNull();
});

it("query_todos 按关键词、截止日期筛选，默认排除归档，返回身份与版本", async () => {
  const all = await run(queryTodosTool, {});
  expect(all.items.map((value: { taskRef: string }) => value.taskRef)).toEqual(["1", "2", "3"]);
  const result = await run(queryTodosTool, {
    keyword: "周报",
    start: "2026-11-01",
    end: "2026-11-30",
  });
  expect(result.items).toEqual([
    expect.objectContaining({ taskRef: "2", revision: "102", dueAt: "2026-11-02", group: "工作" }),
  ]);
});

it("create_todo 缺省落到第一个非系统清单，解析截止时间", async () => {
  tauri.todoAssistantChange.mockImplementation(async (_action, { payload }) => ({
    value: { item: item(7, payload), reminders: [] },
    undo: { before: { type: "delete_created_todo" } },
  }));
  const result = await run(createTodoTool, { title: " 买牛奶 ", dueAt: "2026-10-31T09:00" });
  expect(tauri.todoAssistantChange).toHaveBeenCalledWith(
    "createTodo",
    expect.objectContaining({
      payload: expect.objectContaining({
        groupId: 1,
        parentId: null,
        title: "买牛奶",
        type: "deadline",
        dueAt: day(2026, 10, 31, 9),
      }),
    }),
    expect.objectContaining({ database: "data.db", generation: "gen" })
  );
  expect(result).toMatchObject({
    success: true,
    item: { title: "买牛奶", dueAt: "2026-10-31T09:00" },
  });
});

it("写入前校验版本：过期版本返回冲突并附最新状态，不写入", async () => {
  const result = await run(updateTodoTool, { taskRef: "1", revision: "1", patch: { title: "新" } });
  expect(result).toMatchObject({ success: false, errorCode: "TASK_REVISION_CONFLICT" });
  expect(result.current.revision).toBe("101");
  expect(tauri.todoAssistantChange).not.toHaveBeenCalled();
});

it("update_todo 用 null 清空截止时间", async () => {
  tauri.todoAssistantChange.mockImplementation(async (_action, { payload }) => ({
    value: { item: item(1, payload), reminders: [] },
    undo: { before: { type: "restore_todo", reminders: [] } },
  }));
  await run(updateTodoTool, { taskRef: "1", revision: "101", patch: { dueAt: null } });
  expect(tauri.todoAssistantChange).toHaveBeenCalledWith(
    "updateTodo",
    expect.objectContaining({ expectedRevision: 101, payload: { id: 1, dueAt: null } }),
    expect.objectContaining({ database: "data.db", generation: "gen" })
  );
});

it("有子待办时删除须明确 cascade；周期任务不传 occurrence 报错，传 occurrence 仅更新单次实例", async () => {
  expect(await run(deleteTodoTool, { taskRef: "2", revision: "102" })).toMatchObject({
    errorCode: "TASK_HAS_CHILDREN",
  });
  await run(deleteTodoTool, { taskRef: "2", revision: "102", children: "cascade" });
  expect(tauri.todoAssistantChange).toHaveBeenCalledWith(
    "deleteTodo",
    { id: 2, expectedRevision: 102, cascade: true },
    expect.objectContaining({ database: "data.db" })
  );

  tauri.todoGetItemById.mockResolvedValue(item(5, { recurrence: { id: 1 } }));
  expect(
    await run(setTodoCompletedTool, { taskRef: "5", revision: "105", completed: true })
  ).toMatchObject({ errorCode: "OCCURRENCE_REQUIRED" });
  expect(tauri.todoAssistantChange.mock.calls.map(([action]) => action)).not.toContain("complete");

  tauri.todoUpdateOccurrenceOverride.mockResolvedValueOnce({
    todoId: 5,
    revision: 106,
    before: { seriesId: "q", occurrenceDate: "2026-11-05", beforeState: null },
    occurrenceDate: "2026-11-05",
    state: { completedAt: 1700000000000, skipped: false, scheduledAt: null },
  });
  expect(
    await run(setTodoCompletedTool, {
      taskRef: "5",
      revision: "105",
      completed: true,
      occurrence: "2026-11-05",
    })
  ).toMatchObject({ success: true, occurrence: "2026-11-05" });
  expect(tauri.todoUpdateOccurrenceOverride).toHaveBeenCalledWith(
    {
      todoId: 5,
      occurrenceDate: "2026-11-05",
      action: "patch",
      expectedRevision: 105,
      completed: true,
    },
    expect.objectContaining({ database: "data.db", generation: "gen" })
  );
});

it("create_calendar_event：全天 end 不含当天，定时须晚于开始，系统日历不可写", async () => {
  tauri.calendarGetAll.mockResolvedValue([
    { id: 3, title: "待办", isInSystemGroup: true, archived: false },
    { id: 4, title: "个人", isInSystemGroup: false, archived: false },
  ]);
  tauri.todoAssistantChange.mockImplementation(async (_action, { payload }) => ({
    value: {
      event: {
        id: 11,
        calendarTitle: "个人",
        isInSystemEvent: false,
        ...payload,
      },
      reminders: [],
    },
    undo: { before: { type: "delete_created_event" } },
  }));
  await run(createCalendarEventTool, {
    title: "出差",
    start: "2026-11-02",
    end: "2026-11-05",
    allDay: true,
  });
  expect(tauri.todoAssistantChange).toHaveBeenLastCalledWith(
    "createEvent",
    expect.objectContaining({
      payload: {
        calendarId: 4,
        title: "出差",
        startDate: day(2026, 11, 2),
        endDate: day(2026, 11, 4),
        startTime: null,
        endTime: null,
        allDay: true,
      },
    }),
    expect.objectContaining({ database: "data.db", generation: "gen" })
  );
  const meeting = await run(createCalendarEventTool, {
    title: "评审",
    start: "2026-10-30T10:30",
    end: "2026-10-30T11:00",
    allDay: false,
  });
  expect(meeting.event).toMatchObject({ start: "2026-10-30T10:30", end: "2026-10-30T11:00" });
  expect(
    await run(createCalendarEventTool, {
      title: "错",
      start: "2026-10-30T11:00",
      end: "2026-10-30T10:00",
      allDay: false,
    })
  ).toMatchObject({ errorCode: "INVALID_TIME" });
  expect(
    await run(createCalendarEventTool, {
      title: "错",
      start: "2026-10-30",
      end: "2026-10-31",
      allDay: true,
      calendarId: "3",
    })
  ).toMatchObject({ errorCode: "CALENDAR_NOT_FOUND" });
});

it("查询结束前取消执行不会继续发出写命令", async () => {
  const cancel = new AbortController();
  tauri.todoGetItemById.mockImplementationOnce(async () => {
    cancel.abort();
    return item(1);
  });
  await expect(
    updateTodoTool.execute(
      { taskRef: "1", revision: "101", patch: { title: "新" } },
      { ...context, signal: cancel.signal }
    )
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(tauri.todoAssistantChange).not.toHaveBeenCalled();
});
