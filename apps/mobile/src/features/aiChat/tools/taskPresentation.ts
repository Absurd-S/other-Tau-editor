import { toast } from "../../../components/toast";
import { resolveContentOwner } from "../../../services/aiChat/readTools";
import {
  dateOnlyReminder,
  describeRecurrenceRule,
  formatReminderOffsets,
  type RecurrenceRuleInput,
} from "../../../services/aiChat/taskLabels";
import { activeDatabase, databaseReplacementState } from "../../../services/database-runtime";
import { canResolveChatReference } from "../references";
import { toolT } from "../tools.binding";
import type { ToolDisplayContext } from "../tools.messages";
import type { ChatToolHost } from "./context";
import { str } from "./format";

type Data = Record<string, unknown>;

function positiveId(value: unknown) {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** 原生的 diary 同时表示日记和片段，旧回执必须按正文归属消歧。 */
export function taskNoteTarget(item: Data, host: ChatToolHost, close?: () => void) {
  const entity = (item.sourceEntity ?? item.entity) as Data | undefined;
  const source = str(item.sourceKind);
  const type =
    str(entity?.type) ?? (source === "document" ? "project-item" : (source ?? str(item.type)));
  const id = positiveId(entity?.id ?? item.sourceId ?? item.id);
  const title =
    str(entity?.title) || str(item.sourceTitle) || (!source ? str(item.title) : undefined);
  const contentId = positiveId(item.contentId);
  if (id && type && type !== "diary" && canResolveChatReference(type)) {
    return {
      type,
      title,
      open: () => {
        close?.();
        host.openReference(id, type, title ?? "");
      },
    };
  }
  if (!contentId) return { type, title };
  const open = async () => {
    const database = activeDatabase();
    const state = databaseReplacementState(database);
    const owner = await resolveContentOwner(database, contentId);
    if (
      database !== activeDatabase() ||
      state !== databaseReplacementState(database) ||
      state.active
    )
      return;
    if (!owner || !canResolveChatReference(owner.type)) {
      toast.error(toolT("task.sourceUnavailable"));
      return;
    }
    close?.();
    host.openReference(owner.id, owner.type, owner.title || title || "");
  };
  return { type, title, open };
}

export function taskReminder(item: Data, context: ToolDisplayContext) {
  if (!Array.isArray(item.reminderOffsets)) return str(item.reminderSummary) ?? null;
  const offsets = item.reminderOffsets.filter(
    (ms): ms is number => typeof ms === "number" && Number.isFinite(ms)
  );
  const allDay =
    item.allDay === true ||
    dateOnlyReminder(item.dueAt, item.recurring === true || !!item.recurrence);
  return formatReminderOffsets(offsets, context, allDay) || null;
}

export function taskRecurrence(item: Data, context: ToolDisplayContext) {
  if (item.stopped === true) return context.t("rule.none");
  const rule = (item.recurrence ?? item.rule) as
    | (Partial<RecurrenceRuleInput> & { summary?: string })
    | undefined;
  if (!rule?.type) return str(item.recurrenceSummary) ?? str(rule?.summary) ?? null;
  // 早期回执只有频率，缺失的月日不能从频率推算。
  if (
    ((rule.type === "monthly" && !rule.monthDay) || (rule.type === "yearly" && !rule.yearMonth)) &&
    rule.summary
  )
    return rule.summary;
  return describeRecurrenceRule(rule, context);
}
