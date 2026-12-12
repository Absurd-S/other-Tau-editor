import { invalidateNoteQueries } from "./noteQueries";
// 移动端 AI 内容双向连接工具：与桌面端 content-link-tools 同名同契约。

import { captureContentWriteContext } from "../content-write-context";
import * as tauri from "../tauri";

import { resolveContentOwner } from "./readTools";
import { failure, integer, objectSchema, ok, type HostTool } from "./tool";

const positiveId = (input: Record<string, unknown>, key: string) => {
  const value = integer(input, key);
  return value !== undefined && value > 0 ? value : undefined;
};

function makeLinkTool(kind: "add" | "remove"): HostTool {
  const isAdd = kind === "add";
  return {
    name: isAdd ? "add_content_link" : "remove_content_link",
    risk: "write",
    description: isAdd
      ? "在两份内容之间添加双向显式连接。fromContentId 与 toContentId 均是 contents.id，可从 search_knowledge 结果的 contentId 取得。" +
        "连接直接绑定两份正文；返回 changed 表示是否新增，重复连接或连接同一正文时为 false。"
      : "按 contents.id 解除两份正文之间的双向显式连接。fromContentId 与 toContentId 可从 search_knowledge 结果取得，顺序不影响结果。" +
        "返回 changed 表示是否删除；连接不存在或正文不存在时为 false。只解除显式连接，正文里的内联引用和外部超链接保持原样。",
    inputSchema: objectSchema(
      {
        fromContentId: {
          type: "integer",
          minimum: 1,
          description: "连接起点在 contents 表中的 ID。",
        },
        toContentId: {
          type: "integer",
          minimum: 1,
          description: "连接目标在 contents 表中的 ID。",
        },
      },
      ["fromContentId", "toContentId"]
    ),
    async execute(input, context) {
      const fromContentId = positiveId(input, "fromContentId");
      if (!fromContentId) return failure("INVALID_PARAMS", "fromContentId 必须是正整数");
      const toContentId = positiveId(input, "toContentId");
      if (!toContentId) return failure("INVALID_PARAMS", "toContentId 必须是正整数");

      const scope = await captureContentWriteContext(context.session.databaseName);
      const changed = isAdd
        ? await tauri.addContentLink(fromContentId, toContentId, scope)
        : await tauri.removeContentLink(fromContentId, toContentId, scope);

      invalidateNoteQueries();

      const [fromEntity, toEntity] = await Promise.all([
        resolveContentOwner(context.session.databaseName, fromContentId),
        resolveContentOwner(context.session.databaseName, toContentId),
      ]);

      return ok(
        {
          success: true,
          changed,
          fromContentId,
          toContentId,
          ...(fromEntity ? { fromEntity } : {}),
          ...(toEntity ? { toEntity } : {}),
        },
        { fromEntity, toEntity }
      );
    },
  };
}

export const CONTENT_LINK_TOOLS: readonly HostTool[] = [
  makeLinkTool("add"),
  makeLinkTool("remove"),
];
