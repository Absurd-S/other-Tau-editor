// 外部分享内容到 Tau 领域模型（Slate 文档、待办标题/备注、文章标题、AI 提示词）的纯函数转换层。

import type { Descendant } from "slate";
import type { CommittedShareAttachment, IncomingShareBatch } from "../../types";

export type ShareDestination = "card" | "diary" | "todo" | "article";
export type ShareTodoDueChoice = "none" | "today" | "tomorrow";
export type ShareContentKind = "text" | "url" | "images" | "files";

export interface CommittedShareBlock {
  kind: "image" | "file";
  attachment: CommittedShareAttachment;
}

export function classifyShareBatch(batch: IncomingShareBatch): ShareContentKind {
  if (batch.attachments.length > 0) {
    return batch.attachments.every(item => item.kind === "image") ? "images" : "files";
  }
  if (batch.url && batch.url.trim().length > 0) {
    return "url";
  }
  return "text";
}

export function initialShareNote(batch: IncomingShareBatch): string {
  const text = batch.text?.trim() ?? "";
  const subject = batch.subject?.trim() ?? "";
  if (batch.url) return text === subject || text === batch.url.trim() ? "" : text;
  return [...new Set([subject, text].filter(Boolean))].join("\n");
}

export function availableDestinationsFor(kind: ShareContentKind): readonly ShareDestination[] {
  switch (kind) {
    case "text":
      return ["card", "diary", "todo", "article"];
    case "url":
      return ["card", "diary", "todo"];
    case "images":
    case "files":
      return ["card", "diary"];
  }
}

export function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function clampSingleLine(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function firstNonEmptyLine(raw: string | null | undefined): string {
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function textToParagraphs(raw: string | null | undefined): Record<string, unknown>[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(line => line.trim().length > 0)
    .map(line => ({
      type: "paragraph",
      children: [{ type: "formatted", text: line }],
    }));
}

function createBlockUuid(idFactory?: () => string): string {
  if (idFactory) return idFactory();
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `share-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 将外部分享的文字、链接、已落库附件与用户批注组装为与移动端/桌面端编辑器兼容的 Slate 节点数组。
 */
export function buildShareSlateContent(input: {
  url?: string | null;
  urlTitle?: string | null;
  text?: string | null;
  note?: string | null;
  committedBlocks?: readonly CommittedShareBlock[];
  idFactory?: () => string;
}): Descendant[] {
  const nodes: Record<string, unknown>[] = [];
  const url = input.url?.trim() ?? "";
  const urlTitle = input.urlTitle?.trim() ?? "";
  const text = input.text?.trim() ?? "";
  const note = input.note?.trim() ?? "";

  if (url) {
    nodes.push({
      type: "paragraph",
      children: [
        {
          type: "link",
          url,
          children: [{ type: "formatted", text: urlTitle || url }],
        },
      ],
    });
    if (text && text !== urlTitle && text !== url) {
      nodes.push(...textToParagraphs(text));
    }
  } else if (text) {
    nodes.push(...textToParagraphs(text));
  }

  for (const block of input.committedBlocks ?? []) {
    if (block.kind === "image") {
      nodes.push({
        type: "image",
        uuid: createBlockUuid(input.idFactory),
        url: block.attachment.url,
        alt: block.attachment.fileName,
        children: [{ type: "formatted", text: "" }],
      });
    } else {
      nodes.push({
        type: "file-attachment",
        uuid: createBlockUuid(input.idFactory),
        filePath: block.attachment.url,
        fileName: block.attachment.fileName,
        isLocal: block.attachment.isLocal,
        ...(block.attachment.fileSize > 0 ? { fileSize: block.attachment.fileSize } : {}),
        ...(block.attachment.mimeType ? { fileType: block.attachment.mimeType } : {}),
        children: [{ type: "formatted", text: "" }],
      });
    }
  }

  if (note) {
    nodes.push(...textToParagraphs(note));
  }

  if (nodes.length === 0) {
    nodes.push({
      type: "paragraph",
      children: [{ type: "formatted", text: "" }],
    });
  }

  return nodes as unknown as Descendant[];
}

export function buildDefaultTodoTitle(
  batch: IncomingShareBatch,
  formatReadLater: (title: string) => string,
  fallback: string
): string {
  const url = batch.url?.trim();
  if (url) {
    const label = batch.subject?.trim() || firstNonEmptyLine(batch.text) || extractUrlHost(url);
    return clampSingleLine(formatReadLater(clampSingleLine(label, 48)), 72);
  }
  const subject = batch.subject?.trim();
  if (subject) return clampSingleLine(subject, 60);
  const firstLine = firstNonEmptyLine(batch.text);
  if (firstLine) return clampSingleLine(firstLine, 60);
  return fallback;
}

export function buildDefaultArticleTitle(batch: IncomingShareBatch, untitled: string): string {
  const subject = batch.subject?.trim();
  if (subject) return clampSingleLine(subject, 48);
  const firstLine = firstNonEmptyLine(batch.text);
  if (firstLine) return clampSingleLine(firstLine, 48);
  return untitled;
}

export function buildTodoDescription(input: {
  url?: string | null;
  urlTitle?: string | null;
  text?: string | null;
  note?: string | null;
  todoTitle: string;
}): string | undefined {
  const parts: string[] = [];
  const url = input.url?.trim() ?? "";
  const urlTitle = input.urlTitle?.trim() ?? "";
  const text = input.text?.trim() ?? "";
  const note = input.note?.trim() ?? "";
  const normalizedTitle = input.todoTitle.trim();

  if (url) {
    parts.push(url);
    if (text && text !== urlTitle && text !== url) {
      parts.push(text);
    }
  } else if (text && text !== normalizedTitle) {
    parts.push(text);
  }

  if (note) {
    parts.push(note);
  }

  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** 与 @tau/shared/reminders 的 isDateOnlyTimestamp 约定对齐：日期型截止取当地零点。 */
export function buildTodoDueTimestamp(
  choice: ShareTodoDueChoice,
  now: Date = new Date()
): number | null {
  if (choice === "none") return null;
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (choice === "tomorrow") {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

export function formatLocalIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function buildShareAiPrompt(
  input: {
    kind: ShareContentKind;
    url?: string | null;
    urlTitle?: string | null;
    text?: string | null;
    note?: string | null;
  },
  templates: {
    text: (content: string) => string;
    url: (url: string, extra: string) => string;
    images: (extra: string) => string;
  }
): string {
  const note = input.note?.trim() ?? "";
  const text = input.text?.trim() ?? "";

  if (input.kind === "url" && input.url?.trim()) {
    const extraLines: string[] = [];
    if (input.urlTitle?.trim()) extraLines.push(`标题：${input.urlTitle.trim()}`);
    if (text && text !== input.urlTitle?.trim() && text !== input.url.trim()) {
      extraLines.push(`正文摘录：${text}`);
    }
    if (note) extraLines.push(`我的批注：${note}`);
    const extra = extraLines.length > 0 ? `\n${extraLines.join("\n")}` : "";
    return templates.url(input.url.trim(), extra);
  }

  if (input.kind === "images") {
    const extra = note ? `\n补充说明：${note}` : "";
    return templates.images(extra);
  }

  const content = [text, note].filter(Boolean).join("\n\n");
  return templates.text(content);
}
