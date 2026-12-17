import { Editor, Path, Transforms, type BaseRange } from "slate";
import { setOrInsertNode } from "@tau/editor/api";
import { v4 as getId } from "uuid";
import { uploadResource } from "@/hooks/useUploadResource";
import type { ResourceService } from "@tau/shared/host-services";
import type { FileAttachmentElement } from "./types";

export async function uploadFileAttachment(
  file: File,
  signal: AbortSignal,
  upload?: ResourceService["uploadAttachment"]
): Promise<FileAttachmentElement> {
  // 即使选择的是图片，文件附件也要保留原始字节和文件名。
  const reference = upload
    ? await upload(file, signal)
    : await uploadResource(file, signal, undefined, { compress: false });
  if (!reference) throw new Error("附件保存失败");
  return {
    type: "file-attachment",
    uuid: getId(),
    filePath: reference,
    fileName: file.name,
    fileSize: file.size,
    isLocal: false,
    children: [{ type: "formatted", text: "" }],
  };
}

export function insertFileAttachments(
  editor: Editor,
  range: BaseRange,
  attachments: FileAttachmentElement[]
) {
  const [first, ...rest] = attachments;
  if (!first) return;
  Editor.withoutNormalizing(editor, () => {
    Transforms.select(editor, range);
    const path = setOrInsertNode(editor, first);
    if (path && rest.length) Transforms.insertNodes(editor, rest, { at: Path.next(path) });
  });
}
