import * as Y from "yjs";
import { bytesToBase64, readDocumentIdentity, validateNodeDocument } from "@tau/collaboration";

/** 原生日志确认后才采用历史候选；失败保留原正文，丢确认可原包重试。 */
export async function commitLocalHistoryUpdate(
  doc: Y.Doc,
  update: Uint8Array,
  access: {
    check(): void;
    write(update: string, candidate: Y.Doc): Promise<unknown>;
    origin: unknown;
  }
) {
  access.check();
  const candidate = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(candidate, update);
    await validateNodeDocument(candidate, readDocumentIdentity(doc), doc, {
      allowLocalResources: true,
    });
    access.check();
    await access.write(bytesToBase64(update), candidate);
    access.check();
    Y.applyUpdate(doc, update, access.origin);
  } finally {
    candidate.destroy();
  }
}
