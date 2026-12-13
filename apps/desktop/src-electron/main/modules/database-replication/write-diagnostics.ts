import { AsyncLocalStorage } from "node:async_hooks";
import log from "electron-log";
import type { ReplicaStore } from "@tau/database-replication/store";

type Task = "content-preparation" | "history-compression" | "history-retention";
export const replicaWriteTask = new AsyncLocalStorage<Task>();

// 仅保留应用构建文件和代码位置，禁止输出调用栈原文、SQL、参数和用户目录。
function locations() {
  return (new Error().stack ?? "")
    .split("\n")
    .slice(3, 11)
    .flatMap(frame => {
      const file = frame
        .replaceAll("\\", "/")
        .match(
          /\/(?:dist-electron|src-electron)\/main\/(?:[\w-]+\/)*([\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?$/
        );
      return file ? [file[1]] : [];
    });
}

export function createWriteDiagnostics() {
  const buckets = new Map<
    string,
    { since: number; count: number; total: number; max: number; slow: boolean }
  >();
  return (store: ReplicaStore, started: number) => {
    try {
      const now = performance.now(),
        elapsed = now - started;
      const task = replicaWriteTask.getStore() ?? "managed";
      const bucket = buckets.get(task) ?? {
        since: started,
        count: 0,
        total: 0,
        max: 0,
        slow: false,
      };
      bucket.count++;
      bucket.total += elapsed;
      bucket.max = Math.max(bucket.max, elapsed);
      buckets.set(task, bucket);
      if (now - bucket.since < 15000 && (elapsed < 100 || bucket.slow)) return;
      const report = bucket.total >= 100 || bucket.count >= 32;
      buckets.set(task, { since: now, count: 0, total: 0, max: 0, slow: elapsed >= 100 });
      if (report)
        log.info(
          "[replica:write]",
          JSON.stringify({
            ...store.diagnostics.context(),
            task,
            count: bucket.count,
            durationMs: Math.round(bucket.total),
            maxMs: Math.round(bucket.max),
            windowMs: Math.round(now - bucket.since),
            ...(elapsed >= 100 ? { locations: locations() } : {}),
          })
        );
    } catch {
      // 诊断失效不改变业务事务结果。
    }
  };
}
