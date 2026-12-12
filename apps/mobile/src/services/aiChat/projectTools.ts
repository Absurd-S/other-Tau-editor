import { invalidateNoteQueries } from "./noteQueries";
// 移动端 AI 项目与项目文档工具：与桌面端 project-document-tools 同名同契约。

import { captureContentWriteContext } from "../content-write-context";
import * as tauri from "../tauri";
import type { Project, ProjectItem } from "../../types";
import { parseIncomingMarkdown } from "../../features/markdownImport/parseIncomingMarkdown";
import { clampText, richTextPlainText } from "../../utils/richTextText";
import { parseTagsInput } from "./noteTools";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const positiveId = (input: Record<string, unknown>, key: string) => {
  const value = integer(input, key);
  return value !== undefined && value > 0 ? value : undefined;
};

const nonNegativeId = (input: Record<string, unknown>, key: string) => {
  const value = integer(input, key);
  return value !== undefined && value >= 0 ? value : undefined;
};

function formatLocationPath(
  projectTitle: string | undefined,
  parentTitle: string | undefined,
  parentId: number
): string {
  const root = projectTitle || "项目";
  if (parentId === 0) return `${root} / 根目录`;
  return parentTitle ? `${root} / ${parentTitle}` : `${root} / #${parentId}`;
}

async function safeProject(projectId: number): Promise<Project | null> {
  try {
    return await tauri.projectGet(projectId);
  } catch {
    return null;
  }
}

async function loadItemsMap(): Promise<Map<number, ProjectItem>> {
  const items = await tauri.projectItemList();
  return new Map(items.map(item => [item.id, item]));
}

const manageProjectTool: HostTool = {
  name: "manage_project",
  risk: "write",
  description:
    "新建、修改信息、置顶/取消置顶、归档/恢复或删除项目。归档会自动取消置顶。查询已有项目列表可用 sql_query 查询 project 表。",
  inputSchema: objectSchema(
    {
      action: {
        type: "string",
        enum: ["create", "update", "set_pinned", "set_archived", "delete"],
        description: "项目操作类型。",
      },
      projectId: { type: "integer", minimum: 1, description: "除 create 外的必填项目 ID。" },
      title: {
        type: "string",
        minLength: 1,
        description: "项目名称（create 必填，update 可选）。",
      },
      description: { type: "string", description: "项目简介文本（create / update 可选）。" },
      pinned: { type: "boolean", description: "action=set_pinned 时必填。" },
      archived: { type: "boolean", description: "action=set_archived 时必填。" },
    },
    ["action"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const action = text(input, "action") ?? "";

    if (action === "create") {
      const nextTitle = text(input, "title")?.trim() ?? "";
      if (!nextTitle) return failure("INVALID_PARAMS", "title 必须是有效文本");
      const desc = text(input, "description");
      context.signal.throwIfAborted();
      const project = await tauri.projectCreate({ title: nextTitle, desc }, scope);
      invalidateNoteQueries();
      return ok({
        success: true,
        action,
        projectId: project.id,
        title: project.title,
        description: project.descText,
        archived: project.archived,
        pinned: project.pinned,
      });
    }

    const projectId = positiveId(input, "projectId");
    if (!projectId) return failure("INVALID_PARAMS", "projectId 必须是正整数");
    const current = await safeProject(projectId);
    if (!current) return failure("NOT_FOUND", "项目不存在或已删除", { projectId });
    context.signal.throwIfAborted();

    if (action === "delete") {
      const deletedItems = await tauri.projectDelete(projectId, scope);
      invalidateNoteQueries();
      return ok({
        success: true,
        action,
        projectId,
        title: current.title,
        deletedItems,
        deleted: true,
      });
    }

    if (action === "update") {
      const nextTitle =
        input.title !== undefined ? (text(input, "title")?.trim() ?? "") : current.title;
      if (input.title !== undefined && !nextTitle) {
        return failure("INVALID_PARAMS", "title 必须是有效文本");
      }
      const nextDesc =
        input.description !== undefined ? (text(input, "description") ?? "") : undefined;
      const updated = await tauri.projectUpdate(
        {
          id: projectId,
          title: nextTitle,
          ...(nextDesc !== undefined ? { desc: nextDesc } : {}),
        },
        scope
      );
      invalidateNoteQueries();
      return ok(
        {
          success: true,
          action,
          projectId: updated.id,
          title: updated.title,
          description: updated.descText,
          archived: updated.archived,
          pinned: updated.pinned,
        },
        { before: { title: current.title, description: current.descText } }
      );
    }

    if (action === "set_pinned") {
      if (typeof input.pinned !== "boolean")
        return failure("INVALID_PARAMS", "pinned 必须是布尔值");
      const updated = await tauri.projectUpdate({ id: projectId, pinned: input.pinned }, scope);
      invalidateNoteQueries();
      return ok(
        {
          success: true,
          action,
          projectId: updated.id,
          title: updated.title,
          pinned: updated.pinned,
        },
        { before: { pinned: current.pinned } }
      );
    }

    if (action === "set_archived") {
      if (typeof input.archived !== "boolean")
        return failure("INVALID_PARAMS", "archived 必须是布尔值");
      const updated = await tauri.projectUpdate(
        {
          id: projectId,
          archived: input.archived,
          pinned: input.archived ? false : current.pinned,
        },
        scope
      );
      invalidateNoteQueries();
      return ok(
        {
          success: true,
          action,
          projectId: updated.id,
          title: updated.title,
          archived: updated.archived,
          pinned: updated.pinned,
        },
        { before: { archived: current.archived, pinned: current.pinned } }
      );
    }

    return failure("INVALID_PARAMS", `不支持的 action：${action}`);
  },
};

const createProjectDocumentTool: HostTool = {
  name: "create_project_document",
  risk: "write",
  description: "在指定项目根目录或父文档末尾新建文档。共享父文档的所有挂载都会显示该文档。",
  inputSchema: objectSchema(
    {
      projectId: { type: "integer", minimum: 1, description: "目标项目 ID。" },
      parentId: { type: "integer", minimum: 0, description: "父文档 ID，项目根目录填 0。" },
      title: { type: "string", minLength: 1, description: "标题" },
      markdown: { type: "string", description: "Markdown 正文，省略时创建空白正文。" },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "可选标签名称列表",
      },
    },
    ["projectId", "title"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const projectId = positiveId(input, "projectId");
    if (!projectId) return failure("INVALID_PARAMS", "projectId 必须是正整数");
    const parentId = input.parentId === undefined ? 0 : nonNegativeId(input, "parentId");
    if (parentId === undefined) return failure("INVALID_PARAMS", "parentId 必须是非负整数");
    const title = text(input, "title")?.trim() ?? "";
    if (!title) return failure("INVALID_PARAMS", "title 必须是有效文本");
    const parsedTags = parseTagsInput(input.tags);
    if (!parsedTags.ok) return failure("INVALID_PARAMS", parsedTags.message);

    const markdown = text(input, "markdown") ?? "";
    const [project, itemsMap, doc] = await Promise.all([
      safeProject(projectId),
      parentId > 0 ? loadItemsMap() : Promise.resolve(new Map<number, ProjectItem>()),
      markdown.trim()
        ? parseIncomingMarkdown(markdown)
        : Promise.resolve({
            content: [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
            contracts: undefined,
          }),
    ]);
    if (!project) return failure("NOT_FOUND", "项目不存在或已删除", { projectId });
    context.signal.throwIfAborted();

    try {
      const created = await tauri.projectItemCreate(
        {
          projectId,
          ...(parentId > 0 ? { parentId } : {}),
          title,
          tags: parsedTags.tags,
          content: doc.content,
          contracts: doc.contracts,
        },
        scope
      );
      invalidateNoteQueries();

      const parentTitle = parentId > 0 ? itemsMap.get(parentId)?.title : undefined;
      const plain = markdown.trim() ? richTextPlainText(doc.content) : "";
      const excerpt = clampText(plain, 140);
      return ok({
        success: true,
        projectId,
        parentId,
        documentId: created.id,
        contentId: created.contentId ?? 0,
        stillMounted: true,
        projectDocument: {
          documentId: created.id,
          projectId,
          parentId,
          projectTitle: project.title,
          parentTitle,
          path: formatLocationPath(project.title, parentTitle, parentId),
          contentId: created.contentId ?? 0,
          title: created.title,
          tags: created.tags,
          excerpt,
          markdown,
          wordCount: created.count,
        },
      });
    } catch (error) {
      return failure(
        "PROJECT_ITEM_CREATE_FAILED",
        error instanceof Error ? error.message : String(error)
      );
    }
  },
};

const updateProjectDocumentTitleTool: HostTool = {
  name: "update_project_document_title",
  risk: "write",
  description:
    "修改已有项目文档的标题，保留正文、标签和目录位置。documentId 是项目文档实体 ID，不是 contentId。",
  inputSchema: objectSchema(
    {
      documentId: { type: "integer", minimum: 1, description: "项目文档实体 ID，不是 contentId。" },
      title: { type: "string", minLength: 1, description: "新的文档标题" },
    },
    ["documentId", "title"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const documentId = positiveId(input, "documentId");
    if (!documentId) return failure("INVALID_PARAMS", "documentId 必须是正整数");
    const nextTitle = text(input, "title")?.trim() ?? "";
    if (!nextTitle) return failure("INVALID_PARAMS", "title 必须是有效文本");

    const items = await loadItemsMap();
    const existing = items.get(documentId);
    if (!existing) return failure("NOT_FOUND", "项目文档不存在或已删除", { documentId });
    context.signal.throwIfAborted();

    const changed = await tauri.projectItemUpdate({ id: documentId, title: nextTitle }, scope);
    if (!changed) return failure("NOT_FOUND", "项目文档不存在或已删除", { documentId });
    invalidateNoteQueries();

    return ok(
      {
        success: true,
        documentId,
        contentId: existing.contentId ?? 0,
        title: nextTitle,
      },
      { before: { title: existing.title } }
    );
  },
};

const updateProjectDocumentTagsTool: HostTool = {
  name: "update_project_document_tags",
  risk: "write",
  description:
    "整体替换项目文档的 tags 标签列表，传 [] 清空标签；自动去首尾空白与重复项。仅增删部分标签时先查询当前标签再提交完整列表。documentId 是项目文档实体 ID，不是 contentId。",
  inputSchema: objectSchema(
    {
      documentId: { type: "integer", minimum: 1, description: "项目文档实体 ID，不是 contentId。" },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "更新后的完整标签名称列表，传 [] 清空。",
      },
    },
    ["documentId", "tags"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const documentId = positiveId(input, "documentId");
    if (!documentId) return failure("INVALID_PARAMS", "documentId 必须是正整数");
    if (!Array.isArray(input.tags))
      return failure("INVALID_PARAMS", "tags 必须是标签名称字符串数组");
    const parsed = parseTagsInput(input.tags);
    if (!parsed.ok) return failure("INVALID_PARAMS", parsed.message);

    const items = await loadItemsMap();
    const existing = items.get(documentId);
    if (!existing) return failure("NOT_FOUND", "项目文档不存在或已删除", { documentId });
    context.signal.throwIfAborted();

    const changed = await tauri.projectItemUpdate({ id: documentId, tags: parsed.tags }, scope);
    if (!changed) return failure("NOT_FOUND", "项目文档不存在或已删除", { documentId });
    invalidateNoteQueries();

    return ok(
      {
        success: true,
        documentId,
        contentId: existing.contentId ?? 0,
        title: existing.title,
        tags: parsed.tags,
      },
      { before: { tags: existing.tags ?? [] } }
    );
  },
};

const deleteProjectDocumentTool: HostTool = {
  name: "delete_project_document",
  risk: "write",
  description:
    "移除指定目录中的文档。共享父文档的所有挂载同步变化。最后一处挂载移除后，清理失去挂载的子树。stillMounted 表示此文档是否还有挂载。",
  inputSchema: objectSchema(
    {
      projectId: { type: "integer", minimum: 1, description: "所在项目 ID。" },
      parentId: { type: "integer", minimum: 0, description: "父文档 ID，项目根目录填 0。" },
      documentId: { type: "integer", minimum: 1, description: "要移除的项目文档 ID。" },
    },
    ["projectId", "parentId", "documentId"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const projectId = positiveId(input, "projectId");
    const parentId = nonNegativeId(input, "parentId");
    const documentId = positiveId(input, "documentId");
    if (!projectId || parentId === undefined || !documentId) {
      return failure("INVALID_PARAMS", "projectId、parentId、documentId 参数无效");
    }
    const [project, items] = await Promise.all([safeProject(projectId), loadItemsMap()]);
    const existing = items.get(documentId);
    const parentTitle = parentId > 0 ? items.get(parentId)?.title : undefined;
    context.signal.throwIfAborted();

    try {
      const result = await tauri.projectItemRemoveAt({ projectId, parentId, documentId }, scope);
      invalidateNoteQueries();
      return ok({
        success: true,
        ...result,
        title: existing?.title ?? "",
        path: formatLocationPath(project?.title, parentTitle, parentId),
      });
    } catch (error) {
      return failure(
        "PROJECT_ITEM_DELETE_FAILED",
        error instanceof Error ? error.message : String(error)
      );
    }
  },
};

const linkToProjectTool: HostTool = {
  name: "link_to_project",
  risk: "write",
  description:
    "把已有卡片、文章或项目文档添加到指定目录末尾，保留原位置。卡片和文章共用原正文，项目文档连同子目录共享。同一目录重复关联返回已有 documentId 和 changed=false。解除关联可按该位置调用 delete_project_document。",
  inputSchema: objectSchema(
    {
      projectId: { type: "integer", minimum: 1, description: "目标项目 ID。" },
      parentId: { type: "integer", minimum: 0, description: "父文档 ID，项目根目录填 0。" },
      sourceType: { type: "string", enum: ["card", "article", "document"] },
      sourceId: {
        type: "integer",
        minimum: 1,
        description:
          "来源实体 ID。document 使用项目文档 ID，卡片和文章分别使用 cardId、articleId。",
      },
    },
    ["projectId", "sourceType", "sourceId"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const projectId = positiveId(input, "projectId");
    const parentId = input.parentId === undefined ? 0 : nonNegativeId(input, "parentId");
    const sourceType = text(input, "sourceType");
    const sourceId = positiveId(input, "sourceId");
    if (!projectId || parentId === undefined || !sourceId) {
      return failure("INVALID_PARAMS", "projectId、parentId、sourceId 参数无效");
    }
    if (sourceType !== "card" && sourceType !== "article" && sourceType !== "document") {
      return failure("INVALID_PARAMS", "sourceType 必须是 card、article 或 document");
    }

    const [project, items] = await Promise.all([safeProject(projectId), loadItemsMap()]);
    const parentTitle = parentId > 0 ? items.get(parentId)?.title : undefined;
    let sourceTitle = "";
    try {
      if (sourceType === "document") {
        sourceTitle = items.get(sourceId)?.title ?? "";
      } else if (sourceType === "article") {
        sourceTitle = (await tauri.articleGet(sourceId, scope)).title;
      } else {
        sourceTitle = clampText(
          richTextPlainText((await tauri.getCardDetail(sourceId, scope)).content),
          40
        );
      }
    } catch {
      // 后端 link 命令负责权威校验
    }
    context.signal.throwIfAborted();

    try {
      const result = await tauri.projectItemLink(
        { projectId, parentId, sourceType, sourceId },
        scope
      );
      invalidateNoteQueries();
      return ok({
        success: true,
        ...result,
        sourceType,
        sourceId,
        sourceTitle,
        projectTitle: project?.title ?? "",
        path: formatLocationPath(project?.title, parentTitle, parentId),
      });
    } catch (error) {
      return failure(
        "PROJECT_ITEM_LINK_FAILED",
        error instanceof Error ? error.message : String(error)
      );
    }
  },
};

const moveProjectDocumentTool: HostTool = {
  name: "move_project_document",
  risk: "write",
  description:
    "在同一知识库内移动或重排指定挂载，可跨项目。projectId/parentId 是被移动条目当前的源位置，不能填写目标位置。" +
    "placement=before/after 表示放到目标条目上方/下方，与目标同级；inside 表示放入目标内部末尾。要求同级时必须用 before/after，不能用 inside。" +
    "目标父目录和顺序由程序计算，无需计算序号。共享父条目的子列表同步变化。",
  inputSchema: objectSchema(
    {
      projectId: { type: "integer", minimum: 1, description: "被移动条目当前所在的源项目 ID。" },
      parentId: {
        type: "integer",
        minimum: 0,
        description: "被移动条目当前的直接父条目 ID，源挂载在项目根目录时填 0。",
      },
      documentId: { type: "integer", minimum: 1, description: "要移动的项目条目 ID。" },
      documentTitle: {
        type: "string",
        description: "被移动条目的当前完整标题，与 documentId 一起核验。",
      },
      targetProjectId: { type: "integer", minimum: 1, description: "移动后所在的目标项目 ID。" },
      targetDocumentId: {
        type: "integer",
        minimum: 0,
        description: "位置参照目标条目 ID；放到项目根目录末尾时填 0，且 placement 必须为 inside。",
      },
      placement: {
        type: "string",
        enum: ["before", "after", "inside"],
        description: "before：目标上方且同级；after：目标下方且同级；inside：目标内部末尾。",
      },
      targetParentId: {
        type: "integer",
        minimum: 0,
        description:
          "仅 before/after 可用。目标在同一项目有多处挂载时指定其父条目 ID，根挂载填 0。",
      },
    },
    [
      "projectId",
      "parentId",
      "documentId",
      "documentTitle",
      "targetProjectId",
      "targetDocumentId",
      "placement",
    ]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const projectId = positiveId(input, "projectId");
    const parentId = nonNegativeId(input, "parentId");
    const documentId = positiveId(input, "documentId");
    const targetProjectId = positiveId(input, "targetProjectId");
    const targetDocumentId = nonNegativeId(input, "targetDocumentId");
    const placement = text(input, "placement");
    const documentTitle = typeof input.documentTitle === "string" ? input.documentTitle : null;
    const targetParentId =
      input.targetParentId === undefined ? undefined : nonNegativeId(input, "targetParentId");

    if (
      !projectId ||
      parentId === undefined ||
      !documentId ||
      !targetProjectId ||
      targetDocumentId === undefined ||
      documentTitle === null
    ) {
      return failure("INVALID_PARAMS", "移动项目文档的参数不完整或无效");
    }
    if (placement !== "before" && placement !== "after" && placement !== "inside") {
      return failure("INVALID_PARAMS", "placement 必须是 before、after 或 inside");
    }
    if (input.targetParentId !== undefined && targetParentId === undefined) {
      return failure("INVALID_PARAMS", "targetParentId 必须是非负整数");
    }

    const [sourceProject, targetProject, items] = await Promise.all([
      safeProject(projectId),
      targetProjectId === projectId ? safeProject(projectId) : safeProject(targetProjectId),
      loadItemsMap(),
    ]);
    const fromPath = formatLocationPath(
      sourceProject?.title,
      parentId > 0 ? items.get(parentId)?.title : undefined,
      parentId
    );
    context.signal.throwIfAborted();

    try {
      const result = await tauri.projectItemMove(
        {
          projectId,
          parentId,
          documentId,
          documentTitle,
          targetProjectId,
          targetDocumentId,
          placement,
          ...(targetParentId !== undefined ? { targetParentId } : {}),
        },
        scope
      );
      invalidateNoteQueries();

      const toPath = formatLocationPath(
        targetProject?.title,
        result.parentId > 0 ? items.get(result.parentId)?.title : undefined,
        result.parentId
      );
      return ok({
        success: true,
        ...result,
        title: documentTitle,
        fromPath,
        toPath,
      });
    } catch (error) {
      return failure(
        "PROJECT_ITEM_MOVE_FAILED",
        error instanceof Error ? error.message : String(error)
      );
    }
  },
};

export const PROJECT_TOOLS: readonly HostTool[] = [
  manageProjectTool,
  createProjectDocumentTool,
  updateProjectDocumentTitleTool,
  updateProjectDocumentTagsTool,
  deleteProjectDocumentTool,
  linkToProjectTool,
  moveProjectDocumentTool,
];
