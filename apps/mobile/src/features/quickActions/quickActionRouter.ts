// 桌面小组件快照构建与系统快捷入口路由解析的纯函数层（无 React / Tauri 副作用）。

import type {
  DiaryEntry,
  QuickActionPayload,
  TodoItem,
  TodoRecurrenceDay,
  WidgetAgendaItem,
  WidgetSnapshot,
} from "../../types";
import type { CalendarEvent } from "../calendar/types";
import { dayStart, formatTime, sortEventsForDay } from "../calendar/utils";
import { computeDailyStreak } from "../diary/feedUtils";
import type { FlashcardDeck } from "../flashcard/types";

export type ResolvedQuickNavigation =
  | { type: "push"; key: "quickCapture"; params: { voice?: boolean } }
  | { type: "push"; key: "todo"; params: { openCreate: boolean } }
  | { type: "push"; key: "todoDetail"; params: { todoId: number } }
  | { type: "push"; key: "calendarEventDetail"; params: { eventId: number } }
  | { type: "push"; key: "calendarHome"; params: Record<string, never> }
  | { type: "push"; key: "flashcardReview"; params: { deckId: number } }
  | { type: "push"; key: "flashcardHome"; params: Record<string, never> }
  | { type: "tab"; key: "home" };

function clampTitle(raw: string, max = 36): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function parsePositiveId(raw: string | undefined): number | null {
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 选出待复习张数最多的优先牌组；若全部为 0 则返回 null。 */
export function pickTopDueDeck(decks: readonly FlashcardDeck[]): FlashcardDeck | null {
  let best: FlashcardDeck | null = null;
  for (const deck of decks) {
    const due = deck.stats?.dueCards ?? 0;
    if (due <= 0) continue;
    if (!best || due > (best.stats?.dueCards ?? 0)) {
      best = deck;
    }
  }
  return best;
}

/** 将系统快捷入口动作与当前到期牌组解析为确定性的应用内路由决策。 */
export function resolveQuickActionNavigation(
  payload: QuickActionPayload,
  decks: readonly FlashcardDeck[] = []
): ResolvedQuickNavigation {
  switch (payload.action) {
    case "voice":
      return { type: "push", key: "quickCapture", params: { voice: true } };
    case "capture":
      return { type: "push", key: "quickCapture", params: {} };
    case "todo":
      return { type: "push", key: "todo", params: { openCreate: true } };
    case "flashcard": {
      const requestedDeckId = parsePositiveId(payload.targetId ?? undefined);
      if (requestedDeckId !== null) {
        const matched = decks.find(deck => deck.id === requestedDeckId);
        if (matched && (matched.stats?.dueCards ?? 0) > 0) {
          return { type: "push", key: "flashcardReview", params: { deckId: requestedDeckId } };
        }
      }
      const topDue = pickTopDueDeck(decks);
      if (topDue) {
        return { type: "push", key: "flashcardReview", params: { deckId: topDue.id } };
      }
      return { type: "push", key: "flashcardHome", params: {} };
    }
    case "agenda": {
      const target = payload.targetId?.trim() ?? "";
      if (target.startsWith("cal:")) {
        const eventId = parsePositiveId(target.slice(4));
        if (eventId !== null) {
          return { type: "push", key: "calendarEventDetail", params: { eventId } };
        }
      }
      if (target.startsWith("todo:")) {
        const todoId = parsePositiveId(target.slice(5));
        if (todoId !== null) {
          return { type: "push", key: "todoDetail", params: { todoId } };
        }
      }
      return { type: "tab", key: "home" };
    }
  }
}

function formatLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isPendingTodoToday(
  item: TodoItem,
  todayCompletions?: Record<number, TodoRecurrenceDay | null>
): boolean {
  if (item.isArchived || item.parentId) return false;
  if (item.type === "recurring") {
    const record = todayCompletions?.[item.id];
    if (item.recurrence && record == null) return false;
    if (record?.completedAt != null || record?.skipped) return false;
    return true;
  }
  return !item.isCompleted;
}

function formatTodoShortDue(dueAt: number | null | undefined, todayStartMs: number): string {
  if (dueAt == null) return "待办";
  const dueDay = dayStart(dueAt);
  if (dueDay < todayStartMs) return "逾期";
  if (dueDay === todayStartMs) {
    const date = new Date(dueAt);
    if (date.getHours() === 0 && date.getMinutes() === 0) return "今天";
    return formatTime(date.getHours() * 60 + date.getMinutes());
  }
  return "待办";
}

/** 聚合首页同一数据口径，生成体积受控（< 4 KB）的桌面/锁屏小组件只读快照。 */
export function buildWidgetSnapshot(input: {
  now?: Date;
  themeMode: "light" | "dark";
  calendarEvents: readonly CalendarEvent[];
  todoItems: readonly TodoItem[];
  todayCompletions?: Record<number, TodoRecurrenceDay | null>;
  todoTotals: { total: number; uncompleted: number; completed: number } | null;
  decks: readonly FlashcardDeck[];
  reviewedToday: number;
  dailyGoal?: number;
  diaryEntries: readonly DiaryEntry[];
}): WidgetSnapshot {
  const now = input.now ?? new Date();
  const todayIso = formatLocalDateKey(now);
  const todayStartMs = dayStart(now.getTime());
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  const sortedEvents = sortEventsForDay([...input.calendarEvents]);
  const upcomingEvents = sortedEvents.filter(event => {
    if (event.allDay) return true;
    const endOrStart = event.endTime ?? event.startTime ?? 0;
    return endOrStart >= nowMinutes;
  });

  const pendingTodos = input.todoItems
    .filter(item => isPendingTodoToday(item, input.todayCompletions))
    .sort((a, b) => {
      const dueA = a.dueAt ?? Number.MAX_SAFE_INTEGER;
      const dueB = b.dueAt ?? Number.MAX_SAFE_INTEGER;
      if (dueA !== dueB) return dueA - dueB;
      return b.updateTime - a.updateTime;
    });

  const overdueCount = pendingTodos.filter(
    item => item.dueAt != null && dayStart(item.dueAt) < todayStartMs
  ).length;
  const todayRemaining = input.todoTotals?.uncompleted ?? pendingTodos.length;
  const totalCount = input.todoTotals?.total ?? input.todoItems.filter(i => !i.isArchived).length;
  const totalCompleted = input.todoTotals?.completed ?? Math.max(0, totalCount - todayRemaining);

  const agenda: WidgetAgendaItem[] = [];
  for (const event of upcomingEvents) {
    if (agenda.length >= 2) break;
    agenda.push({
      id: `cal:${event.id}`,
      kind: "calendar",
      time: event.allDay ? "全天" : formatTime(event.startTime ?? 0),
      title: clampTitle(event.title),
      done: false,
    });
  }
  for (const todo of pendingTodos) {
    if (agenda.length >= 3) break;
    agenda.push({
      id: `todo:${todo.id}`,
      kind: "todo",
      time: formatTodoShortDue(todo.dueAt, todayStartMs),
      title: clampTitle(todo.title),
      done: false,
    });
  }
  // 日历事件超过 2 条且待办不足时，用剩余日历事件补满 3 行
  if (agenda.length < 3 && upcomingEvents.length > 2) {
    for (const event of upcomingEvents.slice(2)) {
      if (agenda.length >= 3) break;
      agenda.push({
        id: `cal:${event.id}`,
        kind: "calendar",
        time: event.allDay ? "全天" : formatTime(event.startTime ?? 0),
        title: clampTitle(event.title),
        done: false,
      });
    }
  }

  const dueCount = input.decks.reduce((sum, deck) => sum + (deck.stats?.dueCards ?? 0), 0);
  const topDue = pickTopDueDeck(input.decks);
  const dailyDates = new Set(
    input.diaryEntries.filter(entry => entry.type === "daily").map(entry => entry.date)
  );
  const writtenToday = dailyDates.has(todayIso);
  const streak = computeDailyStreak(dailyDates, now);

  const summaryParts: string[] = [];
  if (todayRemaining > 0) {
    summaryParts.push(`今日待办余 ${todayRemaining} 项`);
  } else if (totalCompleted > 0 || input.reviewedToday > 0) {
    summaryParts.push(`已完成 ${totalCompleted} 项待办与 ${input.reviewedToday} 张闪卡`);
  }
  if (streak > 0) {
    summaryParts.push(`连续日记 ${streak} 天`);
  }
  const summaryMeta = summaryParts.join(" · ") || "轻点右侧随时记下想法";

  return {
    version: 1,
    date: todayIso,
    updatedAt: now.getTime(),
    themeMode: input.themeMode,
    summaryMeta,
    flashcards: {
      dueCount,
      reviewedToday: input.reviewedToday,
      dailyGoal: input.dailyGoal ?? 20,
      topDeckId: topDue?.id ?? null,
      topDeckName: topDue
        ? clampTitle(topDue.name, 22)
        : dueCount === 0 && input.reviewedToday > 0
          ? "全部牌组已清空"
          : "还没有到期闪卡",
    },
    todos: {
      todayRemaining,
      overdueCount,
      totalCompleted,
      totalCount,
    },
    agenda,
    diary: {
      writtenToday,
      streak,
    },
  };
}
