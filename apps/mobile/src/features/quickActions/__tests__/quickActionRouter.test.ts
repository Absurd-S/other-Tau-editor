import { describe, expect, it } from "vitest";
import {
  buildWidgetSnapshot,
  pickTopDueDeck,
  resolveQuickActionNavigation,
} from "../quickActionRouter";
import type { CalendarEvent } from "../../calendar/types";
import type { FlashcardDeck } from "../../flashcard/types";
import type { DiaryEntry, TodoItem } from "../../../types";

function makeDeck(id: number, name: string, dueCards: number): FlashcardDeck {
  return {
    id,
    name,
    description: "",
    coverColor: "#a9542d",
    emoji: "🗂️",
    sortOrder: id,
    meta: null,
    createTime: 1,
    updateTime: 1,
    stats: {
      totalCards: dueCards + 10,
      newCards: dueCards,
      learningCards: 0,
      dueCards,
      lastReviewedTime: null,
    },
  };
}

function makeTodo(partial: Partial<TodoItem> & { id: number; title: string }): TodoItem {
  return {
    groupId: 1,
    parentId: null,
    type: "normal",
    isCompleted: false,
    completedAt: null,
    dueAt: null,
    startAt: null,
    remindBefore: null,
    priority: "none",
    tags: [],
    sortIndex: 0,
    isArchived: false,
    createTime: 1,
    updateTime: 100,
    ...partial,
  };
}

function makeEvent(partial: Partial<CalendarEvent> & { id: number; title: string }): CalendarEvent {
  return {
    calendarId: 1,
    startDate: new Date(2026, 11, 12).getTime(),
    endDate: null,
    startTime: 600,
    endTime: 660,
    allDay: false,
    color: null,
    detailContentId: 0,
    calendarTitle: null,
    calendarColor: null,
    isInSystemEvent: false,
    createTime: 1,
    updateTime: 1,
    ...partial,
  };
}

describe("quickActionRouter", () => {
  it("失效牌组与畸形详情参数退回有效入口", () => {
    expect(resolveQuickActionNavigation({ action: "flashcard", targetId: "99" }, [])).toEqual({
      type: "push",
      key: "flashcardHome",
      params: {},
    });
    expect(resolveQuickActionNavigation({ action: "agenda", targetId: "cal:42junk" })).toEqual({
      type: "tab",
      key: "home",
    });
  });

  it("将系统快捷动作映射为准确的路由落点并优先直开到期最多的闪卡牌组", () => {
    const decks = [makeDeck(1, "英语词汇", 4), makeDeck(3, "系统设计与架构", 14)];
    expect(pickTopDueDeck(decks)?.id).toBe(3);

    expect(resolveQuickActionNavigation({ action: "voice" }, decks)).toEqual({
      type: "push",
      key: "quickCapture",
      params: { voice: true },
    });
    expect(resolveQuickActionNavigation({ action: "capture" }, decks)).toEqual({
      type: "push",
      key: "quickCapture",
      params: {},
    });
    expect(resolveQuickActionNavigation({ action: "todo" }, decks)).toEqual({
      type: "push",
      key: "todo",
      params: { openCreate: true },
    });
    expect(resolveQuickActionNavigation({ action: "flashcard" }, decks)).toEqual({
      type: "push",
      key: "flashcardReview",
      params: { deckId: 3 },
    });
    expect(resolveQuickActionNavigation({ action: "flashcard", targetId: "1" }, decks)).toEqual({
      type: "push",
      key: "flashcardReview",
      params: { deckId: 1 },
    });
    // 所有牌组均无到期卡时退回闪卡主页
    expect(
      resolveQuickActionNavigation({ action: "flashcard" }, [makeDeck(1, "已清空", 0)])
    ).toEqual({
      type: "push",
      key: "flashcardHome",
      params: {},
    });
    expect(resolveQuickActionNavigation({ action: "agenda", targetId: "cal:41" }, decks)).toEqual({
      type: "push",
      key: "calendarEventDetail",
      params: { eventId: 41 },
    });
    expect(resolveQuickActionNavigation({ action: "agenda", targetId: "todo:18" }, decks)).toEqual({
      type: "push",
      key: "todoDetail",
      params: { todoId: 18 },
    });
    expect(resolveQuickActionNavigation({ action: "agenda" }, decks)).toEqual({
      type: "tab",
      key: "home",
    });
  });

  it("按首页同一口径聚合只读小组件快照：过滤已过日程、限制 3 条议程并正确统计闪卡与日记连续天数", () => {
    const now = new Date(2026, 11, 12, 9, 30, 0);
    const todayMidnight = new Date(2026, 11, 12, 0, 0, 0).getTime();
    const yesterdayMidnight = new Date(2026, 11, 11, 0, 0, 0).getTime();

    const snapshot = buildWidgetSnapshot({
      now,
      themeMode: "dark",
      calendarEvents: [
        makeEvent({ id: 1, title: "早间已结束会议", startTime: 480, endTime: 540 }),
        makeEvent({ id: 2, title: "小组件设计评审", startTime: 600, endTime: 660 }),
        makeEvent({ id: 3, title: "增量同步复盘", startTime: 930, endTime: 990 }),
      ],
      todoItems: [
        makeTodo({ id: 10, title: "确认 App Group 签名", dueAt: todayMidnight }),
        makeTodo({ id: 11, title: "补昨天逾期项", dueAt: yesterdayMidnight }),
        makeTodo({ id: 12, title: "已完成任务", isCompleted: true }),
      ],
      todoTotals: { total: 5, uncompleted: 2, completed: 3 },
      decks: [makeDeck(2, "Rust 实战", 5), makeDeck(3, "系统设计与架构", 9)],
      reviewedToday: 6,
      diaryEntries: [
        { id: 1, date: "2026-12-11", type: "daily", segments: [] } as unknown as DiaryEntry,
        { id: 2, date: "2026-12-10", type: "daily", segments: [] } as unknown as DiaryEntry,
      ],
    });

    expect(snapshot.date).toBe("2026-12-12");
    expect(snapshot.themeMode).toBe("dark");
    expect(snapshot.flashcards).toEqual({
      dueCount: 14,
      reviewedToday: 6,
      dailyGoal: 20,
      topDeckId: 3,
      topDeckName: "系统设计与架构",
    });
    expect(snapshot.todos).toEqual({
      todayRemaining: 2,
      overdueCount: 1,
      totalCompleted: 3,
      totalCount: 5,
    });
    expect(snapshot.diary).toEqual({ writtenToday: false, streak: 2 });
    expect(snapshot.agenda).toEqual([
      { id: "cal:2", kind: "calendar", time: "10:00", title: "小组件设计评审", done: false },
      { id: "cal:3", kind: "calendar", time: "15:30", title: "增量同步复盘", done: false },
      { id: "todo:11", kind: "todo", time: "逾期", title: "补昨天逾期项", done: false },
    ]);
  });
});
