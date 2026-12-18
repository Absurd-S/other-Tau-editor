import { HistoryBaselineRequired } from "@tau/collaboration";
import {
  calculateHistoryResourceCandidate,
  type HistoryResourceCandidate,
  type HistoryFailureDetail,
  type HistoryResourceCommit,
} from "./content-history-resources";

export type HistoryReplayReply =
  | { result: HistoryResourceCommit }
  | {
      detail?: HistoryFailureDetail;
      error:
        | "baseline"
        | "HISTORY_IDENTITY_MISMATCH"
        | "HISTORY_REPLAY_INVALID"
        | "HISTORY_WORKER_FAILED";
    };

self.onmessage = async ({ data }: MessageEvent<HistoryResourceCandidate>) => {
  let reply: HistoryReplayReply;
  try {
    reply = { result: await calculateHistoryResourceCandidate(data, () => undefined) };
  } catch (error) {
    // 只传失败类别，原始错误可能包含正文或本机路径。
    if (error instanceof HistoryBaselineRequired) reply = { error: "baseline" };
    else if (error instanceof Error && "historyIndex" in error) {
      const mismatch: unknown = Reflect.get(error, "historyMismatch");
      const key: unknown = Reflect.get(error, "historyKeyKind");
      const length: unknown = Reflect.get(error, "historyLength");
      reply = {
        error: mismatch ? "HISTORY_IDENTITY_MISMATCH" : "HISTORY_REPLAY_INVALID",
        detail: {
          mismatch:
            typeof mismatch === "string" &&
            /^(foreign-document|baseline-(kind|digest|format|source|metadata)|documentId|baselineId|epoch|version)$/.test(
              mismatch
            )
              ? mismatch
              : undefined,
          keyKind:
            typeof key === "string" &&
            /^(base|observed-base|observed-mobile-base|mobile-base|op|revision|other)$/.test(key)
              ? key
              : undefined,
          index: typeof error.historyIndex === "number" ? error.historyIndex : undefined,
          length: typeof length === "number" ? length : undefined,
          checkpoint: Reflect.get(error, "historyCheckpoint") === true,
        },
      };
    } else if (
      error instanceof Error &&
      (error instanceof SyntaxError || error.message.startsWith("HISTORY_REPLAY_INVALID:"))
    )
      reply = { error: "HISTORY_REPLAY_INVALID" };
    else reply = { error: "HISTORY_WORKER_FAILED" };
  }
  self.postMessage(reply);
};
