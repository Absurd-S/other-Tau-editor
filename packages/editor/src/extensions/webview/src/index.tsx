import { WEBVIEW_ELEMENT } from "@tau/db-schema/content-resources";
import { defineElement, defineExtension, type ElementRenderProps } from "@tau/editor/api";
import { editorT } from "../../../i18n-runtime";
import type { WebviewElement } from "./types";
import "./augmentations";

import WebviewComponent from "./WebviewComponent";
import blockPanelItems from "./block-panel-items";
import { webviewCommands, webviewMenuItems } from "./menu";

const legacyWebview = defineElement<WebviewElement>({
  type: "webview",
  dataVersion: 1,
  kind: "block",
  isVoid: true,
  render: ({ attributes, element, children }: ElementRenderProps<WebviewElement>) => (
    <WebviewComponent element={element} attributes={attributes}>
      {children}
    </WebviewComponent>
  ),
  drag: {
    self: true,
    children: true,
    preview: (element, editor) => ({
      label: editorT(editor, "block.webview"),
      text: element.url?.trim() || undefined,
      icon: "link",
    }),
  },
});
const webviewExtension = defineExtension({
  id: "tau.webview",
  elements: [
    defineElement({
      ...legacyWebview,
      ...WEBVIEW_ELEMENT,
      previousVersions: [{ element: legacyWebview, access: "edit" }],
    }),
  ],
  blockPanel: blockPanelItems,
  commands: webviewCommands,
  menu: webviewMenuItems,
});

export default webviewExtension;

export type { WebviewElement } from "./types";
export { WebLinkSourceType } from "./types";
export { insertWebview } from "./utils";
export { normalizeWebviewUrl } from "./utils/url";
