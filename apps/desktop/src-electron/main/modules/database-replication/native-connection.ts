import type Database from "better-sqlite3";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
const { cppdb } = require(
  join(dirname(require.resolve("better-sqlite3/package.json")), "lib/util.js")
) as { cppdb: symbol };

export function nativeHandle(database: Database.Database): object {
  const handle: unknown = Reflect.get(database, cppdb);
  if (!handle || typeof handle !== "object") throw new Error("同步数据库句柄不可用");
  return handle;
}

export function nativeCommand(
  database: Database.Database,
  name: string,
  ...args: unknown[]
): unknown {
  const handle = nativeHandle(database);
  const command: unknown = Reflect.get(handle, "tauSync");
  if (typeof command !== "function") throw new Error("同步原生端口未启用");
  return Reflect.apply(command, handle, [name, ...args]);
}
