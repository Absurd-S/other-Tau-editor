import { startMobileForeground } from "../../app/plugins/foreground";
import { expect, it, vi } from "vitest";
import { peer } from "../../../../desktop/src-electron/eval/replication/fixture";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { bindMobileReplicaLifecycle, MobileReplicaHost } from "../replica-host";
import { removeReplicaWorkerDirectory } from "../replica-worker/endpoint";
import { subscribeReplicaCaptured } from "../replica-notices";
import { setActiveDatabase } from "../database-runtime";

const openWorker = vi.hoisted(() => vi.fn());
vi.mock("../replica-worker/endpoint", async importOriginal => ({
  ...(await importOriginal<typeof import("../replica-worker/endpoint")>()),
  createMobileReplicaWorker: openWorker,
}));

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

it.each(["重复隐藏", "连接中断", "系统挂起", "系统唤醒", "仅原生事件", "旧版插件"])(
  "后台收到实时修改，%s后回前台补齐遗漏",
  async scenario => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let visibility = "visible",
      subscriptions = 0,
      closed = 0;
    const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    const source = await peer(),
      target = await peer(source.checkpoint());
    const objects = new Map<string, Uint8Array>();
    let root = "";
    let notify!: () => void;
    let disconnect!: () => void;
    const actual: ReplicaObjectProvider = {
      get: async name => objects.get(name),
      putImmutable: async (name, bytes) => {
        objects.set(name, bytes.slice());
      },
      list: async prefix => {
        if (prefix.endsWith("/events/")) root = prefix;
        return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
      },
      watch(_prefix, changed, state) {
        notify = changed;
        disconnect = () => state?.("reconnecting");
        subscriptions++;
        state?.("connected");
        return () => {
          closed++;
        };
      },
    };
    openWorker.mockResolvedValue({
      endpoint: target,
      closed: false,
      close: async () => undefined,
      flushPageReceipt: async () => undefined,
    });
    const config = { ...defaultReplicaSyncConfiguration, syncOnForeground: false };
    let waitForNetwork: Promise<void> | undefined;
    const host = new MobileReplicaHost(
      {
        scope: {
          database: "library",
          configuration: {
            sourceId: target.configuration.source,
            epoch: target.configuration.epoch,
            actor: target.configuration.actor,
            generation: "current",
            profileHash: target.profile.hash,
            tables: ["folders"],
          },
        },
        schemaRevision: 1,
        options: { policies: { folders: {} } },
        schedule: { read: async () => config, write: async value => value },
        supportsBackground: () => scenario !== "旧版插件",
        provider: async () => {
          if (waitForNetwork) await waitForNetwork;
          return actual;
        },
      },
      () => undefined
    );
    const stopForeground = startMobileForeground();
    const stop = bindMobileReplicaLifecycle(host);
    const publish = (title: string) => {
      source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(title));
      for (const frame of source.frames()) objects.set(`${root}${bytesHash(frame)}.bin`, frame);
    };
    const titles = () =>
      target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all();
    try {
      await vi.waitFor(() => expect(subscriptions).toBe(1));
      await vi.waitFor(() => expect(host.status.phase).toBe("idle"));
      if (scenario === "仅原生事件") nativeEvents.get("app-background")?.({ payload: null });
      else {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      }
      if (scenario === "旧版插件") {
        await vi.waitFor(() => expect(host.status.phase).toBe("stopped"));
        publish("while-hidden");
        notify();
        const signal = new AbortController().signal;
        await expect(host.runSystemWork(false, 90_000, signal, "blocked")).resolves.toBe("stale");
        expect(titles()).toEqual([]);
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.waitFor(() => expect(titles()).toEqual(["while-hidden"]));
        return;
      }
      publish("before-expiry");
      notify();
      if (scenario === "连接中断") disconnect();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(titles()).toEqual(["before-expiry"]);
      if (scenario === "仅原生事件") {
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(31_000);
        expect(host.status.phase).toBe("stopped");
      } else if (scenario === "重复隐藏") {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(31_000);
      } else if (scenario !== "连接中断") {
        // 系统冻结 WebView 时，实际时间已过期，释放定时器却还没得到执行机会。
        vi.setSystemTime(Date.now() + 31_000);
      }
      if (scenario === "重复隐藏" || scenario === "连接中断")
        await vi.waitFor(() => expect(closed).toBe(1));
      publish("after-expiry");
      notify();
      await vi.advanceTimersByTimeAsync(1000);
      expect(titles()).toEqual(["before-expiry"]);
      if (scenario === "系统唤醒") {
        target.write(db => db.exec("INSERT INTO folders(title)VALUES('offline')"));
        const local = target.frames().at(-1);
        if (!local) throw new Error("缺少离线编辑");
        const uploaded = `${root}${bytesHash(local)}.bin`;
        const signal = new AbortController().signal;
        await expect(host.runSystemWork(true, 90_000, signal, "work")).resolves.toBe("done");
        expect(objects.has(uploaded)).toBe(true);
        expect(titles()).toEqual(["after-expiry", "before-expiry", "offline"]);
        expect(host.status.phase).toBe("stopped");
        expect(subscriptions).toBe(1);
        publish("late");
        await host.applySyncConfiguration({ ...config, autoSyncEnabled: false });
        await expect(host.runSystemWork(false, 90_000, signal, "work")).resolves.toBe("stale");
        expect(titles()).not.toContain("late");
        await host.applySyncConfiguration(config);
        // 系统撤销时，迟到的插件连接不得启动第二轮收发。
        let release!: () => void;
        waitForNetwork = new Promise(resolve => {
          release = resolve;
        });
        const cancellation = new AbortController();
        const checking = host.runSystemWork(false, 90_000, cancellation.signal, "cancelled");
        await vi.waitFor(() => expect(host.status.phase).toBe("syncing"));
        await expect(host.runSystemWork(false, 90_000, signal, "work")).resolves.toBe("busy");
        cancellation.abort();
        release();
        await expect(checking).resolves.toBe("stale");
        expect(titles()).not.toContain("late");
      }
      visibility = "visible";
      if (scenario === "仅原生事件") nativeEvents.get("app-foreground")?.({ payload: null });
      else document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(subscriptions).toBe(2));
      await vi.waitFor(() =>
        expect(titles()).toEqual(
          scenario === "系统唤醒"
            ? ["after-expiry", "before-expiry", "late", "offline"]
            : ["after-expiry", "before-expiry"]
        )
      );
    } finally {
      await stop();
      stopForeground();
      openWorker.mockReset();
      source.close();
      target.close();
      if (previous) Object.defineProperty(document, "visibilityState", previous);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
      vi.useRealTimers();
    }
  }
);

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
