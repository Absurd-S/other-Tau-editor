import { invalidateNoteQueries } from "./noteQueries";
// 移动端 AI 文章读写工具：与桌面端 article-tools 同名同契约。

import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { captureContentWriteContext } from "../content-write-context";
import * as tauri from "../tauri";
import { parseIncomingMarkdown } from "../../features/markdownImport/parseIncomingMarkdown";
import { clampText, richTextPlainText } from "../../utils/richTextText";
import { extractTitleFromMarkdown, parseTagsInput } from "./noteTools";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const positiveId = (input: Record<string, unknown>, key: string) => {
  const value = integer(input, key);
  return value !== undefined && value > 0 ? value : undefined;
};

const createArticleTool: HostTool = {
  name: "create_article",
  risk: "write",
  description: "以 Markdown 正文、标题和可选标签新建文章，返回 articleId 和 contentId。",
  inputSchema: objectSchema({
    title: { type: "string", description: "文章标题，省略时从正文首行提取或使用默认标题" },
    markdown: { type: "string", description: "Markdown 正文，省略时创建空白正文。" },
    tags: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "可选标签名称列表，支持层级标签（如 工作/架构）",
    },
  }),
  async execute(input, context: AiToolExecutionContext) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const rawTitle = text(input, "title")?.trim() ?? "";
    const markdown = text(input, "markdown") ?? "";
    const parsedTags = parseTagsInput(input.tags);
    if (!parsedTags.ok) return failure("INVALID_PARAMS", parsedTags.message);

    const title = rawTitle || extractTitleFromMarkdown(markdown) || "未命名文章";
    const doc = markdown.trim()
      ? await parseIncomingMarkdown(markdown)
      : {
          content: [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
          contracts: undefined,
        };
    context.signal.throwIfAborted();

    const created = await tauri.articleCreate(
      {
        title,
        content: doc.content,
        contracts: doc.contracts,
        tags: parsedTags.tags,
      },
      scope
    );
    invalidateNoteQueries();

    const plain = richTextPlainText(created.content);
    const excerpt = clampText(plain, 140);
    return ok({
      success: true,
      articleId: created.id,
      contentId: created.contentId,
      article: {
        articleId: created.id,
        contentId: created.contentId,
        title: created.title,
        tags: created.tags,
        excerpt,
        markdown,
        wordCount: created.count,
      },
    });
  },
};

const deleteArticleTool: HostTool = {
  name: "delete_article",
  risk: "write",
  description:
    "按文章实体 ID 删除文章。可用 search_knowledge 查找实体 ID。共用正文的其他实体保留。",
  inputSchema: objectSchema(
    {
      articleId: { type: "integer", minimum: 1, description: "文章实体 ID，不是 contentId。" },
    },
    ["articleId"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const articleId = positiveId(input, "articleId");
    if (!articleId)
      return failure("INVALID_PARAMS", "articleId 必须是正整数文章 ID，不能使用 contentId");
    let title = "";
    try {
      const existing = await tauri.articleGet(articleId, scope);
      title = existing.title;
    } catch {
      // 删除命令本身会检查记录是否存在
    }
    context.signal.throwIfAborted();
    const changed = await tauri.articleDelete(articleId, scope);
    if (!changed) return failure("NOT_FOUND", "文章不存在或已删除", { articleId });
    invalidateNoteQueries();
    return ok({ success: true, articleId, title, deleted: true });
  },
};

const updateArticleTitleTool: HostTool = {
  name: "update_article_title",
  risk: "write",
  description: "修改已有文章的标题，保留正文和标签。articleId 是文章实体 ID，不是 contentId。",
  inputSchema: objectSchema(
    {
      articleId: { type: "integer", minimum: 1, description: "文章实体 ID，不是 contentId。" },
      title: { type: "string", minLength: 1, description: "新的文章标题" },
    },
    ["articleId", "title"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const articleId = positiveId(input, "articleId");
    if (!articleId)
      return failure("INVALID_PARAMS", "articleId 必须是正整数文章 ID，不能使用 contentId");
    const nextTitle = text(input, "title")?.trim() ?? "";
    if (!nextTitle) return failure("INVALID_PARAMS", "title 必须是有效文本");
    let prevTitle = "";
    try {
      const existing = await tauri.articleGet(articleId, scope);
      prevTitle = existing.title;
    } catch {
      return failure("NOT_FOUND", "文章不存在或已删除", { articleId });
    }
    context.signal.throwIfAborted();
    const updated = await tauri.articleUpdate({ id: articleId, title: nextTitle }, scope);
    invalidateNoteQueries();
    return ok(
      {
        success: true,
        articleId: updated.id,
        contentId: updated.contentId,
        title: updated.title,
      },
      { before: { title: prevTitle } }
    );
  },
};

const setArticlePinnedTool: HostTool = {
  name: "set_article_pinned",
  risk: "write",
  description:
    "设置文章的置顶状态。pinned 为 true 表示置顶，为 false 表示取消置顶；重复设置不会反转状态。" +
    "articleId 是文章实体 ID，不是正文 contentId，可从 search_knowledge 的 article 类型结果中取得 id。保留正文与标签。",
  inputSchema: objectSchema(
    {
      articleId: { type: "integer", minimum: 1, description: "文章 ID，不是 contentId。" },
      pinned: { type: "boolean", description: "是否置顶：true 置顶，false 取消置顶。" },
    },
    ["articleId", "pinned"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const articleId = positiveId(input, "articleId");
    if (!articleId)
      return failure("INVALID_PARAMS", "articleId 必须是正整数文章 ID，不能使用 contentId");
    if (typeof input.pinned !== "boolean") return failure("INVALID_PARAMS", "pinned 必须是布尔值");
    let prevPinned: boolean;
    try {
      const existing = await tauri.articleGet(articleId, scope);
      prevPinned = Boolean(existing.isTop);
    } catch {
      return failure("NOT_FOUND", "文章不存在或已删除", { articleId });
    }
    context.signal.throwIfAborted();
    const updated = await tauri.articleUpdate({ id: articleId, isTop: input.pinned }, scope);
    invalidateNoteQueries();
    return ok(
      {
        success: true,
        article: {
          id: updated.id,
          contentId: updated.contentId,
          title: updated.title,
          isTop: Boolean(updated.isTop),
          tags: updated.tags,
          updateTime: updated.updateTime,
        },
      },
      { before: { isTop: prevPinned } }
    );
  },
};

const updateArticleTagsTool: HostTool = {
  name: "update_article_tags",
  risk: "write",
  description:
    "整体替换文章的 tags 标签列表，传 [] 清空标签；自动去除标签首尾空白和重复项，不接受空白标签。" +
    "仅增删部分标签时，先用只读 sql_query 读取该文章当前 tags，再提交完整列表以保留其他标签。" +
    "标签使用名称字符串，层级标签保留斜杠。articleId 是文章实体 ID，不是正文 contentId。保留正文与置顶状态。",
  inputSchema: objectSchema(
    {
      articleId: { type: "integer", minimum: 1, description: "文章 ID，不是 contentId。" },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "更新后的完整标签名称列表，传 [] 清空。",
      },
    },
    ["articleId", "tags"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const articleId = positiveId(input, "articleId");
    if (!articleId)
      return failure("INVALID_PARAMS", "articleId 必须是正整数文章 ID，不能使用 contentId");
    if (!Array.isArray(input.tags))
      return failure("INVALID_PARAMS", "tags 必须是标签名称字符串数组");
    const parsed = parseTagsInput(input.tags);
    if (!parsed.ok) return failure("INVALID_PARAMS", parsed.message);
    let prevTags: string[] = [];
    try {
      const existing = await tauri.articleGet(articleId, scope);
      prevTags = existing.tags ?? [];
    } catch {
      return failure("NOT_FOUND", "文章不存在或已删除", { articleId });
    }
    context.signal.throwIfAborted();
    const updated = await tauri.articleUpdate({ id: articleId, tags: parsed.tags }, scope);
    invalidateNoteQueries();
    return ok(
      {
        success: true,
        article: {
          id: updated.id,
          contentId: updated.contentId,
          title: updated.title,
          isTop: Boolean(updated.isTop),
          tags: updated.tags,
          updateTime: updated.updateTime,
        },
      },
      { before: { tags: prevTags } }
    );
  },
};

export const ARTICLE_TOOLS: readonly HostTool[] = [
  createArticleTool,
  deleteArticleTool,
  updateArticleTitleTool,
  setArticlePinnedTool,
  updateArticleTagsTool,
];
