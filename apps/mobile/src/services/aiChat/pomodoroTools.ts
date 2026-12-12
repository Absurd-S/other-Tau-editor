// 移动端 AI 番茄专注工具：对齐桌面端 pomodoro-tools 契约（移动端无白噪音引擎，不提供 set_sound）。

import * as tauri from "../tauri";
import type { PomodoroBindTarget, PomodoroMode, PomodoroSession } from "../../types";
import type { AiToolExecutionContext } from "@tau/ai/contracts";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../content-write-context";
import { invalidatePomodoroQueries } from "../../features/pomodoro/queries";
import { todayRange } from "../../features/pomodoro/timer";
import { syncPomodoroLive } from "../../features/reminders/pomodoroLive";
import { invalidateSafely } from "./noteTools";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const SESSION_STATUSES = ["running", "paused", "completed", "stopped", "aborted"] as const;

const positiveInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

const nonNegativeInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

function parseBindTarget(
  raw: unknown
): { ok: true; target: PomodoroBindTarget | null | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, target: undefined };
  if (raw === null) return { ok: true, target: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      message: "target 必须是 { kind: 'todo', todoId }、{ kind: 'event', eventId } 或 null",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "todo") {
    const todoId = positiveInt(obj.todoId);
    if (!todoId) return { ok: false, message: "绑定待办时 todoId 必须是正整数" };
    return { ok: true, target: { kind: "todo", todoId } };
  }
  if (obj.kind === "event") {
    const eventId = positiveInt(obj.eventId);
    if (!eventId) return { ok: false, message: "绑定日程时 eventId 必须是正整数" };
    return { ok: true, target: { kind: "event", eventId } };
  }
  return { ok: false, message: "target.kind 必须是 todo 或 event" };
}

function refreshPomodoro(syncLive = false) {
  try {
    invalidatePomodoroQueries();
  } catch {
    // 测试环境未挂载 QueryClient 时忽略
  }
  invalidateSafely([["home", "stats"]]);
  if (syncLive) {
    void syncPomodoroLive().catch(() => undefined);
  }
}

function scopedPomodoroCommands(execution: AiToolExecutionContext) {
  let captured: Promise<ContentWriteContext> | undefined;
  const call = async <T>(operation: (context: ContentWriteContext) => Promise<T>): Promise<T> => {
    execution.signal.throwIfAborted();
    const context = await (captured ??= captureContentWriteContext(execution.session.databaseName));
    execution.signal.throwIfAborted();
    assertContentWriteContext(context);
    const result = await operation(context);
    execution.signal.throwIfAborted();
    assertContentWriteContext(context);
    return result;
  };
  return {
    listPresets: () => call(context => tauri.pomodoroListPresets(context)),
    activeSession: () => call(context => tauri.pomodoroGetActiveSession(context)),
    start: (id: number, expectedMs: number | undefined, target: PomodoroBindTarget | null) =>
      call(context => tauri.pomodoroStartSession(id, expectedMs, target, context)),
    pause: () => call(context => tauri.pomodoroPauseSession(context)),
    resume: () => call(context => tauri.pomodoroResumeSession(context)),
    stop: (asComplete: boolean) => call(context => tauri.pomodoroStopSession(asComplete, context)),
    skipBreak: () => call(context => tauri.pomodoroSkipBreak(context)),
    advance: () => call(context => tauri.pomodoroAdvancePhase(context)),
    bind: (target: PomodoroBindTarget | null) =>
      call(context => tauri.pomodoroUpdateBinding(target, context)),
    createPreset: (payload: Parameters<typeof tauri.pomodoroCreatePreset>[0]) =>
      call(context => tauri.pomodoroCreatePreset(payload, context)),
    updatePreset: (payload: Parameters<typeof tauri.pomodoroUpdatePreset>[0]) =>
      call(context => tauri.pomodoroUpdatePreset(payload, context)),
    archivePreset: (id: number, archived: boolean) =>
      call(context => tauri.pomodoroArchivePreset(id, archived, context)),
    deletePreset: (id: number) => call(context => tauri.pomodoroDeletePreset(id, context)),
  };
}

async function presetNameOf(
  presetId: number | undefined,
  commands: ReturnType<typeof scopedPomodoroCommands>
): Promise<string | undefined> {
  if (!presetId) return undefined;
  try {
    const presets = await commands.listPresets();
    return presets.find(item => item.id === presetId)?.name;
  } catch {
    return undefined;
  }
}

const pomodoroQueryTool: HostTool = {
  name: "pomodoro_query",
  risk: "read",
  description:
    "查询番茄钟当前计时状态、预设列表、今日/累计统计、历史专注记录或某条待办的累计专注时长。开始番茄前可先用 scope=presets 或 scope=status 获取可用预设 ID。",
  inputSchema: objectSchema(
    {
      scope: {
        type: "string",
        enum: ["status", "presets", "summary", "sessions", "by_todo"],
        description:
          "查询范围：status 当前运行态+今日摘要+活跃预设；presets 预设列表；summary 今日与总计；sessions 历史记录；by_todo 指定待办专注汇总。",
      },
      includeArchived: {
        type: "boolean",
        description: "scope=presets 时是否包含已归档预设，默认 false。",
      },
      todoId: {
        type: "integer",
        minimum: 1,
        description: "scope=by_todo 时必填，目标独立待办 ID。",
      },
      presetId: {
        type: "integer",
        minimum: 1,
        description: "scope=sessions 时可选，按预设筛选。",
      },
      start: {
        type: "integer",
        minimum: 0,
        description: "scope=sessions 时可选起始时间（Unix 毫秒）。",
      },
      end: {
        type: "integer",
        minimum: 0,
        description: "scope=sessions 时可选结束时间（Unix 毫秒）。",
      },
      status: {
        type: "string",
        enum: [...SESSION_STATUSES],
        description: "scope=sessions 时可选状态筛选。",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "scope=sessions 返回条数上限，默认 50，最大 200。",
      },
    },
    ["scope"]
  ),
  async execute(input) {
    const scope = text(input, "scope") ?? "";

    if (scope === "status") {
      const { start, end } = todayRange();
      const [presets, today, activeSession] = await Promise.all([
        tauri.pomodoroListPresets(),
        tauri.pomodoroSummaryToday(start, end),
        tauri.pomodoroGetActiveSession().catch(() => null),
      ]);
      const activePresetName = activeSession
        ? presets.find(item => item.id === activeSession.presetId)?.name
        : undefined;
      return ok({
        success: true,
        scope,
        activeSession,
        ...(activePresetName ? { activePresetName } : {}),
        today,
        activePresets: presets
          .filter(p => !p.archived)
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map(p => ({
            id: p.id,
            name: p.name,
            mode: p.mode,
            durationMin: p.durationMin,
            rounds: p.rounds,
            breakMin: p.breakMin,
            longBreakMin: p.longBreakMin,
            autoAdvance: p.autoAdvance,
          })),
      });
    }

    if (scope === "presets") {
      const includeArchived = input.includeArchived === true;
      const presets = await tauri.pomodoroListPresets();
      return ok({
        success: true,
        scope,
        presets: presets
          .filter(p => includeArchived || !p.archived)
          .sort((a, b) => a.sortOrder - b.sortOrder),
      });
    }

    if (scope === "summary") {
      const { start, end } = todayRange();
      const [today, total] = await Promise.all([
        tauri.pomodoroSummaryToday(start, end),
        tauri.pomodoroSummaryTotal(),
      ]);
      return ok({ success: true, scope, today, total });
    }

    if (scope === "by_todo") {
      const todoId = positiveInt(input.todoId);
      if (!todoId) return failure("INVALID_PARAMS", "scope=by_todo 必须提供正整数 todoId");
      const summary = await tauri.pomodoroSummaryByTarget({ kind: "todo", todoId });
      return ok({ success: true, scope, todoId, summary });
    }

    if (scope === "sessions") {
      const limit = Math.min(Math.max(integer(input, "limit") ?? 50, 1), 200);
      const presetId =
        input.presetId !== undefined ? (positiveInt(input.presetId) ?? undefined) : undefined;
      const start =
        input.start !== undefined ? (nonNegativeInt(input.start) ?? undefined) : undefined;
      const end = input.end !== undefined ? (nonNegativeInt(input.end) ?? undefined) : undefined;
      const status =
        typeof input.status === "string" &&
        (SESSION_STATUSES as readonly string[]).includes(input.status)
          ? (input.status as PomodoroSession["status"])
          : undefined;

      const raw = await tauri.pomodoroListSessions({ presetId, start, end, limit });
      const sessions = status ? raw.filter(item => item.status === status) : raw;
      return ok({ success: true, scope, count: sessions.length, sessions });
    }

    return failure("INVALID_PARAMS", `不支持的 scope：${scope}`);
  },
};

const pomodoroControlTool: HostTool = {
  name: "pomodoro_control",
  risk: "write",
  description:
    "控制当前资料库的番茄计时器（start/pause/resume/stop/skip_break/advance/bind）及管理专注预设（create_preset/update_preset/archive_preset/delete_preset）。" +
    "start 必须显式指定 presetId（可先用 pomodoro_query 获取预设列表）。移动端暂不支持背景白噪音（set_sound）。",
  inputSchema: objectSchema(
    {
      action: {
        type: "string",
        enum: [
          "start",
          "pause",
          "resume",
          "stop",
          "skip_break",
          "advance",
          "bind",
          "create_preset",
          "update_preset",
          "archive_preset",
          "delete_preset",
        ],
        description: "要执行的控制或预设管理动作。",
      },
      presetId: {
        type: "integer",
        minimum: 1,
        description: "start / update_preset / archive_preset / delete_preset 时必填的预设 ID。",
      },
      target: {
        type: ["object", "null"],
        properties: {
          kind: { type: "string", enum: ["todo", "event"] },
          todoId: { type: "integer", minimum: 1 },
          eventId: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
        description: "start 或 bind 时绑定的待办或日程；传 null 表示清除绑定。",
      },
      asComplete: {
        type: "boolean",
        description: "action=stop 时是否按正常结束记账（默认 true，不足 5 分钟仍按规则丢弃）。",
      },
      name: {
        type: "string",
        minLength: 1,
        description: "create_preset / update_preset 时的预设名称。",
      },
      mode: {
        type: "string",
        enum: ["countdown", "countup"],
        description: "create_preset / update_preset 时的计时模式。",
      },
      durationMin: {
        type: "integer",
        minimum: 1,
        maximum: 360,
        description: "倒计时专注分钟数（mode=countdown 时有效）。",
      },
      rounds: {
        type: "integer",
        minimum: 1,
        maximum: 12,
        description: "循环轮数（默认 1；正计时恒为 1）。",
      },
      breakMin: {
        type: "integer",
        minimum: 0,
        maximum: 60,
        description: "短休息分钟数。",
      },
      longBreakMin: {
        type: "integer",
        minimum: 0,
        maximum: 90,
        description: "长休息分钟数（0 表示不设长休息）。",
      },
      autoAdvance: {
        type: "boolean",
        description: "阶段结束后是否自动进入下一阶段。",
      },
      archived: {
        type: "boolean",
        description: "action=archive_preset 时是否归档（true 归档，false 恢复）。",
      },
    },
    ["action"]
  ),
  async execute(input, context) {
    const commands = scopedPomodoroCommands(context);
    const action = text(input, "action") ?? "";

    try {
      switch (action) {
        case "start": {
          const presetId = positiveInt(input.presetId);
          if (!presetId) {
            return failure(
              "INVALID_PARAMS",
              "start 必须提供正整数 presetId（请先用 pomodoro_query(scope='presets') 查看预设）"
            );
          }
          const parsedTarget = parseBindTarget(input.target);
          if (!parsedTarget.ok) return failure("INVALID_PARAMS", parsedTarget.message);
          const presets = await commands.listPresets();
          const preset = presets.find(item => item.id === presetId);
          if (!preset) return failure("NOT_FOUND", `番茄预设 #${presetId} 不存在`);
          if (preset.archived) return failure("INVALID_STATE", `番茄预设「${preset.name}」已归档`);
          if (await commands.activeSession()) {
            return failure("INVALID_STATE", "已有进行中的专注，请先停止当前专注再开始新的番茄");
          }
          const expectedMs =
            preset.mode === "countdown" ? preset.durationMin * 60 * 1000 : undefined;
          const session = await commands.start(preset.id, expectedMs, parsedTarget.target ?? null);
          refreshPomodoro(true);
          return ok({ success: true, action, session, presetName: preset.name });
        }

        case "pause": {
          const session = await commands.pause();
          refreshPomodoro(true);
          const presetName = await presetNameOf(session?.presetId, commands);
          return ok({ success: true, action, session, ...(presetName ? { presetName } : {}) });
        }

        case "resume": {
          const session = await commands.resume();
          refreshPomodoro(true);
          const presetName = await presetNameOf(session?.presetId, commands);
          return ok({ success: true, action, session, ...(presetName ? { presetName } : {}) });
        }

        case "stop": {
          const asComplete = input.asComplete !== false;
          const active = await commands.activeSession();
          const session = await commands.stop(asComplete);
          refreshPomodoro(true);
          const presetName = await presetNameOf(session?.presetId ?? active?.presetId, commands);
          return ok({
            success: true,
            action,
            asComplete,
            session,
            ...(presetName ? { presetName } : {}),
          });
        }

        case "skip_break": {
          const session = await commands.skipBreak();
          refreshPomodoro(true);
          const presetName = await presetNameOf(session?.presetId, commands);
          return ok({ success: true, action, session, ...(presetName ? { presetName } : {}) });
        }

        case "advance": {
          const session = await commands.advance();
          refreshPomodoro(true);
          const presetName = await presetNameOf(session?.presetId, commands);
          return ok({ success: true, action, session, ...(presetName ? { presetName } : {}) });
        }

        case "bind": {
          const parsedTarget = parseBindTarget(input.target);
          if (!parsedTarget.ok) return failure("INVALID_PARAMS", parsedTarget.message);
          if (parsedTarget.target === undefined) {
            return failure(
              "INVALID_PARAMS",
              "bind 必须提供 target（待办/日程对象或 null 清除绑定）"
            );
          }
          const session = await commands.bind(parsedTarget.target);
          refreshPomodoro(true);
          const presetName = await presetNameOf(session?.presetId, commands);
          return ok({ success: true, action, session, ...(presetName ? { presetName } : {}) });
        }

        case "create_preset": {
          const name = text(input, "name")?.trim() ?? "";
          if (!name) return failure("INVALID_PARAMS", "create_preset 必须提供非空 name");
          const mode = (input.mode === "countup" ? "countup" : "countdown") as PomodoroMode;
          const durationMin = integer(input, "durationMin");
          const rounds = integer(input, "rounds");
          const breakMin = integer(input, "breakMin");
          const longBreakMin = integer(input, "longBreakMin");
          const preset = await commands.createPreset({
            name,
            mode,
            ...(durationMin !== undefined ? { durationMin } : {}),
            ...(rounds !== undefined ? { rounds } : {}),
            ...(breakMin !== undefined ? { breakMin } : {}),
            ...(longBreakMin !== undefined ? { longBreakMin } : {}),
            ...(typeof input.autoAdvance === "boolean" ? { autoAdvance: input.autoAdvance } : {}),
          });
          refreshPomodoro(false);
          return ok({ success: true, action, preset });
        }

        case "update_preset": {
          const presetId = positiveInt(input.presetId);
          if (!presetId) return failure("INVALID_PARAMS", "update_preset 必须提供正整数 presetId");
          const presets = await commands.listPresets();
          const prev = presets.find(item => item.id === presetId);
          if (!prev) return failure("NOT_FOUND", `番茄预设 #${presetId} 不存在`);
          const name = input.name !== undefined ? text(input, "name")?.trim() : undefined;
          if (input.name !== undefined && !name) {
            return failure("INVALID_PARAMS", "name 不能为空");
          }
          const mode =
            input.mode === "countdown" || input.mode === "countup"
              ? (input.mode as PomodoroMode)
              : undefined;
          const durationMin = integer(input, "durationMin");
          const rounds = integer(input, "rounds");
          const breakMin = integer(input, "breakMin");
          const longBreakMin = integer(input, "longBreakMin");
          const preset = await commands.updatePreset({
            id: presetId,
            ...(name !== undefined ? { name } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(durationMin !== undefined ? { durationMin } : {}),
            ...(rounds !== undefined ? { rounds } : {}),
            ...(breakMin !== undefined ? { breakMin } : {}),
            ...(longBreakMin !== undefined ? { longBreakMin } : {}),
            ...(typeof input.autoAdvance === "boolean" ? { autoAdvance: input.autoAdvance } : {}),
          });
          refreshPomodoro(false);
          return ok(
            { success: true, action, preset },
            { before: { name: prev.name, durationMin: prev.durationMin, mode: prev.mode } }
          );
        }

        case "archive_preset": {
          const presetId = positiveInt(input.presetId);
          if (!presetId || typeof input.archived !== "boolean") {
            return failure("INVALID_PARAMS", "archive_preset 必须提供 presetId 与布尔值 archived");
          }
          const presets = await commands.listPresets();
          const prev = presets.find(item => item.id === presetId);
          if (!prev) return failure("NOT_FOUND", `番茄预设 #${presetId} 不存在`);
          await commands.archivePreset(presetId, input.archived);
          refreshPomodoro(false);
          return ok({
            success: true,
            action,
            presetId,
            presetName: prev.name,
            archived: input.archived,
          });
        }

        case "delete_preset": {
          const presetId = positiveInt(input.presetId);
          if (!presetId) return failure("INVALID_PARAMS", "delete_preset 必须提供正整数 presetId");
          const presets = await commands.listPresets();
          const prev = presets.find(item => item.id === presetId);
          if (!prev) return failure("NOT_FOUND", `番茄预设 #${presetId} 不存在`);
          const deleted = await commands.deletePreset(presetId);
          if (!deleted) return failure("NOT_FOUND", `番茄预设 #${presetId} 不存在或已删除`);
          refreshPomodoro(false);
          return ok({
            success: true,
            action,
            presetId,
            presetName: prev.name,
            deleted: true,
          });
        }

        default:
          return failure("INVALID_PARAMS", `不支持的 action：${action}`);
      }
    } catch (error) {
      return failure(
        "POMODORO_CONTROL_FAILED",
        error instanceof Error ? error.message : String(error)
      );
    }
  },
};

export const POMODORO_TOOLS: readonly HostTool[] = [pomodoroQueryTool, pomodoroControlTool];
