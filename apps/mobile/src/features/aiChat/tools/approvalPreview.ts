import { useToolsI18n } from "../tools.i18n";
import type { ToolMessageKey } from "../tools.messages";
// 确认卡的字段：把写入工具的入参翻译成可读摘要与修改前旧值。
// 实体名、目录路径、旧值与影响范围需要查一次本机数据；未知工具回落展示入参顶层字段。

import { useQuery } from "@tanstack/react-query";
import * as tauri from "../../../services/tauri";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../../services/content-write-context";
import { activeDatabase } from "../../../services/database-runtime";
import { resolveContentOwner } from "../../../services/aiChat/readTools";
import { readAllDiaryEntries, readAllProjects } from "../../../services/aiChat/noteQueries";
import { eventView, todoView } from "../../../services/aiChat/taskTools";
import {
  describeRecurrenceRule,
  dateOnlyReminder,
  formatReminderOffsets,
  taskOperationSummary,
  type RecurrenceRuleInput,
} from "../../../services/aiChat/taskLabels";
import {
  getGroupDeletePreview,
  resolveTaskNoteLink,
} from "../../../services/aiChat/taskCompletionTools";
import { checkTaskUndoConflict, getTaskOperation } from "../../../services/aiChat/taskOperationLog";
import { getContentApprovalPlan } from "../../../services/aiChat/contentEditTools";
import { inspectHttpTarget, maskHttpHeaderValue } from "../../../services/aiChat/networkTools";
import type { ContentDiffPreviewData, HttpRequestPreviewData } from "./Batch2ApprovalViews";
import { computeRemainMs, formatClock } from "../../pomodoro/timer";
import type { ProjectItem } from "../../../types";
import { clampText, richTextPlainText } from "../../../utils/richTextText";
import { formatCount, formatDue, formatEventRange, num, str } from "./format";

type Data = Record<string, unknown>;

export interface PreviewField {
  id: string;
  label: string;
  value: string;
  /** 修改前的值（划掉显示） */
  before?: string;
  /** 视觉强调：原位置删除线 / 新位置主色高亮 */
  tone?: "strike" | "accent";
  /** 单标签彩色药丸（如日记全局删标签） */
  tagPill?: string;
  /** 标签集合 Diff（用于 update_*_tags / manage_diary_segment set_tags） */
  tagDiff?: { before?: string[]; after: string[] };
  /** 目录/日历彩色圆点 */
  dotColor?: string;
}

export interface LinkPairPreview {
  from: { type?: string; title: string };
  to: { type?: string; title: string };
  removing?: boolean;
}

export interface ApprovalPreview {
  fields: PreviewField[];
  blocked?: boolean;
  /** 需要用户特别注意的后果（连同子待办一起删除、替换进行中番茄、影响多条日记等） */
  warning?: string;
  /** 笔记/文章/项目文档/日记草稿：以富文本渲染预览，不暴露原始 Markdown */
  noteDraft?: {
    markdown: string;
    tags: string[];
    date?: string;
    title?: string;
    path?: string;
  };
  /** 双向连接预览（两份内容端点） */
  linkPair?: LinkPairPreview;
  /** 正文 Diff 审批预览（apply_content_edit_operations） */
  contentDiff?: ContentDiffPreviewData;
  /** HTTP 外部请求审批预览（http_fetch） */
  httpRequest?: HttpRequestPreviewData;
  /** 是否允许显示「本次对话不再询问」 */
  allowSession?: boolean;
  /** 覆盖「本次对话不再询问」展示对象（如 GET api.github.com） */
  sessionLabel?: string;
  /** 覆盖副标题文案 */
  subtitle?: string;
  /** 覆盖主确认按钮文案 */
  primaryLabel?: string;
  /** 覆盖危险态（如 baseHash 漂移） */
  dangerOverride?: boolean;
}

const TODO_TOOLS = new Set([
  "update_todo",
  "set_todo_completed",
  "delete_todo",
  "set_todo_recurrence",
  "update_todo_occurrence",
]);
const EVENT_TOOLS = new Set(["update_calendar_event", "delete_calendar_event"]);
const CARD_META_TOOLS = new Set(["delete_card", "set_card_pinned", "update_card_tags"]);
const ARTICLE_META_TOOLS = new Set([
  "delete_article",
  "update_article_title",
  "set_article_pinned",
  "update_article_tags",
]);
const PROJECT_TOOLS = new Set([
  "manage_project",
  "create_project_document",
  "update_project_document_title",
  "update_project_document_tags",
  "delete_project_document",
  "link_to_project",
  "move_project_document",
]);
const LINK_TOOLS = new Set(["add_content_link", "remove_content_link"]);

async function loadTodo(taskRef: number, databaseName: string) {
  const scope = await captureContentWriteContext(databaseName);
  const item = await tauri.todoGetItemById(taskRef, scope);
  if (!item) return null;
  const groups = item.isArchived
    ? await tauri.todoAssistantGroups(scope)
    : await tauri.todoListGroups();
  const siblings = await tauri.todoListItems({ groupId: item.groupId });
  assertContentWriteContext(scope);
  return {
    view: todoView(item, new Map(groups.map(group => [group.id, group.title]))),
    children: siblings.filter(value => value.parentId === item.id).length,
  };
}

function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === "string")
    .map(tag => tag.trim().replace(/^#+/, "").trim())
    .filter(Boolean);
}

function formatPriorityLabel(priority: unknown, t: (key: ToolMessageKey) => string): string | null {
  if (priority === "none") return t("priority.none");
  if (priority === "low") return t("priority.low");
  if (priority === "medium") return t("priority.medium");
  if (priority === "high") return t("priority.high");
  return null;
}

function formatTagsLabel(tags: unknown): string | null {
  const list = cleanTags(tags);
  return list.length > 0 ? list.map(tag => `#${tag}`).join(" ") : null;
}

function buildField(
  id: string,
  label: string,
  value: string | null | undefined,
  before?: string | null
): PreviewField[] {
  if (!value) return [];
  return [{ id, label, value, ...(before && before !== value ? { before } : {}) }];
}

function genericFields(input: Data): PreviewField[] {
  return Object.entries(input)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .slice(0, 6)
    .map(([key, value]) => {
      const text = typeof value === "object" ? JSON.stringify(value) : String(value);
      return { id: key, label: key, value: text.length > 80 ? `${text.slice(0, 80)}…` : text };
    });
}

function countDescendants(rootId: number, itemsMap: Map<number, ProjectItem>): number {
  const seen = new Set<number>([rootId]);
  const stack = [...(itemsMap.get(rootId)?.children ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const children = itemsMap.get(current)?.children;
    if (children) stack.push(...children);
  }
  return seen.size - 1;
}

function formatPath(
  projectTitle: string | undefined,
  parentTitle: string | undefined,
  parentId: number
) {
  const root = projectTitle || "项目";
  if (parentId === 0) return `${root} / 根目录`;
  return parentTitle ? `${root} / ${parentTitle}` : `${root} / #${parentId}`;
}

export function useApprovalPreview(
  toolName: string,
  input: Data,
  executionId?: string
): ApprovalPreview | null {
  const context = useToolsI18n();
  const { t, locale } = context;
  const databaseName = activeDatabase();
  const field = (id: ToolMessageKey, value: string | null | undefined, before?: string | null) =>
    buildField(id, t(id), value, before);

  const unavailable = (warning = t("approval.previewUnavailable")): ApprovalPreview => ({
    fields: [],
    blocked: true,
    warning,
    allowSession: false,
  });
  const approvalKey = ["ai-chat", "approval", databaseName, executionId];
  const editingGroup =
    toolName === "manage_task_directory" &&
    input.kind === "todo-list" &&
    (input.action === "update" || input.action === "archive");
  const rawTaskRef = str(input.taskRef) ?? "";
  const docTaskMatch = /^doc:(\d+):(.+)$/.exec(rawTaskRef);
  const taskRef = docTaskMatch ? NaN : Number(rawTaskRef);
  const eventId = Number(str(input.eventId));
  const cardId = num(input.cardId);
  const articleId = num(input.articleId);
  const projectId = num(input.projectId);
  const targetProjectId = num(input.targetProjectId);
  const fromContentId = num(input.fromContentId);
  const toContentId = num(input.toContentId);
  const targetObj =
    input.target && typeof input.target === "object" && !Array.isArray(input.target)
      ? (input.target as Data)
      : null;
  const bindTodoId = targetObj?.kind === "todo" ? num(targetObj.todoId) : undefined;
  const bindEventId = targetObj?.kind === "event" ? num(targetObj.eventId) : undefined;

  const todo = useQuery({
    queryKey: [...approvalKey, "todo", taskRef],
    queryFn: () => loadTodo(taskRef, databaseName),
    enabled: TODO_TOOLS.has(toolName) && Number.isSafeInteger(taskRef),
    staleTime: 5_000,
  });
  const docTask = useQuery({
    queryKey: [...approvalKey, "doc-task", rawTaskRef],
    queryFn: async () => {
      if (!docTaskMatch) return null;
      const contentId = Number(docTaskMatch[1]);
      const taskId = docTaskMatch[2];
      const all = await tauri.docTasksList();
      return all.find(d => d.contentId === contentId && d.taskId === taskId) ?? null;
    },
    enabled: toolName === "set_todo_completed" && Boolean(docTaskMatch),
    staleTime: 5_000,
  });
  const event = useQuery({
    queryKey: [...approvalKey, "event", eventId],
    queryFn: async () => eventView(await tauri.calendarEventGetById(eventId)),
    enabled: EVENT_TOOLS.has(toolName) && Number.isSafeInteger(eventId),
    staleTime: 5_000,
  });
  const groups = useQuery({
    queryKey: [...approvalKey, "todo-groups", editingGroup],
    queryFn: async () =>
      editingGroup
        ? tauri.todoAssistantGroups(await captureContentWriteContext(databaseName))
        : tauri.todoListGroups(),
    enabled:
      toolName === "create_todo" ||
      editingGroup ||
      (toolName === "manage_task_relation" && input.action === "convert_event_to_todo"),
    staleTime: 30_000,
  });
  const calendars = useQuery({
    queryKey: [...approvalKey, "calendars"],
    queryFn: tauri.calendarGetAll,
    enabled:
      toolName === "create_calendar_event" ||
      (toolName === "manage_task_directory" &&
        input.kind === "calendar" &&
        (input.action === "update" || input.action === "archive")),
    staleTime: 30_000,
  });

  const relationTodoId = num(input.todoId);
  const relationContentId = num(input.contentId);
  const relationEventId = num(input.eventId);
  const relationState = useQuery({
    queryKey: [
      ...approvalKey,
      "task-relation",
      str(input.action),
      relationTodoId,
      relationContentId,
      relationEventId,
      num(input.linkId),
    ],
    queryFn: async () => {
      const scope = await captureContentWriteContext(databaseName);
      if (input.action === "detach_note") {
        const linkId = num(input.linkId);
        const link = linkId
          ? await resolveTaskNoteLink(scope, linkId, relationTodoId ?? undefined)
          : undefined;
        return { todoItem: link?.todo, owner: link?.note, calEvent: null };
      }
      const [todoItem, owner, calEvent] = await Promise.all([
        relationTodoId ? tauri.todoGetItemById(relationTodoId, scope) : null,
        relationContentId && input.action === "attach_note"
          ? resolveContentOwner(databaseName, relationContentId)
          : undefined,
        relationEventId ? tauri.calendarEventGetById(relationEventId) : null,
      ]);
      assertContentWriteContext(scope);
      return { todoItem, owner, calEvent };
    },
    enabled: toolName === "manage_task_relation",
    staleTime: 5_000,
  });

  const undoOpId = str(input.operationId);
  const undoOpState = useQuery({
    queryKey: [...approvalKey, "undo-op", undoOpId],
    queryFn: async () => {
      if (!undoOpId) return null;
      const scope = await captureContentWriteContext(databaseName);
      const record = getTaskOperation(scope, undoOpId);
      if (!record) return null;
      const conflict = await checkTaskUndoConflict(record, scope);
      assertContentWriteContext(scope);
      return { record, conflict };
    },
    enabled: toolName === "undo_task_operation" && !!undoOpId,
    staleTime: 0,
  });

  const pomodoroState = useQuery({
    queryKey: [...approvalKey, "pomodoro", bindTodoId, bindEventId],
    queryFn: async () => {
      const [presets, active, boundTodo, boundEvent] = await Promise.all([
        tauri.pomodoroListPresets(),
        tauri.pomodoroGetActiveSession(),
        bindTodoId ? tauri.todoGetItemById(bindTodoId).catch(() => null) : Promise.resolve(null),
        bindEventId
          ? tauri.calendarEventGetById(bindEventId).catch(() => null)
          : Promise.resolve(null),
      ]);
      return {
        presets,
        active,
        boundTitle: boundTodo?.title ?? boundEvent?.title ?? undefined,
      };
    },
    enabled: toolName === "pomodoro_control",
    staleTime: 3_000,
  });

  const cardDetail = useQuery({
    queryKey: [...approvalKey, "card", cardId],
    queryFn: () => tauri.getCardDetail(cardId!).catch(() => null),
    enabled: CARD_META_TOOLS.has(toolName) && !!cardId,
    staleTime: 5_000,
  });

  const articleDetail = useQuery({
    queryKey: [...approvalKey, "article", articleId],
    queryFn: () => tauri.articleGet(articleId!).catch(() => null),
    enabled: ARTICLE_META_TOOLS.has(toolName) && !!articleId,
    staleTime: 5_000,
  });

  const diaryState = useQuery({
    queryKey: [
      ...approvalKey,
      "diary",
      str(input.action),
      num(input.segmentId),
      str(input.tagName),
    ],
    queryFn: async ({ signal }) => {
      const entries = await readAllDiaryEntries(signal);
      const segmentId = num(input.segmentId);
      const tagName = str(input.tagName)?.trim() ?? "";
      let foundSegment: { date: string; excerpt: string; tags: string[] } | null = null;
      let tagMatches = 0;
      for (const entry of entries) {
        for (const seg of entry.segments ?? []) {
          if (segmentId && seg.id === segmentId) {
            foundSegment = {
              date: entry.date,
              excerpt: clampText(richTextPlainText(seg.content), 60),
              tags: seg.tags ?? [],
            };
          }
          if (tagName && (seg.tags ?? []).includes(tagName)) {
            tagMatches += 1;
          }
        }
      }
      return { foundSegment, tagMatches };
    },
    enabled: toolName === "manage_diary_segment",
    staleTime: 5_000,
  });

  const linkOwners = useQuery({
    queryKey: [...approvalKey, "content-link", fromContentId, toContentId],
    queryFn: async () => {
      const db = activeDatabase();
      const [from, to] = await Promise.all([
        fromContentId ? resolveContentOwner(db, fromContentId) : Promise.resolve(undefined),
        toContentId ? resolveContentOwner(db, toContentId) : Promise.resolve(undefined),
      ]);
      return { from, to };
    },
    enabled: LINK_TOOLS.has(toolName) && !!fromContentId && !!toContentId,
    staleTime: 5_000,
  });

  const sourceType = str(input.sourceType);
  const sourceId = num(input.sourceId);
  const projectContext = useQuery({
    queryKey: [
      ...approvalKey,
      "project",
      toolName,
      projectId,
      targetProjectId,
      sourceType,
      sourceId,
    ],
    queryFn: async ({ signal }) => {
      const [sourceProject, targetProject, allProjects, items, linkedCard, linkedArticle] =
        await Promise.all([
          projectId ? tauri.projectGet(projectId).catch(() => null) : Promise.resolve(null),
          targetProjectId && targetProjectId !== projectId
            ? tauri.projectGet(targetProjectId).catch(() => null)
            : Promise.resolve(null),
          toolName === "delete_project_document" ? readAllProjects(signal) : Promise.resolve([]),
          tauri.projectItemList(),
          toolName === "link_to_project" && sourceType === "card" && sourceId
            ? tauri.getCardDetail(sourceId).catch(() => null)
            : Promise.resolve(null),
          toolName === "link_to_project" && sourceType === "article" && sourceId
            ? tauri.articleGet(sourceId).catch(() => null)
            : Promise.resolve(null),
        ]);
      return {
        sourceProject,
        targetProject: targetProjectId === projectId ? sourceProject : targetProject,
        allProjects,
        itemsMap: new Map(items.map(item => [item.id, item])),
        linkedCard,
        linkedArticle,
      };
    },
    enabled: PROJECT_TOOLS.has(toolName),
    staleTime: 5_000,
  });

  const patch = (input.patch ?? {}) as Data;

  if (
    (toolName === "manage_diary_segment" && diaryState.isError) ||
    (PROJECT_TOOLS.has(toolName) && projectContext.isError) ||
    (toolName === "pomodoro_control" && pomodoroState.isError)
  ) {
    return { fields: genericFields(input), warning: t("preview.impactUnknown"), blocked: true };
  }

  if (TODO_TOOLS.has(toolName) && !(toolName === "set_todo_completed" && docTaskMatch)) {
    if (todo.isPending && todo.fetchStatus !== "idle") return null;
    if (!todo.data || todo.isError) return unavailable();
    if (input.revision !== undefined && input.revision !== todo.data.view.revision)
      return unavailable(t("approval.taskChanged"));
  }
  if (EVENT_TOOLS.has(toolName)) {
    if (event.isPending && event.fetchStatus !== "idle") return null;
    if (!event.data || event.isError) return unavailable();
    if (input.revision !== undefined && input.revision !== event.data.revision)
      return unavailable(t("approval.taskChanged"));
  }

  switch (toolName) {
    case "create_card":
    case "create_diary_moment": {
      const rawTags = cleanTags(input.tags);
      const rawDate = toolName === "create_diary_moment" ? str(input.date)?.trim() : undefined;
      return {
        fields: [],
        noteDraft: {
          markdown: str(input.markdown) ?? "",
          tags: rawTags,
          ...(rawDate ? { date: rawDate } : {}),
        },
      };
    }

    case "create_article": {
      const rawTags = cleanTags(input.tags);
      const title = str(input.title)?.trim();
      return {
        fields: [],
        noteDraft: {
          title,
          markdown: str(input.markdown) ?? "",
          tags: rawTags,
        },
      };
    }

    case "create_project_document": {
      if (projectContext.isPending && projectContext.fetchStatus !== "idle") return null;
      const rawTags = cleanTags(input.tags);
      const parentId = num(input.parentId) ?? 0;
      const projectTitle = projectContext.data?.sourceProject?.title;
      const parentTitle =
        parentId > 0 ? projectContext.data?.itemsMap.get(parentId)?.title : undefined;
      const path = formatPath(projectTitle, parentTitle, parentId);
      const markdown = str(input.markdown) ?? "";
      return {
        fields: [],
        noteDraft: {
          title: str(input.title)?.trim(),
          path,
          markdown,
          tags: rawTags,
        },
      };
    }

    case "pomodoro_control": {
      if (pomodoroState.isPending && pomodoroState.fetchStatus !== "idle") return null;
      const action = str(input.action) ?? "";
      const presets = pomodoroState.data?.presets ?? [];
      const active = pomodoroState.data?.active ?? null;
      const presetId = num(input.presetId);
      const preset = presetId ? presets.find(item => item.id === presetId) : undefined;
      const activePreset = active ? presets.find(item => item.id === active.presetId) : undefined;
      const boundTitle = pomodoroState.data?.boundTitle;

      if (action === "start") {
        const durationLabel = preset
          ? preset.mode === "countup"
            ? t("pomodoro.modeCountup")
            : preset.rounds > 1
              ? `${t("pomodoro.durationMin", { min: preset.durationMin })} · ${t("pomodoro.roundsMeta", { rounds: preset.rounds, breakMin: preset.breakMin })}`
              : t("pomodoro.durationMin", { min: preset.durationMin })
          : undefined;
        let activeWarning: string | undefined;
        if (active) {
          const activeName = activePreset?.name ?? `#${active.presetId}`;
          const remain = computeRemainMs(active, Date.now());
          activeWarning =
            remain !== null
              ? t("pomodoro.activeWarningWithRemain", {
                  name: activeName,
                  remain: formatClock(remain),
                })
              : t("pomodoro.activeWarning", { name: activeName });
        }
        return {
          fields: [
            ...field("field.preset", preset?.name ?? (presetId ? `#${presetId}` : undefined)),
            ...field("field.duration", durationLabel),
            ...field("field.bind", boundTitle),
          ],
          warning: activeWarning,
          blocked: Boolean(active),
        };
      }

      if (action === "bind") {
        return {
          fields: [
            ...field("field.preset", activePreset?.name),
            ...field("field.bind", input.target === null ? t("pomodoro.unbind") : boundTitle),
          ],
        };
      }

      if (
        action === "pause" ||
        action === "resume" ||
        action === "stop" ||
        action === "skip_break" ||
        action === "advance"
      ) {
        return {
          fields: [
            ...field(
              "field.preset",
              activePreset?.name ?? (active ? `#${active.presetId}` : undefined)
            ),
            ...field("field.bind", active?.boundTitle ?? undefined),
          ],
        };
      }

      if (action === "create_preset") {
        const mode = input.mode === "countup" ? "countup" : "countdown";
        const durationMin = num(input.durationMin);
        return {
          fields: [
            ...field("field.preset", str(input.name)?.trim()),
            ...field(
              "field.mode",
              mode === "countup" ? t("pomodoro.modeCountup") : t("pomodoro.modeCountdown")
            ),
            ...field(
              "field.duration",
              mode === "countdown" && durationMin
                ? t("pomodoro.durationMin", { min: durationMin })
                : undefined
            ),
          ],
        };
      }

      if (action === "update_preset") {
        const nextName = str(input.name)?.trim();
        const nextMin = num(input.durationMin);
        return {
          fields: [
            ...field("field.preset", nextName ?? preset?.name, preset?.name),
            ...(nextMin
              ? field(
                  "field.duration",
                  t("pomodoro.durationMin", { min: nextMin }),
                  preset ? t("pomodoro.durationMin", { min: preset.durationMin }) : undefined
                )
              : []),
          ],
        };
      }

      if (action === "archive_preset" || action === "delete_preset") {
        return {
          fields: [
            ...field("field.preset", preset?.name ?? (presetId ? `#${presetId}` : undefined)),
            ...field(
              "field.duration",
              preset && preset.mode === "countdown"
                ? t("pomodoro.durationMin", { min: preset.durationMin })
                : preset
                  ? t("pomodoro.modeCountup")
                  : undefined
            ),
          ],
          warning: action === "delete_preset" ? t("pomodoro.deletePresetWarning") : undefined,
        };
      }
      return { fields: genericFields(input) };
    }

    case "delete_card":
    case "set_card_pinned":
    case "update_card_tags": {
      if (cardDetail.isPending && cardDetail.fetchStatus !== "idle") return null;
      const card = cardDetail.data;
      const cardLabel = card
        ? clampText(richTextPlainText(card.content), 48) || `#${card.id}`
        : cardId
          ? `#${cardId}`
          : undefined;
      if (toolName === "delete_card") {
        return {
          fields: [
            ...field("field.card", cardLabel),
            ...field("field.tags", formatTagsLabel(card?.tags)),
          ],
        };
      }
      if (toolName === "set_card_pinned") {
        const nextPinned = input.pinned === true;
        return {
          fields: [
            ...field("field.card", cardLabel),
            ...field(
              "field.status",
              t(nextPinned ? "preview.pinned" : "preview.unpinned"),
              card ? t(card.isTop ? "preview.pinned" : "preview.unpinned") : undefined
            ),
          ],
        };
      }
      return {
        fields: [
          ...field("field.card", cardLabel),
          {
            id: "field.tags",
            label: t("field.tags"),
            value: formatTagsLabel(input.tags) ?? t("field.noTags"),
            tagDiff: { before: card?.tags, after: cleanTags(input.tags) },
          },
        ],
      };
    }

    case "delete_article":
    case "update_article_title":
    case "set_article_pinned":
    case "update_article_tags": {
      if (articleDetail.isPending && articleDetail.fetchStatus !== "idle") return null;
      const article = articleDetail.data;
      const articleTitle = article?.title ?? (articleId ? `#${articleId}` : undefined);
      if (toolName === "delete_article") {
        return {
          fields: [
            ...field("field.article", articleTitle),
            ...field("field.tags", formatTagsLabel(article?.tags)),
          ],
        };
      }
      if (toolName === "update_article_title") {
        return {
          fields: [...field("field.title", str(input.title)?.trim(), article?.title)],
        };
      }
      if (toolName === "set_article_pinned") {
        const nextPinned = input.pinned === true;
        return {
          fields: [
            ...field("field.article", articleTitle),
            ...field(
              "field.status",
              t(nextPinned ? "preview.pinned" : "preview.unpinned"),
              article ? t(article.isTop ? "preview.pinned" : "preview.unpinned") : undefined
            ),
          ],
        };
      }
      return {
        fields: [
          ...field("field.article", articleTitle),
          {
            id: "field.tags",
            label: t("field.tags"),
            value: formatTagsLabel(input.tags) ?? t("field.noTags"),
            tagDiff: { before: article?.tags, after: cleanTags(input.tags) },
          },
        ],
      };
    }

    case "manage_diary_segment": {
      if (diaryState.isPending && diaryState.fetchStatus !== "idle") return null;
      const action = str(input.action) ?? "";
      const seg = diaryState.data?.foundSegment;
      if (action === "delete_tag") {
        const tagName = str(input.tagName)?.trim() ?? "";
        const affected = diaryState.data?.tagMatches ?? 0;
        return {
          fields: [
            ...(tagName
              ? [{ id: "field.tags", label: t("field.tags"), value: tagName, tagPill: tagName }]
              : []),
            ...(affected > 0
              ? field(
                  "field.impact",
                  t("count.moments", { count: affected, number: formatCount(affected, locale) })
                )
              : []),
          ],
          warning:
            affected > 0
              ? t("preview.diaryDeleteTagWarning", {
                  count: affected,
                  number: formatCount(affected, locale),
                })
              : undefined,
        };
      }
      if (action === "set_tags") {
        return {
          fields: [
            ...field(
              "field.diary",
              seg ? `${seg.date} · ${seg.excerpt}` : `#${num(input.segmentId) ?? ""}`
            ),
            {
              id: "field.tags",
              label: t("field.tags"),
              value: formatTagsLabel(input.tags) ?? t("field.noTags"),
              tagDiff: { before: seg?.tags, after: cleanTags(input.tags) },
            },
          ],
        };
      }
      return {
        fields: [
          ...field(
            "field.diary",
            seg ? `${seg.date} · ${seg.excerpt}` : `#${num(input.segmentId) ?? ""}`
          ),
          ...field("field.tags", formatTagsLabel(seg?.tags)),
        ],
      };
    }

    case "add_content_link":
    case "remove_content_link": {
      if (linkOwners.isPending && linkOwners.fetchStatus !== "idle") return null;
      const from = linkOwners.data?.from;
      const to = linkOwners.data?.to;
      return {
        fields: [],
        linkPair: {
          from: { type: from?.type, title: from?.title || `#${fromContentId ?? ""}` },
          to: { type: to?.type, title: to?.title || `#${toContentId ?? ""}` },
          removing: toolName === "remove_content_link",
        },
      };
    }

    case "manage_project": {
      if (projectContext.isPending && projectContext.fetchStatus !== "idle") return null;
      const action = str(input.action) ?? "";
      const proj = projectContext.data?.sourceProject;
      if (action === "create") {
        return {
          fields: [
            ...field("field.project", str(input.title)?.trim()),
            ...field("field.description", str(input.description)?.trim()),
          ],
        };
      }
      if (action === "delete") {
        const count = proj?.itemCount ?? 0;
        return {
          fields: [...field("field.project", proj?.title ?? `#${projectId ?? ""}`)],
          warning:
            count > 0
              ? t("preview.projectDeleteWarning", {
                  count,
                  number: formatCount(count, locale),
                })
              : undefined,
        };
      }
      if (action === "update") {
        return {
          fields: [
            ...field("field.project", str(input.title)?.trim() ?? proj?.title, proj?.title),
            ...(input.description !== undefined
              ? field("field.description", str(input.description)?.trim() || "—", proj?.descText)
              : []),
          ],
        };
      }
      if (action === "set_pinned") {
        const nextPinned = input.pinned === true;
        return {
          fields: [
            ...field("field.project", proj?.title ?? `#${projectId ?? ""}`),
            ...field(
              "field.status",
              t(nextPinned ? "preview.pinned" : "preview.unpinned"),
              proj ? t(proj.pinned ? "preview.pinned" : "preview.unpinned") : undefined
            ),
          ],
        };
      }
      if (action === "set_archived") {
        const nextArchived = input.archived === true;
        return {
          fields: [
            ...field("field.project", proj?.title ?? `#${projectId ?? ""}`),
            ...field(
              "field.status",
              t(nextArchived ? "preview.archived" : "preview.active"),
              proj ? t(proj.archived ? "preview.archived" : "preview.active") : undefined
            ),
          ],
        };
      }
      return { fields: genericFields(input) };
    }

    case "update_project_document_title":
    case "update_project_document_tags": {
      if (projectContext.isPending && projectContext.fetchStatus !== "idle") return null;
      const docId = num(input.documentId);
      const doc = docId ? projectContext.data?.itemsMap.get(docId) : undefined;
      if (toolName === "update_project_document_title") {
        return {
          fields: [...field("field.document", str(input.title)?.trim(), doc?.title)],
        };
      }
      return {
        fields: [
          ...field("field.document", doc?.title ?? (docId ? `#${docId}` : undefined)),
          {
            id: "field.tags",
            label: t("field.tags"),
            value: formatTagsLabel(input.tags) ?? t("field.noTags"),
            tagDiff: { before: doc?.tags, after: cleanTags(input.tags) },
          },
        ],
      };
    }

    case "delete_project_document": {
      if (projectContext.isPending && projectContext.fetchStatus !== "idle") return null;
      const docId = num(input.documentId);
      const parentId = num(input.parentId) ?? 0;
      const itemsMap = projectContext.data?.itemsMap;
      const allProjects = projectContext.data?.allProjects ?? [];
      const doc = docId ? itemsMap?.get(docId) : undefined;
      const parentTitle = parentId > 0 ? itemsMap?.get(parentId)?.title : undefined;
      const path = formatPath(projectContext.data?.sourceProject?.title, parentTitle, parentId);
      // 共享父目录被摘除时所有包含该父目录的项目会同步摘除，因此按真实剩余挂载边判断而非仅看 projects.length
      const remainingRootMounts = doc
        ? allProjects.filter(
            p => p.children.includes(doc.id) && !(parentId === 0 && p.id === projectId)
          ).length
        : 0;
      const remainingParentMounts = doc
        ? doc.parents.filter(p => parentId === 0 || p !== parentId).length
        : 0;
      const stillMountedElsewhere = remainingRootMounts > 0 || remainingParentMounts > 0;
      const descendantCount = doc && itemsMap ? countDescendants(doc.id, itemsMap) : 0;
      const warning = stillMountedElsewhere
        ? t("preview.projectDocSharedMount")
        : descendantCount > 0
          ? `${t("preview.projectDocLastMount")}；${t("preview.projectDocHasChildren", { count: descendantCount, number: formatCount(descendantCount, locale) })}`
          : t("preview.projectDocLastMount");
      return {
        fields: [
          ...field("field.document", doc?.title ?? (docId ? `#${docId}` : undefined)),
          ...field("field.parent", path),
        ],
        warning,
      };
    }

    case "link_to_project": {
      if (projectContext.isPending && projectContext.fetchStatus !== "idle") return null;
      const parentId = num(input.parentId) ?? 0;
      const itemsMap = projectContext.data?.itemsMap;
      const parentTitle = parentId > 0 ? itemsMap?.get(parentId)?.title : undefined;
      const destPath = formatPath(projectContext.data?.sourceProject?.title, parentTitle, parentId);
      let sourceLabel: string | undefined;
      if (sourceType === "document" && sourceId) {
        sourceLabel = itemsMap?.get(sourceId)?.title ?? `#${sourceId}`;
      } else if (sourceType === "article") {
        sourceLabel =
          projectContext.data?.linkedArticle?.title ?? (sourceId ? `#${sourceId}` : undefined);
      } else if (sourceType === "card") {
        const card = projectContext.data?.linkedCard;
        sourceLabel = card
          ? clampText(richTextPlainText(card.content), 42) || `#${card.id}`
          : sourceId
            ? `#${sourceId}`
            : undefined;
      }
      return {
        fields: [...field("field.source", sourceLabel), ...field("field.target", destPath)],
      };
    }

    case "move_project_document": {
      if (projectContext.isPending && projectContext.fetchStatus !== "idle") return null;
      const parentId = num(input.parentId) ?? 0;
      const targetDocId = num(input.targetDocumentId) ?? 0;
      const placement = str(input.placement) ?? "inside";
      const itemsMap = projectContext.data?.itemsMap;
      const fromPath = formatPath(
        projectContext.data?.sourceProject?.title,
        parentId > 0 ? itemsMap?.get(parentId)?.title : undefined,
        parentId
      );
      const targetProjTitle = projectContext.data?.targetProject?.title;
      const anchorTitle = targetDocId > 0 ? itemsMap?.get(targetDocId)?.title : undefined;
      let toPath: string;
      if (placement === "inside") {
        toPath = t("preview.placementInside", {
          path: formatPath(targetProjTitle, anchorTitle, targetDocId),
        });
      } else {
        const anchorText = anchorTitle
          ? `${targetProjTitle ?? ""} / ${anchorTitle}`
          : `#${targetDocId}`;
        toPath = t(placement === "before" ? "preview.placementBefore" : "preview.placementAfter", {
          anchor: anchorText,
        });
      }
      return {
        fields: [
          ...field("field.document", str(input.documentTitle)?.trim()),
          { id: "field.fromPath", label: t("field.fromPath"), value: fromPath, tone: "strike" },
          { id: "field.toPath", label: t("field.toPath"), value: toPath, tone: "accent" },
        ],
      };
    }

    case "create_todo": {
      const groupId = Number(str(input.groupId));
      const usable = groups.data?.filter(group => !group.isArchived && !group.isSystem);
      const group = str(input.groupId)
        ? groups.data?.find(item => item.id === groupId)
        : (usable?.[0] ?? groups.data?.[0]);
      const remOffsets = Array.isArray(input.reminderOffsets)
        ? input.reminderOffsets.filter((v): v is number => typeof v === "number")
        : [];
      const recInput =
        input.recurrence && typeof input.recurrence === "object"
          ? (input.recurrence as Partial<RecurrenceRuleInput>)
          : undefined;
      return {
        fields: [
          ...field("field.title", str(input.title)),
          ...field("field.due", formatDue(input.dueAt, context)),
          ...field("field.priority", formatPriorityLabel(input.priority, t)),
          ...field("field.tags", formatTagsLabel(input.tags)),
          ...field("field.group", group?.title),
          ...(recInput?.type
            ? field("task.recurrence", describeRecurrenceRule(recInput, context))
            : []),
          ...(remOffsets.length
            ? field(
                "task.reminder",
                formatReminderOffsets(
                  remOffsets,
                  context,
                  dateOnlyReminder(input.dueAt, !!recInput)
                )
              )
            : []),
        ],
      };
    }

    case "update_todo":
    case "set_todo_completed":
    case "delete_todo": {
      if (toolName === "set_todo_completed" && docTaskMatch) {
        if (docTask.isPending && docTask.fetchStatus !== "idle") return null;
        const foundDoc = docTask.data;
        if (!foundDoc || docTask.isError) return unavailable();
        const nextStatus = input.completed === false ? t("task.occActive") : t("task.occCompleted");
        return {
          fields: [
            ...field("field.title", foundDoc?.title || `#${docTaskMatch[2]}`),
            ...field("field.sourceNote", foundDoc?.sourceTitle),
            ...field("field.status", nextStatus),
          ],
        };
      }
      if (!todo.data) return unavailable();
      const { view, children } = todo.data;
      if (toolName === "update_todo") {
        const nextDue = patch.dueAt === null ? t("field.noDue") : formatDue(patch.dueAt, context);
        return {
          fields: [
            ...field("field.title", str(patch.title) ?? view.title, view.title),
            ...(patch.dueAt !== undefined
              ? field("field.due", nextDue, formatDue(view.dueAt, context) ?? t("field.noDue"))
              : field("field.due", formatDue(view.dueAt, context))),
            ...(patch.priority !== undefined
              ? field(
                  "field.priority",
                  formatPriorityLabel(patch.priority, t),
                  formatPriorityLabel(view.priority, t)
                )
              : []),
            ...(patch.tags !== undefined
              ? field(
                  "field.tags",
                  formatTagsLabel(patch.tags) ?? t("field.noTags"),
                  formatTagsLabel(view.tags)
                )
              : []),
            ...(Array.isArray(patch.reminderOffsets)
              ? field(
                  "task.reminder",
                  formatReminderOffsets(
                    patch.reminderOffsets.filter((v): v is number => typeof v === "number"),
                    context,
                    dateOnlyReminder(
                      patch.dueAt === undefined ? view.dueAt : patch.dueAt,
                      view.recurring
                    )
                  ) || "—"
                )
              : []),
            ...field("field.group", view.group),
          ],
        };
      }
      const occurrence = str(input.occurrence)?.trim();
      return {
        ...(occurrence ? { subtitle: t("task.singleOccurrenceHint") } : {}),
        fields: [
          ...field("field.title", view.title),
          ...(occurrence ? field("task.occurrenceDate", occurrence) : []),
          ...field("field.due", formatDue(view.dueAt, context)),
        ],
        warning:
          children && !occurrence
            ? toolName === "delete_todo"
              ? t("preview.deleteChildren", {
                  count: children,
                  number: formatCount(children, locale),
                })
              : input.completed !== false
                ? t("preview.completeChildren", {
                    count: children,
                    number: formatCount(children, locale),
                  })
                : undefined
            : undefined,
      };
    }

    case "create_calendar_event": {
      const calendarId = Number(str(input.calendarId));
      const usable = calendars.data?.filter(item => !item.isInSystemGroup && !item.archived);
      const calendar = str(input.calendarId)
        ? calendars.data?.find(item => item.id === calendarId)
        : usable?.[0];
      return {
        fields: [
          ...field("field.title", str(input.title)),
          ...field(
            "field.time",
            formatEventRange(input.start, input.end, input.allDay === true, {
              ...context,
              endExclusive: true,
            })
          ),
          ...field("field.calendar", calendar?.title),
          ...field("field.location", str(input.location)),
          ...(Array.isArray(input.reminderOffsets)
            ? field(
                "task.reminder",
                formatReminderOffsets(
                  input.reminderOffsets.filter((v): v is number => typeof v === "number"),
                  context,
                  input.allDay === true
                ) || undefined
              )
            : []),
        ],
      };
    }

    case "update_calendar_event":
    case "delete_calendar_event": {
      if (!event.data) return unavailable();
      const current = event.data;
      const currentRange = formatEventRange(current.start, current.end, current.allDay, context);
      if (toolName === "delete_calendar_event")
        return {
          fields: [
            ...field("field.title", current.title),
            ...field("field.time", currentRange),
            ...field("field.calendar", current.calendar),
          ],
        };
      const moved = patch.start !== undefined || patch.end !== undefined;
      return {
        fields: [
          ...field("field.title", str(patch.title) ?? current.title, current.title),
          ...field(
            "field.time",
            moved
              ? formatEventRange(patch.start, patch.end, patch.allDay === true, {
                  ...context,
                  endExclusive: true,
                })
              : currentRange,
            currentRange
          ),
          ...field("field.calendar", current.calendar),
          ...(typeof patch.location === "string"
            ? field("field.location", patch.location.trim() || "—", current.location ?? undefined)
            : field("field.location", current.location)),
          ...(Array.isArray(patch.reminderOffsets)
            ? field(
                "task.reminder",
                formatReminderOffsets(
                  patch.reminderOffsets.filter((v): v is number => typeof v === "number"),
                  context,
                  moved ? patch.allDay === true : current.allDay
                ) || "—"
              )
            : []),
        ],
      };
    }

    case "apply_content_edit_operations": {
      const plan = executionId ? getContentApprovalPlan(executionId, databaseName) : undefined;
      if (!plan) return unavailable();
      const title = plan.entity?.title || `#${plan.contentId}`;
      const largeEdit = plan.changeRatio > 0.5;
      const warning = plan.baseHashDrifted
        ? t("diff.driftWarning")
        : largeEdit
          ? t("diff.largeEditWarning")
          : undefined;
      return {
        fields: [],
        contentDiff: {
          contentId: plan.contentId,
          title,
          entityType: plan.entity?.type,
          hunks: plan.hunks,
          fullSegments: plan.fullSegments,
          addedChars: plan.addedChars,
          removedChars: plan.removedChars,
          baseHashDrifted: plan.baseHashDrifted,
          changeRatio: plan.changeRatio,
        },
        warning,
        dangerOverride: plan.baseHashDrifted,
        allowSession: !plan.baseHashDrifted && !largeEdit,
        primaryLabel: t("diff.applyAll", { count: String(plan.hunks.length) }),
      };
    }

    case "read_image":
    case "http_fetch": {
      const image = toolName === "read_image";
      const rawUrl = str(image ? input.path : input.url) ?? "";
      const method = image ? "GET" : (str(input.method) || "GET").toUpperCase();
      const isWriteMethod = method !== "GET" && method !== "HEAD";
      const inspected = inspectHttpTarget(rawUrl);
      if (!inspected.ok) return unavailable();
      const { host, path } = inspected;
      const protocol = inspected.url.protocol.replace(/:$/, "").toUpperCase();
      const timeoutSec = image ? 30 : Math.round((num(input.timeout) ?? 30_000) / 1000);
      const rawHeaders =
        !image &&
        input.headers &&
        typeof input.headers === "object" &&
        !Array.isArray(input.headers)
          ? (input.headers as Data)
          : {};
      const headers = Object.entries(rawHeaders)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([name, v]) => ({ name, value: maskHttpHeaderValue(name, String(v)) }));
      const body = !isWriteMethod ? undefined : str(input.body);
      const bodyBytes = body ? new TextEncoder().encode(body).length : 0;
      return {
        fields: [],
        httpRequest: {
          method,
          host,
          path,
          protocol,
          timeoutSec,
          headers,
          body,
          bodyBytes,
          isWriteMethod,
        },
        subtitle: t(isWriteMethod ? "http.subtitleWrite" : "http.subtitleGet"),
        warning: isWriteMethod ? t("http.writeWarning") : undefined,
        primaryLabel: t(isWriteMethod ? "http.allowSend" : "http.allowRequest"),
        allowSession: !isWriteMethod,
        sessionLabel: !isWriteMethod ? `${method} ${inspected.url.origin}` : undefined,
      };
    }

    case "manage_task_directory": {
      const kind = str(input.kind);
      const action = str(input.action);
      const id = Number(str(input.id));
      const isCal = kind === "calendar";
      const deleting = action === "delete";
      const creating = action === "create";
      const updating = action === "update";
      const deletion =
        deleting && executionId ? getGroupDeletePreview(executionId, databaseName) : undefined;
      if (deleting && !deletion) return unavailable();
      const query = isCal ? calendars : groups;
      if (!creating && !deletion && query.isPending && query.fetchStatus !== "idle") return null;
      const existing = isCal
        ? calendars.data?.find(c => c.id === id)
        : groups.data?.find(g => g.id === id);
      if (!creating && !deletion && (query.isError || !existing)) return unavailable();
      const existingTitle = deletion?.title ?? existing?.title;
      const nextTitle = creating || updating ? str(input.title)?.trim() || undefined : undefined;
      const warning = deletion
        ? t(isCal ? "task.deleteCalWarning" : "task.deleteListWarning", {
            count: deletion.count,
            number: formatCount(deletion.count, locale),
          })
        : undefined;
      const dirColor =
        ((creating || updating) && str(input.color)?.trim()) || existing?.color || undefined;
      const titleFields = field(
        "field.title",
        nextTitle ?? existingTitle ?? str(input.id),
        updating ? existingTitle : undefined
      ).map(f => (dirColor ? { ...f, dotColor: dirColor } : f));
      return {
        fields: [
          ...field("field.mode", t(isCal ? "task.dirCalendar" : "task.dirList")),
          ...titleFields,
          ...(isCal && (updating || creating) && typeof input.visible === "boolean"
            ? field("field.action", t(input.visible ? "calendar.visible" : "calendar.hidden"))
            : []),
          ...field(
            "field.status",
            action === "archive"
              ? t(input.archived === false ? "preview.active" : "preview.archived")
              : undefined
          ),
        ],
        warning,
        dangerOverride: deleting,
        allowSession: !deleting,
      };
    }

    case "manage_task_relation": {
      if (relationState.isPending && relationState.fetchStatus !== "idle") return null;
      const action = str(input.action);
      const rel = relationState.data;
      if (relationState.isError || !rel) return unavailable();
      if (relationTodoId && !rel.todoItem) return unavailable(t("approval.taskChanged"));
      if (relationEventId && !rel.calEvent) return unavailable(t("approval.taskChanged"));
      if (action === "attach_note" || action === "detach_note") {
        if (!rel.todoItem || (action === "detach_note" && !rel.owner))
          return unavailable(t("approval.taskChanged"));
        const todoTitle = rel.todoItem.title || t("detail.untitledTodo");
        const noteTitle =
          action === "detach_note"
            ? rel.owner?.title || `#${num(input.linkId) ?? ""}`
            : str(input.noteTitle)?.trim() || rel.owner?.title || `#${num(input.contentId) ?? ""}`;
        return {
          fields: [],
          linkPair: {
            from: { type: "todo", title: todoTitle },
            to: { type: rel?.owner?.type ?? "card", title: noteTitle },
            removing: action === "detach_note",
          },
        };
      }
      if (action === "convert_event_to_todo") {
        if (groups.isPending && groups.fetchStatus !== "idle") return null;
        const targetGroup = groups.data?.find(g => g.id === num(input.groupId));
        if (!targetGroup || groups.isError) return unavailable();
        const targetColor = targetGroup?.color || undefined;
        const groupFields = field(
          "field.group",
          targetGroup?.title || `#${num(input.groupId) ?? ""}`
        ).map(f => (targetColor ? { ...f, dotColor: targetColor } : f));
        return {
          fields: [
            ...field("field.source", rel?.calEvent?.title || `#${num(input.eventId) ?? ""}`),
            ...groupFields,
            ...field("field.priority", formatPriorityLabel(input.priority, t)),
          ],
        };
      }
      return {
        fields: [
          ...field("field.title", rel?.calEvent?.title || `#${num(input.eventId) ?? ""}`),
          ...field("field.calendar", rel?.calEvent?.calendarTitle),
        ],
      };
    }

    case "set_todo_recurrence": {
      const item = todo.data?.view;
      const beforeRule = describeRecurrenceRule(item?.recurrence, context);
      const stopping = input.rule === null;
      const nextRule = stopping
        ? t("rule.none")
        : describeRecurrenceRule(input.rule as Partial<RecurrenceRuleInput>, context);
      return {
        fields: [
          ...field("field.title", item?.title ?? str(input.taskRef)),
          { id: "ruleBefore", label: t("task.ruleBefore"), value: beforeRule, tone: "strike" },
          { id: "ruleAfter", label: t("task.ruleAfter"), value: nextRule, tone: "accent" },
          ...field("task.effectiveDate", str(input.effectiveDate)),
        ],
        warning: stopping ? t("task.stopRuleWarning") : undefined,
      };
    }

    case "update_todo_occurrence": {
      const item = todo.data?.view;
      const action = str(input.action);
      const actionLabel =
        action === "skip"
          ? t("task.occSkipped")
          : action === "reschedule"
            ? t("task.occRescheduled")
            : action === "restore"
              ? t("task.occActive")
              : input.skipped === true
                ? t("task.occSkipped")
                : input.completed === true
                  ? t("task.occCompleted")
                  : input.skipped === false || input.completed === false
                    ? t("task.occActive")
                    : input.scheduledAt === null
                      ? t("task.clearReschedule")
                      : t("task.occRescheduled");
      return {
        subtitle: t("task.singleOccurrenceHint"),
        fields: [
          ...field("field.title", item?.title ?? str(input.taskRef)),
          ...field("task.occurrenceDate", str(input.occurrenceDate)),
          ...field("field.action", actionLabel),
          ...(input.scheduledAt !== undefined
            ? field("task.rescheduleTo", str(input.scheduledAt) ?? t("task.clearReschedule")).map(
                f => ({ ...f, tone: "accent" as const })
              )
            : []),
        ],
      };
    }

    case "undo_task_operation": {
      if (undoOpState.isPending && undoOpState.fetchStatus !== "idle") return null;
      const data = undoOpState.data;
      if (!data || undoOpState.isError) return unavailable();
      const rec = data.record;
      return {
        fields: [
          ...field("task.opOriginal", taskOperationSummary(rec, context)),
          ...field("task.opReceipt", str(input.operationId)),
        ],
        warning: data.conflict.conflict ? t("approval.taskChanged") : undefined,
        blocked: data.conflict.conflict,
        allowSession: false,
      };
    }

    case "flashcard_manage": {
      const action = str(input.action);
      const cards = Array.isArray(input.cards) ? (input.cards as Array<Data>) : [];
      const cardPatch = (input.cardPatch ?? {}) as Data;
      const previewPrompt =
        str(cardPatch.prompt)?.trim() ||
        str(cards[0]?.prompt)?.trim() ||
        str(input.name)?.trim() ||
        undefined;
      const cardIdVal = typeof input.cardId === "number" ? `#${input.cardId}` : undefined;
      return {
        fields: [
          ...field(
            "field.title",
            previewPrompt ??
              (cards.length > 0
                ? t("count.cards", {
                    count: cards.length,
                    number: formatCount(cards.length, locale),
                  })
                : cardIdVal)
          ),
          ...(cards.length > 1
            ? field(
                "field.group",
                t("count.cards", { count: cards.length, number: formatCount(cards.length, locale) })
              )
            : []),
          ...(typeof input.deckId === "number" ? field("field.group", `#${input.deckId}`) : []),
        ],
        warning: action === "delete_card" ? t("approval.dangerHint") : undefined,
      };
    }

    default:
      return { fields: genericFields(input) };
  }
}
