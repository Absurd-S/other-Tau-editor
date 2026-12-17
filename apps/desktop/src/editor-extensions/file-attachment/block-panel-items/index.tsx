import { Paperclip } from "lucide-react";
import type { IBlockPanelListItem } from "@tau/editor";
import { captureInsertionSubmission } from "@tau/editor/api";
import { IResourceService } from "@tau/shared/host-services";
import SelectFileModal from "../components/SelectFileModal";
import { insertFileAttachments } from "../utils.ts";
import { showMediaNode } from "@/editor-providers/mediaModalHost";

import { fileAttachmentTranslator } from "../i18n";

const items: IBlockPanelListItem[] = [
  {
    id: "host.file-attachment.insert",
    icon: Paperclip,
    get title() {
      return fileAttachmentTranslator.t("title");
    },
    keywords: ["文件", "附件", "file", "attachment"],
    get description() {
      return fileAttachmentTranslator.t("title");
    },
    onClick: async editor => {
      const submission = captureInsertionSubmission(editor);
      if (submission.check()) return;
      const close = showMediaNode(
        <SelectFileModal
          open
          signal={submission.signal}
          upload={editor.tryGetService(IResourceService)?.uploadAttachment}
          onOk={attachment => {
            submission.commit(({ range }) => {
              insertFileAttachments(editor, range, [attachment]);
            });
          }}
          onCancel={submission.dispose}
        />
      );
      submission.signal.addEventListener("abort", close, { once: true });
    },
  },
];

export default items;
