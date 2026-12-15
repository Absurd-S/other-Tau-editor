import { app, shell, type WebContents } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import type { LibraryFileContext } from "@/commands/contracts/library-storage";
import { fileContextForEvent } from "./request";
import { containsPath } from "./files";
import { createHtmlPreview } from "./html-preview";
import {
  copyRoot,
  copyNameForOpen,
  createAttachmentCopy,
  htmlContentType,
} from "./attachment-copy";

async function attachment(sender: WebContents, filename: string, scope: LibraryFileContext) {
  const check = () => {
    if (sender.isDestroyed()) throw new Error("DATABASE_REPLACED");
    const current = fileContextForEvent({ sender });
    if (
      current.connectionId !== scope.connectionId ||
      current.databaseName !== scope.databaseName ||
      current.locationId !== scope.locationId
    )
      throw new Error("DATABASE_REPLACED");
    return current.directory;
  };
  const root = check();
  const relative = path.relative(root, filename).split(path.sep).join("/");
  if (
    !path.isAbsolute(filename) ||
    !/^(?:resources|remote-resources|vibe-learning|collaboration\/assets|whiteboard-documents\/assets|local-content\/assets)\//.test(
      relative
    ) ||
    relative.split("/").some(part => part.startsWith(".") || part.includes(":"))
  )
    throw new Error("RESOURCE_OUTSIDE_LIBRARY");
  const [base, actual] = await Promise.all([fs.realpath(root), fs.realpath(filename)]);
  if (
    !containsPath(base, actual) ||
    path.relative(path.resolve(base, relative), actual) ||
    !(await fs.stat(actual)).isFile()
  )
    throw new Error("RESOURCE_OUTSIDE_LIBRARY");
  check();
  return { actual, check };
}

export async function previewHtml(
  sender: WebContents,
  filename: string,
  scope: LibraryFileContext
) {
  const { actual, check } = await attachment(sender, filename, scope);
  const contentType = await htmlContentType(actual);
  check();
  return createHtmlPreview(sender, actual, check, contentType);
}

export async function openAttachmentCopy(
  sender: WebContents,
  filename: string,
  name: string,
  scope: LibraryFileContext
) {
  const { actual, check } = await attachment(sender, filename, scope);
  const safe = await copyNameForOpen(actual, name || path.basename(actual));
  if (!safe) return "unsupported" as const;
  const copy = await createAttachmentCopy(copyRoot(app.getPath("userData")), actual, safe, check);
  check();
  return (await shell.openPath(copy)) ? ("failed" as const) : { path: copy };
}
