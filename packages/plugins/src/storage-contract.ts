import {
  readPluginStorageDeclaration,
  type PluginStorageDeclaration,
  type PluginStoredValue,
  type PluginMigratedValue,
  type PluginStorageScope,
  type PluginStorageUpdate,
} from "@tau/db-schema/plugin-storage";
import type { ActivationMigrations } from "./lifecycle";
import type { PluginContext } from "./contract";
import { copyJson } from "./values";
export type {
  PluginStoredValue,
  PluginMigratedValue,
  PluginStorageScope,
} from "@tau/db-schema/plugin-storage";
export interface PluginStorageDefinition extends PluginStorageDeclaration {
  /** 旧格式的解释由插件实现；失败时保留原行，允许修复后重试。 */
  migrate?(input: PluginStoredValue): PluginMigratedValue | Promise<PluginMigratedValue>;
}
export interface PluginStorageValuesAdapter {
  pending(
    context: PluginContext,
    scope: PluginStorageScope,
    version: number
  ): Promise<readonly PluginStoredValue[]>;
  commit(
    context: PluginContext,
    scope: PluginStorageScope,
    declaration: PluginStorageDeclaration,
    updates: readonly PluginStorageUpdate[],
    /** 已准备的行数，处理大文件分片时可报告相同计数。整页提交成功以返回值为准。 */
    onPrepared?: (count: number) => void
  ): Promise<void>;
}

export function readPluginStorageDefinition(
  value: PluginStorageDefinition | undefined
): PluginStorageDefinition | undefined {
  if (value === undefined) return;
  const declaration = readPluginStorageDeclaration(value);
  if (value.migrate !== undefined && typeof value.migrate !== "function")
    throw new Error("插件存储迁移必须是函数");
  return Object.freeze({ ...declaration, ...(value.migrate ? { migrate: value.migrate } : {}) });
}

/** 插件转换值，宿主仅负责分页、原件见证与原子接纳。 */
export async function preparePluginStorageValues(
  context: PluginContext,
  scope: PluginStorageScope,
  definition: PluginStorageDefinition,
  adapter: PluginStorageValuesAdapter | undefined,
  migrations?: ActivationMigrations
): Promise<void> {
  if (!adapter) throw new Error("当前宿主不支持插件存储声明与迁移");
  const declaration = readPluginStorageDeclaration(definition),
    version = declaration.version ?? 1;
  let previousBatch: string | undefined;
  while (true) {
    context.signal.throwIfAborted();
    const rows = await adapter.pending(context, scope, version);
    context.signal.throwIfAborted();
    if (!rows.length) return;
    if (rows.length > 64 || new Set(rows.map(row => row.id)).size !== rows.length)
      throw new Error("插件存储迁移页无效");
    const batch = JSON.stringify(rows.map(row => [row.id, row.revision]));
    if (batch === previousBatch) throw new Error("插件存储迁移没有推进，原资料保留");
    previousBatch = batch;
    if (!definition.migrate) throw new Error("插件未提供旧资料迁移，原资料保留");
    const updates: { original: PluginStoredValue; migrated: PluginMigratedValue }[] = [];
    for (const row of rows) {
      if (
        !row.id ||
        !row.revision ||
        typeof row.raw !== "string" ||
        !Number.isSafeInteger(row.version) ||
        row.version < 0 ||
        row.version >= version
      )
        throw new Error("插件存储迁移版本或见证无效");
      const original = Object.freeze({ ...row });
      const result = await definition.migrate(original);
      context.signal.throwIfAborted();
      const value = copyJson(result.value);
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("插件迁移结果必须是对象");
      if (
        result.key !== undefined &&
        (scope.type !== "entity" ||
          typeof result.key !== "string" ||
          !result.key ||
          result.key.length > 200)
      )
        throw new Error("插件迁移结果的逻辑键无效");
      updates.push({
        original,
        migrated: { value, ...(result.key === undefined ? {} : { key: result.key }) },
      });
    }
    if (migrations)
      await migrations.commit(updates.length, progress =>
        adapter.commit(context, scope, declaration, updates, progress)
      );
    else await adapter.commit(context, scope, declaration, updates);
    context.signal.throwIfAborted();
  }
}

export function waitForPluginStorage<T extends object>(
  adapter: T,
  ready: () => Promise<void>,
  check: () => void
): T {
  return new Proxy(adapter, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      return typeof value === "function"
        ? async (...args: unknown[]) => {
            await ready();
            check();
            return Reflect.apply(value, target, args);
          }
        : value;
    },
  });
}
