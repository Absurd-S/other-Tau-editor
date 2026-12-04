import type Database from "better-sqlite3";
import { basename, dirname, resolve, join } from "node:path";
import { AgentProtocolError } from "@tau/plugins/agent-protocol";
import type { PiSessionView } from "./pi-session-port";
import ChatSessionTable from "./tables/chat-session";
import { chatSessionOwnerTables } from "@tau/db-schema/schema/main/20_content.replication";

const appScopes = ["main-chat", ...Object.keys(chatSessionOwnerTables)];
import { canonicalSessionPath } from "./pi-session-access";
import { piEntriesToDesktopMessages } from "./pi-session-transcript";
import { transcriptOf } from "./pi-session-host-core";
import { piConversationKey } from "../../../shared/pi-session-context";
import { isSessionProjectionCursor } from "@tau/database-replication/main/session-log";
import { existsSync } from "node:fs";
import { sessionHeaderId } from "./pi-session-paths";

export function describePiSessionCatalog(
  database: Database.Database,
  sessionId: string,
  file: string,
  parentSession?: string
) {
  const catalog = ChatSessionTable.getById(database, sessionId);
  const removed = (id: string) =>
    database.prepare("SELECT 1 FROM chat_session_records WHERE session_id=? LIMIT 1").get(id);
  if (!catalog && removed(sessionId))
    throw new AgentProtocolError("SESSION_CATALOG_DELETED", "会话目录已删除，原文件和输入保留");
  if (
    catalog &&
    canonicalSessionPath(join(dirname(file), catalog.sessionFile)) !== canonicalSessionPath(file)
  )
    throw new AgentProtocolError(
      "SESSION_ID_CONFLICT",
      "不同会话文件不能共用同一目录身份",
      "unknown"
    );
  const parentFile = parentSession
    ? canonicalSessionPath(resolve(dirname(file), parentSession))
    : undefined;
  const parent =
    !catalog && parentFile && dirname(parentFile) === dirname(canonicalSessionPath(file))
      ? ChatSessionTable.getByFile(database, basename(parentFile))
      : null;
  if (
    !catalog &&
    !parent &&
    parentFile &&
    dirname(parentFile) === dirname(canonicalSessionPath(file)) &&
    existsSync(parentFile)
  ) {
    const id = sessionHeaderId(parentFile);
    if (id && removed(id))
      throw new AgentProtocolError("SESSION_CATALOG_DELETED", "父会话目录已删除，原文件和输入保留");
  }
  const scope = catalog?.scope ?? parent?.scope ?? "main-chat";
  const domainRef = catalog?.domainRef ?? parent?.domainRef ?? null;
  return {
    catalog,
    parent,
    scope,
    domainRef,
    chatScope: domainRef === null ? scope : `${scope}:${domainRef}`,
  };
}

function requireCatalog(row: ReturnType<typeof ChatSessionTable.getById>, expectedScope?: string) {
  if (
    !row ||
    !appScopes.includes(row.scope) ||
    (expectedScope &&
      expectedScope !== (row.domainRef === null ? row.scope : `${row.scope}:${row.domainRef}`))
  )
    throw new AgentProtocolError("SESSION_CATALOG_CHANGED", "对话目录已删除或改绑，原输入保留");
  return row;
}

export function assertPiSessionCatalogWritable(
  database: Database.Database,
  session: Pick<PiSessionView, "sessionId" | "sessionFile">,
  expectedScope?: string
): void {
  const row = session.sessionFile
    ? describePiSessionCatalog(database, session.sessionId, session.sessionFile).catalog
    : ChatSessionTable.getById(database, session.sessionId);
  if (!appScopes.includes(row?.scope ?? expectedScope?.split(":")[0] ?? "")) return;
  const current = requireCatalog(row, expectedScope);
  ChatSessionTable.assertMediaOwner(database, current.scope, current.domainRef);
}

/** Adopt a native file into its owning library without changing any other conversation. */
export function adoptPiSessionCatalog(
  database: Database.Database,
  library: string,
  session: Pick<PiSessionView, "sessionId" | "sessionFile" | "sessionManager">,
  expectedScope?: string
) {
  const file = session.sessionFile;
  const header = session.sessionManager.getHeader();
  if (!file || !header || header.id !== session.sessionId)
    throw new AgentProtocolError("INVALID_SESSION_METADATA", "原生会话文件与身份不一致", "unknown");
  const name = basename(file);
  const cwd = session.sessionManager.getCwd();
  const messages = piEntriesToDesktopMessages(transcriptOf(session.sessionManager));
  const messageCount = messages.filter(message => message.role === "user").length;
  const received = isSessionProjectionCursor(session.sessionManager.getEntries().at(-1));
  let changed = false;
  const row = database.transaction(() => {
    const descriptor = describePiSessionCatalog(
      database,
      session.sessionId,
      file,
      header.parentSession
    );
    if (Object.keys(chatSessionOwnerTables).includes(expectedScope?.split(":")[0] ?? ""))
      requireCatalog(descriptor.catalog, expectedScope);
    const existing = descriptor.catalog;
    if (existing) {
      if (existing.cwd === cwd && existing.messageCount === messageCount) return existing;
      const updated = ChatSessionTable.update(database, existing.id, {
        cwd,
        messageCount,
        ...(received ? { updateTime: existing.updateTime } : {}),
      });
      if (!updated)
        throw new AgentProtocolError("SESSION_CATALOG_CHANGED", "会话目录已变化", "unknown");
      changed = true;
      return updated;
    }
    const created = Date.parse(header.timestamp);
    if (!Number.isFinite(created))
      throw new AgentProtocolError("INVALID_SESSION_METADATA", "原生会话时间无效", "unknown");
    const info = session.sessionManager
      .getEntries()
      .findLast(entry => entry.type === "session_info");
    const title = info?.type === "session_info" ? (info.name ?? "") : "";
    changed = true;
    return ChatSessionTable.create(database, {
      id: session.sessionId,
      sessionFile: name,
      cwd,
      scope: descriptor.scope,
      domainRef: descriptor.domainRef,
      title,
      titleDirty: Boolean(title),
      messageCount,
      createTime: created,
    });
  })();
  const chatScope = row.domainRef === null ? row.scope : `${row.scope}:${row.domainRef}`;
  return {
    row,
    cwd,
    chatScope,
    changed,
    conversationKey: piConversationKey(library, row.scope, row.id),
  };
}
