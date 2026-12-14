import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  MainReplicaControlRequest,
  MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import { useAutomaticSync } from "../useAutomaticSync";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { setActiveDatabase } from "../../../../services/database-runtime";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  set: vi.fn(),
  readSchedule: vi.fn().mockResolvedValue({
    autoSyncEnabled: true,
    pollIntervalMs: 300_000,
    syncOnForeground: true,
    resourceDownloadMode: "on-demand",
  }),
  writeSchedule: vi.fn(),
  syncNow: vi.fn(),
}));
vi.mock("../../../../services/replica-control", () => ({
  readMobileReplicaControl: boundary.read,
  setMobileReplicaControl: boundary.set,
  readMobileReplicaSyncConfiguration: boundary.readSchedule,
  writeMobileReplicaSyncConfiguration: boundary.writeSchedule,
  syncMobileReplicaNow: boundary.syncNow,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, input: { name: string }) => {
    if (command === "database_generation") return `generation-${input.name}`;
    throw new Error(`unexpected native boundary: ${command}`);
  },
}));

it.each([undefined, "history"] as const)(
  "%s中止请求沿原登记发出，切库后迟到完成不会覆盖新库或锁住新操作",
  async target => {
    const status = (intentId: string): MainReplicaControlStatus => ({
      registration: {
        enabled: true,
        phase: "active",
        intentId,
        providerId: `provider-${intentId}`,
      },
      runtime: { phase: "idle" },
    });
    const first = status("first"),
      second = status("second");
    boundary.read.mockImplementation(async ({ context }) =>
      context.database === "first" ? first : second
    );
    let enteredResolve: () => void = () => undefined;
    let complete: (status: MainReplicaControlStatus) => void = () => undefined;
    const entered = new Promise<void>(resolve => {
      enteredResolve = resolve;
    });
    const completing = new Promise<MainReplicaControlStatus>(resolve => {
      complete = resolve;
    });
    let request: MainReplicaControlRequest | undefined;
    let originalCheck: (() => void) | undefined;
    boundary.set.mockImplementation(async input => {
      request = input.request;
      originalCheck = input.check;
      enteredResolve();
      return completing;
    });
    let state: ReturnType<typeof useAutomaticSync> | undefined;
    const current = () => {
      if (!state) throw new Error("hook not mounted");
      return state;
    };
    function Screen({ database }: { database: string }) {
      state = useAutomaticSync(database);
      return null;
    }
    const host = document.createElement("div"),
      root = createRoot(host);
    const render = async (database: string) => {
      setActiveDatabase(database);
      await act(async () => root.render(<Screen database={database} />));
    };
    try {
      await render("first");
      expect(current().status).toEqual(first);
      await act(async () => {
        current().cancelCollection("a".repeat(64), target);
        await entered;
      });
      expect(current().busy).toBe(true);
      expect(request).toEqual({
        enabled: true,
        providerId: "provider-first",
        intentId: "first",
        collection: { action: "cancel", id: "a".repeat(64), ...(target ? { target } : {}) },
      });
      await render("second");
      expect(current().status).toEqual(second);
      expect(current().busy).toBe(false);
      if (!originalCheck) throw new Error("original check missing");
      expect(originalCheck).toThrow("DATABASE_REPLACED");
      await act(async () => complete(first));
      expect(current().status).toEqual(second);
      expect(current().error).toBeUndefined();
      expect(current().busy).toBe(false);
    } finally {
      complete(first);
      await act(async () => root.unmount());
      setActiveDatabase("");
      vi.clearAllMocks();
    }
  }
);

it("配置读取失败时仍可读取登记，但不能用默认值覆盖已关闭的自动同步", async () => {
  const status: MainReplicaControlStatus = {
    registration: { enabled: true, phase: "active", intentId: "intent", providerId: "provider" },
    runtime: { phase: "idle" },
  };
  const failure = new Error("schedule unavailable");
  const saved = {
    autoSyncEnabled: false,
    pollIntervalMs: 600_000,
    syncOnForeground: false,
    resourceDownloadMode: "on-demand",
  } as const;
  boundary.read.mockResolvedValue(status);
  boundary.readSchedule.mockRejectedValue(failure);
  let persisted: ReplicaSyncConfiguration = saved;
  boundary.writeSchedule
    .mockReset()
    .mockImplementation(async (_input, config: ReplicaSyncConfiguration) => {
      persisted = config;
      return config;
    });
  let state: ReturnType<typeof useAutomaticSync> | undefined;
  const current = () => {
    if (!state) throw new Error("hook not mounted");
    return state;
  };
  function Screen() {
    state = useAutomaticSync("schedule-library");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  setActiveDatabase("schedule-library");
  try {
    await act(async () => root.render(<Screen />));
    expect(current().status).toEqual(status);
    expect(current().schedule).toBeUndefined();
    expect(current().error).toBe(failure);
    await act(async () => {
      await current().configure({ resourceDownloadMode: "idle-prefetch" });
    });
    expect(boundary.writeSchedule).not.toHaveBeenCalled();
    boundary.readSchedule.mockImplementation(async () => persisted);
    await act(async () => current().read());
    await vi.waitFor(() => expect(current().schedule).toEqual(saved));
    await act(async () => {
      await current().configure({ resourceDownloadMode: "idle-prefetch" });
    });
    expect(current().schedule).toEqual({ ...saved, resourceDownloadMode: "idle-prefetch" });
    expect(current().error).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    setActiveDatabase("");
    vi.clearAllMocks();
  }
});

it("轮询期间写入配置失败，旧读取完成后仍可获取新状态", async () => {
  const status: MainReplicaControlStatus = { runtime: { phase: "idle", lastCheckedAt: 10 } };
  boundary.read.mockResolvedValue(status);
  boundary.writeSchedule.mockRejectedValueOnce(new Error("write failed"));
  let state: ReturnType<typeof useAutomaticSync>;
  function Screen() {
    state = useAutomaticSync("schedule-race");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  setActiveDatabase("schedule-race");
  let resolve!: (value: MainReplicaControlStatus) => void;
  const stale = new Promise<MainReplicaControlStatus>(done => {
    resolve = done;
  });
  try {
    await act(async () => root.render(<Screen />));
    boundary.read.mockReturnValueOnce(stale);
    await act(async () => state.read());
    await act(async () => {
      await state.configure({ autoSyncEnabled: false });
    });
    await act(async () => resolve(status));
    boundary.read.mockResolvedValue({ runtime: { phase: "idle", lastCheckedAt: 20 } });
    await act(async () => state.read());
    await vi.waitFor(() => expect(state.status?.runtime.lastCheckedAt).toBe(20));
  } finally {
    resolve(status);
    await act(async () => root.unmount());
    setActiveDatabase("");
    vi.clearAllMocks();
  }
});
