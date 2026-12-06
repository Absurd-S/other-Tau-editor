import { BrowserWindow, type WebContents } from "electron";
import type { MainReplicaControlRequest } from "@tau/database-replication/main/registration";
import type { LibraryFileScope } from "@/commands/contracts/library-storage";
import database from "../../modules/database";
import { libraryNameForRequest, fileContextForEvent } from "./request";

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
    diagnostics: () => database.readReplicaDiagnostics(name, check),
    set: (request: MainReplicaControlRequest) => database.setReplicaControl(name, request, check),
  };
}
