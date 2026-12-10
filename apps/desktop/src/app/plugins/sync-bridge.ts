import { on, off, isElectron } from "@/electron";
import type { SyncRendererMessage, SyncRendererReply } from "../../../shared/sync-renderer";
import { deliverPluginReply } from "./bridge-reply";
import { rendererSyncRegistry } from "./sync-registry";
import { withModule } from "@/commands/module-init";

export function markSyncRendererReady(workspace: string, current: () => boolean): Promise<void> {
  return withModule("plugin-local", async () => {
    if (current()) await window.electron.invoke("plugin-local:sync-ready", workspace);
  });
}

export function releaseSyncRenderer(): Promise<void> {
  return withModule("plugin-local", () =>
    window.electron.invoke("plugin-local:sync-release-window")
  );
}

export function connectSyncRenderer() {
  if (!isElectron) return () => undefined;
  const receive = async (_event: unknown, message: SyncRendererMessage) => {
    let reply: SyncRendererReply;
    try {
      reply = {
        requestId: message.requestId,
        result: await rendererSyncRegistry.execute(message),
      };
    } catch (error) {
      reply = {
        requestId: message.requestId,
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : "Error",
      };
    }
    // 回复不属于业务命令作用域，任务取消后仍须释放等待方。
    await deliverPluginReply("sync", message.requestId, reply);
  };
  on("plugin-sync:request", receive);
  const stopEvents = rendererSyncRegistry.onEvent(event => {
    void withModule("plugin-local", () =>
      window.electron.invoke("plugin-local:sync-event", event)
    ).catch(() => undefined);
  });
  return () => {
    stopEvents();
    off("plugin-sync:request", receive);
    void releaseSyncRenderer().catch(() => undefined);
  };
}
