import type { PluginContext, PluginRecord } from "@tau/plugins";
import { canonicalJson } from "@tau/db-schema/replication";
import type { MobilePluginRuntime } from "@/app/plugins/runtime";
import {
  captureContentWriteContext,
  assertContentWriteContext,
} from "@/services/content-write-context";
import { readMobileReplicaControl } from "@/services/replica-control";
import { createQuickCard } from "@/services/tauri";
import { mobileMarkdown } from "@/services/editorMarkdown";
import { fetchValidationControl } from "./control";
import { pluginVersionCollection, pluginVersionDefinition } from "./plugin-version-fixture";

interface SdkControl {
  phase: string;
  pluginId: string;
  records: {
    id: string;
    text: string;
    target: { kind: "card"; id: string };
    literal: { kind: "card"; id: string };
  }[];
}

/** 测试插件定义格式与迁移；实际MobilePluginRuntime、SDK及原生写入口保持原样。 */
export async function validateReplicaPluginSdk(
  runtime: MobilePluginRuntime,
  database: string,
  origin: string
) {
  const context = await captureContentWriteContext(database);
  const check = () => assertContentWriteContext(context);
  const request = async (path: string, value?: unknown) => {
    check();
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
    check();
    return response.json();
  };
  const control = () => request("/validation/plugin-sdk") as Promise<SdkControl>;
  const report = (status: string, detail: object = {}) =>
    request("/validation/report/sdk", { status, database, ...detail });
  const wait = async <T>(read: () => Promise<T | false | undefined>) => {
    const deadline = performance.now() + 180000;
    while (performance.now() < deadline) {
      check();
      const value = await read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error("SDK版本组合等待超时，原资料与未确认输入保留");
  };
  const phase = (name: string) =>
    wait(async () => {
      const current = await control();
      return current.phase === name ? current : false;
    });
  const idle = () =>
    wait(async () => (await readMobileReplicaControl({ context, check })).runtime.phase === "idle");
  const initial = await control();
  const pluginId = initial.pluginId;
  if (!/^validation\.sdk\.[a-f0-9]{8}$/.test(pluginId)) throw new Error("SDK验收插件身份无效");
  if (runtime.host.listPlugins().some(plugin => plugin.id === pluginId))
    throw new Error("SDK验收需要尚未安装该插件的原接收端");
  const open = async (version: 0 | 1 | 2, failMigration = false) => {
    let active: PluginContext | undefined;
    const migrated: string[] = [];
    runtime.host.registerTrusted(
      pluginVersionDefinition({
        id: pluginId,
        version,
        failMigration,
        activated(value) {
          active = value;
        },
        migrated(id) {
          migrated.push(id);
        },
      })
    );
    await runtime.host.enable(pluginId);
    if (!active) throw new Error("实际移动插件宿主没有提供SDK上下文");
    return { context: active, migrated };
  };
  const records = async (
    active: PluginContext,
    input: SdkControl,
    field: "opaqueOld" | "renamed"
  ) => {
    const found: PluginRecord[] = [];
    for (const expected of input.records) {
      const row = await active.records.get(pluginVersionCollection, expected.id);
      if (
        !row ||
        row.data[field] !== expected.text ||
        canonicalJson(row.data.target) !== canonicalJson(expected.target) ||
        canonicalJson(row.data.literal) !== canonicalJson(expected.literal)
      )
        throw new Error("实际SDK读取的插件值或声明引用不一致");
      if (field === "renamed" && "opaqueOld" in row.data) throw new Error("插件迁移没有转换旧字段");
      found.push(row);
    }
    return found;
  };
  try {
    await report("sdk-ready");
    await phase("native-card");
    const text = `SDK移动端并发卡片 ${pluginId}`;
    const card = await createQuickCard({
      content: mobileMarkdown.importFromMarkdown(text),
      count: text.length,
    });
    await report("sdk-native-card", { cardId: card.id });
    await phase("uninstalled");
    await idle();
    await report("sdk-uninstalled-received");
    const legacyInput = await phase("legacy");
    const legacy = await open(0);
    const originals = await records(legacy.context, legacyInput, "opaqueOld");
    const first = originals[0];
    if (!first) throw new Error("SDK验收原记录缺失");
    const attempts = [
      () => legacy.context.records.insert(pluginVersionCollection, { unwanted: true }),
      () =>
        legacy.context.records.update(
          pluginVersionCollection,
          first.id,
          { unwanted: true },
          { expectedRevision: first.revision }
        ),
      () =>
        legacy.context.records.delete(pluginVersionCollection, first.id, {
          expectedRevision: first.revision,
        }),
    ];
    let denied = 0;
    for (const attempt of attempts) {
      try {
        await attempt();
      } catch (error) {
        if (!String(error).includes("PLUGIN_STORAGE_DECLARATION_REQUIRED")) throw error;
        denied++;
      }
    }
    if (denied !== attempts.length) throw new Error("旧版SDK写入没有被通用拦截");
    await report("sdk-legacy-denied", { denied });
    await phase("disabled");
    await runtime.host.unregister(pluginId);
    await report("sdk-disabled");
    await phase("disabled-received");
    await idle();
    await report("sdk-disabled-received");
    await phase("migrate-fail");
    let refused = false;
    try {
      await open(2, true);
    } catch (error) {
      if (!String(error).includes("SDK_FIXTURE_MIGRATION_FAILED")) throw error;
      refused = true;
    }
    if (!refused) throw new Error("SDK插件迁移故障未生效");
    await report("sdk-migration-refused");
    await phase("migrate");
    await runtime.host.unregister(pluginId);
    const upgraded = await open(2);
    await records(upgraded.context, await control(), "renamed");
    await idle();
    await report("sdk-migrated", { migrations: upgraded.migrated });
    const mobileInput = await phase("mobile-write");
    for (const row of await records(upgraded.context, mobileInput, "renamed"))
      await upgraded.context.records.update(
        pluginVersionCollection,
        row.id,
        { ...row.data, renamed: `SDK移动新版 ${row.id}` },
        { expectedRevision: row.revision }
      );
    await idle();
    await report("sdk-mobile-written");
    const sourceInput = await phase("source-write");
    await wait(async () => {
      try {
        await records(upgraded.context, sourceInput, "renamed");
        return true;
      } catch {
        return false;
      }
    });
    await idle();
    await report("sdk-complete");
  } finally {
    if (runtime.host.listPlugins().some(plugin => plugin.id === pluginId))
      await runtime.host.unregister(pluginId);
  }
}
