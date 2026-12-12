// 专注对象选择面板（BottomSheet）：支持搜索过滤，列出「不关联对象」+ 今日日程 + 未完成待办。

import { useMemo, useState } from "react";
import { CalendarDays, CircleOff, ListTodo, Search, X } from "lucide-react";
import { BottomSheet } from "../../../components/BottomSheet";
import { CheckBubble } from "../../../components/CheckBubble";
import { useCalendars, useCalendarEventsByRange } from "../../calendar/queries";
import { dayStart } from "../../calendar/utils";
import { useTodoItems } from "../../todo/queries";
import type { PomodoroBindTarget } from "../../../types";
import { pomoText, usePomodoroI18n } from "../i18n";

export type BindTargetSelection = {
  target: PomodoroBindTarget;
  title: string;
};

type BindTargetSheetProps = {
  open: boolean;
  currentEventId?: number | null;
  currentTodoId?: number | null;
  onSelect: (next: BindTargetSelection | null) => void;
  onClose: () => void;
};

function formatMinutes(minutes: number): string {
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mm = String(minutes % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function BindTargetSheet({
  open,
  currentEventId,
  currentTodoId,
  onSelect,
  onClose,
}: BindTargetSheetProps) {
  usePomodoroI18n();
  const [query, setQuery] = useState("");
  const todayStart = useMemo(() => dayStart(Date.now()), []);
  const calendarsQuery = useCalendars();
  const visibleCalendarIds = useMemo(
    () =>
      (calendarsQuery.data ?? [])
        .filter(calendar => !calendar.archived && calendar.visible && !calendar.isInSystemGroup)
        .map(calendar => calendar.id),
    [calendarsQuery.data]
  );
  const eventsQuery = useCalendarEventsByRange({
    startDate: todayStart,
    endDate: todayStart,
    calendarIds: visibleCalendarIds,
    enabled: open && visibleCalendarIds.length > 0,
  });
  const todosQuery = useTodoItems({ systemType: "all" });

  const keyword = query.trim().toLowerCase();

  const todayEvents = useMemo(() => {
    const seen = new Set<number>();
    const result: Array<{ id: number; title: string; timeText: string }> = [];
    for (const event of eventsQuery.data ?? []) {
      if (event.isInSystemEvent) continue;
      // 重复日程的展开实例 id 可能是虚拟值，绑定写入需落回数据库真实主记录 id
      const realId = event.isRecurringOverride ? event.id : (event.recurringMasterId ?? event.id);
      if (seen.has(realId)) continue;
      seen.add(realId);
      const title = event.title.trim();
      if (!title) continue;
      if (keyword && !title.toLowerCase().includes(keyword)) continue;
      const timeText = event.allDay
        ? pomoText("bind.allDay")
        : event.startTime != null && event.endTime != null
          ? `${formatMinutes(event.startTime)} – ${formatMinutes(event.endTime)}`
          : event.startTime != null
            ? formatMinutes(event.startTime)
            : "";
      result.push({ id: realId, title, timeText });
    }
    return result;
  }, [eventsQuery.data, keyword]);

  const activeTodos = useMemo(() => {
    const items = todosQuery.data ?? [];
    return items
      .filter(item => {
        if (item.isArchived || item.parentId || item.isCompleted) return false;
        const title = item.title.trim();
        if (!title) return false;
        return !keyword || title.toLowerCase().includes(keyword);
      })
      .sort((a, b) => {
        const dueA = a.dueAt ?? Number.MAX_SAFE_INTEGER;
        const dueB = b.dueAt ?? Number.MAX_SAFE_INTEGER;
        if (dueA !== dueB) return dueA - dueB;
        return b.updateTime - a.updateTime;
      })
      .slice(0, 40);
  }, [todosQuery.data, keyword]);

  const hasCurrent = currentEventId != null || currentTodoId != null;

  const choose = (next: BindTargetSelection | null) => {
    onSelect(next);
    setQuery("");
    onClose();
  };

  return (
    <BottomSheet
      open={open}
      title={pomoText("bind.sheetTitle")}
      onClose={() => {
        setQuery("");
        onClose();
      }}
    >
      <div className="flex max-h-[68dvh] flex-col">
        <div className="bg-page mb-3 flex items-center gap-2 rounded-[14px] px-3 py-2">
          <Search size={15} className="text-ink-3 shrink-0" aria-hidden />
          <input
            type="text"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={pomoText("bind.searchPlaceholder")}
            className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-ink-3 grid h-6 w-6 shrink-0 place-items-center rounded-full"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pb-2">
          {!keyword ? (
            <button
              type="button"
              onClick={() => choose(null)}
              className="bg-page active:bg-hover flex w-full items-center gap-3 rounded-[15px] px-3.5 py-3 text-left transition-colors"
            >
              <span className="bg-surface text-ink-3 grid h-8 w-8 shrink-0 place-items-center rounded-full">
                <CircleOff size={15} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="text-ink-1 block text-[13.5px] font-bold">
                  {pomoText("bind.clear")}
                </span>
                <span className="text-ink-3 mt-0.5 block text-[11px]">
                  {pomoText("bind.clearDesc")}
                </span>
              </span>
              {!hasCurrent ? <CheckBubble /> : null}
            </button>
          ) : null}

          {todayEvents.length > 0 ? (
            <section>
              <p className="text-ink-3 mb-1.5 px-1 text-[11px] font-extrabold tracking-[0.06em]">
                {pomoText("bind.sectionEvents")}
              </p>
              <div className="bg-page overflow-hidden rounded-[15px]">
                {todayEvents.map(event => {
                  const selected = currentEventId === event.id;
                  return (
                    <button
                      key={`event:${event.id}`}
                      type="button"
                      onClick={() =>
                        choose({
                          target: { kind: "event", eventId: event.id },
                          title: event.title,
                        })
                      }
                      className="border-line-1 active:bg-hover flex w-full items-center gap-3 border-b border-dashed px-3.5 py-3 text-left transition-colors last:border-b-0"
                    >
                      <span className="bg-tag-2-soft text-tag-2 grid h-8 w-8 shrink-0 place-items-center rounded-full">
                        <CalendarDays size={15} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="text-ink-1 block truncate text-[13.5px] font-semibold">
                          {event.title}
                        </span>
                        {event.timeText ? (
                          <span className="text-ink-3 mt-0.5 block text-[11px] tabular-nums">
                            {event.timeText}
                          </span>
                        ) : null}
                      </span>
                      {selected ? <CheckBubble /> : null}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {activeTodos.length > 0 ? (
            <section>
              <p className="text-ink-3 mb-1.5 px-1 text-[11px] font-extrabold tracking-[0.06em]">
                {pomoText("bind.sectionTodos")}
              </p>
              <div className="bg-page overflow-hidden rounded-[15px]">
                {activeTodos.map(todo => {
                  const selected = currentEventId == null && currentTodoId === todo.id;
                  return (
                    <button
                      key={`todo:${todo.id}`}
                      type="button"
                      onClick={() =>
                        choose({
                          target: { kind: "todo", todoId: todo.id },
                          title: todo.title.trim(),
                        })
                      }
                      className="border-line-1 active:bg-hover flex w-full items-center gap-3 border-b border-dashed px-3.5 py-3 text-left transition-colors last:border-b-0"
                    >
                      <span className="bg-accent-soft text-accent-text grid h-8 w-8 shrink-0 place-items-center rounded-full">
                        <ListTodo size={15} />
                      </span>
                      <span className="text-ink-1 min-w-0 flex-1 truncate text-[13.5px] font-semibold">
                        {todo.title}
                      </span>
                      {selected ? <CheckBubble /> : null}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {todayEvents.length === 0 && activeTodos.length === 0 ? (
            <p className="text-ink-3 py-8 text-center text-[12.5px]">{pomoText("bind.empty")}</p>
          ) : null}
        </div>
      </div>
    </BottomSheet>
  );
}
