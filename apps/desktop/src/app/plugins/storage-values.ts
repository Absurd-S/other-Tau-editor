import type { PluginContext } from "@tau/plugins";
import type { PluginStorageValuesAdapter } from "@tau/plugins/host";
import { invoke, on } from "@/electron";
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
      progressId?: string;
    }) => invoke<void>("plugin-storage:commit", { databaseName, ...input }),
  };
  const bound = (context: PluginContext) =>
    bindDatabaseCommands(commands, { databaseName, signal: context.signal });
  return {
    pending: (context, scope, version) =>
      bound(context).pending({ scope, pluginId: context.pluginId, version }),
    async commit(context, scope, declaration, updates, onPrepared) {
      const progressId =
        onPrepared && declaration.resources?.length ? crypto.randomUUID() : undefined;
      const unsubscribe =
        progressId && onPrepared
          ? on("plugin-storage:prepared", (_event: unknown, id: string, count: number) => {
              if (id === progressId && !context.signal.aborted) onPrepared(count);
            })
          : undefined;
      if (unsubscribe) context.signal.addEventListener("abort", unsubscribe, { once: true });
      try {
        await bound(context).commit({
          pluginId: context.pluginId,
          scope,
          declaration,
          updates,
          progressId,
        });
      } finally {
        if (unsubscribe) {
          context.signal.removeEventListener("abort", unsubscribe);
          unsubscribe();
        }
      }
    },
  };
}
