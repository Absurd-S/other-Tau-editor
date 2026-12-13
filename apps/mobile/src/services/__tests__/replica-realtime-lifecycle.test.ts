import { expect, it, vi } from "vitest";
import { peer } from "../../../../desktop/src-electron/eval/replication/fixture";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { bindMobileReplicaLifecycle } from "../replica-host";
import { removeReplicaWorkerDirectory } from "../replica-worker/endpoint";
import { subscribeReplicaCaptured } from "../replica-notices";
import { setActiveDatabase } from "../database-runtime";

const nativeEvents = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    nativeEvents.set(name, handler);
    return () => nativeEvents.delete(name);
  },
}));

it("原生捕获通知在一分钟周期前发布耐久队列，其他库和旧代次不能唤醒", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  setActiveDatabase("native-wake");
  const store = await peer();
  const objects = new Map<string, Uint8Array>();
  const provider: ReplicaObjectProvider = {
    get: async name => objects.get(name),
    putImmutable: async (name, bytes) => {
      objects.set(name, bytes.slice());
    },
    list: async prefix => ({ names: [...objects.keys()].filter(name => name.startsWith(prefix)) }),
    watch: () => () => undefined,
  };
  const endpoint = new Proxy(store, {
    get(target, key) {
      if (key === "onCommitted") return () => () => undefined;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const session = new ReplicaProviderSession(async () => provider);
  const sync = new AutomaticReplicaSync(
    endpoint,
    session,
    1,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { ...defaultReplicaSyncConfiguration, pollIntervalMs: 60_000, syncOnForeground: false }
  );
  const context = { database: "native-wake", generation: "native-generation", version: 0 };
  const stop = await subscribeReplicaCaptured(context, () => sync.localCommitted());
  try {
    await sync.start({ foreground: false });
    await vi.waitFor(() => expect(nativeEvents.has("database:replica-captured")).toBe(true));
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('native-captured')"));
    const name = `${sync.eventsRoot}${bytesHash(store.frames().at(-1)!)}.bin`;
    const emit = nativeEvents.get("database:replica-captured")!;
    emit({ payload: { ...context, database: "another-library" } });
    emit({ payload: { ...context, generation: "old-generation" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(objects.has(name)).toBe(false);
    emit({ payload: context });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(objects.has(name)).toBe(true));
    await vi.waitFor(() => expect(sync.status.phase).toBe("idle"));
    stop();
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('after-close')"));
    const late = `${sync.eventsRoot}${bytesHash(store.frames().at(-1)!)}.bin`;
    emit({ payload: context });
    await vi.advanceTimersByTimeAsync(1000);
    expect(objects.has(late)).toBe(false);
  } finally {
    stop();
    await sync.stop();
    await session.close();
    store.close();
    setActiveDatabase("");
    nativeEvents.clear();
    vi.useRealTimers();
  }
});

it("隐藏释放真实同步订阅，回到前台重连后在周期前补齐后台输入", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let visibility = "visible",
    subscriptions = 0,
    closed = 0;
  const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  const source = await peer(),
    target = await peer(source.checkpoint());
  const objects = new Map<string, Uint8Array>();
  const actual: ReplicaObjectProvider = {
    get: async name => objects.get(name),
    putImmutable: async (name, bytes) => {
      objects.set(name, bytes.slice());
    },
    list: async prefix => ({ names: [...objects.keys()].filter(name => name.startsWith(prefix)) }),
    watch(_prefix, _changed, state) {
      subscriptions++;
      state?.("connected");
      return () => {
        closed++;
      };
    },
  };
  const provider = new ReplicaProviderSession(async () => actual);
  const sync = new AutomaticReplicaSync(
    target,
    provider,
    1,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { ...defaultReplicaSyncConfiguration, pollIntervalMs: 60_000, syncOnForeground: false }
  );
  const stop = bindMobileReplicaLifecycle({
    diagnostics: sync.diagnostics,
    async resume() {
      await provider.resume();
      await sync.start({ foreground: false });
    },
    async suspend() {
      await Promise.all([sync.stop(), provider.pause()]);
    },
    async close() {
      await Promise.all([sync.stop(), provider.close()]);
    },
  });
  try {
    await vi.waitFor(() => expect(subscriptions).toBe(1));
    await vi.waitFor(() => expect(sync.status.phase).toBe("idle"));
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(closed).toBe(1));
    source.write(db => db.exec("INSERT INTO folders(title)VALUES('background-input')"));
    for (const frame of source.frames())
      objects.set(`${sync.eventsRoot}${bytesHash(frame)}.bin`, frame);
    await vi.advanceTimersByTimeAsync(1000);
    expect(target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([]);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(subscriptions).toBe(2));
    await vi.waitFor(() =>
      expect(target.driver.db.prepare("SELECT title FROM folders").pluck().all()).toEqual([
        "background-input",
      ])
    );
  } finally {
    await stop();
    source.close();
    target.close();
    if (previous) Object.defineProperty(document, "visibilityState", previous);
    else delete (document as unknown as Record<string, unknown>).visibilityState;
    vi.useRealTimers();
  }
});

it("暂停时等待工作线程释放私有文件，持续占用或权限错误仍阻止交接", async () => {
  vi.useFakeTimers();
  try {
    // 真机 WebKit 终止 Worker 后，OPFS 同步句柄可能尚未释放。
    let locked = true;
    const files = new Set(["plan", "other"]);
    const root = {
      async removeEntry(name: string) {
        if (locked) throw new DOMException("busy", "NoModificationAllowedError");
        if (!files.delete(name)) throw new DOMException("gone", "NotFoundError");
      },
    };
    const pending = removeReplicaWorkerDirectory(root, "plan");
    await vi.advanceTimersByTimeAsync(0);
    expect(files.has("plan")).toBe(true);
    locked = false;
    await vi.runAllTimersAsync();
    await pending;
    await removeReplicaWorkerDirectory(root, "plan");
    expect([...files]).toEqual(["other"]);

    locked = true;
    const blocked = expect(removeReplicaWorkerDirectory(root, "other")).rejects.toMatchObject({
      name: "NoModificationAllowedError",
    });
    await vi.runAllTimersAsync();
    await blocked;
    const denied = new DOMException("denied", "NotAllowedError");
    await expect(
      removeReplicaWorkerDirectory(
        {
          removeEntry: async () => {
            throw denied;
          },
        },
        "other"
      )
    ).rejects.toBe(denied);
  } finally {
    vi.useRealTimers();
  }
});
