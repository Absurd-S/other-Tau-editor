import { toolTextPage } from "@tau/ai/tool-output";
import type { ContentSnapshot } from "@/services/content-editing/types";
import { getArticleByContentId } from "@/commands/article";
import { getContentById } from "@/commands/content";
import { loadSnapshotForContent } from "@/services/content-editing/resolver";
import { getAnswerContentStatus, getAnswerPrimaryContentType } from "@/utils/answer-content";
import { getEditorText } from "@/utils/editor";
import type { CommandScope } from "@/services/command-context";

export type ContentRange = [number, number] | undefined;

type ReferencedContentBase = {
  contentId: number;
  contentType: string | null;
  title: string;
  markdown: string;
  hash: string;
  snapshotId: string;
  totalLength: number;
  updateTime: number | null;
};

function blocksInRange(snapshot: ContentSnapshot, start: number, end: number) {
  const blocks = [];
  for (let index = 0; index < snapshot.blockRanges.length; index++) {
    const range = snapshot.blockRanges[index];
    if (range.start >= end) break;
    if (range.end <= start) continue;
    const node = snapshot.content[index];
    if (node && "children" in node && "collabId" in node && typeof node.collabId === "string")
      blocks.push({ blockId: node.collabId, path: [index], type: node.type });
  }
  return blocks;
}

export const loadContentMarkdownPayload = async (
  contentId: number,
  range?: ContentRange,
  scope?: CommandScope,
  forEditing = false,
  captured?: ContentSnapshot
) => {
  const { snapshot, source } = captured
    ? { snapshot: captured, source: captured.source }
    : await loadSnapshotForContent(contentId, scope, forEditing);
  return toolTextPage(snapshot.markdown, range, (markdown, { start, end, ...page }) => ({
    success: true,
    contentId,
    markdown,
    ...(snapshot.format
      ? { format: snapshot.format, blocks: blocksInRange(snapshot, start, end) }
      : {}),
    hash: snapshot.hash,
    snapshotId: snapshot.id,
    source,
    ...page,
    range: { start, end },
  }));
};

export const loadReferencedContentBase = async (
  contentId: number
): Promise<ReferencedContentBase> => {
  const [{ snapshot }, content, status] = await Promise.all([
    loadSnapshotForContent(contentId),
    getContentById(contentId),
    getAnswerContentStatus(contentId),
  ]);
  const contentType = getAnswerPrimaryContentType(status);
  const article = contentType === "article" ? await getArticleByContentId(contentId) : null;
  const title =
    article?.title?.trim() ||
    getEditorText(content?.content || [], 20).trim() ||
    `内容 #${contentId}`;

  return {
    contentId,
    contentType,
    title,
    markdown: snapshot.markdown,
    hash: snapshot.hash,
    snapshotId: snapshot.id,
    totalLength: snapshot.markdown.length,
    updateTime: content?.updateTime ?? null,
  };
};

export const loadReferencedContentPayload = async (contentId: number, range?: ContentRange) => {
  const payload = await loadReferencedContentBase(contentId);
  return toolTextPage(payload.markdown, range, (markdown, { start, end, ...page }) => ({
    ...payload,
    markdown,
    ...page,
    range: { start, end },
  }));
};
