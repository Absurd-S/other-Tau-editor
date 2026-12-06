export interface LearningResourceSource {
  originalPath: string;
  sourceType?: string | null;
  sourceMetaInfo?: string | null;
  sourceContentId?: number | null;
  thumbnailResource?: string | null;
}

export async function prepareLearningResourceSource<T extends LearningResourceSource>(
  input: T,
  resource: (reference: string) => Promise<string>
) {
  const type = input.sourceType || "local";
  const meta: unknown = input.sourceMetaInfo ? JSON.parse(input.sourceMetaInfo) : null;
  if (meta !== null && (typeof meta !== "object" || Array.isArray(meta)))
    throw new Error("学习来源元数据无效，原行保留");
  const metadata = meta ? { ...(meta as Record<string, unknown>) } : null;
  let sourceContentId = input.sourceContentId ?? null;
  if (type === "note") {
    sourceContentId ??= metadata?.contentId as number;
    if (!Number.isSafeInteger(sourceContentId) || Number(sourceContentId) <= 0)
      throw new Error("学习笔记来源缺少原正文，原行保留");
    if (metadata) delete metadata.contentId;
  } else if (sourceContentId !== null) throw new Error("学习来源正文类型不一致");
  let thumbnailResource = input.thumbnailResource ?? null;
  if (metadata?.thumbnail !== undefined) {
    if (typeof metadata.thumbnail !== "string") throw new Error("学习来源缩略图无效");
    thumbnailResource ??= metadata.thumbnail || null;
    delete metadata.thumbnail;
  }
  if (thumbnailResource && !/^https?:\/\//i.test(thumbnailResource))
    thumbnailResource = await resource(thumbnailResource);
  const originalPath =
    type === "local" ||
    (input.originalPath !== "" &&
      !/^https?:\/\//i.test(input.originalPath) &&
      !["note", "material"].includes(type))
      ? await resource(input.originalPath)
      : input.originalPath;
  return {
    ...input,
    originalPath,
    sourceContentId,
    thumbnailResource,
    sourceMetaInfo: metadata ? JSON.stringify(metadata) : null,
  };
}
