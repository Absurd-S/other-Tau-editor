import type { ReplicaDiagnosticSummary } from "./diagnostics";
import type { ReplicationStatus } from "./transport";

// 优先保留错误码和队列状态，只追加能完整容纳的脱敏事件，给用户留出说明空间。
export function replicaFeedbackMessage(
  intro: string,
  summary: ReplicaDiagnosticSummary,
  limit: number,
  phase?: ReplicationStatus["phase"]
) {
  const { state, recent, suppressed } = summary;
  const events = [...recent].reverse();
  const latest = events.find(event => event.errorCode);
  const budget = Math.max(0, limit - 400);
  let message =
    intro +
    "\n" +
    JSON.stringify({
      phase,
      registered: state.registered,
      revision: state.revision,
      sampledAt: state.sampledAt,
      omitted: state.omitted,
      sequence: state.sequence,
      errorCode: latest?.errorCode,
      suppressed,
    });
  const recovery = events.filter(
    event => event.step === "schema-recovery" || event.reason === "history-proof"
  );
  for (const item of [
    state.queues,
    ...recovery,
    ...events.filter(event => event.step !== "schema-recovery" && event.reason !== "history-proof"),
  ]) {
    const line = JSON.stringify(item);
    if (message.length + line.length + 1 > budget)
      return message.slice(0, budget).replace(/[\uD800-\uDBFF]$/, "") + "\n…";
    message += "\n" + line;
  }
  return message;
}
