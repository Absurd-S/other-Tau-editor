import type { LibraryFileScope } from "@/commands/contracts/library-storage";
import type { MainReplicaControlRequest } from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { BrowserWindow, type WebContents } from "electron";
import { guardActivationExit } from "../../windows/activation-exit";
import database from "../../modules/database";
import { fileContextForEvent, libraryNameForRequest } from "./request";

export function replicaControlForWindow(
  event: { sender: unknown; senderFrame?: unknown },
  scope: LibraryFileScope
) {
  const name = libraryNameForRequest(event);
  if (!scope || scope.databaseName !== name || !scope.connectionId)
    throw new Error("DATABASE_CONNECTION_CHANGED: 原资料库连接尚未就绪");
  const original = fileContextForEvent(event, scope);
  const sender = event.sender as WebContents;
  const window = BrowserWindow.fromWebContents(sender);
  const check = () => {
    if (
      !window ||
      window.isDestroyed() ||
      event.senderFrame !== sender.mainFrame ||
      libraryNameForRequest(event) !== name ||
      fileContextForEvent(event, scope).connectionId !== original.connectionId
    )
      throw new Error("DATABASE_REPLACED: 原资料库窗口已变化");
  };
  check();
  return {
    read: () => database.readReplicaControl(name, check),
    readSyncConfiguration: () => database.readReplicaSyncConfiguration(name, check),
    writeSyncConfiguration: (value: ReplicaSyncConfiguration) =>
      database.writeReplicaSyncConfiguration(name, value, check),
    syncNow: (approved?: readonly string[]) => database.syncReplicaNow(name, check, approved),
    diagnostics: () => database.readReplicaDiagnostics(name, check),
    set: async (request: MainReplicaControlRequest) => {
      if (!window || (!request?.exitToOverwrite && (!request?.activationId || !request.enabled)))
        return database.setReplicaControl(name, request, check);
      const release = guardActivationExit(window);
      const peers: BrowserWindow[] = [];
      try {
        for (const [id, library] of database.windowToDatabase) {
          if (id === window.id || library !== name) continue;
          const peer = BrowserWindow.fromId(id);
          if (peer?.isEnabled()) {
            peer.setEnabled(false);
            peers.push(peer);
          }
        }
        return await database.setReplicaControl(name, request, check);
      } finally {
        release();
        for (const peer of peers) if (!peer.isDestroyed()) peer.setEnabled(true);
      }
    },
  };
}
