import { threadId, type Worker } from "node:worker_threads";
import type Database from "better-sqlite3";

export type ReplicaThread = "main" | "incremental" | "activation" | "session";
type Storage = "file" | "temporary" | "memory";
type DatabaseStats = {
  cacheBytes: number;
  schemaBytes: number;
  statementBytes: number;
  sessionBytes: number;
  tempSpillBytes: number;
  diffBytes: number;
};
type DatabaseSample = DatabaseStats & { storage: Storage; connection: number };
const connections = new Map<number, WeakRef<Database.Database>>();
const observed = new WeakSet<Database.Database>();
let nextId = 0;
let measure: ((db: Database.Database) => unknown) | undefined;

export function observeReplicaConnection(
  database: Database.Database,
  read: (db: Database.Database) => unknown
) {
  if (observed.has(database)) return;
  observed.add(database);
  measure = read;
  connections.set(++nextId, new WeakRef(database));
  if (connections.size > 128) prune();
}
function prune() {
  for (const [id, ref] of connections) if (!ref.deref()?.open) connections.delete(id);
}

export function processMemory() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
}

export function memorySample(role: ReplicaThread, stage: string) {
  const databases: DatabaseSample[] = [];
  let unavailable = 0;
  prune();
  for (const [connection, ref] of connections) {
    const db = ref.deref();
    if (!db) continue;
    if (databases.length >= 16) {
      unavailable++;
      continue;
    }
    try {
      const stats = measure?.(db) as DatabaseStats;
      if (!Number.isFinite(stats.cacheBytes)) throw new Error("SQLITE_MEMORY_UNAVAILABLE");
      databases.push({
        connection,
        storage: db.name === "" ? "temporary" : db.memory ? "memory" : "file",
        ...stats,
      });
    } catch {
      unavailable++;
    }
  }
  return { t: Date.now(), role, threadId, stage, ...processMemory(), databases, unavailable };
}
export type MemorySample = ReturnType<typeof memorySample>;
export type ReplicaMemoryMessage = { memory: MemorySample };
const samples: MemorySample[] = [];
const peaks = new Map<ReplicaThread, MemorySample>();
let rssPeak: MemorySample | undefined;
let logSample: ((sample: MemorySample) => void) | undefined;
const lastLogged = new Map<ReplicaThread, MemorySample>();
export function setMemoryLogger(logger: (sample: MemorySample) => void) {
  logSample = logger;
}

function threadBytes(sample: MemorySample) {
  return (
    sample.heapUsed +
    sample.external +
    sample.databases.reduce(
      (sum, db) =>
        sum + db.cacheBytes + db.statementBytes + db.schemaBytes + db.sessionBytes + db.diffBytes,
      0
    )
  );
}

export function recordMemory(sample: MemorySample) {
  samples.push(sample);
  if (samples.length > 80) samples.shift();
  const peak = peaks.get(sample.role);
  if (!peak || threadBytes(sample) > threadBytes(peak)) peaks.set(sample.role, sample);
  if (!rssPeak || sample.rss > rssPeak.rss) rssPeak = sample;
  const last = lastLogged.get(sample.role);
  if (
    logSample &&
    (!last ||
      sample.t - last.t >= 60000 ||
      Math.abs(sample.rss - last.rss) >= 128 * 1024 * 1024 ||
      Math.abs(threadBytes(sample) - threadBytes(last)) >= 64 * 1024 * 1024)
  ) {
    lastLogged.set(sample.role, sample);
    try {
      logSample(sample);
    } catch {
      /* 反馈采样不能影响复制。 */
    }
  }
}
export function replicaMemoryReport() {
  return {
    rssPeak,
    threadPeaks: [...peaks.values()],
    samples: samples.slice(),
    workers: {
      peak: workerPeak,
      latest: [...latest.values()]
        .sort((a, b) => b.heapUsed + b.external - a.heapUsed - a.external)
        .slice(0, 32),
      count: workers.size,
      pending: pending.size,
      missed,
    },
  };
}

type Heap = { used_heap_size: number; external_memory: number; total_physical_size: number };
type WorkerSample = {
  threadId: number;
  t: number;
  heapUsed: number;
  external: number;
  physical: number;
};
const workers = new Map<number, Worker>();
const pending = new Set<number>();
const latest = new Map<number, WorkerSample>();
let workerPeak: WorkerSample | undefined;
let missed = 0;

export function observeWorkerHeaps() {
  const track = (worker: Worker) => {
    const id = worker.threadId;
    worker.once("online", () => workers.set(id, worker));
    worker.once("exit", () => {
      workers.delete(id);
      pending.delete(id);
      latest.delete(id);
    });
  };
  process.on("worker", track);
  return () => process.off("worker", track);
}

export function sampleWorkerHeaps() {
  for (const [id, worker] of workers) {
    if (pending.has(id)) continue;
    // 异步读取，忙碌的工作线程不能拖延主线程和反馈导出。
    const read: unknown = Reflect.get(worker, "getHeapStatistics");
    if (typeof read !== "function") {
      missed++;
      continue;
    }
    pending.add(id);
    void (async () => {
      try {
        const heap: Heap = await Reflect.apply(read, worker, []);
        if (!workers.has(id)) return;
        const point = {
          threadId: id,
          t: Date.now(),
          heapUsed: heap.used_heap_size,
          external: heap.external_memory,
          physical: heap.total_physical_size,
        };
        latest.set(id, point);
        if (
          !workerPeak ||
          point.heapUsed + point.external > workerPeak.heapUsed + workerPeak.external
        )
          workerPeak = point;
      } catch {
        missed++;
      } finally {
        pending.delete(id);
      }
    })();
  }
}
