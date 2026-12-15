import { memorySample } from "../services/replica-memory";
import { MessageChannel, parentPort, workerData } from "node:worker_threads";
import {
  processSessionJob,
  type SessionRequests,
  type SessionJob,
} from "../modules/database-replication/session-job";

if (!parentPort) throw new Error("REPLICA_SESSION_WORKER_CLOSED");
const host = parentPort;

function request<K extends keyof SessionRequests>(kind: K, value: SessionRequests[K][0]) {
  return new Promise<SessionRequests[K][1]>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.once("message", reply => {
      port1.close();
      if ("error" in reply) reject(reply.error);
      else resolve(reply.value);
    });
    const transfers =
      value instanceof Uint8Array && value.buffer instanceof ArrayBuffer && !Buffer.isBuffer(value)
        ? [port2, value.buffer]
        : [port2];
    host.postMessage({ kind, value, port: port2 }, transfers);
  });
}

const job: SessionJob = workerData;
let measured = false;
void processSessionJob(
  job,
  {
    page: cursor => request("page", cursor),
    verify: refs => request("verify", refs),
    commit: rows => {
      if (!measured) host.postMessage({ memory: memorySample("session", "prepared") });
      measured = true;
      return request("commit", rows);
    },
    read: ref => request("read", ref),
    bytes: bytes => request("bytes", bytes),
    resource: ref => request("resource", ref),
    toolImage: ref => request("toolImage", ref),
  },
  phase => host.postMessage({ phase })
)
  .finally(() => host.postMessage({ memory: memorySample("session", job.kind) }))
  .then(result => {
    const replacement = result && "replacement" in result && result.replacement;
    const transfer: ArrayBuffer[] = [];
    if (replacement)
      for (const bytes of [replacement.before, replacement.after])
        if (bytes?.buffer instanceof ArrayBuffer && !Buffer.isBuffer(bytes))
          transfer.push(bytes.buffer);
    host.postMessage({ result }, transfer);
  });
