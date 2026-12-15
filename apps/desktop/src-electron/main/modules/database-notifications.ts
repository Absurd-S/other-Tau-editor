import { BrowserWindow } from "electron";
import log from "electron-log";

type BroadcastListener = (
  channel: string,
  databaseName: string,
  extra?: Readonly<Record<string, unknown>>,
  localBlobId?: string
) => void;
const broadcastListeners = new Set<BroadcastListener>();

/** 主进程内订阅库级变更，并透传源表范围与连接元数据。 */
export function onDatabaseChangeBroadcast(listener: BroadcastListener): () => void {
  broadcastListeners.add(listener);
  return () => broadcastListeners.delete(listener);
}

/** 通知失败不改变已经提交的写入结果，也不阻断其余窗口。 */
export function broadcastDatabaseChange(
  channel: string,
  databaseName: string,
  extra?: Record<string, unknown>,
  localBlobId?: string
) {
  for (const listener of broadcastListeners) {
    try {
      listener(channel, databaseName, extra, localBlobId);
    } catch (error) {
      log.warn(`[database] 变更通知监听失败：${channel}`, error);
    }
  }
  for (const window of BrowserWindow.getAllWindows()) {
    try {
      if (!window.isDestroyed()) window.webContents.send(channel, { ...extra, databaseName });
    } catch (error) {
      log.warn(`[database] 变更通知失败：${channel}`, error);
    }
  }
}
