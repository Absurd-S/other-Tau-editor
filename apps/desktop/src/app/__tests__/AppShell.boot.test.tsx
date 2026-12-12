import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EventEmitter } from "node:events";
import * as electron from "@/electron";
import { LIBRARY_CATALOG_QUERY } from "@/features/library-storage/catalog";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/stores/useSettingStore", async () => {
  const { create } = await import("zustand");
  return {
    default: create(() => ({
      inited: false,
      setting: { database: { active: "data.db" } },
    })),
  };
});
vi.mock("@/stores/useGlobalStateStore", async () => {
  const { create } = await import("zustand");
  return { default: create(() => ({ databaseStatus: {} })) };
});
vi.mock("@/commands/library-storage", () => ({
  readLibraryCatalog: async () => ({ libraries: [{ name: "data.db" }, { name: "other.db" }] }),
  readLibraryMoves: async () => ({ operations: [] }),
}));
vi.mock("@/commands/file", async original => ({
  ...(await original<typeof import("@/commands/file")>()),
  pathExists: async () => true,
}));
vi.mock("@/commands/database", () => ({ connectDatabaseByName: vi.fn() }));
vi.mock("@/utils/perf-observer", () => ({ recordPerfStage: vi.fn() }));
vi.mock("@/page/PageProvider", () => ({
  PageProvider: () => <div>页面已就绪</div>,
  usePage: vi.fn(),
}));
vi.mock("@/page/PageHost", () => ({ PageHost: () => null }));
vi.mock("../PageNavigationBridge", () => ({
  PageNavigationBridge: () => null,
}));
vi.mock("@tau/ui", async importOriginal => ({
  ...(await importOriginal<typeof import("@tau/ui")>()),
  Loading: ({ label }: { label: string }) => <div>{label}</div>,
  NotificationHost: () => null,
  ToastHost: () => null,
  initScrollbarAutoHide: () => vi.fn(),
}));
vi.mock("@/features/search/SearchPalette", () => ({
  SearchPalette: () => null,
}));
vi.mock("@/features/settings/SettingsScreen", () => ({
  SettingsScreen: () => null,
}));
vi.mock("@/features/transfer/MarkdownExportHost", () => ({
  MarkdownExportHost: () => null,
}));
vi.mock("@/features/transfer/ImportWizardHost", () => ({
  ImportWizardHost: () => null,
}));
vi.mock("@/features/search/searchStore", () => ({ useSearchStore: vi.fn() }));
vi.mock("@/features/search/searchMeta", () => ({ isReplayableVisit: vi.fn() }));
vi.mock("../useThemeRuntime", () => ({ useThemeRuntime: vi.fn() }));
vi.mock("../featureQueries", () => ({
  useWorkspacePreferences: () => ({ isPending: false, data: { onboarding: "done" } }),
}));
vi.mock("../Sidebar", () => ({ Sidebar: () => null }));
vi.mock("../Titlebar", () => ({ Titlebar: () => null }));
vi.mock("../AssistDock", () => ({ AssistDock: () => null }));
// 通知产生端与跨窗口桥不属于启动流程的关注点，空挂避免拉入其依赖树
vi.mock("@/features/notifications/useNotificationBridge", () => ({
  useNotificationBridge: () => vi.fn(),
}));
vi.mock("@/components/JoinRequestNotifications", () => ({
  default: () => null,
}));
vi.mock("@/components/AutoUpdateChecker", () => ({ default: () => null }));
vi.mock("@/pages", () => ({}));

import AppShell from "../AppShell";
import { useShellStore } from "../shellStore";
import { connectDatabaseByName } from "@/commands/database";
import useSettingStore from "@/stores/useSettingStore";
import useGlobalStateStore from "@/stores/useGlobalStateStore";
import { recordPerfStage } from "@/utils/perf-observer";

let client: QueryClient;
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient();
  client.setQueryData(LIBRARY_CATALOG_QUERY, {
    libraries: [{ name: "data.db" }, { name: "other.db" }],
  });
  useSettingStore.setState(state => ({
    inited: false,
    setting: {
      ...state.setting,
      database: {
        ...state.setting.database,
        active: "data.db",
        databases: [
          { name: "data.db", version: 1 },
          { name: "other.db", version: 1 },
        ],
      },
    },
  }));
  useGlobalStateStore.setState({ databaseStatus: {} });
  vi.mocked(connectDatabaseByName).mockResolvedValue(undefined);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
});

it("缓存库名不变时等待设置就绪，再自动连接并进入页面", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )
  );
  expect(useGlobalStateStore.getState().databaseStatus["data.db"]).toBeUndefined();
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
  expect(connectDatabaseByName).not.toHaveBeenCalled();
  expect(recordPerfStage).not.toHaveBeenCalled();

  await act(async () => {
    useSettingStore.setState({ inited: true });
  });
  expect(connectDatabaseByName).toHaveBeenCalledExactlyOnceWith("data.db");
  expect(container.textContent).toContain("页面已就绪");
  expect(useGlobalStateStore.getState().databaseStatus["data.db"]).toBe("ready");
  expect(recordPerfStage).toHaveBeenCalledWith("startup:database-ready", expect.any(Number));
});

it("设置已就绪时直接连接，真实连接失败仍显示错误并可重试", async () => {
  useSettingStore.setState({ inited: true });
  vi.mocked(connectDatabaseByName).mockRejectedValueOnce(new Error("开库失败"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )
  );
  expect(container.textContent).toContain("开库失败");
  expect(useGlobalStateStore.getState().databaseStatus["data.db"]).toBe("error");
  expect(recordPerfStage).toHaveBeenCalledWith("startup:database-failed", expect.any(Number));
  expect(recordPerfStage).not.toHaveBeenCalledWith("startup:database-ready", expect.any(Number));
  await act(async () => {
    container.querySelector("button")?.click();
  });
  expect(container.textContent).toContain("页面已就绪");
  expect(connectDatabaseByName).toHaveBeenCalledTimes(2);
});

it("切换库时释放旧网页与返回目标，再连接新库", async ({ onTestFinished }) => {
  const ipc = new EventEmitter();
  const subscription = vi.spyOn(electron, "on").mockImplementation((channel, listener) => {
    ipc.on(channel, listener);
    return () => ipc.off(channel, listener);
  });
  onTestFinished(() => subscription.mockRestore());
  useSettingStore.setState({ inited: true });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )
  );
  const opening = Promise.withResolvers<void>();
  vi.mocked(connectDatabaseByName).mockReturnValueOnce(opening.promise);
  useShellStore.getState().showAssist("chat");
  await useShellStore
    .getState()
    .pushAssist([{ view: "web", params: { url: "https://example.org/old" } }]);
  await act(async () => {
    useSettingStore.setState(state => ({
      setting: {
        ...state.setting,
        database: { ...state.setting.database, active: "other.db" },
      },
    }));
  });
  expect(useShellStore.getState().assistStack.map(entry => entry.view)).toEqual(["chat"]);
  expect(connectDatabaseByName).toHaveBeenNthCalledWith(2, "other.db");
  const report = (databaseName: string, completed: number) =>
    act(() => {
      ipc.emit("database:replica-progress", null, {
        databaseName,
        progress: { stage: "scanning", completed, total: 100 },
      });
    });
  report("other.db", 42);
  report("data.db", 88);
  expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
  await act(async () => opening.resolve());
  expect(container.textContent).toContain("页面已就绪");
  expect(useGlobalStateStore.getState().databaseStatus["other.db"]).toBe("ready");
});
