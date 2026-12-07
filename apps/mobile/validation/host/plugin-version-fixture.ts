import type { PluginContext, PluginDefinition, PluginStorageDefinition } from "@tau/plugins";

export const pluginVersionCollection = "versioned-values";

export function pluginVersionStorage(input: {
  version: 0 | 1 | 2;
  failMigration?: boolean;
  migrated?(id: string): void;
}): PluginStorageDefinition | undefined {
  let migrations = 0;
  const storage: PluginStorageDefinition | undefined = input.version
    ? {
        version: input.version,
        references: [{ path: ["target"], kind: "entity" }],
        ...(input.version === 2
          ? {
              migrate(original) {
                input.migrated?.(original.id);
                migrations++;
                if (input.failMigration && migrations > 1)
                  throw new Error("SDK_FIXTURE_MIGRATION_FAILED");
                const value = JSON.parse(original.raw);
                if (!value || Array.isArray(value) || typeof value.opaqueOld !== "string")
                  throw new Error("SDK_FIXTURE_OLD_VALUE_INVALID");
                const { opaqueOld, ...retained } = value;
                return { value: { ...retained, renamed: opaqueOld } };
              },
            }
          : {}),
      }
    : undefined;
  return storage;
}

export function pluginVersionDefinition(input: {
  id: string;
  version: 0 | 1 | 2;
  failMigration?: boolean;
  migrated?(id: string): void;
  activated(context: PluginContext): void;
}): PluginDefinition {
  const storage = pluginVersionStorage(input);
  return {
    id: input.id,
    name: "存储版本验收插件",
    version: `${input.version}.0.0`,
    apiVersion: 1,
    create: () => ({
      activate(context) {
        context.records.registerCollection({
          name: pluginVersionCollection,
          ...(storage ? { storage } : {}),
        });
        input.activated(context);
      },
    }),
  };
}
