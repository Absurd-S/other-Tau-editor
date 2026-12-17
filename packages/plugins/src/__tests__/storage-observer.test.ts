import { afterEach, expect, it, vi } from "vitest";
import type { JsonValue, PluginStorage } from "../contract";
import { observePluginStorage } from "../storage-observer";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture() {
  vi.useFakeTimers();
  const signal = new AbortController();
  const values = new Map<string, JsonValue>();
  const storage: PluginStorage = {
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
  return { context: { storage, signal: signal.signal }, values, signal };
}

it("首次交付完整快照，无变化不重复通知，删除与显式空值分开", async () => {
  const { context, values } = fixture();
  const received: (JsonValue | undefined)[] = [];
  const observer = observePluginStorage(context, ["prefs"], snapshot => {
    received.push(snapshot.get("prefs"));
  });
  await vi.advanceTimersByTimeAsync(0);
  values.set("prefs", null);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.advanceTimersByTimeAsync(4000);
  values.delete("prefs");
  await vi.advanceTimersByTimeAsync(2000);
  observer.dispose();
  values.set("prefs", "late");
  await vi.advanceTimersByTimeAsync(4000);
  expect(received).toEqual([undefined, null, undefined]);
  expect(values.get("prefs")).toBe("late");
});

it("读取或接纳失败不推进观察位置，下一轮重试且不改原值", async () => {
  const { context, values } = fixture();
  values.set("prefs", { unknown: { keep: true } });
  const get = context.storage.get;
  let readFailure = true;
  context.storage.get = async key => {
    if (readFailure) throw new Error("offline");
    return get(key);
  };
  let acceptFailure = true;
  const received: JsonValue[] = [];
  const errors: string[] = [];
  const observer = observePluginStorage(
    context,
    ["prefs"],
    snapshot => {
      if (acceptFailure) throw new Error("busy");
      const value = snapshot.get("prefs");
      if (value !== undefined) received.push(value);
    },
    { onError: error => errors.push((error as Error).message) }
  );
  await vi.advanceTimersByTimeAsync(0);
  readFailure = false;
  await vi.advanceTimersByTimeAsync(2000);
  acceptFailure = false;
  await vi.advanceTimersByTimeAsync(4000);
  observer.dispose();
  expect(errors).toEqual(["offline", "busy"]);
  expect(received).toEqual([{ unknown: { keep: true } }]);
  expect(values.get("prefs")).toEqual({ unknown: { keep: true } });
});

it("停用期间完成的旧读取不交给回调，也不恢复轮询", async () => {
  const { context, signal } = fixture();
  let finish: ((value: JsonValue) => void) | undefined;
  context.storage.get = () =>
    new Promise(resolve => {
      finish = resolve;
    });
  const received: unknown[] = [];
  observePluginStorage(context, ["prefs"], snapshot => {
    received.push(snapshot);
  });
  signal.abort();
  finish?.({ stale: true });
  await vi.advanceTimersByTimeAsync(10000);
  expect(received).toEqual([]);
});

it("上轮接纳未完成时不启动另一份读取，成功后再观察新值", async () => {
  const { context, values } = fixture();
  values.set("prefs", "first");
  let finish: (() => void) | undefined;
  const received: (JsonValue | undefined)[] = [];
  const observer = observePluginStorage(context, ["prefs"], async snapshot => {
    received.push(snapshot.get("prefs"));
    if (received.length === 1)
      await new Promise<void>(resolve => {
        finish = resolve;
      });
  });
  await vi.advanceTimersByTimeAsync(0);
  values.set("prefs", "second");
  await vi.advanceTimersByTimeAsync(10000);
  expect(received).toEqual(["first"]);
  finish?.();
  await vi.advanceTimersByTimeAsync(2000);
  observer.dispose();
  expect(received).toEqual(["first", "second"]);
});

it("隐藏时不读取，回到前台立即交付最新值", async () => {
  const { context, values } = fixture();
  const document = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  vi.stubGlobal("document", document);
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  const received: (JsonValue | undefined)[] = [];
  values.set("prefs", "first");
  const observer = observePluginStorage(context, ["prefs"], snapshot => {
    received.push(snapshot.get("prefs"));
  });
  await vi.advanceTimersByTimeAsync(6000);
  expect(received).toEqual([]);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  window.dispatchEvent(new Event("tau:app-background"));
  values.set("prefs", "resumed");
  await vi.advanceTimersByTimeAsync(6000);
  expect(received).toEqual(["first"]);
  window.dispatchEvent(new Event("tau:app-foreground"));
  await vi.advanceTimersByTimeAsync(0);
  observer.dispose();
  expect(received).toEqual(["first", "resumed"]);
});

it("晚于原生后台通知才启动的观察器不提前读取", async () => {
  const { context, values } = fixture();
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  values.set("prefs", "ready");
  let foreground = false;
  const source = {
    ...context,
    environmentChanges: { isForeground: () => foreground, subscribe: () => ({ dispose() {} }) },
  };
  const received: unknown[] = [];
  const observer = observePluginStorage(source, ["prefs"], snapshot => {
    received.push(snapshot.get("prefs"));
  });
  try {
    await vi.advanceTimersByTimeAsync(4000);
    expect(received).toEqual([]);
    foreground = true;
    window.dispatchEvent(new Event("tau:app-foreground"));
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toEqual(["ready"]);
  } finally {
    observer.dispose();
  }
});
