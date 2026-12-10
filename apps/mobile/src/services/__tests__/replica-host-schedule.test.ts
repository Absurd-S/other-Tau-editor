// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { MobileReplicaHost } from "../replica-host";
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";

afterEach(() => vi.useRealTimers());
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
