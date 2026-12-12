// 卡片库页：全量卡片浏览（虚拟化无限列表）。
// 与首页分离：首页只保留仪表盘 + 最近卡片预览，完整列表在这里。

import { useMobileCardsI18n } from "./i18n";
import { useLayoutEffect, useRef, useState } from "react";
import { useEdgeFade } from "../../hooks/useScrollState";
import { AlignLeft, ChevronDown, Clock, History, Link2, Plus, Search } from "lucide-react";
import { MOBILE_AI_ENABLED } from "../../config/aiFeature";
import { useWindowClass } from "../../router/windowClass";
import { ActionSheet, type ActionSheetTone } from "../../components/ActionSheet";
import { HeaderQuickCreateButton } from "../../components/HeaderQuickCreateButton";
import ContentTagFilterBar, { type TagFilterValue } from "../../components/ContentTagFilterBar";
import { BatchSelectionHeader } from "../../components/batch/BatchSelectionHeader";
import type { CardListItem, CardListSort, TagCountItem } from "../../types";
import { CardsPage } from "./CardsPage";

type CardsLibraryPageProps = {
  onOpenSearch: () => void;
  onCreateCard: () => void;
  onPreviewCard: (cardId: number) => void;
  onLongPressCard?: (card: CardListItem) => void;
  isPreviewOpen: boolean;
  cards: Parameters<typeof CardsPage>[0]["cards"];
  queryState: Parameters<typeof CardsPage>[0]["queryState"];
  totalPages: number;
  isLoadingCards: boolean;
  setQueryState: Parameters<typeof CardsPage>[0]["setQueryState"];
  refreshCards: Parameters<typeof CardsPage>[0]["refreshCards"];
  sort: CardListSort;
  onSortChange: (next: CardListSort) => void;
  tags?: readonly TagCountItem[];
  untaggedCount?: number;
  totalCardsCount?: number;
  tagFilter?: TagFilterValue;
  onTagFilterChange?: (next: TagFilterValue) => void;
  selectionMode?: boolean;
  batchBusy?: boolean;
  selectedCount?: number;
  allSelected?: boolean;
  selectedIds?: ReadonlySet<number>;
  onToggleSelect?: (cardId: number) => void;
  onExitSelection?: () => void;
  onToggleSelectAll?: () => void;
};

const SORT_OPTIONS: ReadonlyArray<{
  value: CardListSort;
  labelKey: "sort.created" | "sort.updated" | "sort.words" | "sort.links";
  descKey: "sort.created.desc" | "sort.updated.desc" | "sort.words.desc" | "sort.links.desc";
  tone: ActionSheetTone;
  icon: React.ReactNode;
}> = [
  {
    value: "created",
    labelKey: "sort.created",
    descKey: "sort.created.desc",
    tone: "sky",
    icon: <Clock size={18} />,
  },
  {
    value: "updated",
    labelKey: "sort.updated",
    descKey: "sort.updated.desc",
    tone: "sage",
    icon: <History size={18} />,
  },
  {
    value: "words",
    labelKey: "sort.words",
    descKey: "sort.words.desc",
    tone: "lilac",
    icon: <AlignLeft size={18} />,
  },
  {
    value: "links",
    labelKey: "sort.links",
    descKey: "sort.links.desc",
    tone: "apricot",
    icon: <Link2 size={18} />,
  },
];

export function CardsLibraryPage(props: CardsLibraryPageProps) {
  const { t, locale } = useMobileCardsI18n();
  const windowClass = useWindowClass();
  const useGlobalHeaderCreate = MOBILE_AI_ENABLED && windowClass === "compact";
  const [sortSheetOpen, setSortSheetOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEdgeFade(scrollRef);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const filterKey = `${props.tagFilter?.mode ?? "all"}\0${props.tagFilter?.mode === "tag" ? props.tagFilter.tag : ""}\0${props.sort}`;
  useLayoutEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [filterKey]);

  const currentSortOption =
    SORT_OPTIONS.find(option => option.value === props.sort) ?? SORT_OPTIONS[0];
  const currentSortLabel = t(currentSortOption.labelKey);
  const isInitialLoading = props.isLoadingCards && (props.cards?.total ?? 0) === 0;

  return (
    <div className="bg-page relative flex h-full flex-col">
      {props.selectionMode ? (
        <BatchSelectionHeader
          kind="card"
          rootStyle
          busy={props.batchBusy}
          selectedCount={props.selectedCount ?? 0}
          allSelected={Boolean(props.allSelected)}
          onDone={() => props.onExitSelection?.()}
          onToggleAll={() => props.onToggleSelectAll?.()}
        />
      ) : (
        <header className="mx-auto flex w-full max-w-[1120px] items-center justify-between px-[18px] pt-[calc(20px+var(--mobile-safe-top))]">
          <div className="min-w-0">
            <h1 className="text-ink-1 text-2xl leading-[1.32] font-extrabold tracking-tight">
              {t("title")}
            </h1>
            <div className="text-ink-2 mt-1.5 flex items-center gap-1.5 text-[12.5px]">
              <span className="truncate">
                {isInitialLoading
                  ? t("loading")
                  : t("count", {
                      count: props.cards?.total ?? 0,
                      amount: (props.cards?.total ?? 0).toLocaleString(locale),
                    })}
              </span>
              {!isInitialLoading ? (
                <>
                  <span className="text-ink-3 select-none" aria-hidden="true">
                    ·
                  </span>
                  <button
                    type="button"
                    onClick={() => setSortSheetOpen(true)}
                    aria-label={t("sort.changeAria", { current: currentSortLabel })}
                    className={`inline-flex shrink-0 items-center gap-0.5 rounded-md py-0.5 text-[12.5px] font-semibold transition-opacity active:opacity-65 ${
                      props.sort === "created" ? "text-ink-2" : "text-accent-text"
                    }`}
                  >
                    <span>{currentSortLabel}</span>
                    <ChevronDown size={13} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                </>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              onClick={props.onOpenSearch}
              aria-label={t("search")}
              className="bg-surface text-ink-2 shadow-card grid h-[42px] w-[42px] place-items-center rounded-[15px] transition-transform duration-200 active:scale-88"
            >
              <Search size={20} strokeWidth={1.9} aria-hidden="true" />
            </button>
            {useGlobalHeaderCreate ? (
              <HeaderQuickCreateButton />
            ) : (
              <button
                type="button"
                onClick={props.onCreateCard}
                aria-label={t("create")}
                className="bg-surface text-ink-2 shadow-card grid h-[42px] w-[42px] place-items-center rounded-[15px] transition-transform duration-200 active:scale-88"
              >
                <Plus size={21} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>
      )}

      {props.onTagFilterChange && props.tagFilter ? (
        <div inert={props.batchBusy} className="mx-auto mt-3 w-full max-w-[1120px] px-[18px]">
          <ContentTagFilterBar
            tags={props.tags ?? []}
            untaggedCount={props.untaggedCount ?? 0}
            totalCount={props.totalCardsCount}
            value={props.tagFilter}
            onChange={props.onTagFilterChange}
          />
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className={`edge-fade-scroll dock-pad scrollbar-hide flex-1 overflow-y-auto overscroll-y-contain ${
          props.selectionMode ? "pb-[calc(92px+var(--mobile-safe-bottom))]" : ""
        }`}
      >
        <div ref={contentRef} className="mx-auto mt-3 w-full max-w-[1120px] px-[18px]">
          <CardsPage
            cards={props.cards}
            queryState={props.queryState}
            totalPages={props.totalPages}
            isLoadingCards={props.isLoadingCards}
            isPreviewOpen={props.isPreviewOpen}
            onPreviewCard={props.onPreviewCard}
            onLongPressCard={props.onLongPressCard}
            setQueryState={props.setQueryState}
            refreshCards={props.refreshCards}
            scrollContainerRef={scrollRef}
            scrollContentRef={contentRef}
            isTagFiltered={props.tagFilter ? props.tagFilter.mode !== "all" : false}
            onClearTagFilter={
              props.onTagFilterChange ? () => props.onTagFilterChange?.({ mode: "all" }) : undefined
            }
            selectionMode={props.selectionMode}
            selectedIds={props.selectedIds}
            onToggleSelect={props.onToggleSelect}
          />
        </div>
      </div>

      <ActionSheet
        open={sortSheetOpen}
        kind={t("card")}
        title={t("sort.title")}
        subtitle={t("sort.subtitle")}
        onClose={() => setSortSheetOpen(false)}
        items={SORT_OPTIONS.map(option => ({
          key: option.value,
          label: t(option.labelKey),
          desc: t(option.descKey),
          icon: option.icon,
          tone: option.tone,
          selected: props.sort === option.value,
          onClick: () => props.onSortChange(option.value),
        }))}
      />
    </div>
  );
}

export default CardsLibraryPage;
