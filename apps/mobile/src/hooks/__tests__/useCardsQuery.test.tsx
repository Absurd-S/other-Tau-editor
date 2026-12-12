import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { CardsOverviewResponse } from "../../types";
import { useCardsQuery } from "../useCardsQuery";

vi.mock("../../services/tauri", () => ({ getCardsOverview: vi.fn() }));

it("切换标签的首帧页码来自当前筛选缓存，首页最近卡片保持独立", async () => {
  const client = new QueryClient();
  const page = (number: number, id: number): CardsOverviewResponse => ({
    page: number,
    pageSize: 20,
    total: 100,
    query: "",
    searchMode: "none",
    items: [
      {
        id,
        contentId: id * 10,
        createTime: 1,
        updateTime: 1,
        isTop: false,
        count: 0,
        linkCount: 0,
        tags: [],
        excerpt: "",
        content: [],
      },
    ],
  });
  const allKey = ["cards", "one.db", { query: "", tag: "", untagged: false, sort: "created" }];
  const tagKey = ["cards", "one.db", { query: "", tag: "工作", untagged: false, sort: "created" }];
  client.setQueryData(allKey, { pages: [page(1, 1), page(2, 2)], pageParams: [1, 2] });
  client.setQueryData(tagKey, { pages: [page(1, 7)], pageParams: [1] });
  const frames: { tag?: string; page: number; libraryIds: number[]; homeIds: number[] }[] = [];
  function Probe({ tag }: { tag?: string }) {
    const home = useCardsQuery("one.db");
    const library = useCardsQuery("one.db", { tag });
    useLayoutEffect(() => {
      frames.push({
        tag: library.queryState.tag,
        page: library.queryState.page,
        libraryIds: library.cards?.items.map(item => item.id) ?? [],
        homeIds: home.cards?.items.map(item => item.id) ?? [],
      });
    });
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>
      )
    );
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Probe tag="工作" />
        </QueryClientProvider>
      )
    );
    const filtered = frames.filter(frame => frame.libraryIds.includes(7));
    expect(filtered.length).toBeGreaterThan(0);
    for (const frame of filtered) {
      expect(frame).toEqual({ tag: "工作", page: 1, libraryIds: [7], homeIds: [1, 2] });
    }
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});
