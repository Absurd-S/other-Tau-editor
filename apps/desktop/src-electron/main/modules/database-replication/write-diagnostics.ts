import { AsyncLocalStorage } from "node:async_hooks";
import log from "electron-log";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import type { ReplicaStore } from "@tau/database-replication/store";

type Task = "content-preparation" | "history-retention";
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

const stages = new Map<string, { count: number; slow: number; maxMs: number; samples: number[] }>();
const recentPlans: ReplicaDiagnosticEvent[] = [];
const slowWrites: ReplicaDiagnosticEvent[] = [];

// 只取 ReplicaDiagnostics 已过滤的事件。计数覆盖本次运行，分位数取各类最近的样本。
export function recordReplicaPerformance(event: ReplicaDiagnosticEvent) {
  const { phase, action, role, step, tables, durationMs } = event;
  const write = phase === "capture" && action === "transaction" && role === "source";
  const plan =
    phase === "plan" &&
    (step === "replay" ||
      step === "admission" ||
      step === "plan-snapshot" ||
      step === "plan-worker" ||
      step === "install-plan" ||
      step === "write-verification" ||
      step === "before-write" ||
      step === "after-write" ||
      (action === "prepared" && event.mode === "full"));
  if (!write && !plan) return;
  if (plan) {
    recentPlans.push(event);
    if (recentPlans.length > 32) recentPlans.shift();
  }
  if (durationMs === undefined) return;
  const table = tables?.length === 1 ? tables[0] : undefined;
  const kind = write
    ? table === "project" || table === "project_item" || table === "walk_visits"
      ? table
      : "other-write"
    : (role ?? "source") + "/" + (step ?? "full");
  const stats = stages.get(kind) ?? { count: 0, slow: 0, maxMs: 0, samples: [] as number[] };
  stats.count++;
  stats.maxMs = Math.max(stats.maxMs, durationMs);
  stats.samples.push(durationMs);
  if (stats.samples.length > 256) stats.samples.shift();
  if (durationMs >= 100) {
    stats.slow++;
    if (write) {
      slowWrites.push(event);
      slowWrites.sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0));
      if (slowWrites.length > 12) slowWrites.pop();
    }
  }
  stages.set(kind, stats);
}

export function replicaPerformanceReport() {
  const summary = Array.from(stages, ([kind, { count, slow, maxMs, samples }]) => {
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      kind,
      count,
      slow,
      maxMs,
      window: sorted.length,
      p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    };
  });
  return structuredClone({ summary, recentPlans, slowWrites });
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
