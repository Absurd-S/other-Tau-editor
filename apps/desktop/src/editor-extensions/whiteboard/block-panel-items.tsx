import { QueryClientProvider } from "@tanstack/react-query";
import type { IBlockPanelListItem } from "@tau/editor";
import { I18nRuntimeProvider } from "@tau/i18n/react";
import { Presentation } from "lucide-react";
import { createRoot } from "react-dom/client";
import type { Editor } from "slate";
import { desktopI18n } from "@/app/i18n/runtime";
import { queryClient } from "@/queryClient";
import type { WhiteboardContent } from "@/types";
import { reactRootErrorHandlers } from "@/utils/console-logger";
import SelectWhiteboardContentModal from "./components/SelectWhiteboardContentModal";
import { whiteboardEmbedTranslator } from "./i18n";
import { insertWhiteboard, insertExistingWhiteboard } from "./utils";

const showSelectWhiteboardModal = (editor: Editor) => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container, reactRootErrorHandlers);

  const handleOk = async (whiteboardContent: WhiteboardContent) => {
    await insertExistingWhiteboard(editor, whiteboardContent);
    root.unmount();
    container.remove();
  };

  const handleCancel = () => {
    root.unmount();
    container.remove();
  };

  root.render(
    <I18nRuntimeProvider runtime={desktopI18n}>
      <QueryClientProvider client={queryClient}>
        <SelectWhiteboardContentModal open onOk={handleOk} onCancel={handleCancel} />
      </QueryClientProvider>
    </I18nRuntimeProvider>
  );
};

const blockPanelItems: IBlockPanelListItem[] = [
  {
    id: "host.whiteboard.insert",
    get title() {
      return whiteboardEmbedTranslator.t("insert.title");
    },
    icon: Presentation,
    keywords: ["whiteboard", "canvas", "draw", "白板", "画布", "绘图"],
    get description() {
      return whiteboardEmbedTranslator.t("insert.description");
    },
    onClick: (editor: Editor) => {
      insertWhiteboard(editor);
    },
  },
  {
    id: "host.whiteboard.reference",
    get title() {
      return whiteboardEmbedTranslator.t("reference.title");
    },
    icon: Presentation,
    keywords: ["reference", "existing", "whiteboard", "引用", "已有", "白板"],
    get description() {
      return whiteboardEmbedTranslator.t("reference.description");
    },
    onClick: (editor: Editor) => {
      showSelectWhiteboardModal(editor);
    },
  },
];

export default blockPanelItems;
