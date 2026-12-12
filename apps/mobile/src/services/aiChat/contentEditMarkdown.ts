import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { textFormattingCodec } from "@tau/editor/extensions/text-formatting/markdown";
import {
  encodeTauMarkdown,
  hasTauMarkdownSyntax,
  isTauBlockMarkdown,
  isTauMarkdown,
  TAU_MARKDOWN_HEADER,
} from "@tau/markdown";
import { mobileContentPlugins } from "../../app/plugins/content";
import {
  mobileCodecComposition,
  mobileImportFromMarkdown,
  mobileMarkdown,
} from "../editorMarkdown";

function blankDocument(content: Descendant[]) {
  return content.every(
    node =>
      "children" in node &&
      node.type === "paragraph" &&
      Object.keys(node).every(key =>
        ["type", "collabId", "tauContract", "children"].includes(key)
      ) &&
      node.children.every(
        child =>
          "text" in child &&
          child.type === "formatted" &&
          child.text === "" &&
          Object.keys(child).every(key => key === "text" || key === "type")
      )
  );
}

export function prepareBlockInsertion(source: string) {
  if (!source.trim() || source.trimStart().startsWith("<!-- tau-markdown:"))
    throw new Error("INVALID_ARGUMENT: 插入必须是非空正文片段，不可携带文档版本头");
  if (isTauMarkdown(source) || isTauBlockMarkdown(source)) return "\n" + source + "\n";
  if (hasTauMarkdownSyntax(source))
    throw new Error("INVALID_NATIVE_MARKDOWN: 插入片段包含不完整的 Tau 语法");
  // 普通 Markdown 只解析新增片段，不能把原文的协议头和容器作为普通文本导入。
  return (
    "\n" +
    encodeTauMarkdown(mobileImportFromMarkdown(source), {
      processor: mobileMarkdown,
      fragment: true,
    }) +
    "\n"
  );
}

export async function prepareEditedDocument(
  source: string,
  original: Descendant[],
  contracts: ContentContractDictionary
) {
  if (source.trim() && !source.trimStart().startsWith(TAU_MARKDOWN_HEADER)) {
    if (!blankDocument(original))
      throw new Error(
        "FORMAT_REQUIRED: 全文替换须保留 Tau 版本头，普通 Markdown 请放入 tau-md 围栏"
      );
    if (!isTauBlockMarkdown(source) && hasTauMarkdownSyntax(source))
      throw new Error("INVALID_NATIVE_MARKDOWN: 版本头缺失或 Tau 语法不完整");
  }
  const { getMobileContentKit } = await import("../editorKit");
  const extensions = getMobileContentKit().extensions;
  const processor = await mobileContentPlugins.prepareMarkdown(extensions, {
    contracts,
    codecs: mobileCodecComposition,
    textCodecs: [textFormattingCodec],
  });
  const parsed = await processor.importDocument(source, undefined, { allowBlockMarkdown: true });
  const catalog = await mobileContentPlugins.prepareEditorContracts(extensions);
  // 保留现有块身份，仅补齐本次新增节点的身份和必要字段。
  return catalog.repairDocument(parsed.content, { ...contracts, ...parsed.contracts });
}
