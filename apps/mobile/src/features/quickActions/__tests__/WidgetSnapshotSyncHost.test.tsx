import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replaceLocalLibrary, setActiveDatabase } from "../../../services/database-runtime";
import { WidgetSnapshotSyncHost } from "../WidgetSnapshotSyncHost";

const native = vi.hoisted(() => ({
  todoGetGroupStats: vi.fn(),
  todoGetSystemGroupStats: vi.fn(),
  todoGetSystemGroups: vi.fn(),
  todoListItemsByType: vi.fn(),
  todoGetRecurrenceDays: vi.fn(),
  flashcardListDecks: vi.fn(),
  flashcardReviewStats: vi.fn(),
  diaryListEntries: vi.fn(),
  calendarGetAll: vi.fn(),
  calendarEventGetByDateRange: vi.fn(),
  updateWidgetSnapshot: vi.fn(),
}));
vi.mock("../../../services/tauri", () => native);
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => "generation" }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
let root: Root;
let client: QueryClient;
async function advance(ms = 20) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 12, 12));
  vi.resetAllMocks();
  setActiveDatabase("notes.db");
  native.todoGetGroupStats.mockResolvedValue([]);
  native.todoGetSystemGroupStats.mockResolvedValue([{ groupId: 1, total: 0, uncompleted: 0 }]);
  native.todoGetSystemGroups.mockResolvedValue([{ id: 1, systemType: "all" }]);
  native.todoListItemsByType.mockResolvedValue([]);
  native.todoGetRecurrenceDays.mockResolvedValue({});
  native.flashcardListDecks.mockResolvedValue([]);
  native.flashcardReviewStats.mockResolvedValue([{ count: 3 }]);
  native.diaryListEntries.mockResolvedValue([]);
  native.calendarGetAll.mockResolvedValue([]);
  native.calendarEventGetByDateRange.mockResolvedValue([]);
  native.updateWidgetSnapshot.mockResolvedValue(undefined);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  document.body.innerHTML = "";
  vi.useRealTimers();
});
async function mount() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <WidgetSnapshotSyncHost />
      </QueryClientProvider>
    );
  });
  await advance();
}

it("慢查询完成前不发布空快照，真正空资料库仍会清空旧快照", async () => {
  let finish!: (value: unknown[]) => void;
  native.flashcardListDecks.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  await mount();
  await advance(1000);
  expect(native.updateWidgetSnapshot).not.toHaveBeenCalled();
  await act(async () => finish([]));
  await advance(550);
  expect(native.updateWidgetSnapshot).toHaveBeenCalledTimes(1);
  const [snapshot, source] = native.updateWidgetSnapshot.mock.calls[0];
  expect(snapshot.agenda).toEqual([]);
  expect(snapshot.todos.totalCount).toBe(0);
  expect(source).toMatchObject({ database: "notes.db", generation: "generation" });
});

it("跨日先重新读取统计，再发布今天的日期与复习数", async () => {
  await mount();
  await advance(550);
  expect(native.updateWidgetSnapshot.mock.lastCall?.[0].flashcards.reviewedToday).toBe(3);
  native.flashcardReviewStats.mockResolvedValue([{ count: 0 }]);
  vi.setSystemTime(new Date(2026, 11, 13, 0, 1));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await advance(550);
  const today = native.updateWidgetSnapshot.mock.lastCall?.[0];
  expect(today.date).toBe("2026-12-13");
  expect(today.flashcards.reviewedToday).toBe(0);
  expect(native.flashcardReviewStats).toHaveBeenCalledTimes(2);
});

it("统计查询失败时保留原快照，不把失败当作空数据", async () => {
  native.calendarEventGetByDateRange.mockRejectedValue(new Error("database unavailable"));
  await mount();
  await advance(1000);
  expect(native.updateWidgetSnapshot).not.toHaveBeenCalled();
});

it("系统日期调回前一天时也重新读取排期", async () => {
  await mount();
  await advance(550);
  native.flashcardReviewStats.mockResolvedValue([{ count: 8 }]);
  vi.setSystemTime(new Date(2026, 11, 11, 12));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await advance(550);
  const today = native.updateWidgetSnapshot.mock.lastCall?.[0];
  expect(today.date).toBe("2026-12-11");
  expect(today.flashcards.reviewedToday).toBe(8);
});

it("同名资料库被替换后不能把旧缓存标成新代次", async () => {
  await mount();
  await advance(550);
  native.flashcardReviewStats.mockResolvedValue([{ count: 9 }]);
  await act(async () => {
    await replaceLocalLibrary("notes.db", async () => undefined);
  });
  await advance(550);
  const [snapshot, source] = native.updateWidgetSnapshot.mock.lastCall!;
  expect(snapshot.flashcards.reviewedToday).toBe(9);
  expect(source.version).toBeGreaterThan(0);
});
