import type Database from "better-sqlite3";
import { prepareNotebookImages } from "../content-runtime/notebook-images";
import { replicaFilePreparation } from "../content-runtime/file-source-input";
import { prepareReplicaBytes } from "../database-replication/resource-source";
import ResourceTable from "../tables/vibe-learning-resource";

export interface NotebookMarkdown {
  originalPath: string;
  markdownPath: string;
  fileSize: number;
  images?: string;
}

export async function prepareNotebookMarkdown(
  db: Database.Database,
  content: string,
  check: () => void,
  imageMap?: Record<string, string>
): Promise<NotebookMarkdown> {
  check();
  const fileSize = Buffer.byteLength(content);

  const reference = await prepareReplicaBytes(
    Buffer.from(content),
    replicaFilePreparation(db, check)
  );
  const images = await prepareNotebookImages(
    db,
    reference,
    content,
    check,
    new Set(Object.values(imageMap ?? {}))
  );
  return {
    originalPath: reference,
    markdownPath: reference,
    fileSize,
    images: JSON.stringify(images),
  };
}

export function saveNotebookMarkdown(
  db: Database.Database,
  file: NotebookMarkdown,
  projectId: number,
  name: string,
  url: string,
  updateId?: number
) {
  const { originalPath, fileSize } = file;
  const id =
    updateId ??
    ResourceTable.createResource(db, {
      projectId,
      name,
      originalPath,
      resourceType: "md",
      fileSize,
      sourceType: "remote",
      sourceMetaInfo: JSON.stringify({ url }),
    }).id;
  // 网页剪藏直接生成 Markdown，原件和阅读正文共用一份不可变资源。
  const saved = ResourceTable.updateResource(
    db,
    {
      id,
      name,
      originalPath,
      fileSize,
      markdownPath: null,
    },
    originalPath,
    file.images ?? null
  );
  if (!saved) throw new Error("Notebook 资料已删除，请刷新后重试");
  return id;
}
