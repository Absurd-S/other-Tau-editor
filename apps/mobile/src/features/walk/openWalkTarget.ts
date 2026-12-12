import type { Navigator } from "../../router";
import type { WalkItem } from "../../services/tauri";
import { getBaseDateFromDiaryKey } from "../diary/dateKey";
import { toast } from "../../components/toast";

export function openWalkOriginal(
  item: WalkItem,
  navigator: Navigator,
  pdfHint: () => string
): void {
  switch (item.ref.kind) {
    case "card":
      navigator.push("contentDetail", { cardId: item.ref.id });
      return;
    case "article":
      navigator.push("articleEditor", { articleId: item.ref.id });
      return;
    case "project-item":
      navigator.push("projectDocEditor", { itemId: item.ref.id });
      return;
    case "diary-moment": {
      if (!item.contentId) return;
      const mode =
        item.diaryType === "weekly" || item.diaryType === "monthly" ? item.diaryType : "daily";
      const baseDate = item.diaryDate
        ? getBaseDateFromDiaryKey(mode, item.diaryDate)
        : new Date(item.createTime);
      navigator.push("contentDetail", {
        contentId: item.contentId,
        contentTitle: "",
        fromDiary: true,
        diaryDate: { mode, baseDate },
      });
      return;
    }
    case "pdf-annotation":
      toast({ type: "info", text: pdfHint() });
      return;
  }
}
