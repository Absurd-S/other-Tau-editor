import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CardDetailResponse } from "../../../../types";
import * as tauri from "../../../../services/tauri";
import { useNoteWriteState } from "../useNoteWriteState";

vi.mock("../../../../services/tauri", () => ({
  getCardDetail: vi.fn(),
  updateCardTags: vi.fn(),
  deleteCard: vi.fn(),
}));

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let current: ReturnType<typeof useNoteWriteState>;
let card: CardDetailResponse | null;
function Probe() {
  current = useNoteWriteState({ kind: "card", cardId: 7, contentId: 70 });
  return null;
}
const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
async function mount() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
  );
  await flush();
}
async function remount() {
  await act(async () => root.render(null));
  await mount();
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  card = {
    id: 7,
    contentId: 70,
    tags: ["A"],
    isTop: false,
    content: [],
    count: 0,
    links: [],
    createTime: 1,
    updateTime: 1,
  };
  vi.mocked(tauri.getCardDetail).mockImplementation(async () => {
    if (!card) throw new Error("CARD_NOT_FOUND: removed");
    return { ...card, tags: [...card.tags] };
  });
  vi.mocked(tauri.updateCardTags).mockImplementation(async ({ tags }) => {
    if (!card) throw new Error("CARD_NOT_FOUND: removed");
    card = { ...card, tags };
    return card;
  });
  vi.mocked(tauri.deleteCard).mockImplementation(async () => {
    card = null;
    return 1;
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.useRealTimers();
});

it("改标签和撤销后的状态在重挂载时从真实记录恢复", async () => {
  await mount();
  await act(async () => {
    expect(await current.saveTags(["B"])).toBe(true);
  });
  await remount();
  expect(current.tags).toEqual(["B"]);
  await act(async () => {
    expect(await current.undo()).toBe(true);
  });
  await remount();
  expect(current.removed).toBe(true);
  expect(current.ready).toBe(false);
});

it("外部删除后不再写入标签，也不把读取故障误判为已删除", async () => {
  await mount();
  vi.mocked(tauri.getCardDetail).mockRejectedValueOnce(new Error("DB_OPEN_FAILED"));
  await act(async () => {
    await expect(current.refresh()).rejects.toThrow("DB_OPEN_FAILED");
  });
  await flush();
  expect(current.removed).toBe(false);
  card = null;
  await act(async () => {
    expect(await current.saveTags(["C"])).toBe(false);
  });
  await flush();
  expect(current.removed).toBe(true);
  expect(tauri.updateCardTags).not.toHaveBeenCalled();
});

it("标签写入期间拒绝重复操作，失败后保留原标签并允许重试", async () => {
  await mount();
  let fail: ((error: Error) => void) | undefined;
  vi.mocked(tauri.updateCardTags).mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      })
  );
  let first: Promise<boolean | null>;
  await act(async () => {
    first = current.saveTags(["B"]);
    await Promise.resolve();
    expect(await current.undo()).toBeNull();
  });
  await act(async () => {
    if (!fail) throw new Error("标签写入未发起");
    fail(new Error("write failed"));
    await expect(first).rejects.toThrow("write failed");
  });
  await flush();
  expect(current.tags).toEqual(["A"]);
  expect(current.busy).toBeNull();
  expect(tauri.deleteCard).not.toHaveBeenCalled();
  await act(async () => {
    expect(await current.saveTags(["C"])).toBe(true);
  });
  await flush();
  expect(current.tags).toEqual(["C"]);
});
