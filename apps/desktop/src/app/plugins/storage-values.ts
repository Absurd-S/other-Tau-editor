import type { PluginContext } from "@tau/plugins";
import type { PluginStorageValuesAdapter } from "@tau/plugins/host";
import { invoke } from "@/electron";
import { bindDatabaseCommands } from "@/services/command-context";
import type {
  PluginStorageScope,
  PluginStorageDeclaration,
  PluginStorageUpdate,
  PluginStoredValue,
} from "@tau/db-schema/plugin-storage";

export function createDesktopStorageValues(databaseName: string): PluginStorageValuesAdapter {
  const commands = {
    pending: (input: { scope: PluginStorageScope; pluginId: string; version: number }) =>
      invoke<PluginStoredValue[]>("plugin-storage:pending", { databaseName, ...input }),
    commit: (input: {
      pluginId: string;
      scope: PluginStorageScope;
      declaration: PluginStorageDeclaration;
      updates: readonly PluginStorageUpdate[];
    }) => invoke<void>("plugin-storage:commit", { databaseName, ...input }),
  };
  const bound = (context: PluginContext) =>
    bindDatabaseCommands(commands, { databaseName, signal: context.signal });
  return {
    pending: (context, scope, version) =>
      bound(context).pending({ scope, pluginId: context.pluginId, version }),
    commit: (context, scope, declaration, updates) =>
      bound(context).commit({ pluginId: context.pluginId, scope, declaration, updates }),
  };
}
