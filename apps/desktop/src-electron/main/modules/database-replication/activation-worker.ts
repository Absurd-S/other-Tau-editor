import type { activationFailure } from "./activation-failure";
import { activationDiagnostics } from "./activation-diagnostics";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { TablePolicy } from "@tau/db-schema/replication";
import type {
  ReplicaBackgroundPlan,
  ReplicaConfiguration,
  ReplicaStore,
} from "@tau/database-replication/store";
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
  | ((
      | {
          kind: "baseline";
          mirrorFile: string;
        }
      | { kind: "plan"; verified: boolean; mirrorFile: string }
    ) & {
      file: string;
      configuration: ReplicaConfiguration;
      profileHash: string;
      policies: Readonly<Record<string, TablePolicy>>;
      previousProfiles: ReplicaStore["previousProfiles"];
    });
export type ActivationMessage =
  | { progress: ReplicaSyncProgress }
  | { result: ReplicaBackgroundPlan }
  | { diagnostic: import("@tau/database-replication/diagnostics").ReplicaDiagnosticEvent }
  | { done: true }
  | { error: string; causes: ReturnType<typeof activationFailure> };

/** 原窗口只接收已关闭独立连接的工作线程结果。 */
export function runActivationWorker(
  job: ActivationJob,
  signal?: AbortSignal,
  progress?: ReplicaProgressListener,
  diagnostics?: ReplicaStore["diagnostics"]
) {
  signal?.throwIfAborted();
  const trace = activationDiagnostics();
  trace?.at(job.kind);
  const cancel = new Int32Array(new SharedArrayBuffer(4));
  return new Promise<ReplicaBackgroundPlan | undefined>((resolve, reject) => {
    const worker = new Worker(join(__dirname, "replica-activation-worker.js"), {
      workerData: { job, cancel },
    });
    const stop = () => {
      Atomics.store(cancel, 0, 1);
    };
    signal?.addEventListener("abort", stop, { once: true });
    let result: ReplicaBackgroundPlan | undefined;
    let done = false,
      failure: Error | undefined;
    worker.on("message", (message: ActivationMessage) => {
      if ("progress" in message) {
        trace?.worker(message.progress);
        progress?.(message.progress);
      } else if ("result" in message) result = message.result;
      else if ("diagnostic" in message) diagnostics?.forward(message.diagnostic);
      else if ("error" in message) {
        if (trace) trace.workerFailure = message.causes;
        failure = new Error(message.error);
        if (message.causes[0]?.code === "REPLICA_REFERENCE_MISSING")
          Object.assign(failure, { code: message.causes[0].code });
      } else done = true;
    });
    worker.on("error", error => {
      failure = error;
    });
    worker.once("exit", code => {
      signal?.removeEventListener("abort", stop);
      if (failure || code !== 0 || !done)
        reject(failure ?? new Error("REPLICA_ACTIVATION_WORKER_CLOSED"));
      else resolve(result);
    });
  });
}
