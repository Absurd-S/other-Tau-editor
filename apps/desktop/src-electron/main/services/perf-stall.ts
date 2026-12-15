import { join } from "node:path";
import { Worker } from "node:worker_threads";

const stages = [
  "managed-write",
  "batch-write",
  "resource-sync",
  "session-capture",
  "session-receive",
] as const;
const counters = new Int32Array(new SharedArrayBuffer((stages.length + 1) * 4));
export type StallSample = {
  t: number;
  blockedMs: number;
  rss: number;
  active: string[];
  persisted: boolean;
};
const stalls: StallSample[] = [];
let state: "inactive" | "running" | "unavailable" = "inactive";
export function stallReport() {
  return { state, samples: stalls.slice() };
}

export function enterReplicaStage(stage: (typeof stages)[number]) {
  const index = 1 + stages.indexOf(stage);
  Atomics.add(counters, index, 1);
  return () => Atomics.sub(counters, index, 1);
}

export function startStallMonitor(file: string, buildId: string, sessionId: string) {
  try {
    const worker = new Worker(join(__dirname, "perf-stall-worker.js"), {
      workerData: { file, counters, stages, buildId, sessionId },
    });
    const timer = setInterval(() => Atomics.add(counters, 0, 1), 500);
    timer.unref();
    worker.on("message", (sample: StallSample) => {
      stalls.push(sample);
      if (stalls.length > 16) stalls.shift();
    });
    worker.once("error", () => {
      state = "unavailable";
    });
    worker.once("exit", () => {
      clearInterval(timer);
      if (state === "running") state = "unavailable";
    });
    worker.unref();
    state = "running";
    return () => {
      state = "inactive";
      clearInterval(timer);
      void worker.terminate();
    };
  } catch {
    state = "unavailable";
    return undefined;
  }
}
