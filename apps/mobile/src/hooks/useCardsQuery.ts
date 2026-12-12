// 卡片列表数据层：基于 TanStack Query 的无限列表。
// - query key 按搜索条件参数化，条件变化自动重新拉取首页
// - "加载更多" = fetchNextPage，缓存恢复由 query 语义承载（gcTime 内返回秒显）
// - 对外接口与旧 useState 实现保持一致，消费方零改动

import { useMemo, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Descendant } from "slate";
import type { CardListSort, CardsOverviewResponse, CardsQueryState } from "../types";
import * as tauri from "../services/tauri";

const DEFAULT_PAGE_SIZE = 20;

type CardsPage = CardsOverviewResponse;

function mergePages(pages: CardsPage[]): CardsOverviewResponse {
  if (pages.length === 0) {
    return {
      total: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE,
      query: "",
      searchMode: "none",
      items: [],
    };
  }
  const last = pages[pages.length - 1];
  return {
    ...last,
    items: pages.flatMap(page => page.items),
  };
}

export function useCardTagsQuery(database: string) {
  return useQuery({
    queryKey: ["card-tags", database] as const,
    enabled: Boolean(database),
    queryFn: () => tauri.getCardTags(),
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });
}

export function useCardsQuery(
  database: string,
  filter?: { tag?: string; untagged?: boolean; sort?: CardListSort }
) {
  const queryClient = useQueryClient();
  const normalizedTag = filter?.untagged ? undefined : filter?.tag?.trim() || undefined;
  const untagged = Boolean(filter?.untagged);
  const sort: CardListSort = filter?.sort ?? "created";
  const [requestState, setQueryState] = useState<CardsQueryState>({
    query: "",
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE,
    tag: normalizedTag,
    untagged,
    sort,
  });

  const queryKey = useMemo(
    () =>
      [
        "cards",
        database,
        { query: requestState.query, tag: normalizedTag ?? "", untagged, sort },
      ] as const,
    [database, requestState.query, normalizedTag, untagged, sort]
  );

  const infiniteQuery = useInfiniteQuery({
    queryKey,
    enabled: Boolean(database),
    queryFn: ({ pageParam }) =>
      tauri.getCardsOverview({
        page: pageParam,
        pageSize: requestState.pageSize,
        query: requestState.query,
        tag: normalizedTag,
        untagged: untagged || undefined,
        sort,
      }),
    initialPageParam: 1,
    getNextPageParam: (lastPage, allPages) => {
      const totalPages = Math.max(1, Math.ceil(lastPage.total / lastPage.pageSize));
      const loadedPages = allPages.length;
      return loadedPages < totalPages ? loadedPages + 1 : undefined;
    },
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });

  const data = infiniteQuery.data;
  const queryState = useMemo<CardsQueryState>(
    () => ({
      ...requestState,
      tag: normalizedTag,
      untagged,
      sort,
      page: data?.pages.length ?? 1,
      pageSize: data?.pages.at(-1)?.pageSize ?? requestState.pageSize,
    }),
    [requestState, normalizedTag, untagged, sort, data]
  );

  const cards = useMemo(() => (data ? mergePages(data.pages) : null), [data]);

  const totalPages = useMemo(() => {
    if (!cards) return 1;
    return Math.max(1, Math.ceil(cards.total / cards.pageSize));
  }, [cards]);

  /** 兼容旧接口：刷新列表（首页或按 overrides），加载更多传 { page: prev+1 } */
  const refreshCards = useMemoizedFn(
    async (overrides?: Partial<CardsQueryState>): Promise<CardsOverviewResponse | null> => {
      const nextState = { ...queryState, ...overrides };
      const conditionChanged = nextState.query !== requestState.query;

      if (conditionChanged) {
        setQueryState(prev => ({
          ...prev,
          query: nextState.query ?? prev.query,
          page: 1,
        }));
        return cards;
      }

      if (nextState.page === 1) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["cards", database] }),
          queryClient.invalidateQueries({ queryKey: ["card-tags", database] }),
        ]);
        return cards;
      }

      // 加载更多：逐页补齐到目标页
      const target = Math.max(1, nextState.page ?? 1);
      const loaded = data?.pages.length ?? 0;
      for (let page = loaded + 1; page <= target; page += 1) {
        const next = await infiniteQuery.fetchNextPage();
        if (next.isError) throw next.error;
        if (!next.hasNextPage) break;
      }
      return cards;
    }
  );

  const patchCardsByContent = useMemoizedFn(
    (payload: { contentId: number; content: Descendant[]; updateTime: number }) => {
      queryClient.setQueriesData<{ pages: CardsPage[]; pageParams: number[] }>(
        { queryKey: ["cards", database] },
        prev => {
          if (!prev) return prev;
          let changed = false;
          const pages = prev.pages.map(page => {
            let pageChanged = false;
            const items = page.items.map(item => {
              if (item.contentId !== payload.contentId) {
                return item;
              }
              pageChanged = true;
              return {
                ...item,
                content: payload.content,
                updateTime: Math.max(item.updateTime, payload.updateTime),
              };
            });
            if (!pageChanged) return page;
            changed = true;
            return { ...page, items };
          });
          if (!changed) return prev;
          return { ...prev, pages };
        }
      );
    }
  );

  // 返回值 memo 化：字段不变时引用稳定（cards/totalPages 已 memo，回调经 useMemoizedFn）
  return useMemo(
    () => ({
      cards,
      totalPages,
      queryState,
      isLoadingCards: infiniteQuery.isLoading,
      setQueryState,
      refreshCards,
      patchCardsByContent,
    }),
    [
      cards,
      totalPages,
      queryState,
      infiniteQuery.isLoading,
      setQueryState,
      refreshCards,
      patchCardsByContent,
    ]
  );
}
