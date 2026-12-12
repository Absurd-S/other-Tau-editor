import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useThemeStore } from "@tau/themes/react";
import { useLocalDay } from "../../hooks/useLocalDay";
import {
  activeDatabase,
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../services/database-runtime";
import {
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import * as tauri from "../../services/tauri";
import { useCalendarEventsByRange, useCalendars } from "../calendar/queries";
import { addDays } from "../calendar/utils";
import { useDiaryEntries } from "../diary/queries";
import {
  todayReviewedCount,
  useFlashcardDecks,
  useFlashcardReviewStats,
} from "../flashcard/queries";
import {
  useTodoGroupStats,
  useTodoItems,
  useTodoSystemGroups,
  useTodayRecurringCompletions,
} from "../todo/queries";
import { buildWidgetSnapshot } from "./quickActionRouter";
import { createWidgetSnapshotPublisher } from "./widgetSnapshotPublisher";

const SNAPSHOT_SYNC_DEBOUNCE_MS = 500;

function isSnapshotQuery(key: readonly unknown[]) {
  return (
    (key[0] === "todo" && ["stats", "systemGroups", "recurrenceDays"].includes(String(key[1]))) ||
    (key[0] === "todo" && key[1] === "items" && key[2] === "system" && key[3] === "all") ||
    (key[0] === "flashcard" &&
      (key[1] === "decks" || (key[1] === "stats" && key[2] === "reviews" && key[3] === 1))) ||
    (key[0] === "diary" && key[1] === "entries") ||
    (key[0] === "calendar" && (key[1] === "calendars" || key[1] === "events"))
  );
}

type ReadySource = { context: ContentWriteContext; day: number };

/** 复用业务查询，完整且属于当前资料库、当天的数据才允许发布。 */
export function WidgetSnapshotSyncHost() {
  const themeMode = useThemeStore(state => (state.mode === "dark" ? "dark" : "light"));
  const todayStartMs = useLocalDay();
  const database = activeDatabase();
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database)
  );
  const previousSource = useRef({ database, day: todayStartMs, version: replacement.version });
  const queryClient = useQueryClient();
  const [source, setSource] = useState<ReadySource | null>(null);
  const todoStatsQuery = useTodoGroupStats();
  const systemGroupsQuery = useTodoSystemGroups();
  const allTodosQuery = useTodoItems({ systemType: "all" });
  const todayCompletionsQuery = useTodayRecurringCompletions(allTodosQuery.data ?? []);
  const flashcardDecksQuery = useFlashcardDecks();
  const flashcardStatsQuery = useFlashcardReviewStats(1);
  const diaryEntriesQuery = useDiaryEntries();
  const calendarsQuery = useCalendars();
  const visibleCalendarIds = useMemo(
    () =>
      calendarsQuery.data?.filter(calendar => calendar.visible).map(calendar => calendar.id) ??
      null,
    [calendarsQuery.data]
  );
  const calendarTodayQuery = useCalendarEventsByRange({
    startDate: todayStartMs,
    endDate: addDays(todayStartMs, 1) - 1,
    calendarIds: visibleCalendarIds ?? [],
    enabled: visibleCalendarIds !== null,
  });

  useEffect(() => {
    let live = true;
    let refreshId = 0;
    const sourceChanged =
      previousSource.current.day !== todayStartMs ||
      previousSource.current.database !== database ||
      previousSource.current.version !== replacement.version;
    if (!replacement.active)
      previousSource.current = { database, day: todayStartMs, version: replacement.version };
    setSource(null);
    const refresh = async () => {
      const id = ++refreshId;
      setSource(null);
      if (!database || replacement.active) return;
      try {
        const context = await captureContentWriteContext(database);
        // 昨日缓存必须失效；同日初次挂载只复用/重取过期查询，避免重复首屏请求。
        await queryClient.invalidateQueries(
          {
            predicate: query =>
              isSnapshotQuery(query.queryKey) &&
              query.state.dataUpdatedAt > 0 &&
              (sourceChanged || query.state.dataUpdatedAt < todayStartMs),
          },
          { cancelRefetch: false }
        );
        await queryClient.refetchQueries(
          { predicate: query => isSnapshotQuery(query.queryKey), type: "active", stale: true },
          { cancelRefetch: false }
        );
        if (live && id === refreshId) setSource({ context, day: todayStartMs });
      } catch (error) {
        console.warn("[widget] 刷新快照来源失败", error);
      }
    };
    const onForeground = () => void refresh();
    const onVisible = () => {
      if (document.visibilityState !== "hidden") onForeground();
    };
    document.addEventListener("visibilitychange", onVisible);
    let unlisten: (() => void) | undefined;
    void listen("app-foreground", onForeground)
      .then(stop => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(error => console.warn("[widget] 前台监听失败", error));
    onForeground();
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", onVisible);
      unlisten?.();
    };
  }, [database, todayStartMs, replacement.active, replacement.version, queryClient]);

  const queries = [
    todoStatsQuery,
    systemGroupsQuery,
    allTodosQuery,
    flashcardDecksQuery,
    flashcardStatsQuery,
    diaryEntriesQuery,
    calendarsQuery,
    calendarTodayQuery,
  ];
  const recurringNeeded =
    allTodosQuery.data?.some(item => item.type === "recurring" && item.recurrence != null) ?? false;
  const ready =
    source?.day === todayStartMs &&
    source.context.database === database &&
    source.context.version === replacement.version &&
    !replacement.active &&
    queries.every(
      query => query.isSuccess && !query.isFetching && query.dataUpdatedAt >= todayStartMs
    ) &&
    (!recurringNeeded || (todayCompletionsQuery.isSuccess && !todayCompletionsQuery.isFetching));
  const allGroupId = systemGroupsQuery.data?.find(group => group.systemType === "all")?.id;
  const totals = allGroupId == null ? undefined : todoStatsQuery.data?.[allGroupId];
  const snapshot = useMemo(() => {
    if (
      !ready ||
      !source ||
      !allTodosQuery.data ||
      !flashcardDecksQuery.data ||
      !diaryEntriesQuery.data ||
      !calendarTodayQuery.data ||
      !totals
    )
      return null;
    return buildWidgetSnapshot({
      now: new Date(),
      themeMode,
      calendarEvents: calendarTodayQuery.data,
      todoItems: allTodosQuery.data,
      todayCompletions: todayCompletionsQuery.data,
      todoTotals: {
        total: totals.total,
        uncompleted: totals.uncompleted,
        completed: Math.max(0, totals.total - totals.uncompleted),
      },
      decks: flashcardDecksQuery.data,
      reviewedToday: todayReviewedCount(flashcardStatsQuery.data),
      diaryEntries: diaryEntriesQuery.data,
    });
  }, [
    ready,
    source,
    themeMode,
    calendarTodayQuery.data,
    allTodosQuery.data,
    todayCompletionsQuery.data,
    totals,
    flashcardDecksQuery.data,
    flashcardStatsQuery.data,
    diaryEntriesQuery.data,
  ]);

  const publisher = useMemo(
    () =>
      createWidgetSnapshotPublisher(tauri.updateWidgetSnapshot, error =>
        console.warn("[widget] 快照写入失败", error)
      ),
    []
  );
  const latest = useRef({ snapshot, source });
  latest.current = { snapshot, source };
  useEffect(() => {
    if (!snapshot || !source) {
      publisher.clear();
      return;
    }
    const timer = window.setTimeout(
      () => void publisher.publish(snapshot, source.context),
      SNAPSHOT_SYNC_DEBOUNCE_MS
    );
    return () => window.clearTimeout(timer);
  }, [snapshot, source, publisher]);
  useEffect(() => {
    const flush = () => {
      const current = latest.current;
      if (current.snapshot && current.source)
        void publisher.publish(current.snapshot, current.source.context);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    let unlisten: (() => void) | undefined;
    let live = true;
    void listen("app-background", flush)
      .then(stop => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(error => console.warn("[widget] 后台监听失败", error));
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", onVisibility);
      unlisten?.();
      publisher.clear();
    };
  }, [publisher]);
  return null;
}
