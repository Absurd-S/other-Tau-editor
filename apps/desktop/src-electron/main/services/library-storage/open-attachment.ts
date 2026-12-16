import { app, shell, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AttachmentCopyAction,
  AttachmentCopyResult,
  LibraryFileContext,
} from "@/commands/contracts/library-storage";
import { fileContextForEvent } from "./request";
import { containsPath } from "./files";
import { createHtmlPreview } from "./html-preview";
import { copyRoot, createAttachmentCopy, htmlContentType } from "./attachment-copy";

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

type Copy = NonNullable<Awaited<ReturnType<typeof createAttachmentCopy>>>;

interface PendingCopy {
  owner: WebContents;
  filename: string;
  name: string;
  scope: LibraryFileContext;
  copy: Copy;
  check: () => void;
  release: () => void;
}

const pending = new Map<string, PendingCopy>();

function requestConfirmation(input: Omit<PendingCopy, "release">) {
  const requestId = randomUUID();
  const { owner, copy } = input;
  const release = () => {
    pending.delete(requestId);
    clearTimeout(timer);
    owner.off("did-navigate", expire);
    owner.off("destroyed", expire);
    owner.off("render-process-gone", expire);
  };
  const expire = () => {
    release();
    void copy.discard().catch(error => console.warn("[attachments] 无法清理待确认副本", error));
  };
  const timer = setTimeout(expire, 5 * 60 * 1000);
  timer.unref();
  owner.once("did-navigate", expire);
  owner.once("destroyed", expire);
  owner.once("render-process-gone", expire);
  pending.set(requestId, { ...input, release });
  return requestId;
}

async function publishCopy(
  copy: Copy,
  check: () => void,
  reveal: boolean
): Promise<AttachmentCopyResult> {
  let filename: string | null = null;
  try {
    filename = await copy.publish();
    if (!filename) return "expired";
    check();
    if (reveal) return { path: filename };
    return (await shell.openPath(filename)) ? "failed" : { path: filename };
  } finally {
    if (!filename) await copy.discard();
  }
}

export async function openAttachmentCopy(
  sender: WebContents,
  filename: string,
  name: string,
  scope: LibraryFileContext,
  action: AttachmentCopyAction
): Promise<AttachmentCopyResult> {
  if (action !== "open" && action !== "reveal") {
    if (!action || typeof action !== "object") return "unsupported";
    const request = pending.get(action.requestId);
    if (
      !request ||
      request.owner !== sender ||
      request.filename !== filename ||
      request.name !== name ||
      request.scope.connectionId !== scope.connectionId ||
      request.scope.databaseName !== scope.databaseName ||
      request.scope.locationId !== scope.locationId
    )
      return "expired";
    // 在第一次 await 前消费确认，防止双击和迟到回调重复打开。
    request.release();
    if (action.accept !== true) {
      await request.copy.discard();
      return "cancelled";
    }
    try {
      return await publishCopy(request.copy, request.check, false);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        (error instanceof Error && error.message === "DATABASE_REPLACED")
      )
        return "expired";
      throw error;
    }
  }
  const { actual, check } = await attachment(sender, filename, scope);
  const copy = await createAttachmentCopy(
    copyRoot(app.getPath("userData")),
    actual,
    name || path.basename(actual),
    check
  );
  if (!copy) return "unsupported";
  if (action === "open" && copy.plan.warning) {
    const requestId = requestConfirmation({ owner: sender, filename, name, scope, copy, check });
    return { warning: copy.plan.warning, name: copy.plan.name, requestId };
  }
  return publishCopy(copy, check, action === "reveal");
}
