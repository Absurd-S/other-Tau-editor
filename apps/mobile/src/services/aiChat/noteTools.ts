// 移动端 AI 笔记读写工具：与桌面端 MCP 同名同契约（query_diary / create_card / create_diary_moment）。
// 写入类工具标注 risk: "write"，由运行层在执行前触发审批；此处仅做参数校验、Markdown→Slate 转换与落库刷新。

import type { AiToolExecutionContext } from "@tau/ai/contracts";
import * as tauri from "../tauri";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import { pickPresetColor } from "../../features/diary/DiaryTagSheets";
import { useDiaryStore } from "../../features/diary/store/useDiaryStore";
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

function parseTagsInput(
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

function extractTitleFromMarkdown(markdown: string): string {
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

function invalidateSafely(keys: readonly (readonly unknown[])[]) {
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

async function readAllDiaryEntries(signal: AbortSignal): Promise<DiaryEntry[]> {
  const pageSize = 100;
  const entries: DiaryEntry[] = [];
  for (;;) {
    signal.throwIfAborted();
    const page = await tauri.diaryListEntries({ limit: pageSize, offset: entries.length });
    entries.push(...page);
    if (page.length < pageSize) return entries;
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
    const created = await tauri.createQuickCard({
      content: doc.content,
      contracts: doc.contracts,
      count: 0,
      tags: parsedTags.tags,
    });

    invalidateSafely([["cards"], ["card-tags"], ["home", "stats"]]);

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
    const saved = await tauri.diaryAppendSegment({
      date,
      content: doc.content,
      contracts: doc.contracts,
      tags: parsedTags.tags.map(name => ({ name, color: pickPresetColor(name) })),
    });

    useDiaryStore.getState().syncEntry(saved.entry.id, saved.entry);
    invalidateSafely([["diary"], ["home", "stats"]]);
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

export const NOTE_TOOLS: readonly HostTool[] = [
  queryDiaryTool,
  createCardTool,
  createDiaryMomentTool,
];
