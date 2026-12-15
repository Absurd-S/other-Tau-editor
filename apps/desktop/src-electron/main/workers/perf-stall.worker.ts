import { appendFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import type { StallSample } from "../services/perf-stall";

const {
  file,
  counters,
  stages,
  buildId,
  sessionId,
}: {
  file: string;
  counters: Int32Array;
  stages: string[];
  buildId: string;
  sessionId: string;
} = workerData;
let beat = Atomics.load(counters, 0),
  last = performance.now(),
  previous = last,
  next = 3000;
setInterval(() => {
  const now = performance.now(),
    value = Atomics.load(counters, 0);
  // 两个线程一同暂停时，休眠时间不能算作主线程阻塞。
  if (beat !== value || now - previous > 2000) {
    beat = value;
    last = now;
    next = 3000;
  }
  previous = now;
  if (now - last < next) return;
  const sample: StallSample = {
    t: Date.now(),
    blockedMs: Math.round(now - last),
    rss: process.memoryUsage.rss(),
    active: stages.filter((_, index) => Atomics.load(counters, index + 1) > 0),
    persisted: true,
  };
  next = next === 3000 ? 10000 : sample.blockedMs + 60000;
  try {
    appendFileSync(file, `[perf:stall] ${JSON.stringify({ ...sample, buildId, sessionId })}\n`);
  } catch {
    sample.persisted = false;
  }
  parentPort?.postMessage(sample);
}, 500);
