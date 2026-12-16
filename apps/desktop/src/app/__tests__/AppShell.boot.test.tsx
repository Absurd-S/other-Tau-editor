import { act, type ReactNode } from "react";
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
  PageProvider: ({ children }: { children: ReactNode }) => children,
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
vi.mock("../plugins/PluginProvider", () => ({
  DesktopPluginProvider: () => <div data-plugin-host />,
}));
vi.mock("@/commands/workspace-preferences", () => ({
  getWorkspacePreferences: vi.fn(async () => ({ onboarding: "done", disabledFeatures: [] })),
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

import { getWorkspacePreferences } from "@/commands/workspace-preferences";
import type { WorkspacePreferences } from "@/types/workspace-preferences";
import AppShell from "../AppShell";
import { useShellStore } from "../shellStore";
import {
  getWindowReadConnection,
  rememberDatabaseConnection,
  suspendWindowReads,
} from "@/services/command-context";
import { connectDatabaseByName } from "@/commands/database";
import useSettingStore from "@/stores/useSettingStore";
import { recordPerfStage } from "@/utils/perf-observer";

let client: QueryClient;
let root: Root;
let container: HTMLDivElement;
const pluginHost = () => container.querySelector("[data-plugin-host]");
async function waitForPluginHost() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(pluginHost()).not.toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers();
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
  suspendWindowReads();
  vi.mocked(connectDatabaseByName).mockImplementation(async databaseName => {
    rememberDatabaseConnection({ databaseName, connectionId: databaseName });
  });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  vi.useRealTimers();
});

it("缓存库名不变时等待设置就绪，再自动连接并进入页面", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )
  );
  expect(getWindowReadConnection()).toBeUndefined();
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
  expect(connectDatabaseByName).not.toHaveBeenCalled();
  expect(recordPerfStage).not.toHaveBeenCalled();

  await act(async () => {
    useSettingStore.setState({ inited: true });
  });
  expect(connectDatabaseByName).toHaveBeenCalledExactlyOnceWith("data.db");
  await waitForPluginHost();
  expect(getWindowReadConnection("data.db")?.connectionId).toBe("data.db");
  expect(recordPerfStage).toHaveBeenCalledWith("startup:database-ready", expect.any(Number));
});

it("首次打开和切库等待偏好，同库同步暂停读取和重连期间保留插件宿主", async () => {
  const first = Promise.withResolvers<WorkspacePreferences>();
  const other = Promise.withResolvers<WorkspacePreferences>();
  vi.mocked(getWorkspacePreferences).mockReturnValueOnce(first.promise);
  useSettingStore.setState({ inited: true });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )
  );
  expect(pluginHost()).toBeNull();
  const preferences: WorkspacePreferences = { onboarding: "done", disabledFeatures: [] };
  await act(async () => first.resolve(preferences));
  await waitForPluginHost();
  const host = pluginHost();

  let reads!: ReturnType<typeof suspendWindowReads>;
  act(() => {
    reads = suspendWindowReads();
  });
  expect(pluginHost()).toBe(host);
  act(() => {
    rememberDatabaseConnection({ databaseName: "data.db", connectionId: "reconnected" });
    reads.resume("data.db");
  });
  expect(pluginHost()).toBe(host);

  vi.mocked(getWorkspacePreferences).mockReturnValueOnce(other.promise);
  await act(async () => {
    useSettingStore.setState(({ setting }) => ({
      setting: { ...setting, database: { ...setting.database, active: "other.db" } },
    }));
  });
  expect(getWindowReadConnection("other.db")?.connectionId).toBe("other.db");
  expect(pluginHost()).toBeNull();
  await act(async () => other.resolve(preferences));
  await waitForPluginHost();
  expect(pluginHost()).not.toBe(host);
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
  expect(getWindowReadConnection()).toBeUndefined();
  expect(recordPerfStage).toHaveBeenCalledWith("startup:database-failed", expect.any(Number));
  expect(recordPerfStage).not.toHaveBeenCalledWith("startup:database-ready", expect.any(Number));
  await act(async () => {
    container.querySelector("button")?.click();
  });
  await waitForPluginHost();
  expect(connectDatabaseByName).toHaveBeenCalledTimes(2);
});

it("升级从副本切到原库再进入开库时，局部计数归零不会让总进度倒退", async ({ onTestFinished }) => {
  const ipc = new EventEmitter();
  const subscription = vi.spyOn(electron, "on").mockImplementation((channel, listener) => {
    ipc.on(channel, listener);
    return () => ipc.off(channel, listener);
  });
  onTestFinished(() => subscription.mockRestore());
  const opening = Promise.withResolvers<void>();
  vi.mocked(connectDatabaseByName).mockReturnValueOnce(opening.promise);
  useSettingStore.setState({ inited: true });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )
  );
  const report = (stage: string, completed: number, upgrade?: string) => {
    act(() => {
      ipc.emit("database:replica-progress", null, {
        databaseName: "data.db",
        progress: { stage, completed, total: 100, upgrade },
      });
    });
    const bar = container.querySelector('[role="progressbar"]');
    if (!bar) throw new Error("升级进度中断");
    return Number(bar.getAttribute("aria-valuenow")) / Number(bar.getAttribute("aria-valuemax"));
  };
  const checked = report("verifying-facts", 100, "preflight");
  const replay = report("scanning", 0, "preflight");
  expect(replay).toBeGreaterThanOrEqual(checked);
  const install = report("preparing", 0, "install");
  expect(install).toBeGreaterThan(replay);
  const saved = report("writing-changes", 100, "install");
  expect(saved).toBeGreaterThan(install);
  expect(report("scanning", 0)).toBeGreaterThan(saved);
  await act(async () => {
    rememberDatabaseConnection({ databaseName: "data.db", connectionId: "data.db" });
    opening.resolve();
  });
  await waitForPluginHost();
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
  await act(async () => {
    rememberDatabaseConnection({ databaseName: "other.db", connectionId: "other" });
    opening.resolve();
  });
  await waitForPluginHost();
  expect(getWindowReadConnection("other.db")?.connectionId).toBe("other");
});
