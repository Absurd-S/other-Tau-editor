import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  listResourceSyncBlacklist,
  addResourceSyncBlacklist,
  removeResourceSyncBlacklist,
  clearResourceSyncBlacklist,
} from "@/commands";
import { useDatabaseCommands } from "./useDatabaseCommands";
import { useDatabaseQuery } from "./useDatabaseQuery";
import useSettingStore from "@/stores/useSettingStore";
import type { IResourceSyncBlacklistItem } from "@/types";

const operations = {
  listResourceSyncBlacklist,
  addResourceSyncBlacklist,
  removeResourceSyncBlacklist,
  clearResourceSyncBlacklist,
};

export default function useResourceSyncBlacklist(autoLoad = true) {
  const databaseName = useSettingStore(state => state.setting.database.active);
  const { commands, connectionId } = useDatabaseCommands(operations, databaseName);
  const client = useQueryClient();
  const queryKey = ["settings", "sync", "excluded", databaseName, connectionId];
  const query = useDatabaseQuery(
    operations,
    { databaseName, connectionId },
    {
      queryKey,
      queryFn: api => api.listResourceSyncBlacklist(),
      enabled: autoLoad,
    }
  );
  const [writing, setWriting] = useState(false);

  const update = async (write: () => Promise<IResourceSyncBlacklistItem[]>) => {
    setWriting(true);
    try {
      const list = await write();
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, list);
    } finally {
      setWriting(false);
    }
  };

  return {
    items: query.data ?? [],
    loading: writing || query.isFetching,
    refresh: query.refetch,
    addItems: async (fileNames: string[]) => {
      if (fileNames.length) await update(() => commands.addResourceSyncBlacklist(fileNames));
    },
    removeItems: (payload: { ids?: number[]; fileNames?: string[] }) =>
      update(() => commands.removeResourceSyncBlacklist(payload)),
    clearAll: () =>
      update(async () => {
        await commands.clearResourceSyncBlacklist();
        return [];
      }),
  };
}
