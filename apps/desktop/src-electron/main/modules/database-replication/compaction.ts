import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { powerMonitor } from "electron";
import {
  scheduleCompaction,
  type CompactionResult,
} from "@tau/database-replication/compaction-scheduler";
import type { ReplicaStore } from "@tau/database-replication/store";

export function backgroundCompaction(store: ReplicaStore, available: () => boolean) {
  const cancel = new Int32Array(new SharedArrayBuffer(4));
  let worker: Worker | undefined;
  const task = scheduleCompaction({
    available,
    quietSeconds: () => powerMonitor.getSystemIdleTime(),
    cancel: () => {
      Atomics.add(cancel, 0, 1);
    },
    error: error => store.diagnostics.changed("plan", "stale", { step: "local-compaction" }, error),
    batch: idle =>
      new Promise<CompactionResult>((resolve, reject) => {
        const thread = (worker ??= new Worker(join(__dirname, "replica-compaction-worker.js"), {
          workerData: { file: store.driver.db.name, configuration: store.configuration, cancel },
        }));
        const clear = () => {
          thread.off("error", failed);
          thread.off("exit", exited);
          thread.off("message", done);
        };
        function failed(error: Error) {
          clear();
          worker = undefined;
          reject(error);
        }
        function exited() {
          failed(new Error("REPLICA_COMPACTION_INTERRUPTED"));
        }
        function done(result: CompactionResult) {
          clear();
          if (result !== "more" && result !== "reclaim") {
            worker = undefined;
            void thread.terminate().then(() => resolve(result), reject);
            return;
          }
          resolve(result);
        }
        thread.once("message", done);
        thread.once("exit", exited);
        thread.once("error", failed);
        thread.postMessage({
          idle,
          allowRebuild: idle && powerMonitor.getSystemIdleTime() >= 120,
          epoch: Atomics.load(cancel, 0),
        });
      }),
  });
  return {
    interrupt: task.interrupt,
    async close() {
      await task.close();
      await worker?.terminate();
    },
  };
}
