// 工具展示的非组件部分：图片载荷解析、能否画结果卡、分组外框类名。

import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import { list, parseObject, str } from "./format";

/** 描边分组：列表、字段组、代码块的外框 */
export const GROUP = "rounded-[14px] shadow-[inset_0_0_0_1px_var(--tau-line-1)]";
/** 分组内相邻行的分隔线 */
export const DIVIDED = "[&>*+*]:border-line-1 [&>*+*]:border-t";

export interface ImagePayload {
  prompt: string;
  images: Array<{ url: string; fileName: string; revisedPrompt?: string }>;
}

/** 取公共 openai-image-result 载荷（metadata.render.payload），历史里缺失时读工具输出 */
export function parseImagePayload(execution: ToolCallExecutionState): ImagePayload | null {
  const render = execution.metadata?.render as { payload?: unknown } | undefined;
  const source =
    render?.payload && typeof render.payload === "object"
      ? (render.payload as Record<string, unknown>)
      : parseObject(execution.output);
  if (!source || source.success === false) return null;
  const images = list(source.images).flatMap(image => {
    const url = str(image.url);
    return url
      ? [{ url, fileName: str(image.fileName) ?? "", revisedPrompt: str(image.revisedPrompt) }]
      : [];
  });
  return images.length ? { prompt: str(source.prompt) ?? "", images } : null;
}

const SIMPLE_RESULT_TOOLS = new Set([
  "pomodoro_control",
  "create_article",
  "delete_article",
  "update_article_title",
  "set_article_pinned",
  "update_article_tags",
  "delete_card",
  "set_card_pinned",
  "update_card_tags",
  "manage_diary_segment",
  "add_content_link",
  "remove_content_link",
  "manage_project",
  "create_project_document",
  "update_project_document_title",
  "update_project_document_tags",
  "delete_project_document",
  "link_to_project",
  "move_project_document",
  "manage_task_directory",
  "manage_task_relation",
  "set_todo_recurrence",
  "update_todo_occurrence",
  "undo_task_operation",
]);

/** 这次调用能画成独立结果 / 动作卡 */
export function hasResultCard(execution: ToolCallExecutionState) {
  if (execution.status !== "success") return false;
  if (execution.toolName === "http_fetch") return false;
  const output = parseObject(execution.output);
  if (!output || output.success === false) return false;
  if (execution.toolName === "apply_content_edit_operations") {
    return output.dryRun !== true;
  }
  if (execution.toolName === "open_app_target") {
    const target = output.target as Record<string, unknown> | undefined;
    return !!target && typeof target.routeKey === "string";
  }
  if (execution.toolName === "flashcard_prepare_practice") {
    return Array.isArray(output.cardIds) && output.cardIds.length > 0;
  }
  if (execution.toolName === "flashcard_manage") {
    return typeof output.action === "string";
  }
  if (execution.toolName === "create_card") {
    return typeof output.cardId === "number" || !!output.card;
  }
  if (execution.toolName === "create_diary_moment") {
    return typeof output.segmentId === "number" || !!output.diaryMoment;
  }
  if (SIMPLE_RESULT_TOOLS.has(execution.toolName)) return true;
  return !!(output.item || output.event);
}

const DETAIL_TOOLS = new Set([
  "search_knowledge",
  "get_content_markdown",
  "sql_query",
  "query_diary",
  "query_todos",
  "query_calendar_events",
  "pomodoro_query",
  "get_current_context",
  "get_app_info",
  "generate_image",
  "edit_image",
  "create_card",
  "create_diary_moment",
  "create_article",
  "create_project_document",
  "create_todo",
  "update_todo",
  "set_todo_completed",
  "delete_todo",
  "create_calendar_event",
  "update_calendar_event",
  "delete_calendar_event",
  "resolve_entity_content_id",
  "find_content_ranges",
  "apply_content_edit_operations",
  "query_task_directories",
  "get_task_object",
  "query_todo_occurrence_states",
  "query_task_operations",
  "http_fetch",
  "read_image",
]);

/** 详情面板有专门展示（其余工具只有原始数据，且默认展开） */
export function hasDetailBody(toolName: string, output: Record<string, unknown> | null) {
  if ((toolName === "http_fetch" || toolName === "read_image") && !!output) return true;
  return DETAIL_TOOLS.has(toolName) && !!output && output.success !== false;
}
