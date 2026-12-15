import { beginReplicaPlanning } from "./planning-load";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type {
  CheckpointPartEncoder,
  EncodedCheckpointPart,
} from "@tau/database-replication/checkpoint-transfer";

// 多个资料库同时启用时，限制大分片和压缩缓冲区的并发占用。
let pending = Promise.resolve();

export const encodeDesktopCheckpointPart: CheckpointPartEncoder = (input, signal) => {
  const job = pending.then(() => {
    signal.throwIfAborted();
    return new Promise<EncodedCheckpointPart>((resolve, reject) => {
      const worker = new Worker(join(__dirname, "replica-checkpoint-worker.js"), {
        workerData: input,
      });
      worker.once("exit", beginReplicaPlanning());
      const cancel = () => void worker.terminate();
      signal.addEventListener("abort", cancel, { once: true });
      let result: EncodedCheckpointPart | undefined;
      let failure: Error | undefined;
      worker.once("message", (part: EncodedCheckpointPart) => {
        result = part;
      });
      worker.once("error", error => {
        failure = error;
      });
      worker.once("exit", code => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) reject(signal.reason);
        else if (failure || code !== 0 || !result)
          reject(failure ?? new Error("REPLICA_CHECKPOINT_WORKER_CLOSED"));
        else resolve(result);
      });
    });
  });
  pending = job.then(
    () => undefined,
    () => undefined
  );
  return job;
};
