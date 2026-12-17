import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { createMobileEvents } from "./events";
import { definePlugin, type PluginContext, type PluginDomainEvent } from "@tau/plugins";
import { createMemoryStorage, PluginHost } from "@tau/plugins/host";
const replica = vi.hoisted(() => ({
  changed: undefined as (() => void) | undefined,
  stop: vi.fn(),
}));
vi.mock("../../services/content-write-context", () => ({
  captureContentWriteContext: async (database: string) => ({
    database,
    generation: "g",
    version: 0,
  }),
}));
vi.mock("../../services/replica-notices", () => ({
  subscribeReplicaCommits: async (_context: unknown, changed: () => void) => {
    replica.changed = changed;
    return replica.stop;
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
beforeEach(() => {
  vi.mocked(invoke).mockReset();
});
it("远端提交立即唤醒消费，读取中的第二次提交会补追且销毁后取消订阅", async () => {
  vi.useFakeTimers();
  let finish: ((batch: unknown) => void) | undefined;
  vi.mocked(invoke)
    .mockResolvedValueOnce({ cursor: 0, dataCursor: 0, events: [] })
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    )
    .mockResolvedValue({
      cursor: 2,
      dataCursor: 0,
      events: [
        {
          type: "entity.updated",
          id: "1",
          ownerPluginId: "example",
          at: 1,
          origin: { kind: "sync" },
        },
      ],
    });
  const source = await createMobileEvents("one.db", "session", vi.fn());
  const listener = vi.fn();
  source.adapter.subscribe(
    { pluginId: "example", signal: new AbortController().signal } as PluginContext,
    listener
  );
  try {
    replica.changed?.();
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(2);
    replica.changed?.();
    finish?.({ cursor: 1, dataCursor: 0, events: [] });
    await vi.advanceTimersByTimeAsync(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ origin: { kind: "sync" } }));
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(3);
    source.dispose();
    expect(replica.stop).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(3);
  } finally {
    source.dispose();
    vi.useRealTimers();
  }
});
it("切后台前发起的读取不越过未投递事件，恢复后只补发一次", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const event = {
    type: "entity.updated",
    id: "new",
    ownerPluginId: "example",
    at: 1,
    origin: { kind: "app" },
  };
  const batch = { cursor: 4, dataCursor: 6, events: [event] };
  vi.mocked(invoke)
    .mockResolvedValueOnce({ cursor: 3, dataCursor: 5, events: [] })
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    )
    .mockImplementation(async (_, args) => {
      const { request } = args as { request: { after: number; dataAfter: number } };
      return request.after === 3 && request.dataAfter === 5 ? batch : { ...batch, events: [] };
    });
  const source = await createMobileEvents("one.db", "session", vi.fn());
  const receive = vi.fn();
  source.adapter.subscribe(
    { pluginId: "example", signal: new AbortController().signal } as PluginContext,
    receive
  );
  try {
    replica.changed?.();
    window.dispatchEvent(new Event("tau:app-background"));
    expect(source.canPrompt()).toBe(false);
    finish(batch);
    await vi.advanceTimersByTimeAsync(6000);
    expect(receive).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("tau:app-foreground"));
    expect(source.canPrompt()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ id: "new" }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(receive).toHaveBeenCalledOnce();
  } finally {
    source.dispose();
    vi.useRealTimers();
  }
});

it("仅投递提交事件、合并重复更新，停用后不继续通知", async () => {
  vi.useFakeTimers();
  vi.mocked(invoke)
    .mockResolvedValueOnce({ cursor: 1, dataCursor: 1, events: [] })
    .mockResolvedValue({
      cursor: 3,
      dataCursor: 3,
      events: [
        { type: "card.updated", id: "1", at: 2, origin: { kind: "app" } },
        { type: "card.updated", id: "1", at: 3, origin: { kind: "plugin", pluginId: "example" } },
      ],
    });
  const changed = vi.fn();
  const listener = vi.fn();
  const controller = new AbortController();
  const events = await createMobileEvents("one.db", "session", changed);
  const subscription = events.adapter.subscribe(
    { pluginId: "example", signal: controller.signal } as PluginContext,
    listener
  );
  try {
    await vi.advanceTimersByTimeAsync(2000);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ at: 3, origin: { kind: "plugin", pluginId: "example" } })
    );
    controller.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(listener).toHaveBeenCalledOnce();
  } finally {
    subscription.dispose();
    events.dispose();
    vi.useRealTimers();
  }
});

async function ownEvents(batch: Array<PluginDomainEvent & { ownerPluginId?: string }>) {
  vi.mocked(invoke)
    .mockResolvedValueOnce({ cursor: 0, dataCursor: 0, events: [] })
    .mockResolvedValueOnce({ cursor: 1, dataCursor: 1, events: batch })
    .mockResolvedValue({ cursor: 1, dataCursor: 1, events: [] });
  const events = await createMobileEvents("one.db", "session", vi.fn());
  const host = new PluginHost({
    workspaceId: "one.db",
    storage: createMemoryStorage(),
    events: events.adapter,
  });
  const listeners = new Map<string, ReturnType<typeof vi.fn>>();
  for (const id of ["owner", "writer", "other"]) {
    const listener = vi.fn();
    listeners.set(id, listener);
    host.registerTrusted(
      definePlugin({
        id,
        name: id,
        version: "1",
        create: () => ({
          activate(context) {
            context.events.on(["entity.updated", "entity.deleted", "record.deleted"], listener);
          },
        }),
      })
    );
    await host.enable(id);
  }
  return {
    listener(id: string) {
      const listener = listeners.get(id);
      if (!listener) throw new Error("测试监听器不存在");
      return listener;
    },
    async close() {
      events.dispose();
      await host.dispose();
    },
  };
}

it("实体与记录删除只送真实拥有者，保留类型和集合但不暴露宿主owner字段", async () => {
  vi.useFakeTimers();
  const entity: PluginDomainEvent = {
    type: "entity.deleted",
    id: "7",
    kind: "note",
    at: 1,
    origin: { kind: "plugin", pluginId: "writer" },
  };
  const record: PluginDomainEvent = {
    type: "record.deleted",
    id: "record-1",
    collection: "items",
    at: 2,
    origin: { kind: "plugin", pluginId: "writer" },
  };
  const current = await ownEvents([
    { ...entity, ownerPluginId: "owner" },
    { ...record, ownerPluginId: "owner" },
  ]);
  try {
    await vi.advanceTimersByTimeAsync(2000);
    expect(current.listener("owner").mock.calls.map(([event]) => event)).toEqual([entity, record]);
    expect(current.listener("writer")).not.toHaveBeenCalled();
    expect(current.listener("other")).not.toHaveBeenCalled();
    for (const [event] of current.listener("owner").mock.calls)
      expect(event).not.toHaveProperty("ownerPluginId");
  } finally {
    await current.close();
    vi.useRealTimers();
  }
});

it("事件去重保留拥有者维度，缺失归属时不根据origin猜测或广播", async () => {
  vi.useFakeTimers();
  const current = await ownEvents([
    {
      type: "entity.updated",
      id: "7",
      kind: "note",
      at: 1,
      origin: { kind: "app" },
      ownerPluginId: "owner",
    },
    {
      type: "entity.updated",
      id: "7",
      kind: "note",
      at: 2,
      origin: { kind: "plugin", pluginId: "owner" },
      ownerPluginId: "writer",
    },
    {
      type: "entity.updated",
      id: "7",
      kind: "note",
      at: 3,
      origin: { kind: "app" },
      ownerPluginId: "owner",
    },
    {
      type: "entity.deleted",
      id: "8",
      kind: "note",
      at: 4,
      origin: { kind: "plugin", pluginId: "owner" },
    },
    { type: "record.deleted", id: "record-1", collection: "items", at: 5, origin: { kind: "app" } },
  ]);
  try {
    await vi.advanceTimersByTimeAsync(2000);
    expect(current.listener("owner")).toHaveBeenCalledOnce();
    expect(current.listener("owner")).toHaveBeenCalledWith({
      type: "entity.updated",
      id: "7",
      kind: "note",
      at: 3,
      origin: { kind: "app" },
    });
    expect(current.listener("writer")).toHaveBeenCalledOnce();
    expect(current.listener("writer")).toHaveBeenCalledWith({
      type: "entity.updated",
      id: "7",
      kind: "note",
      at: 2,
      origin: { kind: "plugin", pluginId: "owner" },
    });
    expect(current.listener("other")).not.toHaveBeenCalled();
  } finally {
    await current.close();
    vi.useRealTimers();
  }
});

it("对象事件在同一订阅中按读取权限和公开 ID 投递，分页继续且回收后停止", async () => {
  vi.useFakeTimers();
  vi.mocked(invoke)
    .mockResolvedValueOnce({ cursor: 0, dataCursor: 0, events: [] })
    .mockResolvedValueOnce({
      cursor: 1,
      dataCursor: 1,
      hasMore: true,
      events: [
        { type: "todo-list.updated", id: "7", at: 1, origin: { kind: "app" } },
        { type: "calendar.updated", id: "7", at: 1, origin: { kind: "app" } },
      ],
    })
    .mockResolvedValue({
      cursor: 1,
      dataCursor: 2,
      events: [{ type: "todo-list.deleted", id: "8", at: 2, origin: { kind: "app" } }],
    });
  const source = await createMobileEvents("one.db", "session", vi.fn());
  const { PluginPermissionBroker } = await import("@tau/plugins/permission-host");
  const permissions = new PluginPermissionBroker(
    { read: async () => ({ example: { "todos:read": "granted" } }), write: async () => undefined },
    () => true
  );
  const host = new PluginHost({
    workspaceId: "one.db",
    storage: createMemoryStorage(),
    events: source.adapter,
    permissions,
  });
  const received: PluginDomainEvent[] = [];
  host.registerTrusted({
    ...definePlugin({
      id: "example",
      name: "事件",
      version: "1",
      create: () => ({
        activate(context) {
          context.events.on(["todo-list.updated", "todo-list.deleted"], event =>
            received.push(event)
          );
        },
      }),
    }),
    permissions: ["todos:read"],
  });
  await host.enable("example");
  try {
    await vi.advanceTimersByTimeAsync(2010);
    expect(received.map(e => [e.type, e.id])).toEqual([
      ["todo-list.updated", "7"],
      ["todo-list.deleted", "8"],
    ]);
    expect(invoke).toHaveBeenLastCalledWith(
      "plugin_data_read",
      expect.objectContaining({ request: { method: "changes", after: 1, dataAfter: 1 } })
    );
    await host.disable("example");
    const count = received.length;
    await vi.advanceTimersByTimeAsync(2010);
    expect(received.length).toBe(count);
  } finally {
    source.dispose();
    await host.dispose();
    vi.useRealTimers();
  }
});

it("插件初始化期间切入后台，即使页面仍可见也不能唤醒或申请权限", async () => {
  vi.useFakeTimers();
  let foreground = true;
  vi.mocked(invoke).mockImplementation(async () => {
    foreground = false;
    return { cursor: 0, dataCursor: 0, events: [] };
  });
  const events = await createMobileEvents("one.db", "session", vi.fn(), () => foreground);
  try {
    expect(events.canPrompt()).toBe(false);
    vi.mocked(invoke).mockClear();
    replica.changed?.();
    await vi.advanceTimersByTimeAsync(3000);
    expect(invoke).not.toHaveBeenCalled();
    foreground = true;
    window.dispatchEvent(new Event("tau:app-foreground"));
    expect(invoke).toHaveBeenCalled();
  } finally {
    events.dispose();
    vi.useRealTimers();
  }
});
