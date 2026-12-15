import { EventEmitter } from "node:events";
import * as electron from "@/electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/commands/database", () => ({ connectDatabaseByName: vi.fn() }));
vi.mock("@/stores/useSettingStore", async () => {
  const { create } = await import("zustand");
  return {
    default: create(() => ({
      inited: true,
      setting: { database: { active: "new.db" } },
    })),
  };
});

import { connectDatabaseByName } from "@/commands/database";
import { getWindowReadConnection, rememberDatabaseConnection } from "@/services/command-context";
import { queryClient } from "@/queryClient";
import useSettingStore from "@/stores/useSettingStore";
import { ensureDatabaseReady } from "../databaseReady";

beforeEach(() => {
  vi.mocked(connectDatabaseByName)
    .mockReset()
    .mockImplementation(async databaseName => {
      rememberDatabaseConnection({ databaseName, connectionId: "new-connection" });
    });
  useSettingStore.setState(state => ({
    setting: {
      ...state.setting,
      database: { ...state.setting.database, active: "new.db" },
    },
  }));
});
afterEach(() => queryClient.clear());

it("切库连接成功后丢弃旧库的新鲜空缓存，首页和项目重新查询", async () => {
  const keys = [
    ["home", "snapshot"],
    ["projects", "list"],
  ];
  for (const key of keys) queryClient.setQueryData(key, []);
  expect(await ensureDatabaseReady()).toBe(true);
  for (const key of keys) {
    const fetch = vi.fn(async () => ["新库数据"]);
    expect(
      await queryClient.fetchQuery({
        queryKey: key,
        queryFn: fetch,
        staleTime: Infinity,
      })
    ).toEqual(["新库数据"]);
    expect(fetch).toHaveBeenCalledOnce();
  }
});

it("切库前的在途查询迟到不会覆盖新库缓存", async () => {
  const key = ["home", "snapshot"];
  let finish!: (value: string[]) => void;
  const oldRequest = queryClient
    .fetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise<string[]>(resolve => {
          finish = resolve;
        }),
    })
    .catch(() => undefined);
  expect(await ensureDatabaseReady()).toBe(true);
  const fresh = vi.fn(async () => ["新库数据"]);
  const newRequest = queryClient.fetchQuery({ queryKey: key, queryFn: fresh });
  finish(["旧库数据"]);
  await oldRequest;
  expect(await newRequest).toEqual(["新库数据"]);
  expect(queryClient.getQueryData(key)).toEqual(["新库数据"]);
});

it("同名库旧开库请求迟到，不能清理新缓存或重新放开失败的读取", async () => {
  const pending = Promise.withResolvers<void>();
  vi.mocked(connectDatabaseByName).mockReturnValueOnce(pending.promise);
  const old = ensureDatabaseReady();
  vi.mocked(connectDatabaseByName).mockRejectedValueOnce(new Error("cannot open"));
  expect(await ensureDatabaseReady()).toBe(false);
  queryClient.setQueryData(["current"], 1);
  rememberDatabaseConnection({ databaseName: "new.db", connectionId: "old" });
  pending.resolve();
  expect(await old).toBe(false);
  expect(getWindowReadConnection()).toBeUndefined();
  expect(queryClient.getQueryData(["current"])).toBe(1);
  expect(await ensureDatabaseReady()).toBe(true);
  expect(getWindowReadConnection()?.connectionId).toBe("new-connection");
});

it("已经过期的连接结果不能清除当前库缓存", async () => {
  let finish!: () => void;
  vi.mocked(connectDatabaseByName).mockReturnValueOnce(
    new Promise<void>(resolve => {
      finish = resolve;
    })
  );
  const connecting = ensureDatabaseReady();
  useSettingStore.setState(state => ({
    setting: {
      ...state.setting,
      database: { ...state.setting.database, active: "current.db" },
    },
  }));
  queryClient.setQueryData(["home", "snapshot"], ["当前库数据"]);
  finish();
  expect(await connecting).toBe(false);
  expect(queryClient.getQueryData(["home", "snapshot"])).toEqual(["当前库数据"]);
});

it("大库核对持续推进时可超过两分钟，停滞后重复进度和其他库的进度不能续期", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  const ipc = new EventEmitter();
  const subscription = vi.spyOn(electron, "on").mockImplementation((channel, listener) => {
    ipc.on(channel, listener);
    return () => ipc.off(channel, listener);
  });
  onTestFinished(() => {
    subscription.mockRestore();
    vi.useRealTimers();
  });
  const pending = Promise.withResolvers<void>();
  vi.mocked(connectDatabaseByName).mockReturnValueOnce(pending.promise);
  const failed = vi.fn();
  const opening = ensureDatabaseReady(failed);
  const report = (databaseName: string, completed: number, upgrade?: string) =>
    ipc.emit("database:replica-progress", null, {
      databaseName,
      progress: { stage: upgrade ? "writing-changes" : "scanning", upgrade, completed, total: 100 },
    });
  await vi.advanceTimersByTimeAsync(90_000);
  report("new.db", 90, "preflight");
  await vi.advanceTimersByTimeAsync(90_000);
  report("new.db", 10, "install");
  await vi.advanceTimersByTimeAsync(90_000);
  report("new.db", 10);
  await vi.advanceTimersByTimeAsync(90_000);
  report("new.db", 20);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(failed).not.toHaveBeenCalled();
  report("new.db", 20);
  report("other.db", 50);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(failed).toHaveBeenCalledOnce();
  expect(await opening).toBe(false);
  expect(ipc.listenerCount("database:replica-progress")).toBe(0);
});
