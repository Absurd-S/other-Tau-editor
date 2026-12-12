// 多选顶栏：原地替换列表顶栏，避免页面基线跳动。

import { useMobileBatchI18n } from "./i18n";

type BatchSelectionHeaderProps = {
  kind: "card" | "article";
  selectedCount: number;
  busy?: boolean;
  allSelected: boolean;
  onDone: () => void;
  onToggleAll: () => void;
  /** Tab 根页（如卡片库）带大标题区，预留更大上安全区 */
  rootStyle?: boolean;
};

export function BatchSelectionHeader({
  kind,
  selectedCount,
  busy,
  allSelected,
  onDone,
  onToggleAll,
  rootStyle = false,
}: BatchSelectionHeaderProps) {
  const { t, locale } = useMobileBatchI18n();
  const titleText = t(kind === "card" ? "header.selectedCards" : "header.selectedArticles", {
    count: selectedCount.toLocaleString(locale),
  });

  return (
    <header
      className={`mx-auto flex w-full max-w-[1120px] shrink-0 items-center justify-between gap-2 px-[18px] ${
        rootStyle
          ? "min-h-[68px] pt-[calc(20px+var(--mobile-safe-top))] pb-1"
          : "min-h-[52px] pt-[calc(10px+var(--mobile-safe-top))] pb-2"
      }`}
    >
      <button
        type="button"
        disabled={busy}
        onClick={onDone}
        className="text-ink-2 active:bg-hover rounded-[10px] px-2 py-1.5 text-[14.5px] font-bold"
      >
        {t("header.done")}
      </button>

      <span className="text-ink-1 text-[15.5px] font-extrabold tabular-nums">{titleText}</span>

      <button
        type="button"
        disabled={busy}
        onClick={onToggleAll}
        className="text-accent-text active:bg-accent-soft rounded-[10px] px-2 py-1.5 text-[14.5px] font-bold"
      >
        {t(allSelected ? "header.clearAll" : "header.selectAll")}
      </button>
    </header>
  );
}
