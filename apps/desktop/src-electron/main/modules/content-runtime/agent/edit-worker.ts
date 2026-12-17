import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  CollaborationError,
  ScopedContentConflictError,
  ScopedUndoLimitError,
  type ScopedContentEdits,
} from "@tau/collaboration";
import type { CandidateResources } from "../node-references";
import type { ContentEntityReference } from "@tau/db-schema/content-identities";

export interface EditJob {
  baseline: Uint8Array;
  scope: ScopedContentEdits;
  undo?: boolean;
}
export interface CheckedEdit {
  state: Uint8Array;
  update: Uint8Array;
  acceptedUpdate?: Uint8Array;
  inverse?: ScopedContentEdits;
  references: ContentEntityReference[];
  resources: CandidateResources;
}
export type EditReply =
  | { result: CheckedEdit }
  | { conflicts: ScopedContentConflictError["conflicts"] }
  | { error: string; code?: string; status?: number };

// 各资料库串行借用一个短驻线程，避免同时展开多份大正文。
let worker: Worker | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let queue = Promise.resolve();

function stop() {
  const previous = worker;
  worker = undefined;
  void previous?.terminate();
}

async function run(job: EditJob, entry: string) {
  clearTimeout(idle);
  if (!worker) {
    const next = new Worker(entry);
    worker = next;
    next.on("error", () => {
      if (worker === next) stop();
    });
    next.once("exit", () => {
      if (worker === next) worker = undefined;
    });
  }
  const current = worker;
  current.ref();
  const reply = await new Promise<EditReply>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      current.off("message", message);
      current.off("exit", exit);
      current.off("error", failure);
    };
    const message = (value: EditReply) => {
      cleanup();
      resolve(value);
    };
    const failure = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const exit = () => failure(new Error("正文编辑线程已退出"));
    const timeout = setTimeout(() => {
      stop();
      failure(new Error("正文编辑校验超时"));
    }, 60000);
    current.once("message", message);
    current.once("error", failure);
    current.once("exit", exit);
    try {
      current.postMessage(job);
    } catch (error) {
      failure(error);
    }
  }).finally(() => {
    idle = setTimeout(stop, 5000);
    idle.unref();
    current.unref();
  });
  if ("conflicts" in reply) throw new ScopedContentConflictError(reply.conflicts);
  if ("error" in reply) {
    if (reply.code === ScopedUndoLimitError.code) throw new ScopedUndoLimitError();
    if (reply.code) throw new CollaborationError(reply.code, reply.error, reply.status);
    throw new Error(reply.error);
  }
  return reply.result;
}

export function prepareBackgroundEdit(
  job: EditJob,
  entry = join(__dirname, "content-edit-worker.js")
) {
  const task = queue.then(() => run(job, entry));
  queue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
