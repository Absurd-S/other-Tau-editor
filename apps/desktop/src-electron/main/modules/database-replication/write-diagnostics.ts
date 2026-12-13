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
  const buckets = new Map<string, { since: number; samples: number[]; slow: boolean }>();
  return (store: ReplicaStore, started: number) => {
    try {
      const now = performance.now(),
        elapsed = now - started;
      const task = replicaWriteTask.getStore() ?? "managed";
      const bucket = buckets.get(task) ?? {
        since: started,
        samples: [],
        slow: false,
      };
      bucket.samples.push(elapsed);
      buckets.set(task, bucket);
      const slow = elapsed >= 100;
      if (now - bucket.since < 15000 && bucket.samples.length < 1024 && !(slow && !bucket.slow))
        return;
      const samples = bucket.samples.sort((a, b) => a - b);
      const percentile = (p: number) =>
        Math.round(samples[Math.ceil(samples.length * p) - 1]! * 100) / 100;
      const total = samples.reduce((sum, sample) => sum + sample, 0);
      buckets.set(task, { since: now, samples: [], slow });
      if (total >= 16 || samples.length >= 32)
        log.info(
          "[replica:write]",
          JSON.stringify({
            ...store.diagnostics.context(),
            task,
            count: samples.length,
            durationMs: Math.round(total),
            p50Ms: percentile(0.5),
            p95Ms: percentile(0.95),
            p99Ms: percentile(0.99),
            maxMs: percentile(1),
            windowMs: Math.round(now - bucket.since),
            ...(slow ? { mainBlockedMs: Math.round(elapsed), locations: locations() } : {}),
          })
        );
    } catch {
      // 诊断失效不改变业务事务结果。
    }
  };
}
