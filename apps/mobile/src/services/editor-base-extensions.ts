import { flashcardBlankElementDefinition } from "@tau/db-schema/flashcard-content";
import { standardExtensions } from "@tau/editor/presets/standard";
import { diagramExtensions } from "@tau/editor/extensions/diagram";
import codeBlockExtension from "@tau/editor/extensions/code-block";
import { mathExtensions } from "@tau/editor/extensions/math";
import emojiExtension from "@tau/editor/extensions/emoji";
import webviewExtension from "@tau/editor/extensions/webview";
import { createEditorKit } from "@tau/editor";

/** 旧内联正文按实际编辑器的基础节点声明准备，不加载应用页面和编辑服务。 */
export const mobileBaseExtensions = [
  ...standardExtensions,
  ...diagramExtensions,
  codeBlockExtension,
  ...mathExtensions,
  emojiExtension,
  webviewExtension,
];

export const mobileInlineContractExtensions = createEditorKit({
  extensions: mobileBaseExtensions,
}).extensions;

export const mobileFlashcardContractGroups = [
  ...mobileInlineContractExtensions,
  { id: "host.flashcard-blank", elements: [flashcardBlankElementDefinition] },
];
