import * as Y from "yjs";
import {
  assertWhiteboardBudget,
  collectWhiteboardRelations,
  WhiteboardModel,
} from "@tau/collaboration";
import type { WhiteboardDocumentIdentity } from "@/types/whiteboard-document";
import { prepareProjection } from "./projection";

export interface AppendInput {
  identity: WhiteboardDocumentIdentity;
  revision: number;
  state: Uint8Array;
  update: Uint8Array;
}

export async function prepareAppend(input: AppendInput) {
  if (!(input.update instanceof Uint8Array)) throw new Error("白板增量必须是二进制");
  assertWhiteboardBudget({ documentBytes: input.update.byteLength });
  const previous = new WhiteboardModel(new Y.Doc({ gc: false }));
  const doc = new Y.Doc({ gc: false }),
    model = new WhiteboardModel(doc);
  try {
    // 复用本次确认的 V1 字节构造隔离候选，保留原模型用于逐项核对稳定身份。
    Y.applyUpdate(previous.doc, input.state);
    Y.applyUpdate(doc, input.state);
    Y.applyUpdate(doc, input.update);
    if (doc.store.pendingStructs || doc.store.pendingDs)
      throw new Error("MISSING_DEPENDENCIES: 请保留更新并补齐白板基线");
    await model.validate(previous);
    return {
      projection: prepareProjection(input.identity, model, input.revision),
      retained: collectWhiteboardRelations(model, true).map(ref => ref.target),
    };
  } finally {
    previous.dispose();
    previous.doc.destroy();
    model.dispose();
    doc.destroy();
  }
}
export type PreparedAppend = Awaited<ReturnType<typeof prepareAppend>>;
