import { BrowserWindow, shell, type WebContents } from "electron";
import fs from "node:fs/promises";
import { modelStorageCommands, type ModelStorageResult } from "@/commands/contracts/model-storage";
import { modelStorage } from "./model-storage";
import { LibraryStorageError } from "./library-storage/error";
import { ModelStorageError } from "./model-storage-error";
import type { ModelStorageKind } from "@/commands/contracts/model-storage";
import type { CommandEvent } from "@tau/rpc";

function broadcast(channel: string, data: unknown) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    try {
      window.webContents.send(channel, data);
    } catch (error) {
      console.warn("[ModelStorage] 目录状态广播失败", error);
    }
  }
}

async function result<T>(
  event: CommandEvent,
  operation: () => Promise<T>
): Promise<ModelStorageResult<T>> {
  try {
    const sender = event.sender as WebContents;
    if (!BrowserWindow.fromWebContents(sender) || event.senderFrame !== sender.mainFrame)
      throw new Error("请在应用窗口中管理模型");
    return { success: true, data: await operation() };
  } catch (error) {
    const fileCode = error instanceof Error && "code" in error ? String(error.code) : "";
    const code =
      error instanceof ModelStorageError
        ? error.code
        : error instanceof LibraryStorageError &&
            (fileCode === "invalid-path" ||
              fileCode === "conflict" ||
              fileCode === "source-changed")
          ? fileCode
          : fileCode === "ENOSPC"
            ? "no-space"
            : ["EACCES", "EPERM", "ENOENT", "ENOTDIR"].includes(fileCode)
              ? "unavailable"
              : ["EEXIST", "ENOTEMPTY"].includes(fileCode)
                ? "conflict"
                : ["EBUSY", "ETXTBSY"].includes(fileCode)
                  ? "busy"
                  : "io";
    console.warn("[ModelStorage] 目录操作未完成", error);
    return { success: false, code, error: error instanceof Error ? error.message : String(error) };
  }
}

export function notifyModelDirectory(kind: ModelStorageKind) {
  broadcast("model-storage:changed", { kind, directory: modelStorage.directory(kind) });
  if (kind === "embedding") {
    void import("../modules/embedding-index-orchestrator")
      .then(module => module.default.notifyEmbeddingProviderReady())
      .catch(error => console.warn("[ModelStorage] 恢复索引对账失败", error));
  }
}

export function registerModelStorageCommands() {
  modelStorage.setHooks({
    imported() {
      notifyModelDirectory("transcription");
      notifyModelDirectory("embedding");
    },
    progress: progress => broadcast("model-storage:progress", progress),
    async beforeChange(kind) {
      if (kind === "embedding") {
        const { default: inference } = await import("../modules/local-inference");
        await inference.unload();
      }
    },
  });
  modelStorageCommands.read.register((event, kind) =>
    result(event, () => modelStorage.snapshot(kind))
  );
  modelStorageCommands.inspect.register((event, kind, target) =>
    result(event, () => modelStorage.inspect(kind, target))
  );
  modelStorageCommands.open.register((event, kind) =>
    result(event, async () => {
      await modelStorage.use(kind, async directory => {
        await fs.mkdir(directory, { recursive: true });
        const error = await shell.openPath(directory);
        if (error) throw new Error(error);
      });
      return null;
    })
  );
  modelStorageCommands.openRetained.register((event, kind) =>
    result(event, async () => {
      const error = await shell.openPath(modelStorage.retainedRoot(kind));
      if (error) throw new Error(error);
      return null;
    })
  );
  modelStorageCommands.dismissRetained.register((event, kind) =>
    result(event, async () => {
      await modelStorage.dismissRetained(kind);
      return null;
    })
  );
  modelStorageCommands.importPending.register((event, keep) =>
    result(event, async () => {
      await modelStorage.importPending(keep);
      return null;
    })
  );
  modelStorageCommands.change.register(async (event, input) => {
    const response = await result(event, () => modelStorage.change(input));
    if (
      input &&
      (response.success || response.code !== "busy") &&
      ["embedding", "transcription"].includes(input.kind) &&
      !modelStorage.isChanging(input.kind)
    )
      notifyModelDirectory(input.kind);
    return response;
  });
}
