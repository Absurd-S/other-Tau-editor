import { randomUUID } from "node:crypto";
import path from "node:path";
import { BrowserWindow, dialog, type WebContents } from "electron";
import type { ModelStorageKind } from "@/commands/contracts/model-storage";
import { libraryRegistry } from "./library-storage/host";
import { modelStorage } from "./model-storage";
import { notifyModelDirectory } from "./model-storage-host";

const labels = {
  "zh-CN": ["公共模型将下载到 C 盘", "选择其他文件夹…", "继续使用 C 盘", "取消", "已取消下载"],
  "zh-TW": ["共用模型將下載到 C 槽", "選擇其他資料夾…", "繼續使用 C 槽", "取消", "已取消下載"],
  "en-US": [
    "Shared models will be stored on drive C",
    "Choose another folder…",
    "Use drive C",
    "Cancel",
    "Download cancelled",
  ],
};

let choosing: Promise<void> | undefined;

export async function confirmModelDownload(sender: WebContents, kind: ModelStorageKind) {
  if (process.platform !== "win32") return;
  while (choosing) await choosing;
  const paths = libraryRegistry.sharedModels();
  const directory = paths[kind];
  if (
    paths.systemDriveAccepted ||
    !/^c:/i.test(directory) ||
    directory !== path.join(paths.root, kind)
  )
    return;
  const window = BrowserWindow.fromWebContents(sender);
  if (!window) throw new Error("请在应用窗口中下载模型");
  choosing = (async () => {
    const { readTranscriptionLocale } = await import("./transcription-settings");
    const locale = await readTranscriptionLocale();
    const [message, choose, accept, cancel, cancelled] =
      labels[locale === "zh-TW" || locale === "en-US" ? locale : "zh-CN"];
    const { response } = await dialog.showMessageBox(window, {
      message,
      detail: directory,
      buttons: [choose, accept, cancel],
      cancelId: 2,
      defaultId: 0,
    });
    if (response === 1) return libraryRegistry.acceptModelSystemDrive();
    if (response !== 0) throw new Error(cancelled);
    const selected = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
    });
    const target = selected.filePaths[0];
    if (selected.canceled || !target) throw new Error(cancelled);
    await modelStorage.change({ kind, directory, target, mode: "move", id: randomUUID() });
    notifyModelDirectory(kind);
  })().finally(() => {
    choosing = undefined;
  });
  await choosing;
}
