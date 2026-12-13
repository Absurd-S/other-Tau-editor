import { rememberDatabaseConnection } from "@/services/command-context";

export function connectTestDatabase(databaseName: string) {
  rememberDatabaseConnection({ databaseName, connectionId: databaseName + "-connection" });
}

/** 模拟主进程的读取回执，写命令仍只返回业务结果。 */
export function withReadReceipt(invoke: (channel: string, ...args: unknown[]) => Promise<unknown>) {
  return async (channel: string, ...args: unknown[]) => {
    const scope = args.at(-1) as {
      toolDatabaseName?: string;
      toolDatabaseConnection?: string;
      databaseReadTracking?: number;
    };
    const value = await invoke(channel, ...args);
    if (scope?.databaseReadTracking !== 1) return value;
    return {
      databaseReadTracking: 1,
      receipt: {
        databaseName: scope.toolDatabaseName,
        connectionId: scope.toolDatabaseConnection,
        tables: null,
      },
      value,
    };
  };
}
