// 卡片库页：无标签筛选且默认排序时与首页共享同一 query 缓存，按标签或排序切换时独立查询不干扰首页最近卡片。
// 点卡片直接进详情页（contentDetail 的 cardId 入口），长按卡片可快速置顶或删除。

import { useEffect, useMemo, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useQueryClient } from "@tanstack/react-query";
import { CheckSquare, ChevronRight, Pin, Share2, Trash2 } from "lucide-react";
import { CardsLibraryPage } from "../CardsLibraryPage";
import { useMobileCardsI18n } from "../i18n";
import { loadCardSort, saveCardSort } from "../cardSortPreferences";
import { ShareExportSheet } from "../../contentExport/ShareExportSheet";
import { useContentExportI18n } from "../../contentExport/i18n";
import { useAppContext } from "../../../app/AppContext";
import { ActionSheet } from "../../../components/ActionSheet";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { BatchActions } from "../../../components/batch/BatchActions";
import { useMobileBatchI18n } from "../../../components/batch/i18n";
import { useBatchSelection } from "../../../components/batch/useBatchSelection";
import { toast } from "../../../components/toast";
import { definePage, useNavigator } from "../../../router";
import { useCardsQuery, useCardTagsQuery } from "../../../hooks/useCardsQuery";
import * as tauri from "../../../services/tauri";
import type { TagFilterValue } from "../../../components/ContentTagFilterBar";
import type { CardListItem, CardListSort, CardsQueryState } from "../../../types";

function CardsLibraryScreen() {
  const { t } = useMobileCardsI18n();
  const { t: exportT } = useContentExportI18n();
  const { t: batchT } = useMobileBatchI18n();
  const navigator = useNavigator();
  const app = useAppContext();
  const queryClient = useQueryClient();
  const database = app.bootstrap.databases?.activeDatabase ?? "";
  const [tagFilter, setTagFilter] = useState<TagFilterValue>({ mode: "all" });
  const [sort, setSort] = useState<CardListSort>(() => loadCardSort(database));
  const [menuCard, setMenuCard] = useState<CardListItem | null>(null);
  const [exportCard, setExportCard] = useState<CardListItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CardListItem | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);

  useEffect(() => {
    setTagFilter({ mode: "all" });
    setSort(loadCardSort(database));
  }, [database]);

  const handleSortChange = useMemoizedFn((next: CardListSort) => {
    setSort(next);
    saveCardSort(database, next);
  });

  const filterParams = {
    ...(tagFilter.mode === "tag"
      ? { tag: tagFilter.tag }
      : tagFilter.mode === "untagged"
        ? { untagged: true }
        : {}),
    sort,
  };

  const libraryCards = useCardsQuery(database, filterParams);
  const cardTags = useCardTagsQuery(database);
  const visibleCards = useMemo(() => libraryCards.cards?.items ?? [], [libraryCards.cards?.items]);
  const invalidateCardCaches = useMemoizedFn(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["cards", database] }),
      queryClient.invalidateQueries({ queryKey: ["card-tags", database] }),
    ]);
  });

  const batch = useBatchSelection(
    visibleCards,
    libraryCards.cards?.total ?? 0,
    {
      kind: "card",
      ...filterParams,
    },
    invalidateCardCaches
  );
  const allKnownTags = useMemo(
    () => (cardTags.data?.items ?? []).map(item => item.tag),
    [cardTags.data?.items]
  );
  const onOpenCard = useMemoizedFn((cardId: number) => {
    navigator.push("contentDetail", { cardId });
  });

  const handleToggleTop = useMemoizedFn(async (card: CardListItem) => {
    const nextTop = !card.isTop;
    try {
      await tauri.updateCardTop({ id: card.id, isTop: nextTop });
      await queryClient.invalidateQueries({ queryKey: ["cards", database] });
      toast({ type: "success", text: t(nextTop ? "pin.success" : "unpin.success") });
    } catch (error) {
      app.presentError(error, t("pin.failed"));
    }
  });

  const refreshFilteredCards = useMemoizedFn(async (overrides?: Partial<CardsQueryState>) => {
    try {
      return await libraryCards.refreshCards(overrides);
    } catch (error) {
      app.presentError(error, t("load.failed"));
      return libraryCards.cards;
    }
  });

  const menuCardTitle =
    menuCard?.excerpt?.split("\n")[0]?.trim() ||
    (menuCard ? t("fallback", { id: menuCard.id }) : undefined);

  return (
    <>
      <CardsLibraryPage
        onOpenSearch={() => navigator.push("search")}
        onCreateCard={() => navigator.push("quickCapture")}
        onPreviewCard={onOpenCard}
        onLongPressCard={setMenuCard}
        isPreviewOpen={false}
        cards={libraryCards.cards}
        queryState={libraryCards.queryState}
        totalPages={libraryCards.totalPages}
        isLoadingCards={libraryCards.isLoadingCards}
        setQueryState={libraryCards.setQueryState}
        refreshCards={refreshFilteredCards}
        sort={sort}
        onSortChange={handleSortChange}
        tags={cardTags.data?.items ?? []}
        untaggedCount={cardTags.data?.untaggedCount ?? 0}
        totalCardsCount={app.cards.cards?.total}
        tagFilter={tagFilter}
        onTagFilterChange={setTagFilter}
        selectionMode={batch.selecting}
        batchBusy={batch.busy}
        selectedCount={batch.selectedItems.length}
        allSelected={batch.allSelected}
        selectedIds={batch.selectedIds}
        onToggleSelect={batch.toggle}
        onExitSelection={batch.exit}
        onToggleSelectAll={batch.toggleAll}
      />

      <ActionSheet
        open={menuCard !== null}
        kind={t("card")}
        title={menuCardTitle}
        onClose={() => setMenuCard(null)}
        items={[
          {
            key: "pin",
            label: t(menuCard?.isTop ? "unpin.action" : "pin.action"),
            icon: <Pin size={18} />,
            tone: "butter",
            trailing: menuCard?.isTop ? t("pin.status") : undefined,
            onClick: () => {
              if (menuCard) {
                void handleToggleTop(menuCard);
              }
            },
          },
          {
            key: "share-export",
            label: exportT("menu.action"),
            icon: <Share2 size={18} />,
            tone: "sage",
            trailing: <ChevronRight strokeWidth={2} />,
            onClick: () => {
              if (menuCard) {
                setExportCard(menuCard);
              }
            },
          },
          {
            key: "batch-select",
            label: batchT("menu.select"),
            desc: batchT("menu.selectDesc"),
            icon: <CheckSquare size={18} />,
            tone: "apricot",
            onClick: () => {
              if (menuCard) {
                batch.enterWith(menuCard.id);
              }
            },
          },
          {
            key: "delete",
            label: t("delete.action"),
            icon: <Trash2 size={18} />,
            danger: true,
            onClick: () => {
              if (menuCard) {
                setDeleteTarget(menuCard);
              }
            },
          },
        ]}
      />

      <BatchActions batch={batch} allKnownTags={allKnownTags} />

      <ShareExportSheet
        open={exportCard !== null}
        target={
          exportCard
            ? {
                contentId: exportCard.contentId,
                publicShare: { kind: "card", id: exportCard.id },
                content: exportCard.content,
                updatedAt: exportCard.updateTime,
              }
            : null
        }
        onClose={() => setExportCard(null)}
      />

      <MobileConfirmDialog
        open={deleteTarget !== null}
        title={t("delete.title")}
        cancelText={t("cancel")}
        confirmText={t("confirm")}
        danger
        loading={deleteLoading}
        onCancel={() => {
          if (deleteLoading) return;
          setDeleteTarget(null);
        }}
        onConfirm={async () => {
          if (!deleteTarget) return;
          setDeleteLoading(true);
          try {
            await app.handleDeleteCard(deleteTarget.id);
            setDeleteTarget(null);
          } catch {
            // 失败提示由 handleDeleteCard 统一处理
          } finally {
            setDeleteLoading(false);
          }
        }}
      />
    </>
  );
}

export default definePage({
  key: "cardsLibrary",
  match: "single",
  params: {},
  component: CardsLibraryScreen,
});
