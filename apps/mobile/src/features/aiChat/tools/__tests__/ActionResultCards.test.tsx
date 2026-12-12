import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PomodoroSession } from "../../../../types";
import * as tauri from "../../../../services/tauri";
import { PomodoroResultCard } from "../ActionResultCards";
import { DetailBody } from "../detailBodies";

let client: QueryClient;
vi.mock("../../../../router", () => ({
  getQueryClient: () => client,
  getNavigator: () => ({ push: vi.fn() }),
}));
vi.mock("../../../../services/tauri", () => ({
  pomodoroGetActiveSession: vi.fn(),
  pomodoroListPresets: vi.fn(async () => []),
  pomodoroStopSession: vi.fn(),
}));
vi.mock("../../../../services/content-write-context", () => ({
  captureContentWriteContext: vi.fn(async (database: string) => ({
    database,
    generation: "first",
    version: 0,
  })),
}));
vi.mock("../../../reminders/pomodoroLive", () => ({
  syncPomodoroLive: vi.fn(async () => undefined),
}));

let host: HTMLDivElement;
let root: Root;
let server: PomodoroSession | null;
const now = new Date(2026, 11, 12, 9).getTime();
const session = (): PomodoroSession => ({
  id: 71,
  presetId: 3,
  startTime: now - 298000,
  expectedMs: 300000,
  focusMs: 0,
  pauseTotalMs: 0,
  pauseCount: 0,
  pauses: [],
  status: "running",
  createTime: now,
  updateTime: now,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  server = session();
  vi.mocked(tauri.pomodoroGetActiveSession).mockImplementation(async () => server);
  vi.mocked(tauri.pomodoroStopSession).mockImplementation(async (_complete, _context, id) => {
    if (!server || server.id !== id) throw new Error("POMODORO_SESSION_CHANGED");
    const completed: PomodoroSession = { ...server, status: "completed", focusMs: 300000 };
    server = null;
    return completed;
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.useRealTimers();
});
const flush = async () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });

it("多个结果卡同时归零只完成一次单次会话，并刷新结束状态", async () => {
  const output = { action: "start", session: server, presetName: "Focus" };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PomodoroResultCard output={output} />
        <PomodoroResultCard output={output} />
      </QueryClientProvider>
    )
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await flush();
  expect(tauri.pomodoroStopSession).toHaveBeenCalledTimes(1);
  expect(tauri.pomodoroStopSession).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ generation: "first" }),
    71
  );
  expect(server).toBeNull();
  expect(client.getQueryData(["pomodoro", "active"])).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(tauri.pomodoroStopSession).toHaveBeenCalledTimes(1);
});

it("归零结算失败后停止自动请求，用户重试可完成原会话", async () => {
  vi.mocked(tauri.pomodoroStopSession).mockRejectedValueOnce(new Error("IPC unavailable"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PomodoroResultCard output={{ action: "start", session: server }} />
      </QueryClientProvider>
    )
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(12000);
  });
  await flush();
  expect(tauri.pomodoroStopSession).toHaveBeenCalledTimes(1);
  expect(server?.status).toBe("running");
  const retry = host.querySelector("button");
  if (!retry) throw new Error("结算失败后缺少重试操作");
  await act(async () => {
    retry.click();
  });
  await flush();
  expect(tauri.pomodoroStopSession).toHaveBeenCalledTimes(2);
  expect(server).toBeNull();
  expect(client.getQueryData(["pomodoro", "active"])).toBeNull();
});

it("循环阶段切换后继续计时到下一阶段，不将整组提前显示为结束", async () => {
  const first = {
    ...session(),
    cycle: {
      cycleId: 42,
      rounds: 2,
      round: 1,
      phase: "focus" as const,
      focusMs: 300000,
      breakMs: 5000,
      longBreakMs: 0,
      autoAdvance: true,
    },
  };
  server = first;
  vi.mocked(tauri.pomodoroGetActiveSession).mockImplementation(async () => {
    if (Date.now() >= now + 2000) {
      server = {
        ...first,
        id: 72,
        startTime: now + 2000,
        expectedMs: 5000,
        cycle: { ...first.cycle, phase: "break" },
      };
    }
    return server;
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PomodoroResultCard output={{ action: "start", session: first }} />
      </QueryClientProvider>
    )
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await flush();
  expect(client.getQueryData<PomodoroSession>(["pomodoro", "active"])?.id).toBe(72);
  expect(host.textContent).toContain("00:05");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(host.textContent).toContain("00:04");
  expect(tauri.pomodoroStopSession).not.toHaveBeenCalled();
});

it("番茄汇总按原生 count 与 focusMs 展示非零统计", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <DetailBody
          execution={{
            toolCallId: "summary",
            toolName: "pomodoro_query",
            status: "success",
            timestamp: now,
            input: "{}",
          }}
          input={{ scope: "summary" }}
          output={{ success: true, scope: "summary", today: { count: 3, focusMs: 1500000 } }}
          close={() => undefined}
        />
      </QueryClientProvider>
    )
  );
  expect(host.textContent).toContain("25m");
  expect(host.textContent).toContain("3");
});
