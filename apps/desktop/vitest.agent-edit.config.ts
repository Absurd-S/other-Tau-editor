import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import base from "./vitest.eval.config";

// 隔离的协作服务与桌面主库使用同一份支持当前 Node ABI 的 SQLite 绑定。
export default defineConfig({
  ...base,
  resolve: {
    ...base.resolve,
    alias: {
      ...base.resolve?.alias,
      "better-sqlite3": createRequire(import.meta.url).resolve("better-sqlite3"),
    },
  },
  test: {
    ...base.test,
    pool: "forks",
    poolOptions: { forks: { execArgv: ["--jitless"] } },
    include: ["src-electron/eval/replication/agent-edit-responsiveness.eval.test.ts"],
  },
});
