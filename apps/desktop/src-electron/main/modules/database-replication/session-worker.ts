import { beginReplicaPlanning } from "./planning-load";
import { observeResourceWork, type ResourceWork } from "./resource-diagnostics";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import { recordMemory, type ReplicaMemoryMessage } from "../../services/replica-memory";
import { join } from "node:path";
import { Worker, type MessagePort } from "node:worker_threads";
import {
  processSessionJob,
  type SessionJob,
  type SessionAccess,
  type SessionRequests,
  type SessionPhase,
} from "./session-job";

type Result = Awaited<ReturnType<typeof processSessionJob>>;
type Request<K extends keyof SessionRequests> = {
  kind: K;
  value: SessionRequests[K][0];
  port: MessagePort;
};

export async function runSessionJob(job: SessionJob, access: SessionAccess) {
  const work: ResourceWork = {
    scopeHash: replicaDiagnosticId(job.id),
    fileBytes: job.witness === "missing" ? 0 : Number(job.witness.split(":")[2]),
    step: "page",
    existing: 0,
    added: 0,
    batches: 0,
  };
  const tracked: SessionAccess = {
    ...access,
    page: async cursor => {
      work.step = "page";
      const rows = await access.page(cursor);
      work.existing = (work.existing ?? 0) + rows.length;
      return rows;
    },
    commit: async rows => {
      work.step = "commit";
      const count = await access.commit(rows);
      work.batches = (work.batches ?? 0) + 1;
      work.added = (work.added ?? 0) + count;
      return count;
    },
  };
  return observeResourceWork(
    job.kind === "capture" ? "session-capture" : "session-receive",
    work,
    () => execute(job, tracked, work)
  );
}
async function execute(job: SessionJob, access: SessionAccess, work: ResourceWork) {
  if (process.type !== "browser")
    return processSessionJob(job, access, phase => {
      work.step = phase;
    });
  const worker = new Worker(join(__dirname, "replica-session-worker.js"), { workerData: job });
  worker.once("exit", beginReplicaPlanning());
  try {
    return await new Promise<Result>((resolve, reject) => {
      const serve = async <K extends keyof SessionRequests>({ kind, value, port }: Request<K>) => {
        try {
          work.step = kind;
          const result = await access[kind](value);
          port.postMessage({ value: result });
        } catch (error) {
          port.postMessage({ error: error instanceof Error ? error : new Error(String(error)) });
        } finally {
          port.close();
        }
      };
      worker.on(
        "message",
        (
          message:
            | Request<keyof SessionRequests>
            | { phase: SessionPhase }
            | ReplicaMemoryMessage
            | { result: Result }
        ) => {
          if ("phase" in message) {
            work.step = message.phase;
            return;
          }
          if ("memory" in message) return recordMemory(message.memory);
          if ("result" in message) resolve(message.result);
          else void serve(message).catch(reject);
        }
      );
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("REPLICA_SESSION_WORKER_CLOSED")));
    });
  } finally {
    await worker.terminate();
  }
}
