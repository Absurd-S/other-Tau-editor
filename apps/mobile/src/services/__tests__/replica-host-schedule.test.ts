// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { MobileReplicaHost } from "../replica-host";
import { peer } from "../../../../desktop/src-electron/eval/replication/fixture";
import { bytesHash } from "@tau/database-replication/transport";

const planning = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../replica-worker/endpoint", () => ({ createMobileReplicaWorker: planning.open }));
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";

afterEach(() => vi.useRealTimers());

it.each(["核验中", "已就绪", "核验超时"])("%s隐藏后按期限复用或释放规划", async phase => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  // Android 启动核验超过一分钟时，短暂隐藏曾导致排队正文每次都从头等待。
  let markEntered!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => {
    markEntered = resolve;
  });
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const store = await peer();
  const objects = new Map<string, Uint8Array>();
  const compactions: string[] = [];
  let rejectSigning!: (error: Error) => void;
  const signing = new Promise<void>((_, reject) => {
    rejectSigning = reject;
  });
  let saving = false;
  let closed = false;
  let online = false;
  planning.open
    .mockImplementationOnce(async () => {
      markEntered();
      await waiting;
      return {
        endpoint: store,
        async flushPageReceipt(reason: string) {
          if (reason === "suspend") {
            saving = true;
            await signing;
          }
        },
        get closed() {
          return closed;
        },
        async close() {
          closed = true;
        },
      };
    })
    .mockRejectedValue(new Error("unexpected cold open"));
  const host = new MobileReplicaHost(
    {
      scope: {
        database: "library",
        configuration: {
          sourceId: store.configuration.source,
          epoch: store.configuration.epoch,
          actor: store.configuration.actor,
          generation: "current",
          profileHash: store.profile.hash,
          tables: ["folders"],
        },
      },
      schemaRevision: 1,
      options: { policies: { folders: {} } },
      pendingLocal: async () => false,
      async provider() {
        online = true;
        return {
          get: async name => objects.get(name),
          putImmutable: async (name, bytes) => {
            objects.set(name, bytes.slice());
          },
          list: async prefix => ({
            names: [...objects.keys()].filter(name => name.startsWith(prefix)),
          }),
          close: async () => {
            online = false;
          },
        };
      },
    },
    () => undefined,
    async command => {
      if (command === "replica_compact_batch") compactions.push(command);
      throw new Error("unexpected native request");
    }
  );
  try {
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    const opening = host.resume();
    await entered;
    if (phase !== "已就绪") {
      const hidden = host.suspend();
      if (phase === "核验超时") await vi.advanceTimersByTimeAsync(61_000);
      release();
      await Promise.all([opening, hidden]);
    } else {
      release();
      await opening;
      expect(online).toBe(true);
      // 空闲时独立压缩连接曾使下次正文接收重新核验整库。
      await vi.advanceTimersByTimeAsync(180_000);
      expect(compactions).toEqual([]);
      await host.suspend();
      expect(saving).toBe(true);
    }
    expect(online).toBe(false);
    if (phase === "核验超时") {
      expect(closed).toBe(true);
      return;
    }
    expect(closed).toBe(false);
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('offline')"));
    const suffix = "/events/" + bytesHash(store.frames().at(-1)!) + ".bin";
    expect([...objects.keys()].some(name => name.endsWith(suffix))).toBe(false);
    await host.resume();
    // 挂起时的签发晚于前台恢复失败，不能撤销恢复后重新确认的离线修改。
    if (saving) rejectSigning(new Error("REPLICA_PAGES_STALE"));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.status.phase).not.toBe("error");
    expect([...objects.keys()].some(name => name.endsWith(suffix))).toBe(true);
    await host.pause();
    expect(closed).toBe(true);
    expect(online).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await host.close();
    store.close();
  }
});
it.each(["REPLICA_CAPTURE_PENDING", "REPLICA_STORAGE_FULL"])(
  "冷启动 %s 解除后沿原登记自动上传，暂停会取消等待中的重开",
  async code => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = await peer();
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('local before upgrade')"));
    const frame = store.frames().at(-1);
    if (!frame) throw new Error("缺少离线编辑");
    const event = "/events/" + bytesHash(frame) + ".bin";
    const remote = new Map<string, Uint8Array>();
    const busy = new Error(code);
    planning.open
      .mockRejectedValueOnce(busy)
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce({
        endpoint: store,
        closed: false,
        close: async () => undefined,
        flushPageReceipt: async () => undefined,
      });
    const host = new MobileReplicaHost(
      {
        scope: {
          database: "library",
          configuration: {
            sourceId: store.configuration.source,
            epoch: store.configuration.epoch,
            actor: store.configuration.actor,
            generation: "existing",
            profileHash: store.profile.hash,
            tables: ["folders"],
          },
        },
        schemaRevision: 1,
        options: { policies: { folders: {} } },
        async provider() {
          return {
            get: async name => remote.get(name),
            putImmutable: async (name, bytes) => {
              remote.set(name, bytes.slice());
            },
            list: async prefix => ({
              names: [...remote.keys()].filter(name => name.startsWith(prefix)),
            }),
          };
        },
      },
      () => undefined
    );
    try {
      await host.resume();
      await host.pause();
      await vi.advanceTimersByTimeAsync(5000);
      expect(host.status.phase).toBe("stopped");
      await host.resume();
      expect(host.status.pendingLocal).toBe(true);
      if (code === "REPLICA_STORAGE_FULL") expect(host.status.phase).toBe("error");
      expect([...remote.keys()].some(name => name.endsWith(event))).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() =>
        expect([...remote.keys()].some(name => name.endsWith(event))).toBe(true)
      );
    } finally {
      await host.close();
      store.close();
    }
  }
);

it("关闭自动同步的冷宿主只读耐久状态，不创建网络会话；暂停和前台恢复不丢本机配置", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let config = { ...defaultReplicaSyncConfiguration, autoSyncEnabled: false },
    pending = true,
    connects = 0;
  const host = new MobileReplicaHost(
    {
      scope: {
        database: "library",
        configuration: {
          sourceId: "source",
          generation: "generation",
          epoch: "epoch",
          actor: "actor",
          profileHash: "a".repeat(64),
          tables: ["entries"],
        },
      },
      schemaRevision: 1,
      options: { policies: { entries: {} } },
      schedule: {
        async read() {
          return config;
        },
        async write(value) {
          config = { ...value };
          return config;
        },
      },
      async pendingLocal(scope) {
        expect(scope.configuration.generation).toBe("generation");
        return pending;
      },
      async provider() {
        connects++;
        throw new Error("disabled provider must stay unopened");
      },
    },
    () => undefined
  );
  try {
    await host.resume();
    expect(host.status).toMatchObject({ phase: "waiting", pendingLocal: true });
    await vi.advanceTimersByTimeAsync(3_600_000);
    await host.resume();
    expect(connects).toBe(0);
    await host.writeSyncConfiguration({
      ...config,
      pollIntervalMs: 600_000,
      syncOnForeground: false,
      resourceDownloadMode: "idle-prefetch",
    });
    const restore = await host.pauseForOptimization();
    await host.resume();
    expect(host.status.phase).toBe("stopped");
    await expect(host.syncNow()).rejects.toThrow("SPACE_BUSY");
    await restore();
    expect(host.status).toMatchObject({ phase: "waiting", pendingLocal: true });
    await host.pause();
    await host.resume();
    expect(await host.readSyncConfiguration()).toEqual({
      ...defaultReplicaSyncConfiguration,
      autoSyncEnabled: false,
      pollIntervalMs: 600_000,
      syncOnForeground: false,
      resourceDownloadMode: "idle-prefetch",
    });
    expect(host.status).toMatchObject({ phase: "waiting", pendingLocal: true });
    pending = false;
    await host.refreshLocalStatus();
    expect(host.status).toMatchObject({ phase: "idle", pendingLocal: false });
    expect(connects).toBe(0);
  } finally {
    await host.close();
  }
});
