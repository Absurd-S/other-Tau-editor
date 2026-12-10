import type { LibraryStorageErrorCode } from "@/commands/contracts/library-storage";

export class LibraryStorageError extends Error {
  constructor(
    readonly code: LibraryStorageErrorCode,
    message: string
  ) {
    super(message);
    this.name = "LibraryStorageError";
  }
}

const fileErrorCodes = new Set([
  "EACCES",
  "EBUSY",
  "EEXIST",
  "EIO",
  "ENOENT",
  "ENOSPC",
  "EPERM",
  "EROFS",
  "EXDEV",
]);

export function libraryFileDiagnosticCode(error: unknown): string {
  if (error instanceof LibraryStorageError) return error.code;
  const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" && fileErrorCodes.has(code) ? code : "io";
}

export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
