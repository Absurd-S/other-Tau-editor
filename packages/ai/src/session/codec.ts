import {
  parseSessionFile as parseFile,
  SessionFileError,
  SESSION_FORMAT_VERSION,
} from "@tau/shared/session-file";
import { AiError } from "../contracts";
import type { SessionDocument } from "./types";

export function parseSessionFile(text: string): SessionDocument {
  try {
    return parseFile(text);
  } catch (error) {
    if (error instanceof SessionFileError)
      throw new AiError(error.code, error.message, false, error.details);
    throw error;
  }
}

export function serializeSessionFile(document: SessionDocument): string {
  if (document.diagnostics.length)
    throw new AiError(
      "AI_SESSION_INVALID",
      "会话末尾有未完成记录，必须先备份并显式恢复，不能静默丢弃"
    );
  const text =
    [document.header, ...document.entries].map(entry => JSON.stringify(entry)).join("\n") + "\n";
  parseSessionFile(text);
  return text;
}

export function createSessionFile(options: {
  id: string;
  cwd?: string;
  timestamp?: string;
}): SessionDocument {
  return parseSessionFile(
    JSON.stringify({
      type: "session",
      version: SESSION_FORMAT_VERSION,
      id: options.id,
      timestamp: options.timestamp ?? new Date().toISOString(),
      cwd: options.cwd ?? "",
    }) + "\n"
  );
}
