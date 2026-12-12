// 移动端 AI 笔记读写工具：与桌面端 MCP 同名同契约（query_diary / create_card / create_diary_moment）。
// 写入类工具标注 risk: "write"，由运行层在执行前触发审批；此处仅做参数校验、Markdown→Slate 转换与落库刷新。

import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { captureContentWriteContext, type ContentWriteContext } from "../content-write-context";
import * as tauri from "../tauri";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import { pickPresetColor } from "../../features/diary/DiaryTagSheets";
import { useDiaryStore } from "../../features/diary/store/useDiaryStore";
import { invalidateNoteQueries, readAllDiaryEntries } from "./noteQueries";
import type { DiaryEntry } from "../../types";
import { parseIncomingMarkdown } from "../../features/markdownImport/parseIncomingMarkdown";
import { clampText, richTextPlainText } from "../../utils/richTextText";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatLocalDay(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseIsoDay(raw: unknown, fallback?: string): string | null {
  if (raw === undefined || raw === null || raw === "") return fallback ?? null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!ISO_DAY_RE.test(trimmed)) return null;
  const [y, m, d] = trimmed.split("-").map(Number);
  const parsed = new Date(y, m - 1, d);
  if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) {
    return null;
  }
  return trimmed;
}

export function parseTagsInput(
  raw: unknown
): { ok: true; tags: string[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, tags: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, message: "tags 必须是字符串数组" };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, message: "tags 必须是非空标签字符串数组" };
    }
    const clean = item.trim().replace(/^#+/, "").trim();
    if (!clean) {
      return { ok: false, message: "tags 不能包含空白标签" };
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  return { ok: true, tags: normalized };
}

export function extractTitleFromMarkdown(markdown: string): string {
  const firstLine = markdown
    .split(/\r?\n/)
    .map(line =>
      line
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+\.\s+/, "")
        .replace(/[`*_~]/g, "")
        .trim()
    )
    .find(Boolean);
  return clampText(firstLine ?? "", 48);
}

function normalizeDiaryDay(entryDate: string, createTime: number): string {
  if (ISO_DAY_RE.test(entryDate.trim())) return entryDate.trim();
  if (createTime > 0) {
    const ms = createTime < 1_000_000_000_000 ? createTime * 1000 : createTime;
    return formatLocalDay(new Date(ms));
  }
  return entryDate;
}

export function invalidateSafely(keys: readonly (readonly unknown[])[]) {
  try {
    const client = getQueryClient();
    if (!client) return;
    for (const queryKey of keys) {
      void client.invalidateQueries({ queryKey });
    }
  } catch {
    // 测试环境未挂载 QueryClient 时忽略刷新
  }
}

const queryDiaryTool: HostTool = {
  name: "query_diary",
  risk: "read",
  description:
    "按日期范围、标签或关键字查询日记碎碎念列表与标签库，返回 segmentId、diaryId、contentId、归属日、标签与纯文本正文。",
  inputSchema: objectSchema({
    startDate: { type: "string", description: "可选起始日期，格式 YYYY-MM-DD（含当日）" },
    endDate: { type: "string", description: "可选结束日期，格式 YYYY-MM-DD（含当日）" },
    tag: { type: "string", description: "可选，按单个标签名精确筛选" },
    keyword: { type: "string", description: "可选，按正文子串筛选（不区分大小写）" },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数上限，默认 30" },
    includeTags: { type: "boolean", description: "是否附带全部日记标签配置，默认 true" },
  }),
  async execute(input, context: AiToolExecutionContext) {
    const startDate = parseIsoDay(input.startDate);
    const endDate = parseIsoDay(input.endDate);
    if (input.startDate !== undefined && !startDate) {
      return failure("INVALID_PARAMS", "startDate 必须是合法的 YYYY-MM-DD");
    }
    if (input.endDate !== undefined && !endDate) {
      return failure("INVALID_PARAMS", "endDate 必须是合法的 YYYY-MM-DD");
    }
    if (startDate && endDate && startDate > endDate) {
      return failure("INVALID_PARAMS", "startDate 不能晚于 endDate");
    }

    const tagFilter = text(input, "tag")?.trim() ?? "";
    const keyword = text(input, "keyword")?.trim().toLowerCase() ?? "";
    const rawLimit = integer(input, "limit") ?? 30;
    const limit = Math.min(Math.max(rawLimit, 1), 100);
    const includeTags = input.includeTags !== false;

    const [entries, tagSettings] = await Promise.all([
      readAllDiaryEntries(context.signal),
      includeTags ? tauri.diaryGetTagSettings() : Promise.resolve(undefined),
    ]);

    const moments = entries
      .flatMap(entry =>
        (entry.segments ?? []).map(segment => {
          const date = normalizeDiaryDay(entry.date, segment.createTime);
          const plain = richTextPlainText(segment.content);
          return {
            segmentId: segment.id,
            diaryId: entry.id,
            contentId: segment.contentId,
            date,
            tags: segment.tags ?? [],
            wordCount: segment.wordCount ?? 0,
            createTime: segment.createTime,
            updateTime: segment.updateTime,
            text: plain,
          };
        })
      )
      .filter(item => {
        if (startDate && item.date < startDate) return false;
        if (endDate && item.date > endDate) return false;
        if (tagFilter && !item.tags.includes(tagFilter)) return false;
        if (keyword && !item.text.toLowerCase().includes(keyword)) return false;
        return true;
      })
      .sort((a, b) =>
        a.date !== b.date ? b.date.localeCompare(a.date) : b.createTime - a.createTime
      );

    return ok({
      success: true,
      total: moments.length,
      moments: moments.slice(0, limit),
      ...(tagSettings
        ? {
            tags: tagSettings.map(item => ({
              name: item.name,
              color: item.color,
              sort: item.sort,
            })),
          }
        : {}),
    });
  },
};

const createCardTool: HostTool = {
  name: "create_card",
  risk: "write",
  description: "以 Markdown 正文和可选标签新建卡片，返回 cardId、contentId 与摘要。",
  inputSchema: objectSchema(
    {
      markdown: {
        type: "string",
        minLength: 1,
        description: "卡片正文（Markdown 格式，不能为空）",
      },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "可选标签名称列表，支持层级标签（如 工作/架构）",
      },
    },
    ["markdown"]
  ),
  async execute(input, context: AiToolExecutionContext) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const markdown = text(input, "markdown");
    if (!markdown || !markdown.trim()) {
      return failure("INVALID_PARAMS", "markdown 正文不能为空");
    }
    const parsedTags = parseTagsInput(input.tags);
    if (!parsedTags.ok) {
      return failure("INVALID_PARAMS", parsedTags.message);
    }

    const doc = await parseIncomingMarkdown(markdown);
    context.signal.throwIfAborted();
    const created = await tauri.createQuickCard(
      {
        content: doc.content,
        contracts: doc.contracts,
        count: 0,
        tags: parsedTags.tags,
      },
      scope
    );

    invalidateNoteQueries();

    const plain = richTextPlainText(created.content);
    const title = extractTitleFromMarkdown(markdown) || clampText(plain, 48);
    const excerpt = clampText(plain, 120);

    return ok({
      success: true,
      cardId: created.id,
      contentId: created.contentId,
      card: {
        cardId: created.id,
        contentId: created.contentId,
        tags: created.tags,
        title,
        excerpt,
        markdown,
        wordCount: created.count,
      },
    });
  },
};

const createDiaryMomentTool: HostTool = {
  name: "create_diary_moment",
  risk: "write",
  description:
    "在今天或指定日期发布一条日记碎碎念（支持 Markdown 正文与标签），返回 segmentId、diaryId 和 contentId。新标签会自动加入日记标签库。",
  inputSchema: objectSchema(
    {
      markdown: {
        type: "string",
        minLength: 1,
        description: "日记正文（Markdown 格式，不能为空）",
      },
      date: { type: "string", description: "可选归属日期，格式 YYYY-MM-DD，省略默认今天" },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "可选标签名称列表",
      },
    },
    ["markdown"]
  ),
  async execute(input, context: AiToolExecutionContext) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const markdown = text(input, "markdown");
    if (!markdown || !markdown.trim()) {
      return failure("INVALID_PARAMS", "markdown 正文不能为空");
    }
    const date = parseIsoDay(input.date, formatLocalDay());
    if (!date) {
      return failure("INVALID_PARAMS", "date 必须是合法的 YYYY-MM-DD");
    }
    const parsedTags = parseTagsInput(input.tags);
    if (!parsedTags.ok) {
      return failure("INVALID_PARAMS", parsedTags.message);
    }

    const doc = await parseIncomingMarkdown(markdown);
    context.signal.throwIfAborted();
    const saved = await tauri.diaryAppendSegment(
      {
        date,
        content: doc.content,
        contracts: doc.contracts,
        tags: parsedTags.tags.map(name => ({ name, color: pickPresetColor(name) })),
      },
      scope
    );

    useDiaryStore.getState().syncEntry(saved.entry.id, saved.entry);
    invalidateNoteQueries();
    const segment = saved.entry.segments.find(item => item.id === saved.segmentId);
    if (!segment) {
      return failure("DIARY_CREATE_FAILED", "日记片段创建后未返回结果");
    }

    const finalTags = segment.tags;

    const plain = richTextPlainText(segment.content);
    const excerpt = clampText(plain, 120);

    return ok({
      success: true,
      segmentId: segment.id,
      diaryId: saved.entry.id,
      contentId: segment.contentId,
      date,
      tags: finalTags,
      diaryMoment: {
        segmentId: segment.id,
        diaryId: saved.entry.id,
        contentId: segment.contentId,
        date,
        tags: finalTags,
        excerpt,
        markdown,
        wordCount: segment.wordCount,
      },
    });
  },
};

async function ensureDiaryTagsExist(tags: string[], scope: ContentWriteContext): Promise<void> {
  if (tags.length === 0) return;
  const existing = await tauri.diaryGetTagSettings(scope);
  const known = new Set(existing.map(item => item.name));
  for (const name of tags) {
    if (known.has(name)) continue;
    known.add(name);
    await tauri.diaryUpsertTagSetting({ name, color: pickPresetColor(name) }, scope);
  }
}

async function findDiarySegment(
  segmentId: number,
  signal: AbortSignal
): Promise<{
  entry: DiaryEntry;
  segment: DiaryEntry["segments"][number];
  date: string;
} | null> {
  const entries = await readAllDiaryEntries(signal);
  for (const entry of entries) {
    const segment = (entry.segments ?? []).find(item => item.id === segmentId);
    if (segment) {
      return {
        entry,
        segment,
        date: normalizeDiaryDay(entry.date, segment.createTime),
      };
    }
  }
  return null;
}

const positiveId = (input: Record<string, unknown>, key: string) => {
  const value = integer(input, key);
  return value !== undefined && value > 0 ? value : undefined;
};

const deleteCardTool: HostTool = {
  name: "delete_card",
  risk: "write",
  description:
    "按卡片实体 ID 删除卡片。可用 search_knowledge 查找实体 ID。共用正文的其他实体保留。",
  inputSchema: objectSchema(
    {
      cardId: { type: "integer", minimum: 1, description: "卡片实体 ID，不是 contentId。" },
    },
    ["cardId"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const cardId = positiveId(input, "cardId");
    if (!cardId) return failure("INVALID_PARAMS", "cardId 必须是正整数卡片 ID，不能使用 contentId");
    let title = "";
    try {
      const existing = await tauri.getCardDetail(cardId, scope);
      title = clampText(richTextPlainText(existing.content), 48);
    } catch {
      // 删除本身会校验是否存在
    }
    context.signal.throwIfAborted();
    const changed = await tauri.deleteCard(cardId, scope);
    if (!changed) return failure("NOT_FOUND", "卡片不存在或已删除", { cardId });
    invalidateNoteQueries();
    return ok({ success: true, cardId, title, deleted: true });
  },
};

const setCardPinnedTool: HostTool = {
  name: "set_card_pinned",
  risk: "write",
  description:
    "设置卡片的置顶状态。pinned 为 true 表示置顶，为 false 表示取消置顶；重复设置不会反转状态。" +
    "cardId 是卡片实体 ID，不是正文 contentId，可从 search_knowledge 的 card 类型结果中取得 id。保留正文与标签。",
  inputSchema: objectSchema(
    {
      cardId: { type: "integer", minimum: 1, description: "卡片 ID，不是 contentId。" },
      pinned: { type: "boolean", description: "是否置顶：true 置顶，false 取消置顶。" },
    },
    ["cardId", "pinned"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const cardId = positiveId(input, "cardId");
    if (!cardId) return failure("INVALID_PARAMS", "cardId 必须是正整数卡片 ID，不能使用 contentId");
    if (typeof input.pinned !== "boolean") return failure("INVALID_PARAMS", "pinned 必须是布尔值");
    let prevPinned: boolean | undefined;
    try {
      const existing = await tauri.getCardDetail(cardId, scope);
      prevPinned = Boolean(existing.isTop);
    } catch {
      return failure("NOT_FOUND", "卡片不存在或已删除", { cardId });
    }
    context.signal.throwIfAborted();
    const updated = await tauri.updateCardTop({ id: cardId, isTop: input.pinned }, scope);
    invalidateNoteQueries();
    const title = clampText(richTextPlainText(updated.content), 48);
    return ok(
      {
        success: true,
        card: {
          id: updated.id,
          contentId: updated.contentId,
          title,
          isTop: Boolean(updated.isTop),
          tags: updated.tags,
          updateTime: updated.updateTime,
        },
      },
      prevPinned !== undefined ? { before: { isTop: prevPinned } } : undefined
    );
  },
};

const updateCardTagsTool: HostTool = {
  name: "update_card_tags",
  risk: "write",
  description:
    "整体替换卡片的 tags 标签列表，传 [] 清空标签；自动去除标签首尾空白和重复项，不接受空白标签。" +
    "仅增删部分标签时，先用只读 sql_query 读取该卡片当前 tags，再提交完整列表以保留其他标签。" +
    "标签使用名称字符串，层级标签保留斜杠。cardId 是卡片实体 ID，不是正文 contentId。保留正文与置顶状态。",
  inputSchema: objectSchema(
    {
      cardId: { type: "integer", minimum: 1, description: "卡片 ID，不是 contentId。" },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "更新后的完整标签名称列表，传 [] 清空。",
      },
    },
    ["cardId", "tags"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const cardId = positiveId(input, "cardId");
    if (!cardId) return failure("INVALID_PARAMS", "cardId 必须是正整数卡片 ID，不能使用 contentId");
    if (!Array.isArray(input.tags))
      return failure("INVALID_PARAMS", "tags 必须是标签名称字符串数组");
    const parsed = parseTagsInput(input.tags);
    if (!parsed.ok) return failure("INVALID_PARAMS", parsed.message);
    let prevTags: string[] = [];
    try {
      const existing = await tauri.getCardDetail(cardId, scope);
      prevTags = existing.tags ?? [];
    } catch {
      return failure("NOT_FOUND", "卡片不存在或已删除", { cardId });
    }
    context.signal.throwIfAborted();
    const updated = await tauri.updateCardTags({ id: cardId, tags: parsed.tags }, scope);
    invalidateNoteQueries();
    const title = clampText(richTextPlainText(updated.content), 48);
    return ok(
      {
        success: true,
        card: {
          id: updated.id,
          contentId: updated.contentId,
          title,
          isTop: Boolean(updated.isTop),
          tags: updated.tags,
          updateTime: updated.updateTime,
        },
      },
      { before: { tags: prevTags } }
    );
  },
};

const manageDiarySegmentTool: HostTool = {
  name: "manage_diary_segment",
  risk: "write",
  description:
    "修改已有日记片段的标签（set_tags）、删除指定日记片段（delete）或全局清理某个日记标签（delete_tag）。",
  inputSchema: objectSchema(
    {
      action: {
        type: "string",
        enum: ["set_tags", "delete", "delete_tag"],
        description:
          "操作类型：set_tags 整体替换片段标签；delete 删除片段；delete_tag 全局清理标签。",
      },
      segmentId: {
        type: "integer",
        minimum: 1,
        description: "action 为 set_tags 或 delete 时必填，日记片段 ID。",
      },
      tags: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "action=set_tags 时必填，更新后的完整标签列表（传 [] 清空）。",
      },
      tagName: {
        type: "string",
        minLength: 1,
        description: "action=delete_tag 时必填，要全局清理的标签名。",
      },
    },
    ["action"]
  ),
  async execute(input, context) {
    const scope = await captureContentWriteContext(context.session.databaseName);
    const action = text(input, "action") ?? "";

    if (action === "set_tags") {
      const segmentId = positiveId(input, "segmentId");
      if (!segmentId || !Array.isArray(input.tags)) {
        return failure("INVALID_PARAMS", "set_tags 必须提供正整数 segmentId 与 tags 数组");
      }
      const parsed = parseTagsInput(input.tags);
      if (!parsed.ok) return failure("INVALID_PARAMS", parsed.message);
      const found = await findDiarySegment(segmentId, context.signal);
      if (!found) return failure("NOT_FOUND", `日记片段 ${segmentId} 不存在或已删除`);
      const prevTags = found.segment.tags ?? [];
      await ensureDiaryTagsExist(parsed.tags, scope);
      context.signal.throwIfAborted();
      const updated = await tauri.diaryUpdateTags({ segmentId, tags: parsed.tags }, scope);
      useDiaryStore.getState().syncEntry(updated.id, updated);
      invalidateNoteQueries();
      const nextSegment = updated.segments.find(item => item.id === segmentId);
      const excerpt = clampText(
        richTextPlainText(nextSegment?.content ?? found.segment.content),
        80
      );
      return ok(
        {
          success: true,
          action,
          segmentId,
          diaryId: updated.id,
          contentId: found.segment.contentId,
          date: found.date,
          excerpt,
          tags: nextSegment?.tags ?? parsed.tags,
        },
        { before: { tags: prevTags } }
      );
    }

    if (action === "delete") {
      const segmentId = positiveId(input, "segmentId");
      if (!segmentId) return failure("INVALID_PARAMS", "delete 必须提供正整数 segmentId");
      const found = await findDiarySegment(segmentId, context.signal);
      if (!found) return failure("NOT_FOUND", `日记片段 ${segmentId} 不存在或已删除`);
      const excerpt = clampText(richTextPlainText(found.segment.content), 80);
      context.signal.throwIfAborted();
      const updated = await tauri.diaryDeleteSegment(found.entry.id, segmentId, scope);
      useDiaryStore.getState().syncEntry(found.entry.id, updated);
      invalidateNoteQueries();
      return ok({
        success: true,
        action,
        segmentId,
        diaryId: found.entry.id,
        date: found.date,
        excerpt,
        deleted: true,
        entryDeleted: updated === null,
      });
    }

    if (action === "delete_tag") {
      const tagName = text(input, "tagName")?.trim() ?? "";
      if (!tagName) return failure("INVALID_PARAMS", "delete_tag 必须提供非空 tagName");
      const entries = await readAllDiaryEntries(context.signal);
      let affectedSegments = 0;
      for (const entry of entries) {
        for (const segment of entry.segments ?? []) {
          if ((segment.tags ?? []).includes(tagName)) affectedSegments += 1;
        }
      }
      context.signal.throwIfAborted();
      await tauri.diaryDeleteTagSetting(tagName, scope);
      invalidateNoteQueries();
      return ok({
        success: true,
        action,
        tagName,
        affectedSegments,
        deleted: true,
      });
    }

    return failure("INVALID_PARAMS", `不支持的 action：${action}`);
  },
};

export const NOTE_TOOLS: readonly HostTool[] = [
  queryDiaryTool,
  createCardTool,
  deleteCardTool,
  setCardPinnedTool,
  updateCardTagsTool,
  createDiaryMomentTool,
  manageDiarySegmentTool,
];
