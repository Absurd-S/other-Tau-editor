import { invoke } from "@tauri-apps/api/core";
import {
  scheduleCompaction,
  type CompactionResult,
} from "@tau/database-replication/compaction-scheduler";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";

export function mobileCompaction(
  scope: MobileCaptureScope,
  transport: ReplicaInvoke = invoke,
  available: () => boolean,
  error: (error: unknown) => void
) {
  const request = (idle: boolean, cancel = false) =>
    transport<CompactionResult>("replica_compact_batch", { payload: { scope, idle, cancel } });
  let cancelling: Promise<unknown> | undefined;
  const task = scheduleCompaction({
    available: () =>
      available() && typeof document !== "undefined" && document.visibilityState === "visible",
    quietSeconds: () => Infinity,
    batch: idle => request(idle),
    cancel: () => {
      cancelling ??= request(false, true)
        .catch(error)
        .finally(() => {
          cancelling = undefined;
        });
    },
    error,
  });
  const events = ["pointerdown", "keydown", "input", "scroll", "visibilitychange"];
  for (const name of events)
    globalThis.document?.addEventListener(name, task.interrupt, { passive: true, capture: true });
  return {
    interrupt: task.interrupt,
    async close() {
      for (const name of events)
        globalThis.document?.removeEventListener(name, task.interrupt, true);
      await task.close();
      await cancelling;
    },
  };
}
