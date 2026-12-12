import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CardDetailResponse, ProjectItem } from "../../../../types";
import * as tauri from "../../../../services/tauri";
import { useNoteWriteState, type NoteWriteTarget } from "../useNoteWriteState";
import { invalidateNoteQueries } from "../../../../services/aiChat/noteQueries";
import { setActiveDatabase } from "../../../../services/database-runtime";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

vi.mock("../../../../services/tauri", () => ({
  getCardDetail: vi.fn(),
  updateCardTags: vi.fn(),
  deleteCard: vi.fn(),
  projectItemList: vi.fn(),
  projectGet: vi.fn(),
  projectItemRemoveAt: vi.fn(),
}));

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let current: ReturnType<typeof useNoteWriteState>;
let card: CardDetailResponse | null;
let target: NoteWriteTarget;
function Probe() {
  current = useNoteWriteState(target);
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
  setActiveDatabase("original.db");
  vi.mocked(invoke).mockResolvedValue("first");
  target = { kind: "card", cardId: 7, contentId: 70 };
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

it("外部修改标签或删除时同步已经挂载的结果卡", async () => {
  await mount();
  if (!card) throw new Error("Missing initial card");
  card = { ...card, tags: ["shared"] };
  await act(async () => invalidateNoteQueries(client));
  await flush();
  expect(current.tags).toEqual(["shared"]);
  card = null;
  await act(async () => invalidateNoteQueries(client));
  await flush();
  expect(current.removed).toBe(true);
});

it("撤销项目根目录的创建只移除原挂载，保留后续共享挂载和可读状态", async () => {
  target = { kind: "project-item", projectItemId: 7, contentId: 70, projectId: 5, parentId: 0 };
  let mountedAtOrigin = true;
  const document: ProjectItem = {
    id: 7,
    title: "Shared document",
    contentId: 70,
    tags: ["shared"],
    parents: [9],
    projects: [2, 5],
    children: [],
    projectItemType: "document",
    refType: "",
    refId: 0,
    count: 0,
    createTime: 1,
    updateTime: 1,
  };
  vi.mocked(tauri.projectItemList).mockImplementation(async () => [
    { ...document, projects: mountedAtOrigin ? [2, 5] : [2] },
    { ...document, id: 9, children: [7], parents: [], projects: [2], tags: [] },
  ]);
  vi.mocked(tauri.projectGet).mockImplementation(async () => ({
    id: 5,
    title: "Original",
    children: mountedAtOrigin ? [7] : [],
    descText: "",
    archived: false,
    pinned: false,
    createTime: 1,
    updateTime: 1,
    itemCount: 1,
  }));
  vi.mocked(tauri.projectItemRemoveAt).mockImplementation(async payload => {
    expect(payload).toEqual({ projectId: 5, parentId: 0, documentId: 7 });
    mountedAtOrigin = false;
    return { ...payload, contentId: 70, index: 0, stillMounted: true };
  });
  await mount();
  await act(async () => {
    expect(await current.undo()).toBe(true);
  });
  await flush();
  expect(current.removed).toBe(false);
  expect(current.ready).toBe(true);
  expect(current.canUndo).toBe(false);
  expect(current.tags).toEqual(["shared"]);
  await act(async () => {
    expect(await current.undo()).toBe(false);
  });
  expect(tauri.projectItemRemoveAt).toHaveBeenCalledTimes(1);
});

it("撤销等待笔记读取时切换资料库，不删除新资料库中相同 ID 的笔记", async () => {
  await mount();
  let release!: (value: CardDetailResponse) => void;
  vi.mocked(tauri.getCardDetail).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve;
      })
  );
  let result!: Promise<unknown>;
  await act(async () => {
    result = current.undo().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
  });
  setActiveDatabase("other.db");
  await act(async () => {
    release(card!);
    expect(String(await result)).toContain("DATABASE_REPLACED");
  });
  expect(tauri.deleteCard).not.toHaveBeenCalled();
});

it("改标签向原生命令传递开始时的资料库代次", async () => {
  await mount();
  await act(async () => {
    await current.saveTags(["B"]);
  });
  expect(tauri.updateCardTags).toHaveBeenCalledWith(
    { id: 7, tags: ["B"] },
    expect.objectContaining({ database: "original.db", generation: "first" })
  );
});
