import type { LucideIcon } from "lucide-react";
import { BookOpen, FileText, FolderOpen, Highlighter, Layers } from "lucide-react";
import type { WalkItem, WalkRefKind } from "../../services/tauri";
import type { MobileWalkKey, useMobileWalkI18n } from "./i18n";

export interface WalkKindVisual {
  labelKey: MobileWalkKey;
  icon: LucideIcon;
  chipClass: string;
}

export const WALK_KIND_VISUAL: Record<WalkRefKind, WalkKindVisual> = {
  card: {
    labelKey: "kind.card",
    icon: Layers,
    chipClass: "bg-tag-2-soft text-tag-2",
  },
  article: {
    labelKey: "kind.article",
    icon: FileText,
    chipClass: "bg-accent-soft text-accent-text",
  },
  "diary-moment": {
    labelKey: "kind.diary-moment",
    icon: BookOpen,
    chipClass: "bg-tag-1-soft text-tag-1",
  },
  "project-item": {
    labelKey: "kind.project-item",
    icon: FolderOpen,
    chipClass: "bg-tag-3-soft text-tag-3",
  },
  "pdf-annotation": {
    labelKey: "kind.pdf-annotation",
    icon: Highlighter,
    chipClass: "bg-tag-4-soft text-tag-4",
  },
};

export function formatWalkDate(ts: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(ts);
}

export function formatWalkReason(
  item: WalkItem,
  via: { type: "start" | "pick" } | { type: "neighbor"; label: string },
  i18n: ReturnType<typeof useMobileWalkI18n>
): string {
  if (via.type === "neighbor") {
    return via.label;
  }
  const date = formatWalkDate(item.createTime, i18n.locale);
  switch (item.reason.type) {
    case "on-this-day":
      if (item.reason.years === 1) {
        return i18n.t("why.onThisDayLastYear");
      }
      return i18n.t("why.onThisDay", { years: item.reason.years, date });
    case "stale":
      if (item.reason.days <= 0) {
        return i18n.t("why.staleToday", { date });
      }
      return i18n.t("why.stale", { days: item.reason.days, date });
    case "random":
    default:
      return i18n.t("why.random", { date });
  }
}

export function formatWalkShortWhy(
  item: WalkItem,
  i18n: ReturnType<typeof useMobileWalkI18n>
): string {
  switch (item.reason.type) {
    case "on-this-day":
      return item.reason.years === 1
        ? i18n.t("why.onThisDayShort")
        : i18n.t("why.onThisDayYearsShort", { years: item.reason.years });
    case "stale":
      return item.reason.days > 0
        ? i18n.t("why.staleShort", { days: item.reason.days })
        : formatWalkDate(item.createTime, i18n.locale);
    default:
      return formatWalkDate(item.createTime, i18n.locale);
  }
}

type WalkTitle = Pick<WalkItem, "ref" | "title" | "pageNumber" | "annotationType">;

export function formatWalkTitle(item: WalkTitle, i18n: ReturnType<typeof useMobileWalkI18n>) {
  const { t, locale } = i18n;
  const title = item.title.trim();
  if (item.ref.kind === "diary-moment" && /^\d{4}-\d{2}-\d{2}$/.test(title)) {
    const date = Date.parse(title + "T00:00:00");
    if (Number.isFinite(date)) return t("meta.diary", { date: formatWalkDate(date, locale) });
  }
  if (item.ref.kind === "pdf-annotation") {
    const kind = t(item.annotationType === "margin" ? "meta.margin" : "meta.region");
    const label = item.pageNumber
      ? t("meta.page", { page: item.pageNumber.toLocaleString(locale), kind })
      : kind;
    return title ? `${title} · ${label}` : label;
  }
  return title || t("meta.untitled");
}
