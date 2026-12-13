import {
  skipToken,
  useQuery,
  useQueryClient,
  type QueryFunctionContext,
  type UseQueryOptions,
} from "@tanstack/react-query";
import {
  databaseQueryFunction,
  readForWindow,
  type DatabaseQueryOptions,
} from "@/services/database-query";
import useSettingStore from "@/stores/useSettingStore";
import { useDatabaseConnectionId, useWindowReadConnection } from "./useDatabaseCommands";
import { databaseQueryKey } from "@/services/command-context";

import type { DatabaseConnection } from "@/types/database-connection";

export function useWindowQuery<T>(
  connection: DatabaseConnection | undefined,
  options: Omit<UseQueryOptions<T>, "queryFn"> & {
    queryFn(connection: DatabaseConnection, context: QueryFunctionContext): T | Promise<T>;
  }
) {
  return useQuery<T>(
    connection
      ? {
          ...options,
          queryFn: context => readForWindow(connection, active => options.queryFn(active, context)),
        }
      : {
          ...options,
          queryKey: ["window-database-pending", ...options.queryKey],
          enabled: false,
          queryFn: skipToken,
          placeholderData: undefined,
        }
  );
}

export function useDatabaseQuery<C extends object, T>(
  commands: C,
  connection: { databaseName: string; connectionId?: string },
  options: DatabaseQueryOptions<C, T>
) {
  const current = useWindowReadConnection(connection.databaseName);
  const client = useQueryClient();
  const ready =
    !connection.connectionId || connection.connectionId === current?.connectionId
      ? current
      : undefined;
  return useWindowQuery<T>(ready, {
    ...options,
    queryFn: (active, context) =>
      databaseQueryFunction(client, active, commands, options, options.queryFn)(context),
  });
}

export function useActiveDatabaseQuery<C extends object, T>(
  commands: C,
  options: DatabaseQueryOptions<C, T>
) {
  const database = useSettingStore(state => state.setting.database.active);
  const connectionId = useDatabaseConnectionId(database);
  return useDatabaseQuery(
    commands,
    { databaseName: database, connectionId },
    {
      ...options,
      queryKey: databaseQueryKey([...options.queryKey, database], connectionId),
    }
  );
}
