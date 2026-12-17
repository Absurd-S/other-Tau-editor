import { parentPort } from "node:worker_threads";
import * as Y from "yjs";
import {
  CollaborationError,
  ScopedContentConflictError,
  ScopedContentEditContext,
  readDocumentIdentity,
  validateAndEncodeNodeDocument,
} from "@tau/collaboration";
import {
  readEntityReferences,
  type CandidateResources,
} from "../modules/content-runtime/node-references";
import type { EditJob, EditReply } from "../modules/content-runtime/agent/edit-worker";

let cached: { state: Uint8Array; doc: Y.Doc; context: ScopedContentEditContext } | undefined;

async function prepare({ baseline, scope, undo }: EditJob): Promise<EditReply> {
  // 只有完整编码一致才能复用，状态向量不包含删除。
  if (!cached || Buffer.compare(cached.state, baseline) !== 0) {
    cached?.context.dispose();
    cached?.doc.destroy();
    cached = undefined;
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, baseline);
    cached = { state: baseline, doc, context: new ScopedContentEditContext() };
  }
  const { doc, context } = cached;
  const built = await context.prepare(doc, scope, { undo });
  let committed = false;
  try {
    const state = await validateAndEncodeNodeDocument(
      built.candidate,
      readDocumentIdentity(doc),
      doc,
      { allowLocalResources: true }
    );
    const resources: CandidateResources = { references: new Set() };
    const result = {
      state,
      update: built.update,
      acceptedUpdate: built.acceptedUpdate,
      inverse: built.inverse,
      references: readEntityReferences(built.candidate, resources),
      resources,
    };
    Y.applyUpdate(doc, built.update);
    cached.state = state;
    committed = true;
    return { result };
  } finally {
    built.release(committed);
  }
}

parentPort?.on("message", async (job: EditJob) => {
  let reply: EditReply;
  try {
    reply = await prepare(job);
  } catch (error) {
    cached?.context.dispose();
    cached?.doc.destroy();
    cached = undefined;
    reply =
      error instanceof ScopedContentConflictError
        ? { conflicts: error.conflicts }
        : error instanceof CollaborationError
          ? { error: error.message, code: error.code, status: error.statusCode }
          : { error: error instanceof Error ? error.message : "正文编辑校验失败" };
  }
  parentPort?.postMessage(reply);
});
