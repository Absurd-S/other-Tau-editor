import { AiError } from "@tau/ai/contracts";
import { workspaceT } from "./workspace.binding";
export class WorkspaceError extends Error {
  constructor(
    public readonly code: "error.load" | "error.create",
    message: string
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}
export function workspaceErrorText(error: Error | null) {
  if (error instanceof AiError && error.code === "AI_SESSION_FILE_MISSING")
    return workspaceT("error.missingHistory");
  return error instanceof WorkspaceError ? workspaceT(error.code) : (error?.message ?? "");
}
