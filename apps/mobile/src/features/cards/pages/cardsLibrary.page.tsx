// 卡片库页：无标签筛选时与首页共享同一 query 缓存，按标签筛选时独立查询不干扰首页最近卡片。
// 点卡片直接进详情页（contentDetail 的 cardId 入口），更新类型/删除在详情页 ⋯ 菜单。

import { useEffect, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { CardsLibraryPage } from "../CardsLibraryPage";
import { useAppContext } from "../../../app/AppContext";
import { definePage, useNavigator } from "../../../router";
import { useCardsQuery, useCardTagsQuery } from "../../../hooks/useCardsQuery";
import type { TagFilterValue } from "../../../components/ContentTagFilterBar";
import type { CardsQueryState } from "../../../types";

function CardsLibraryScreen() {
  const navigator = useNavigator();
  const app = useAppContext();
  const database = app.bootstrap.databases?.activeDatabase ?? "";
  const [tagFilter, setTagFilter] = useState<TagFilterValue>({ mode: "all" });

  useEffect(() => {
    setTagFilter({ mode: "all" });
  }, [database]);

  const filterParams =
    tagFilter.mode === "tag"
      ? { tag: tagFilter.tag }
      : tagFilter.mode === "untagged"
        ? { untagged: true }
        : undefined;

  const libraryCards = useCardsQuery(database, filterParams);
  const cardTags = useCardTagsQuery(database);

  const onOpenCard = useMemoizedFn((cardId: number) => {
    navigator.push("contentDetail", { cardId });
  });

  const refreshFilteredCards = useMemoizedFn(async (overrides?: Partial<CardsQueryState>) => {
    try {
      return await libraryCards.refreshCards(overrides);
    } catch (error) {
      app.presentError(error, "读取卡片列表失败");
      return libraryCards.cards;
    }
  });

  return (
    <CardsLibraryPage
      onOpenSearch={() => navigator.push("search")}
      onCreateCard={() => navigator.push("quickCapture")}
      onPreviewCard={onOpenCard}
      isPreviewOpen={false}
      cards={libraryCards.cards}
      queryState={libraryCards.queryState}
      totalPages={libraryCards.totalPages}
      isLoadingCards={libraryCards.isLoadingCards}
      setQueryState={libraryCards.setQueryState}
      refreshCards={refreshFilteredCards}
      tags={cardTags.data?.items ?? []}
      untaggedCount={cardTags.data?.untaggedCount ?? 0}
      totalCardsCount={app.cards.cards?.total}
      tagFilter={tagFilter}
      onTagFilterChange={setTagFilter}
    />
  );
}

export default definePage({
  key: "cardsLibrary",
  match: "single",
  params: {},
  component: CardsLibraryScreen,
});
