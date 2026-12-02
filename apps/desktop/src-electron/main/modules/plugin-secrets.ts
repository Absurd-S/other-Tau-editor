import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import { localSecrets } from "../services/local-secrets";
import { isMainWindow } from "../windows/main-window";

function checkSender(event: IpcMainInvokeEvent) {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !isMainWindow(window) || event.senderFrame !== event.sender.mainFrame)
    throw new Error("凭据只能由主窗口的插件宿主访问");
}

export async function registerPluginSecrets() {
  ipcMain.handle("plugin-secrets:get", (event, workspace: string, plugin: string, key: string) => {
    checkSender(event);
    return localSecrets.get(workspace, plugin, key);
  });
  ipcMain.handle(
    "plugin-secrets:set",
    (event, workspace: string, plugin: string, key: string, value: string) => {
      checkSender(event);
      localSecrets.set(workspace, plugin, key, value);
    }
  );
  ipcMain.handle(
    "plugin-secrets:delete",
    (event, workspace: string, plugin: string, key: string) => {
      checkSender(event);
      localSecrets.delete(workspace, plugin, key);
    }
  );
  ipcMain.handle("plugin-secrets:clear", (event, workspace: string, plugin: string) => {
    checkSender(event);
    localSecrets.clear(workspace, plugin);
  });
  ipcMain.handle("plugin-secrets:summary", (event, workspace: string) => {
    checkSender(event);
    return localSecrets.summary(workspace);
  });
  app.once("will-quit", () => localSecrets.close());
}
