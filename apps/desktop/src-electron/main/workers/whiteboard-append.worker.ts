import { parentPort } from "node:worker_threads";
import { WhiteboardAppendCandidate } from "../modules/whiteboard-documents/append-candidate";
import type { AppendInput } from "../modules/whiteboard-documents/prepare-append";
import type { AppendWorkerResult } from "../modules/whiteboard-documents/append-worker";

const candidate = new WhiteboardAppendCandidate();
parentPort?.on("message", (input: AppendInput) => {
  void candidate.prepare(input).then(
    value => {
      // 直接移交 UTF-8，避免大段 JSON 在主进程中再次反序列化和转码。
      const { projection } = value;
      const buffers = [projection.state.buffer as ArrayBuffer];
      const encoder = new TextEncoder();
      const encode = (text: string | Uint8Array) => {
        const bytes = typeof text === "string" ? encoder.encode(text) : text;
        buffers.push(bytes.buffer as ArrayBuffer);
        return bytes;
      };
      const result = {
        ...value,
        projection: {
          ...projection,
          snapshot: encode(projection.snapshot),
          pages: projection.pages.map(page => ({ ...page, data: encode(page.data) })),
        },
      };
      parentPort?.postMessage({ ok: true, value: result } satisfies AppendWorkerResult, buffers);
    },
    error => {
      parentPort?.postMessage({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      } satisfies AppendWorkerResult);
    }
  );
});
