// 脉络条目的跳转映射：按目标类型推入对应详情页；移动端没有承载页面的类型只读展示，不提供死链点击。

import { MOBILE_AI_ENABLED } from "../../config/aiFeature";
import { getBaseDateFromDiaryKey } from "../diary/dateKey";
import type { ContextEntity, ContextLineageItem, ContextUsage } from "./types";
import { openMobilePluginEntity } from "../../services/pluginEntities";
import { toast } from "../../components/toast";

type NavigatorLike = {
  push: (key: string, params: Record<string, unknown>) => void;
};

const OPENABLE_ENTITY_KINDS = new Set([
  "card",
  "article",
  "project-item",
  "diary-moment",
  "plugin-entity",
]);

function resolveDiaryPeriod(date: string) {
  if (/^\d{4}-W\d{2}$/.test(date)) {
    return { mode: "weekly" as const, baseDate: getBaseDateFromDiaryKey("weekly", date) };
  }
  if (/^\d{4}-\d{2}$/.test(date)) {
    return { mode: "monthly" as const, baseDate: getBaseDateFromDiaryKey("monthly", date) };
  }
  return { mode: "daily" as const, baseDate: date };
}

function parsePositiveId(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** 插件实体由所属插件注册的页面承载，实际打开时复验启用状态；日记需要具备正文与日期定位。 */
export function canOpenContextEntity(entity: ContextEntity): boolean {
  if (!OPENABLE_ENTITY_KINDS.has(entity.kind)) return false;
  if (entity.kind === "diary-moment") {
    return entity.contentId != null && entity.contentId > 0 && Boolean(entity.diary?.date);
  }
  return true;
}

/** 实体条目（连接 / 被引用 / 投影）能否跳转、跳到哪里 */
export function openContextEntity(navigator: NavigatorLike, entity: ContextEntity): boolean {
  if (!canOpenContextEntity(entity)) return false;
  switch (entity.kind) {
    case "plugin-entity":
      void openMobilePluginEntity(entity.id, {
        expectedContentId: entity.contentId ?? undefined,
        expectedCreatedAt: entity.pluginEntity?.createdAt,
      }).catch(error =>
        toast({ type: "warning", text: String(error instanceof Error ? error.message : error) })
      );
      return true;
    case "card":
      navigator.push("contentDetail", { cardId: entity.id });
      return true;
    case "article":
      navigator.push("articleEditor", { articleId: entity.id });
      return true;
    case "project-item":
      navigator.push("projectDocEditor", { itemId: entity.id, projectTitle: entity.meta ?? "" });
      return true;
    case "diary-moment":
      if (!entity.contentId || !entity.diary?.date) return false;
      navigator.push("contentDetail", {
        contentId: entity.contentId,
        contentTitle: "",
        fromDiary: true,
        diaryDate: resolveDiaryPeriod(entity.diary.date),
      });
      return true;
    default:
      return false;
  }
}

/** 判断谱系或被使用条目是否在移动端具备真实承载页面，用于控制箭头与点击行为 */
export function canOpenContextNode(item: ContextLineageItem | ContextUsage): boolean {
  if ("nodeId" in item) {
    if (item.missing) return false;
    if (item.kind === "chat-session") {
      return (
        MOBILE_AI_ENABLED &&
        Boolean(item.nodeId.trim()) &&
        (item.chatScope === "main-chat" || item.chatScope === "content-chat")
      );
    }
    const numericId = parsePositiveId(item.nodeId);
    if (numericId === null) return false;
    switch (item.kind) {
      case "card":
      case "article":
      case "project-item":
      case "plugin-entity":
        return true;
      case "diary-moment":
        return item.contentId != null && item.contentId > 0 && Boolean(item.diaryDate);
      case "flashcard":
        return item.deckId != null && item.deckId > 0;
      default:
        return false;
    }
  }
  const numericId = parsePositiveId(item.key.split(":")[1]);
  if (numericId === null) return false;
  return item.kind === "todo" || item.kind === "calendar-event";
}

/** 谱系 / 被使用条目能否跳转、跳到哪里；usage 的 key 形如 "todo:3" / "calendar-event:9" */
export function openContextNode(
  navigator: NavigatorLike,
  item: ContextLineageItem | ContextUsage
): boolean {
  if (!canOpenContextNode(item)) return false;
  if ("nodeId" in item) {
    if (item.kind === "chat-session") {
      navigator.push("aiChat", { sessionId: item.nodeId });
      return true;
    }
    const numericId = parsePositiveId(item.nodeId);
    if (numericId === null) return false;
    switch (item.kind) {
      case "plugin-entity":
        void openMobilePluginEntity(numericId).catch(error =>
          toast({ type: "warning", text: String(error instanceof Error ? error.message : error) })
        );
        return true;
      case "card":
        navigator.push("contentDetail", { cardId: numericId });
        return true;
      case "article":
        navigator.push("articleEditor", { articleId: numericId });
        return true;
      case "project-item":
        navigator.push("projectDocEditor", { itemId: numericId, projectTitle: "" });
        return true;
      case "diary-moment":
        if (!item.contentId || !item.diaryDate) return false;
        navigator.push("contentDetail", {
          contentId: item.contentId,
          contentTitle: "",
          fromDiary: true,
          diaryDate: resolveDiaryPeriod(item.diaryDate),
        });
        return true;
      case "flashcard":
        if (!item.deckId) return false;
        navigator.push("flashcardCardEdit", { deckId: item.deckId, cardId: numericId });
        return true;
      default:
        return false;
    }
  }
  const numericId = parsePositiveId(item.key.split(":")[1]);
  if (numericId === null) return false;
  if (item.kind === "todo") {
    navigator.push("todoDetail", { todoId: numericId });
    return true;
  }
  if (item.kind === "calendar-event") {
    navigator.push("calendarEventDetail", { eventId: numericId });
    return true;
  }
  return false;
}
