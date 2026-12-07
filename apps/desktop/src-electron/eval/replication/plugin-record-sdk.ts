import type Database from "better-sqlite3";
import type { PluginContext, PluginRecord, PluginStorageDefinition } from "@tau/plugins";
import { PluginHost, createMemoryStorage } from "@tau/plugins/host";
import PluginRecordTable from "../../main/modules/tables/plugin-records";
import PluginStorageTable from "../../main/modules/tables/plugin-storage";

export function createPluginRecordSdkHost(
  db: Database.Database,
  scope: { databaseName: string; pluginId: string },
  collection: string,
  storage?: PluginStorageDefinition
) {
  let context!: PluginContext;
  const toRecord = (row: NonNullable<ReturnType<typeof PluginRecordTable.get>>) =>
    row as PluginRecord;
  const recordScope = (context: PluginContext, collection: string) => ({
    databaseName: scope.databaseName,
    pluginId: context.pluginId,
    collection,
  });
  const host = new PluginHost({
    workspaceId: scope.databaseName,
    storage: createMemoryStorage(),
    storageValues: {
      async pending(context, location, version) {
        return PluginStorageTable.pending(db, {
          databaseName: scope.databaseName,
          pluginId: context.pluginId,
          scope: location,
          version,
        });
      },
      async commit(context, location, declaration, updates) {
        await PluginStorageTable.commit(db, {
          databaseName: scope.databaseName,
          pluginId: context.pluginId,
          scope: location,
          declaration,
          updates,
        });
      },
    },
    records: {
      async insert(context, collection, record, indexes) {
        return toRecord(
          PluginRecordTable.insert(db, {
            ...recordScope(context, collection),
            ...record,
            indexes,
          })
        );
      },
      async get(context, collection, id) {
        const row = PluginRecordTable.get(db, { ...recordScope(context, collection), id });
        return row ? toRecord(row) : null;
      },
      async query(context, collection, query) {
        const page = PluginRecordTable.query(db, { ...recordScope(context, collection), query });
        return { ...page, items: page.items.map(toRecord) };
      },
      async count(context, collection, where) {
        return PluginRecordTable.count(db, { ...recordScope(context, collection), where });
      },
      async update(context, collection, id, data, expectedRevision, indexes, storage) {
        return toRecord(
          PluginRecordTable.update(db, {
            ...recordScope(context, collection),
            id,
            data,
            expectedRevision,
            indexes,
            storage,
          })
        );
      },
      async delete(context, collection, id, expectedRevision, storage) {
        PluginRecordTable.remove(db, {
          ...recordScope(context, collection),
          id,
          expectedRevision,
          storage,
        });
      },
    },
  });
  host.registerTrusted({
    id: scope.pluginId,
    name: "Opaque storage fixture",
    version: `${storage?.version ?? 0}.0.0`,
    apiVersion: 1,
    create: () => ({
      activate(active) {
        context = active;
        active.records.registerCollection({ name: collection, ...(storage ? { storage } : {}) });
      },
    }),
  });
  return { host, context: () => context };
}
