import { captureInsertionSubmission, notifierOf, type IngestContext } from "@tau/editor/api";
import type { FileAttachmentElement } from "./types";
import { fileAttachmentTranslator } from "./i18n";
import { insertFileAttachments, uploadFileAttachment } from "./utils";

/** 图片、音频和视频由媒体扩展优先处理，其余拖入和粘贴的文件保存为附件。 */
export const fileAttachmentIngestSpec = {
  files: {
    accept: "*",
    run: async (ctx: IngestContext) => {
      const batch = captureInsertionSubmission(ctx.editor);
      const attachments: FileAttachmentElement[] = [];
      try {
        for (const file of ctx.files ?? []) {
          if (batch.check()) return;
          try {
            attachments.push(await uploadFileAttachment(file, batch.signal));
          } catch {
            if (batch.check()) return;
            notifierOf(ctx.editor).error(
              fileAttachmentTranslator.t("upload.failed", { name: file.name })
            );
          }
        }
        batch.commit(({ range }) => {
          insertFileAttachments(ctx.editor, range, attachments);
        });
      } finally {
        batch.dispose();
      }
    },
  },
};
