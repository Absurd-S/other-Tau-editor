import type { PublicShareRow } from "@/types/public-share";

export type ShareRowState = "public" | "disabled" | "cancelled" | "reclaiming";

export const getShareRowState = (row: PublicShareRow): ShareRowState =>
  row.authorState === "cancelled"
    ? row.reclaiming
      ? "reclaiming"
      : "cancelled"
    : row.moderation.state === "disabled"
      ? "disabled"
      : "public";

export const TYPE_LABEL_KEY = {
  doc: "type.doc",
  article: "type.article",
  card: "type.card",
} as const;
