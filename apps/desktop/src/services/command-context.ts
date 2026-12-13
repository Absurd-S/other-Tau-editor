import type { DatabaseConnection } from "@/types/database-connection";
import type { DatabaseReadReceipt } from "../../shared/database-reads";

export interface CommandScope {
  databaseName?: string;
  connectionId?: string;
  locationId?: string;
  signal?: AbortSignal;
  onDatabaseRead?: (receipt: DatabaseReadReceipt) => void;
}

const connections = new Map<string, DatabaseConnection>();
const connectionListeners = new Set<() => void>();
const capturedScopes = new WeakMap<CommandScope, CommandScope>();
let connected: DatabaseConnection | undefined;
const databaseKey = (name: string) => name.replace(/\.db$/, "");

// 已打开库的连接供显式绑定的命令使用。窗口读取只在本次切库完成后开放。
let opening: symbol | undefined;
let readable: DatabaseConnection | undefined;
const readListeners = new Set<() => void>();

function publishWindowRead(connection?: DatabaseConnection) {
  if (readable === connection) return;
  readable = connection;
  for (const listener of readListeners) listener();
}

export function subscribeWindowReads(listener: () => void): () => void {
  readListeners.add(listener);
  return () => readListeners.delete(listener);
}

export function getWindowReadConnection(databaseName?: string): DatabaseConnection | undefined {
  if (
    !readable?.connectionId ||
    (databaseName !== undefined && databaseKey(readable.databaseName) !== databaseKey(databaseName))
  )
    return;
  return readable;
}

export function suspendWindowReads() {
  const request = Symbol();
  opening = request;
  publishWindowRead();
  return {
    current: () => opening === request,
    resume(databaseName: string) {
      if (
        opening !== request ||
        !connected?.connectionId ||
        databaseKey(connected.databaseName) !== databaseKey(databaseName)
      )
        return false;
      opening = undefined;
      // 即使回到同一条物理连接，也不能把上次访问留下的异步结果当作本次读取。
      publishWindowRead({ ...connected });
      return true;
    },
  };
}

function registerConnection(connection: DatabaseConnection, select: boolean) {
  const key = databaseKey(connection.databaseName);
  const previous = connections.get(key);
  const stored = previous?.connectionId === connection.connectionId ? previous : connection;
  const changed = stored !== previous;
  if (changed) connections.set(key, stored);
  const switchWindow = select || (connected && databaseKey(connected.databaseName) === key);
  const switched = switchWindow && connected !== stored;
  if (switched) {
    connected = stored;
    if (!opening) publishWindowRead({ ...stored });
  }
  if (changed || switched) for (const listener of connectionListeners) listener();
}

export function rememberDatabaseConnection(connection: DatabaseConnection): void {
  registerConnection(connection, true);
}

export function updateDatabaseConnection(connection: DatabaseConnection): void {
  registerConnection(connection, false);
}

export function getDatabaseConnection(databaseName: string): DatabaseConnection | undefined {
  return connections.get(databaseKey(databaseName));
}

export function getWindowDatabaseConnection(): DatabaseConnection | undefined {
  return connected;
}

export function subscribeDatabaseConnections(listener: () => void): () => void {
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}

export function databaseQueryKey<T extends readonly unknown[]>(key: T, connectionId?: string) {
  return connectionId ? ([...key, { connectionId }] as const) : key;
}

/** 覆盖后的旧查询等待页面换绑，不再由同步完成通知触发重试。 */
export function isCurrentDatabaseQuery(key: readonly unknown[]): boolean {
  const scope = key.find(
    part => part !== null && typeof part === "object" && "connectionId" in part
  );
  if (!scope || typeof scope !== "object" || !("connectionId" in scope)) return true;
  return [...connections.values()].some(
    connection => connection.connectionId === scope.connectionId
  );
}

let invoking: CommandScope | undefined;
export const currentCommandScope = (): CommandScope | undefined => invoking ?? connected;
export const invokingCommandScope = () => invoking;

/** 只捕获命令入口的同步调用栈；每次调用各自携带上下文，不在 await 期间修改全局状态。 */
export function bindDatabaseCommands<T extends object>(commands: T, scope?: CommandScope): T {
  scope ??= connected;
  let captured = scope && capturedScopes.get(scope);
  if (scope && !captured) {
    captured = {
      ...scope,
      connectionId:
        scope.connectionId ??
        (scope.databaseName
          ? getDatabaseConnection(scope.databaseName)?.connectionId
          : undefined) ??
        "",
    };
    capturedScopes.set(scope, captured);
  }
  const contracts = new WeakMap<object, object>();
  // 构建产物会冻结模块导出；以可写副本承载代理，避免包装函数违反只读属性约束。
  return new Proxy(
    { ...commands },
    {
      get(_target, key) {
        const command = Reflect.get(commands, key);
        if (
          command &&
          typeof command === "object" &&
          typeof Reflect.get(command, "channel") === "string" &&
          typeof Reflect.get(command, "call") === "function" &&
          captured
        ) {
          let bound = contracts.get(command);
          if (!bound) {
            bound = bindDatabaseCommands(command, captured);
            contracts.set(command, bound);
          }
          return bound;
        }
        if (typeof command !== "function" || !captured) return command;
        return (...args: unknown[]) => {
          captured.signal?.throwIfAborted();
          const previous = invoking;
          invoking = captured;
          try {
            return Reflect.apply(command, commands, args);
          } finally {
            invoking = previous;
          }
        };
      },
    }
  );
}
