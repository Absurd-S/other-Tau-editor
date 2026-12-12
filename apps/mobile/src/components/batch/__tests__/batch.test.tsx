import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setActiveDatabase } from "../../../services/database-runtime";
import type { BatchItem } from "../../../services/tauri";
import { toastQueue } from "../../toast";
import { BatchTagSheet } from "../BatchTagSheet";
import { buildBatchMarkdown } from "../batchExport";
import { useBatchSelection } from "../useBatchSelection";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async original => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

const items: BatchItem[] = [1, 2, 3].map(id => ({
  id,
  contentId: id,
  isTop: id === 1,
  tags: ["work"],
}));
const firstPage = items.slice(0, 1);
let batch: ReturnType<typeof useBatchSelection>;
let root: ReturnType<typeof createRoot>;

function List() {
  batch = useBatchSelection(
    firstPage,
    items.length,
    { kind: "card", tag: "work" },
    () => undefined
  );
  return null;
}

beforeEach(() => {
  setActiveDatabase("A");
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  toastQueue.clearAll();
  setActiveDatabase("");
  invoke.mockReset();
});

async function selectAll() {
  await act(async () => root.render(<List />));
  act(() => batch.enterWith(1));
  expect(batch.allSelected).toBe(false);
  await act(async () => batch.toggleAll());
  expect(batch.selectedItems.map(item => item.id)).toEqual([1, 2, 3]);
}

it("全选覆盖未加载项，删除期间返回不会丢失失败项，再次提交只删除剩余项", async () => {
  let fail = true;
  const removed: number[] = [];
  invoke.mockImplementation(async (command, args) => {
    if (command === "database_generation") return "generation-a";
    if (command === "get_batch_items") return items;
    if (command !== "delete_card") throw new Error(command);
    batch.exit();
    if (args.id === 2 && fail) return 0;
    removed.push(args.id);
    return 1;
  });
  await selectAll();
  await act(async () => batch.apply({ type: "delete" }));
  expect(removed).toEqual([1, 3]);
  expect(batch.selecting).toBe(true);
  expect(batch.selectedItems.map(item => item.id)).toEqual([2]);
  fail = false;
  await act(async () => batch.apply({ type: "delete" }));
  expect(removed).toEqual([1, 3, 2]);
  expect(batch.selecting).toBe(false);
});

it("切库立即停止后续置顶，不把旧批次的数值 ID 发给新库", async () => {
  const writes: unknown[] = [];
  invoke.mockImplementation(async (command, args) => {
    if (command === "database_generation") return "generation-a";
    if (command === "get_batch_items") return items;
    if (command !== "update_card_top") throw new Error(command);
    writes.push(args);
    setActiveDatabase("B");
  });
  await selectAll();
  await act(async () => batch.apply({ type: "pin", isTop: true }));
  expect(writes).toEqual([
    { context: { database: "A", generation: "generation-a" }, payload: { id: 2, isTop: true } },
  ]);
});

it("原生发现同名库代际变化时终止批量标签操作", async () => {
  const writes: number[] = [];
  invoke.mockImplementation(async (command, args) => {
    if (command === "database_generation") return "generation-a";
    if (command === "get_batch_items") return items;
    if (command !== "update_card_tags") throw new Error(command);
    writes.push(args.payload.id);
    throw new Error("DATABASE_REPLACED: stale generation");
  });
  await selectAll();
  await act(async () => batch.apply({ type: "tag", change: { addTags: ["new"], removeTags: [] } }));
  expect(writes).toEqual([1]);
  expect(batch.selecting).toBe(false);
});

it("合并导出保留读取失败前后的正文，跳过空白并响应取消", async () => {
  const abort = new AbortController();
  const reads: number[] = [];
  invoke.mockImplementation(async (command, args) => {
    if (command === "database_generation") return "generation-a";
    if (command !== "get_content_detail") throw new Error(command);
    reads.push(args.contentId);
    if (args.contentId === 2) throw new Error("CONTENT_NOT_FOUND");
    return {
      content: [
        {
          type: "paragraph",
          children: [{ type: "formatted", text: args.contentId === 1 ? "first" : "last" }],
        },
      ],
    };
  });
  const result = await buildBatchMarkdown(
    "A",
    [...items, { ...items[0], id: 4, contentId: null }],
    abort.signal
  );
  expect(result).toMatchObject({ count: 2, failed: 1, empty: 1 });
  expect(result?.markdown).toMatch(/first[\s\S]*last/);
  reads.length = 0;
  invoke
    .mockImplementationOnce(async () => "generation-a")
    .mockImplementationOnce(async () => {
      abort.abort();
      return { content: [] };
    });
  expect(await buildBatchMarkdown("A", items, abort.signal)).toBeNull();
  expect(reads).toEqual([]);
});

it("标签名与对象原型同名时，部分拥有仍可依次切换到全部添加、移除和恢复", async () => {
  await act(async () =>
    root.render(
      <BatchTagSheet
        open
        kind="article"
        selectedItems={[
          { id: 1, tags: ["constructor", "__proto__"] },
          { id: 2, tags: [] },
        ]}
        allKnownTags={[]}
        onApply={async () => undefined}
        onClose={() => undefined}
      />
    )
  );
  const tags = document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) {
    expect(tag.getAttribute("aria-checked")).toBe("mixed");
    for (const state of ["true", "false", "mixed"]) {
      act(() => tag.click());
      expect(tag.getAttribute("aria-checked")).toBe(state);
    }
  }
});
