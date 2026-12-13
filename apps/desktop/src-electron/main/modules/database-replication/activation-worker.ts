import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaConfiguration, ReplicaStore } from "@tau/database-replication/store";
import type {
  ReplicaProgressListener,
  ReplicaSyncProgress,
} from "@tau/database-replication/progress";

export type ActivationJob =
  | { kind: "verify"; file: string }
  | {
      kind: "prepare";
      file: string;
      source: string;
      schemaVersion: number;
      policies: Readonly<Record<string, TablePolicy>>;
    }
  | {
      kind: "baseline";
      file: string;
      configuration: ReplicaConfiguration;
      profileHash: string;
      policies: Readonly<Record<string, TablePolicy>>;
      previousProfiles: ReplicaStore["previousProfiles"];
    };
export type ActivationMessage =
  | { progress: ReplicaSyncProgress }
  | { done: true }
  | { error: string };

/** 只在独立连接的原子事务内建立基线，等待线程关闭连接后再由原窗口接管。 */
export function runActivationWorker(
  job: ActivationJob,
  signal?: AbortSignal,
  progress?: ReplicaProgressListener
) {
  signal?.throwIfAborted();
  const cancel = new Int32Array(new SharedArrayBuffer(4));
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(join(__dirname, "replica-activation-worker.js"), {
      workerData: { job, cancel },
    });
    const stop = () => {
      Atomics.store(cancel, 0, 1);
    };
    signal?.addEventListener("abort", stop, { once: true });
    let done = false,
      failure: Error | undefined;
    worker.on("message", (message: ActivationMessage) => {
      if ("progress" in message) progress?.(message.progress);
      else if ("error" in message) failure = new Error(message.error);
      else done = true;
    });
    worker.on("error", error => {
      failure = error;
    });
    worker.once("exit", code => {
      signal?.removeEventListener("abort", stop);
      if (failure || code !== 0 || !done)
        reject(failure ?? new Error("REPLICA_ACTIVATION_WORKER_CLOSED"));
      else resolve();
    });
  });
}
