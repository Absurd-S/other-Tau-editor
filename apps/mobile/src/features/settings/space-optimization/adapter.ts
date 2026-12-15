import { Channel, invoke } from "@tauri-apps/api/core";
import {
  registerSpaceOptimizationAdapter,
  type SpaceOptimizationProgressEvent,
  type SpaceInspection,
  type SpaceOptimizationTerminalEvent,
} from "@tau/shared/space-optimization";
import {
  captureContentWriteContext,
  assertContentWriteContext,
} from "../../../services/content-write-context";
import { contentWritesSettled } from "../../../services/contentWriteCoordinator";
import {
  mobileReplicaBackgroundStatus,
  pauseForSpaceOptimization,
} from "../../../services/replica-background";

let retry: { id: string; resume: () => Promise<void> } | undefined;

registerSpaceOptimizationAdapter({
  async inspect(database, precheck) {
    const context = precheck ? await captureContentWriteContext(database) : undefined;
    const info = await invoke<SpaceInspection>("space_inspect", { database, precheck });
    if (context) {
      assertContentWriteContext(context);
      info.busy ||=
        !contentWritesSettled() ||
        context.generation !== info.token ||
        mobileReplicaBackgroundStatus(context).phase === "syncing";
    }
    return info;
  },
  async run(request, progress) {
    const context = await captureContentWriteContext(request.database);
    if (context.generation !== request.token || !contentWritesSettled()) throw Error("SPACE_BUSY");
    const resume = await pauseForSpaceOptimization(context);
    let result: SpaceOptimizationTerminalEvent | undefined;
    try {
      assertContentWriteContext(context);
      if (!contentWritesSettled()) throw Error("SPACE_BUSY");
      const onProgress = new Channel<SpaceOptimizationProgressEvent>();
      onProgress.onmessage = progress;
      result = await invoke<SpaceOptimizationTerminalEvent>("space_run", { request, onProgress });
      assertContentWriteContext(context);
    } finally {
      try {
        await resume();
        if (result) result.receipt.syncRecoveryConfirmed = true;
        retry = undefined;
      } catch {
        retry = { id: request.runId, resume };
      }
    }
    return result;
  },
  stop: request => invoke("space_stop", { request }),
  async retry(request) {
    if (retry?.id !== request.runId) return false;
    await retry.resume();
    retry = undefined;
    return true;
  },
});
