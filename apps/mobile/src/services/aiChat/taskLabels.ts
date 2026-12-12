import { isDateOnlyTimestamp, reminderLabel } from "@tau/shared/reminders";
import { toolT } from "../../features/aiChat/tools.binding";
import type { ToolDisplayContext } from "../../features/aiChat/tools.messages";
import type { RecurrenceType } from "../../types";
import { mobileI18n } from "../i18n";

export interface RecurrenceRuleInput {
  type: RecurrenceType;
  interval?: number;
  weekdays?: number[];
  monthDay?: number;
  yearMonth?: number;
  yearDay?: number;
  excludeHolidays?: boolean;
  startDate?: string;
  endDate?: string | null;
  maxOccurrences?: number | null;
}

const currentContext = () => ({ locale: mobileI18n.getSnapshot(), t: toolT });

export function describeRecurrenceRule(
  rule: Partial<RecurrenceRuleInput> | null | undefined,
  { t, locale }: ToolDisplayContext = currentContext()
): string {
  if (!rule?.type) return t("rule.none");
  const interval = Math.max(1, Number(rule.interval ?? 1));
  const amount = interval.toLocaleString(locale);
  let base: string;
  switch (rule.type) {
    case "daily":
      base = t(interval === 1 ? "rule.daily" : "rule.days", { amount });
      break;
    case "weekdays":
      base = t("rule.weekdays");
      break;
    case "weekly": {
      base = t(interval === 1 ? "rule.weekly" : "rule.weeks", { amount });
      const days = Array.isArray(rule.weekdays)
        ? rule.weekdays
            .filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
            .map(d => new Date(2023, 0, 1 + d).toLocaleDateString(locale, { weekday: "short" }))
        : [];
      if (days.length) base = t("rule.on", { base, days: days.join(t("rule.separator")) });
      break;
    }
    case "monthly":
      base = t(interval === 1 ? "rule.monthly" : "rule.months", { amount });
      if (rule.monthDay) base = t("rule.monthDay", { base, day: rule.monthDay });
      break;
    case "yearly":
      base = t(interval === 1 ? "rule.yearly" : "rule.years", { amount });
      if (rule.yearMonth && rule.yearDay) {
        const date = new Date(2000, rule.yearMonth - 1, rule.yearDay).toLocaleDateString(locale, {
          month: "long",
          day: "numeric",
        });
        base = t("rule.yearDate", { base, date });
      }
      break;
    default:
      base = t("rule.custom");
  }
  const parts = [base];
  if (rule.excludeHolidays) parts.push(t("rule.holidays"));
  if (rule.endDate) parts.push(t("rule.until", { date: rule.endDate }));
  else if (rule.maxOccurrences)
    parts.push(t("rule.limit", { amount: rule.maxOccurrences.toLocaleString(locale) }));
  return parts.join(" · ");
}

export function dateOnlyReminder(dueAt: unknown, recurring: boolean) {
  return (
    recurring ||
    (typeof dueAt === "number"
      ? isDateOnlyTimestamp(dueAt)
      : typeof dueAt === "string" && /^\d{4}-\d{2}-\d{2}(?:T00:00)?$/.test(dueAt))
  );
}

export function formatReminderOffsets(
  offsets: readonly number[] | null | undefined,
  { locale, t }: ToolDisplayContext = currentContext(),
  allDay = false
): string {
  return offsets?.map(ms => reminderLabel(ms, allDay, { locale })).join(t("rule.separator")) ?? "";
}

export function taskOperationSummary(
  record: { toolName?: unknown; kind?: unknown; title?: unknown },
  { t }: ToolDisplayContext = currentContext()
): string {
  const title = typeof record.title === "string" ? record.title.trim() : "";
  let label: string;
  switch (record.toolName) {
    case "create_todo":
    case "update_todo":
    case "create_calendar_event":
    case "update_calendar_event":
    case "manage_task_relation":
    case "set_todo_recurrence":
    case "update_todo_occurrence":
      label = t(`tool.${record.toolName}`);
      break;
    case "set_todo_completed":
      label = t(
        record.kind === "doc-task"
          ? "task.docStatus"
          : record.kind === "recurrence"
            ? "tool.update_todo_occurrence"
            : "task.todoStatus"
      );
      break;
    case "manage_task_directory":
      label = t(record.kind === "calendar" ? "task.dirCalendar" : "task.dirList");
      break;
    default:
      return title;
  }
  return title ? [label, title].join(" · ") : label;
}
