import { HistoryBaselineRequired } from "@tau/collaboration";
import {
  calculateHistoryResourceCandidate,
  type HistoryResourceCandidate,
  type HistoryResourceCommit,
} from "./content-history-resources";

export type HistoryReplayReply =
  | { result: HistoryResourceCommit }
  | {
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
    else if (error instanceof Error && Reflect.get(error, "historyMismatch"))
      reply = { error: "HISTORY_IDENTITY_MISMATCH" };
    else if (
      error instanceof Error &&
      ("historyIndex" in error ||
        error instanceof SyntaxError ||
        error.message.startsWith("HISTORY_REPLAY_INVALID:"))
    )
      reply = { error: "HISTORY_REPLAY_INVALID" };
    else reply = { error: "HISTORY_WORKER_FAILED" };
  }
  self.postMessage(reply);
};
