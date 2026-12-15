import { recordMemory, type ReplicaMemoryMessage } from "../../services/replica-memory";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { TablePolicy } from "@tau/db-schema/replication";
import type { CapturedRow, ReplicaDriver } from "@tau/database-replication/driver";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import type {
  ReplicaBatchPlan,
  ReplicaIncrementalPlan,
  ReplicaIncrementalPlanner,
  ReplicaPlanningInput,
  ReplicaStore,
} from "@tau/database-replication/store";

export interface PlanningReader {
  file: string;
  configuration: ReplicaStore["configuration"];
  profileHash: string;
  policies: Readonly<Record<string, TablePolicy>>;
  previousProfiles: ReplicaStore["previousProfiles"];
}
export interface PlanningRequest {
  input: ReplicaPlanningInput | { batch: Uint8Array; revision: bigint };
  changes: { bytes: Uint8Array; projections: readonly CapturedRow[] }[];
  round: string;
}
export type PlanningReply =
  | ReplicaMemoryMessage
  | { diagnostic: ReplicaDiagnosticEvent }
  | { unconsumed: true }
  | { result: ReplicaIncrementalPlan | ReplicaBatchPlan | undefined }
  | { error: string };

// 每个受管连接独享读线程。只缓存已提交的变化，镜像更换或积压过大时从新快照重建。
export function desktopIncrementalPlanner(
  policies: PlanningReader["policies"],
  signal: AbortSignal,
  entry = join(__dirname, "replica-incremental-worker.js")
): ReplicaIncrementalPlanner & { drain(): Promise<void> } {
  const stopping = new Set<Promise<number>>();
  let current: { worker: Worker; mirror: ReplicaDriver; actor: string } | undefined;
  let changes: PlanningRequest["changes"] = [];
  let pendingBytes = 0;
  let queuedAt = 0;
  let busy: Promise<ReplicaIncrementalPlan | ReplicaBatchPlan | undefined> | undefined;
  const reset = () => {
    const previous = current;
    current = undefined;
    changes = [];
    pendingBytes = 0;
    if (previous) {
      const stopped = previous.worker.terminate();
      stopping.add(stopped);
      void stopped.then(
        () => stopping.delete(stopped),
        () => stopping.delete(stopped)
      );
    }
  };
  signal.addEventListener("abort", reset, { once: true });
  const request = async (
    source: ReplicaStore,
    mirror: ReplicaDriver,
    input: PlanningRequest["input"]
  ) => {
    signal.throwIfAborted();
    if (current?.mirror !== mirror || current.actor !== source.configuration.actor) reset();
    if (!current) {
      const job: PlanningReader = {
        file: source.driver.db.name,
        policies,
        configuration: source.configuration,
        profileHash: source.profile.hash,
        previousProfiles: source.previousProfiles,
      };
      const worker = new Worker(entry, { workerData: job });
      current = { worker, mirror, actor: job.configuration.actor };
      worker.on("error", () => {
        if (current?.worker === worker) reset();
      });
      worker.once("exit", () => {
        if (current?.worker === worker) reset();
      });
    }
    const { worker } = current;
    const message: PlanningRequest = {
      input,
      changes: "batch" in input ? [] : changes,
      round: source.diagnostics.context().syncRound,
    };
    if (!("batch" in input) && changes.length) {
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        step: "reconcile",
        pending: changes.length,
        bytes: pendingBytes,
        queueMs: performance.now() - queuedAt,
      });
    }
    // 读事务开始前可能有新提交。收到成功回执后才移除已消费前缀，在途追加仍计入预算。
    const sent = message.changes.length;
    const sentBytes = sent ? pendingBytes : 0;
    return new Promise<ReplicaIncrementalPlan | ReplicaBatchPlan | undefined>((resolve, reject) => {
      const cleanup = () => {
        worker.off("message", receive);
        worker.off("error", fail);
        worker.off("exit", closed);
      };
      const fail = (error: Error) => {
        cleanup();
        if (current?.worker === worker) reset();
        reject(signal.aborted ? signal.reason : error);
      };
      const closed = () => fail(new Error("REPLICA_PLAN_CANCELLED"));
      const receive = (reply: PlanningReply) => {
        if (current?.worker !== worker) return closed();
        if ("memory" in reply) return recordMemory(reply.memory);
        if ("diagnostic" in reply) return source.diagnostics.forward(reply.diagnostic);
        if ("error" in reply) return fail(new Error(reply.error));
        cleanup();
        if ("unconsumed" in reply) return reject(new Error("REPLICA_PLAN_STALE"));
        if (sent) {
          changes.splice(0, sent);
          pendingBytes -= sentBytes;
        }
        resolve(reply.result);
      };
      worker.on("message", receive);
      worker.once("error", fail);
      worker.once("exit", closed);
      try {
        worker.postMessage(message);
      } catch (error) {
        fail(error instanceof Error ? error : new Error("REPLICA_PLAN_INVALID"));
      }
    });
  };
  const dispatch = async (
    source: ReplicaStore,
    mirror: ReplicaDriver,
    input: PlanningRequest["input"]
  ) => {
    // 预热期间可能已有新提交。上次失败已交还调用方，本轮按最新水位重新取快照。
    while (busy) await busy.catch(() => undefined);
    const pending = request(source, mirror, input);
    busy = pending;
    try {
      return await pending;
    } finally {
      busy = undefined;
    }
  };
  return {
    reset,
    async drain() {
      reset();
      await Promise.all(stopping);
    },
    advance(mirror, bytes, projections) {
      if (current?.mirror !== mirror || (!bytes.length && !projections.length)) return;
      if (!changes.length) queuedAt = performance.now();
      pendingBytes += bytes.byteLength;
      for (const row of projections)
        for (const values of [row.oldValues, row.newValues])
          for (const value of values)
            pendingBytes +=
              typeof value === "string"
                ? value.length * 2
                : value instanceof Uint8Array
                  ? value.byteLength
                  : 8;
      if (pendingBytes > 8 * 1024 * 1024 || changes.length >= 128 || projections.length > 512)
        return reset();
      changes.push({ bytes, projections });
    },
    async plan(source, mirror, input) {
      const result = await dispatch(source, mirror, input);
      if (result && !("prepared" in result)) throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
    async batch(source, mirror, revision, batch) {
      const result = await dispatch(source, mirror, { revision, batch });
      if (result && !("delta" in result)) throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
  };
}
