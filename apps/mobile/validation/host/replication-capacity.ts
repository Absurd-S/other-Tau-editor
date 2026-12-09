import type { MobilePluginRuntime } from "@/app/plugins/runtime";
import type { Navigator } from "@/router/navigatorTypes";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "@/services/content-write-context";
import { readMobileReplicaControl, setMobileReplicaControl } from "@/services/replica-control";
import { readMobileReplicaDiagnostics } from "@/services/replica-diagnostics";
import { mobileReplicaPairings } from "@/services/replica-registration-storage";
import { pairMobileReplicaLibrary } from "@/services/replica-pairing";
import { setActiveDatabase as adoptDatabase } from "@/services/database-runtime";
import {
  createQuickCard,
  getCardsOverview,
  savePluginProviderConfig,
  selectPluginProvider,
  setActiveDatabase,
} from "@/services/tauri";
import { emitDatabaseChange } from "@/hooks/useDatabaseChangeEffect";
import { mobileMarkdown } from "@/services/editorMarkdown";
import { fetchValidationControl } from "./control";

declare const __TAU_REPLICA_APPLICATION_PLUGIN_SDK__: boolean;

interface CapacityFixture {
  id: string;
  name: string;
  pairing: string;
  providerUrl: string;
  minimumCards: number;
  exercise: boolean;
}

export async function validateReplicaCapacity(
  runtime: MobilePluginRuntime,
  navigator: Navigator,
  database: string,
  origin: string
) {
  const started = performance.now();
  const request = async (path: string, value?: unknown) => {
    const response = await fetchValidationControl(
      new URL(path.replace(/^\//, ""), origin),
      value === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(value),
          }
    );
    if (!response.ok) throw new Error(`容量验收控制通道失败：${response.status}`);
    return response.json();
  };
  const report = (status: string, detail: object = {}) =>
    request("/validation/report/capacity", {
      status,
      database,
      elapsedMs: performance.now() - started,
      ...detail,
    });
  const fixture = (await request("/validation/full-library")) as CapacityFixture;
  if (
    !/^capacity-[a-f0-9]{8}\.db$/.test(fixture.name) ||
    !/^capacity-[a-f0-9]{8}$/.test(fixture.id) ||
    fixture.name !== `${fixture.id}.db` ||
    new URL(fixture.providerUrl).origin !== new URL(origin).origin ||
    !Number.isSafeInteger(fixture.minimumCards) ||
    fixture.minimumCards < 1
  )
    throw new Error("容量验收需要固定的隔离配对目标");
  const key = `tau-replica-capacity:${fixture.id}`;
  const context = await captureContentWriteContext(database);
  const check = () => assertContentWriteContext(context);
  const control = () => readMobileReplicaControl({ context, check });
  const providerId = "validation.replica-bytes";
  if (database !== fixture.name) {
    const previous = await control();
    if (previous.registration?.enabled)
      await setMobileReplicaControl({
        context,
        check,
        request: { enabled: false, intentId: previous.registration.intentId },
      });
    if (localStorage.getItem(`${key}:provider`) !== fixture.providerUrl) {
      const config = { url: fixture.providerUrl };
      await savePluginProviderConfig(database, "sync", providerId, config);
      await selectPluginProvider(database, "sync", providerId, config);
      localStorage.setItem(`${key}:provider`, fixture.providerUrl);
      window.location.reload();
      return;
    }
    navigator.push("settingsModule", { module: "database" });
    await mobileReplicaPairings.begin({
      id: fixture.id,
      name: fixture.name,
      providerId,
      pairing: fixture.pairing,
    });
    await report("capacity-pairing-started");
    await pairMobileReplicaLibrary({
      id: fixture.id,
      context,
      registry: runtime.sync,
      check,
      async adopt(name) {
        await setActiveDatabase(name, value => adoptDatabase(value.activeDatabase));
        const effects = await emitDatabaseChange({
          reason: "switch",
          databaseName: name,
          timestamp: Date.now(),
        });
        const failed = effects.find(effect => effect.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      },
    });
    return;
  }
  const wait = async <T>(read: () => Promise<T | undefined | false>) => {
    const deadline = performance.now() + 7200000;
    let reported = 0;
    while (performance.now() < deadline) {
      check();
      const value = await read();
      if (value) return value;
      if (performance.now() - reported >= 60000) {
        reported = performance.now();
        const current = await control();
        await report("capacity-waiting", {
          phase: current.runtime.phase,
          ...(current.runtime.resources
            ? {
                resources: {
                  examined: current.runtime.resources.examined,
                  pending: current.runtime.resources.pending,
                  failed: current.runtime.resources.failed.length,
                },
              }
            : {}),
        });
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error("容量验收超时，保留原登记、候选和未确认输入");
  };
  await wait(async () => (await control()).runtime.phase === "idle");
  if (__TAU_REPLICA_APPLICATION_PLUGIN_SDK__) {
    const { validateReplicaPluginSdk } = await import("./replication-plugin-sdk");
    await validateReplicaPluginSdk(runtime, database, origin);
    return;
  }
  const overview = await getCardsOverview({ page: 1, pageSize: 1 });
  if (overview.total < fixture.minimumCards) throw new Error("实际卡片数量小于全库来源");
  const diagnostics = await readMobileReplicaDiagnostics(context, check);
  const phase = localStorage.getItem(key);
  if (!phase) {
    localStorage.setItem(key, "awaiting-cold");
    await report("capacity-ready", { cards: overview.total, state: diagnostics.state });
    return;
  }
  if (phase === "awaiting-cold") {
    await report("capacity-cold-ready", { cards: overview.total, state: diagnostics.state });
    await wait(
      async () => ((await request("/validation/full-library")) as CapacityFixture).exercise
    );
    const marker = `容量验收新增正文 ${fixture.id}`;
    const originalSequence =
      localStorage.getItem(`${key}:before-sequence`) ?? diagnostics.state.sequence;
    if (!originalSequence) throw new Error("容量验收缺少原本机发布水位");
    localStorage.setItem(`${key}:before-sequence`, originalSequence);
    const existing = await getCardsOverview({ page: 1, pageSize: 2, query: marker });
    if (existing.total > 1) throw new Error("容量验收新增正文出现重复，保留原件等待对账");
    const card =
      existing.items[0] ??
      (await createQuickCard({
        content: mobileMarkdown.importFromMarkdown(marker),
        count: marker.length,
      }));
    localStorage.setItem(`${key}:card`, String(card.id));
    await report("capacity-input-saved", { cardId: card.id });
    await wait(async () => {
      if ((await control()).runtime.phase !== "idle") return false;
      const current = (await readMobileReplicaDiagnostics(context, check)).state;
      return (
        current.sequence !== undefined &&
        BigInt(current.sequence) > BigInt(originalSequence) &&
        current.queues.replica_capture_batches === "0" &&
        current.queues.replica_publication_pending === "0"
      );
    });
    localStorage.setItem(key, "input-written");
    await report("capacity-input-synced", { cardId: card.id });
    return;
  }
  if (phase !== "input-written") throw new Error("容量验收阶段无效，原输入保留");
  await report("capacity-input-cold-ready", {
    cardId: Number(localStorage.getItem(`${key}:card`)),
    state: diagnostics.state,
  });
}
