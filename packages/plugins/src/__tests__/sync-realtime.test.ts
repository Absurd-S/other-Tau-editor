import { afterEach, expect, it, vi } from "vitest";
import { PluginHost, createMemoryStorage } from "../host";
import { probeSyncProviderRealtime, RendererSyncRegistry } from "../provider-host";
import type { SyncProvider, SyncWatchCallbacks, SyncWatchHandle } from "../sync";

afterEach(() => vi.useRealTimers());
async function fixture(extension: Partial<SyncProvider>) {
  const registry = new RendererSyncRegistry();
  let factories = 0;
  const host = new PluginHost({
    workspaceId: "test",
    storage: createMemoryStorage(),
    sync: registry,
  });
  host.registerTrusted({
    id: "test.realtime",
    name: "test",
    version: "1.0.0",
    apiVersion: 1,
    create: () => ({
      activate(context) {
        context.sync.register({
          id: context.pluginId,
          name: "test",
          create: () => {
            factories++;
            return {
              uploadFile: async () => true,
              downloadFile: async () => new Uint8Array(),
              fileExists: async () => false,
              createFileIfAbsent: async () => true,
              listFiles: async () => [],
              ...extension,
            };
          },
        });
      },
    }),
  });
  await host.enable("test.realtime");
  const capabilities = await registry.execute({
    kind: "open",
    session: "session",
    pluginId: "test.realtime",
    config: {},
  });
  return { registry, host, capabilities, factories: () => factories };
}

it("异步订阅关闭先取消信号，迟到句柄被释放且旧回调不交付", async () => {
  let callbacks!: SyncWatchCallbacks, finish!: (value: SyncWatchHandle) => void;
  let released = 0;
  const f = await fixture({
    watch(value) {
      callbacks = value;
      return new Promise(resolve => {
        finish = resolve;
      });
    },
  });
  const events: unknown[] = [];
  f.registry.onEvent(event => events.push(event));
  expect(f.capabilities).toMatchObject({ watch: true, listChanges: false });
  await f.registry.execute({ kind: "watch", session: "session", subscription: "subscription" });
  await Promise.resolve();
  callbacks.onState("connected");
  callbacks.onChange();
  expect(events).toEqual([
    { session: "session", subscription: "subscription", type: "state", state: "connected" },
    { session: "session", subscription: "subscription", type: "change" },
  ]);
  const unwatch = f.registry.execute({
    kind: "unwatch",
    session: "session",
    subscription: "subscription",
  });
  const closing = f.registry.execute({ kind: "close", session: "session" });
  expect(callbacks.signal.aborted).toBe(true);
  expect(() => callbacks.websocket?.connect("wss://example.invalid")).toThrow(
    expect.objectContaining({ name: "AbortError" })
  );
  callbacks.onChange();
  finish({
    close() {
      released++;
    },
  });
  await Promise.all([unwatch, closing]);
  expect(released).toBe(1);
  expect(events).toHaveLength(2);
  await f.host.dispose();
});

it("订阅创建持续异常只重试订阅，不重建提供方且普通对象调用继续可用", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  const f = await fixture({
    watch() {
      attempts++;
      throw new Error("transport failed");
    },
  });
  const states: string[] = [];
  f.registry.onEvent(event => {
    if (event.type === "state") states.push(event.state);
  });
  await f.registry.execute({ kind: "watch", session: "session", subscription: "subscription" });
  await vi.advanceTimersByTimeAsync(7000);
  expect(attempts).toBe(4);
  expect(states).toEqual(["reconnecting", "reconnecting", "reconnecting", "reconnecting"]);
  expect(f.factories()).toBe(1);
  expect(
    await f.registry.execute({
      kind: "call",
      session: "session",
      method: "fileExists",
      args: ["file"],
    })
  ).toBe(false);
  await f.registry.execute({ kind: "close", session: "session" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attempts).toBe(4);
  await f.host.dispose();
});

it("增量回执拒绝非法条目，复用会话仍可安全重试", async () => {
  let invalid = true;
  const f = await fixture({
    listChanges: async () => ({
      cursor: "head",
      changes: invalid
        ? [{ path: "file", type: "unknown" as "put" }]
        : [{ path: "file", type: "put" }],
      hasMore: false,
    }),
  });
  const request = {
    kind: "call" as const,
    session: "session",
    method: "listChanges" as const,
    args: [],
  };
  await expect(f.registry.execute(request)).rejects.toThrow("变更回执");
  invalid = false;
  expect(await f.registry.execute(request)).toEqual({
    cursor: "head",
    changes: [{ path: "file", type: "put" }],
    hasMore: false,
    resetRequired: false,
  });
  await f.host.dispose();
});

it.each(["timeout", "unload", "cancel"])("探测%s后迟到的订阅只关闭一次", async reason => {
  vi.useFakeTimers();
  let callbacks: SyncWatchCallbacks | undefined;
  let finish: (handle: SyncWatchHandle) => void = () => undefined;
  let released = 0;
  const f = await fixture({
    watch(value) {
      callbacks = value;
      return new Promise(resolve => {
        finish = resolve;
      });
    },
  });
  const controller = new AbortController();
  try {
    const probing = probeSyncProviderRealtime(
      f.registry,
      "test.realtime",
      {},
      { timeoutMs: 25, signal: controller.signal }
    );
    await vi.advanceTimersByTimeAsync(0);
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(25);
    else if (reason === "unload") await f.host.disable("test.realtime");
    else controller.abort();
    expect(await probing).toBe("blocked");
    expect(callbacks?.signal.aborted).toBe(true);
    finish({
      close() {
        released++;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await f.host.dispose();
  }
});

it.each(["throw", "reject", "hang"])("订阅关闭%s时探测仍有界结束且异常被接住", async outcome => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let callbacks: SyncWatchCallbacks | undefined;
  let released = 0;
  const f = await fixture({
    watch(value) {
      callbacks = value;
      return {
        close() {
          released++;
          if (outcome === "throw") throw new Error("close failed");
          if (outcome === "reject") return Promise.reject(new Error("close failed"));
          return new Promise<void>(() => undefined);
        },
      };
    },
  });
  try {
    const probing = probeSyncProviderRealtime(f.registry, "test.realtime", {});
    await vi.advanceTimersByTimeAsync(0);
    callbacks?.onState("connected");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await probing).toBe("connected");
    expect(released).toBe(1);
    expect(callbacks?.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    warning.mockRestore();
    await f.host.dispose();
  }
});

it("同步确认连接后才交付的句柄即使关闭抛错也不会产生未处理拒绝", async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let released = 0;
  const f = await fixture({
    watch(callbacks) {
      callbacks.onState("connected");
      return {
        close() {
          released++;
          throw new Error("late close failed");
        },
      };
    },
  });
  try {
    expect(await probeSyncProviderRealtime(f.registry, "test.realtime", {})).toBe("connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    warning.mockRestore();
    await f.host.dispose();
  }
});
