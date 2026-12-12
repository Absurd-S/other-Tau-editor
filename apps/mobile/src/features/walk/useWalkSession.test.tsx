import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import * as tauri from "../../services/tauri";
import { publishContentUpdate } from "../cards/contentSyncBus";
import { useMobileWalkI18n } from "./i18n";
import { useWalkSession } from "./useWalkSession";

vi.mock("../../services/tauri", () => ({
  randomWalkGet: vi.fn(),
  randomWalkPick: vi.fn(),
  randomWalkMarkSeen: vi.fn(async () => undefined),
  randomWalkMute: vi.fn(async () => undefined),
}));

function item(id: number): tauri.WalkItem {
  return {
    ref: { kind: "card", id },
    contentId: id,
    title: "initial",
    firstLine: "initial",
    createTime: 1,
    updateTime: 1,
    lastSeenTime: null,
    reason: { type: "random" },
    isTop: false,
    tags: [],
    words: 700,
    truncated: true,
    paragraphs: ["initial"],
    diaryDate: null,
    diaryType: null,
    note: null,
    source: null,
    excerpt: null,
  };
}

let session: ReturnType<typeof useWalkSession>;
function Reader({ active }: { active: boolean }) {
  session = useWalkSession("A", "card:1", active, useMobileWalkI18n());
  return null;
}

async function mount() {
  const root = createRoot(document.createElement("div"));
  const client = new QueryClient();
  const render = (active: boolean) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Reader active={active} />
        </QueryClientProvider>
      );
    });
  afterEachUnmount = () => act(() => root.unmount());
  await render(true);
  return render;
}

let afterEachUnmount: () => void;
afterEach(() => {
  afterEachUnmount();
  vi.resetAllMocks();
});

it("连续翻页只消费同一份预取，回退后迟到的岔路不覆盖当前位置", async () => {
  let resolve!: (value: tauri.WalkItem) => void;
  const pending = new Promise<tauri.WalkItem>(done => {
    resolve = done;
  });
  vi.mocked(tauri.randomWalkGet).mockResolvedValueOnce(item(1));
  vi.mocked(tauri.randomWalkPick).mockResolvedValue(null).mockReturnValueOnce(pending);
  await mount();
  await act(async () => {
    const first = session.goNext();
    const second = session.goNext();
    resolve(item(2));
    await Promise.all([first, second]);
  });
  expect(session.currentStep.item.ref.id).toBe(2);
  expect(session.trail.map(step => step.item.ref.id)).toEqual([1, 2]);
  vi.mocked(tauri.randomWalkGet).mockResolvedValueOnce(item(3));
  await act(async () => {
    const branch = session.followNeighbor({ ref: item(3).ref, title: "", relation: "link" });
    session.goPrev();
    await branch;
  });
  expect(session.currentStep.item.ref.id).toBe(1);
  expect(session.trail.map(step => step.item.ref.id)).toEqual([1, 2]);
});

it("清空正文后翻回不复活旧摘要，恢复页面时重读当前实体并保留足迹", async () => {
  vi.mocked(tauri.randomWalkGet).mockResolvedValueOnce(item(1));
  vi.mocked(tauri.randomWalkPick).mockResolvedValue(null).mockResolvedValueOnce(item(2));
  const render = await mount();
  await act(async () => {
    await session.goNext();
  });
  await act(async () => {
    publishContentUpdate({ contentId: 1, sourceId: "editor", content: [] });
    session.goPrev();
  });
  expect(session.currentStep.item).toMatchObject({
    paragraphs: [],
    title: "",
    words: 0,
    truncated: false,
  });
  await act(async () => {
    await session.goNext();
  });
  await render(false);
  vi.mocked(tauri.randomWalkGet).mockResolvedValueOnce({ ...item(2), tags: ["edited"] });
  await render(true);
  expect(session.currentStep.item.tags).toEqual(["edited"]);
  expect(session.trail.map(step => step.item.ref.id)).toEqual([1, 2]);
});

it("静音成功但补抽失败时不还原已隐藏内容，重试后能继续漫步", async () => {
  vi.mocked(tauri.randomWalkGet).mockResolvedValueOnce(item(1)).mockResolvedValue(null);
  vi.mocked(tauri.randomWalkPick)
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(item(2))
    .mockResolvedValue(null);
  await mount();
  await act(async () => {
    await session.handleMuteCurrent();
  });
  expect(session.failed).toBe(true);
  expect(session.trail).toEqual([]);
  await act(async () => {
    await session.boot();
  });
  expect(session.currentStep.item.ref.id).toBe(2);
  expect(session.failed).toBe(false);
});

it("长途漫步仍可按足迹跳回起点，并读取其最新正文", async () => {
  let nextId = 1;
  vi.mocked(tauri.randomWalkGet).mockImplementation(async (_, ref) => item(ref.id));
  vi.mocked(tauri.randomWalkPick).mockImplementation(async () => item(++nextId));
  await mount();
  for (let index = 0; index < 30; index++) {
    await act(async () => {
      await session.goNext();
    });
  }
  vi.mocked(tauri.randomWalkGet).mockImplementation(async (_, ref) => ({
    ...item(ref.id),
    paragraphs: ["edited"],
  }));
  await act(async () => {
    await session.jump(0);
  });
  expect(session.currentStep.item.ref.id).toBe(1);
  expect(session.currentStep.item.paragraphs).toEqual(["edited"]);
  await act(async () => {
    await session.goNext();
  });
  expect(session.currentStep.item.ref.id).toBe(2);
});
