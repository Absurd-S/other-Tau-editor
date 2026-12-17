import { prepareWhiteboardDocumentResource } from "@/commands/whiteboard-document";
import { uploadResourceWithMetadata } from "@/hooks/useUploadResource";
import type { WhiteboardDocumentClient } from "./client";

export async function uploadWhiteboardResource(
  client: Pick<WhiteboardDocumentClient, "leaseId" | "isDisposed" | "needsReopen" | "getSnapshot">,
  file: File,
  options: { preserveOriginal?: boolean; collaboration?: boolean; signal?: AbortSignal } = {}
) {
  const leaseId = client.leaseId;
  if (!leaseId) throw new Error("白板会话已关闭");
  const check = () => {
    options.signal?.throwIfAborted();
    const state = client.getSnapshot();
    if (
      client.leaseId !== leaseId ||
      client.isDisposed ||
      client.needsReopen ||
      state.frozen ||
      state.phase === "error"
    )
      throw new Error("白板资源当前不可写");
  };
  check();
  const { reference: saved, ...metadata } = await uploadResourceWithMetadata(
    file,
    options.signal,
    undefined,
    {
      compress: options.preserveOriginal ? false : undefined,
      collaboration: options.collaboration,
    }
  );
  check();
  const reference = await prepareWhiteboardDocumentResource(leaseId, saved, metadata);
  check();
  return reference;
}
