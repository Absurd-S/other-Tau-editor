import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDatabaseChangeEffect } from "../useDatabaseChangeEffect";
import useSettingStore from "@/stores/useSettingStore";
import { readForWindow } from "@/services/database-query";
import { CancelledError } from "@tanstack/react-query";
import {
  getWindowReadConnection,
  suspendWindowReads,
  rememberDatabaseConnection,
} from "@/services/command-context";

const HookHarness = ({ onChange }: { onChange: () => void }) => {
  useDatabaseChangeEffect(onChange);
  return null;
};

describe("useDatabaseChangeEffect", () => {
  const initialSetting = structuredClone(useSettingStore.getState().setting);

  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root && container) {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
    root = null;
    container = null;

    useSettingStore.setState(state => ({
      ...state,
      setting: structuredClone(initialSetting),
    }));
  });

  it("主窗口连续选库即使回到同一物理连接，之前的读取也不能返回旧结果", async ({
    onTestFinished,
  }) => {
    vi.stubGlobal("electron", { windowRole: "main" });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const select = (active: string) =>
      useSettingStore.setState(state => ({
        setting: { ...state.setting, database: { ...state.setting.database, active } },
      }));
    select("a.db");
    const first = suspendWindowReads();
    rememberDatabaseConnection({ databaseName: "a.db", connectionId: "same" });
    expect(first.resume("a.db")).toBe(true);
    const result = Promise.withResolvers<number>();
    const read = readForWindow(getWindowReadConnection("a"), () => result.promise);
    select("b.db");
    select("a.db");
    expect(getWindowReadConnection()).toBeUndefined();
    const next = suspendWindowReads();
    rememberDatabaseConnection({ databaseName: "a.db", connectionId: "same" });
    expect(next.resume("a.db")).toBe(true);
    result.resolve(1);
    await expect(read).rejects.toBeInstanceOf(CancelledError);
    await expect(readForWindow(getWindowReadConnection("a"), () => 2)).resolves.toBe(2);
  });

  it("数据库首次进入 ready 时触发回调", async () => {
    const callback = vi.fn();

    useSettingStore.setState(state => ({
      ...state,
      setting: {
        ...state.setting,
        database: {
          ...state.setting.database,
          active: "data.db",
        },
      },
    }));
    const opening = suspendWindowReads();
    rememberDatabaseConnection({ databaseName: "data.db", connectionId: "initial" });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<HookHarness onChange={callback} />);
    });

    expect(callback).not.toHaveBeenCalled();

    await act(async () => {
      opening.resume("data.db");
    });

    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("数据库重连完成后会再次触发回调", async () => {
    const callback = vi.fn();

    useSettingStore.setState(state => ({
      ...state,
      setting: {
        ...state.setting,
        database: {
          ...state.setting.database,
          active: "data.db",
        },
      },
    }));
    let reconnect = suspendWindowReads();
    rememberDatabaseConnection({ databaseName: "data.db", connectionId: "current" });
    reconnect.resume("data.db");

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<HookHarness onChange={callback} />);
    });

    expect(callback).toHaveBeenCalledTimes(1);

    await act(async () => {
      reconnect = suspendWindowReads();
    });

    expect(callback).toHaveBeenCalledTimes(1);

    await act(async () => {
      reconnect.resume("data.db");
    });

    expect(callback).toHaveBeenCalledTimes(2);
  });
});
