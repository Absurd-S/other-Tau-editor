import { afterEach, describe, expect, it, vi } from "vitest";
import { produce } from "immer";
import Board from "../../Board";
import { DEFAULT_PAGE_SKETCH, type BoardElement, type PageSketch } from "../../types";
import { SketchTransforms } from "../../transforms";
import { createRemovalFixture } from "../../collaboration/__tests__/removal-fixture";
import { BoardUtil } from "../BoardUtil";
import PathUtil from "../PathUtil";

const rect = (id: string): BoardElement => ({
  id,
  type: "rect",
  x: 0,
  y: 0,
  width: 100,
  height: 80,
});

const createBoard = (sketch?: PageSketch, readonly = false) =>
  new Board(
    [rect("a")],
    { minX: 0, minY: 0, width: 1000, height: 800, zoom: 1 } as any,
    { selectedElements: [], selectArea: null } as any,
    [],
    [],
    readonly,
    sketch
  );

const toSketch = (board: Board, mode: PageSketch["mode"]) =>
  board.apply({
    type: "set_sketch",
    properties: { mode: board.sketch.mode },
    newProperties: { mode },
  });

afterEach(() => {
  vi.useRealTimers();
});

describe("Board 页级画风（set_sketch）", () => {
  it("文档投影的画风通知到达时，完整快照已包含同一次更新", () => {
    const board = createBoard();
    const observed: unknown[] = [];
    board.on("sketch:change", (sketch: PageSketch) => {
      const snapshot = board.getSnapshot();
      observed.push({
        sketch,
        snapshot: snapshot.sketch,
        ids: snapshot.children.map(node => node.id),
      });
    });
    const next: PageSketch = { mode: "sketch", level: "neat" };
    try {
      const children = [rect("new")];
      board.publishDocument(children, next);
      expect(observed).toEqual([{ sketch: next, snapshot: next, ids: ["new"] }]);
    } finally {
      board.destroy();
    }
  });

  it("缺省为普通，构造参数可传入页面画风", () => {
    expect(createBoard().sketch).toEqual(DEFAULT_PAGE_SKETCH);
    expect(createBoard({ mode: "sketch", level: "loose" }).sketch).toEqual({
      mode: "sketch",
      level: "loose",
    });
  });

  it("应用后更新画风、快照，并发出 sketch:change 与 change", () => {
    const board = createBoard();
    const onSketch = vi.fn();
    const onChange = vi.fn();
    board.on("sketch:change", onSketch);
    board.on("change", onChange);

    toSketch(board, "sketch");

    expect(board.sketch).toEqual({ mode: "sketch", level: "natural" });
    expect(board.getSnapshot().sketch).toBe(board.sketch);
    expect(onSketch).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("不可变替换：旧画风对象不被修改（useSyncExternalStore 依赖引用变化）", () => {
    const initial: PageSketch = { mode: "normal", level: "natural" };
    const board = createBoard(initial);
    toSketch(board, "sketch");
    expect(initial.mode).toBe("normal");
    expect(board.sketch).not.toBe(initial);
  });

  it("进撤销历史：撤销恢复、重做再切回", () => {
    const board = createBoard();
    toSketch(board, "sketch");
    board.undo();
    expect(board.sketch.mode).toBe("normal");
    board.redo();
    expect(board.sketch.mode).toBe("sketch");
  });

  it("与 1 秒内的元素改动（如字体变化后的尺寸回写）合并为同一个撤销条目", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const board = createBoard();
    toSketch(board, "sketch");
    vi.setSystemTime(10_300);
    board.apply({
      type: "set_node",
      path: [0],
      properties: { height: 80 },
      newProperties: { height: 96 },
    });

    board.undo();
    expect(board.sketch.mode).toBe("normal");
    expect(board.children[0].height).toBe(80);
  });

  it("只读白板不应用", () => {
    const board = createBoard(undefined, true);
    toSketch(board, "sketch");
    expect(board.sketch.mode).toBe("normal");
  });

  it("SketchTransforms.setPageSketch：值未变化不产生操作，只记录变化的字段", () => {
    const board = createBoard();
    const onChange = vi.fn();
    board.on("change", onChange);

    SketchTransforms.setPageSketch(board, { mode: "normal", level: "natural" });
    expect(onChange).not.toHaveBeenCalled();
    expect(board.undos).toHaveLength(0);

    SketchTransforms.setPageSketch(board, { mode: "sketch", level: "natural" });
    expect(board.undos[0]).toEqual([
      expect.objectContaining({
        type: "set_sketch",
        properties: { mode: "normal" },
        newProperties: { mode: "sketch" },
      }),
    ]);
  });

  // 回归：属性条带 set_selection 连续改几何图形填充风格与笔触时，协作文档拆分的 set_selection
  // 曾将陈旧的元素快照（含旧 projection data）写回选区，导致第二次修改把填充风格覆盖回初始值
  it("协作文档下连续修改几何图形填充风格与笔触，选区始终绑定最新投影且不回退填充", async () => {
    const fixture = await createRemovalFixture();
    try {
      const { board } = fixture;
      fixture.insert({
        id: "g1",
        type: "geometry",
        geometryType: "rectangle",
        x: 0,
        y: 0,
        width: 120,
        height: 80,
        fill: "#FFD0CE",
        stroke: "#FF6A63",
        strokeWidth: 2,
        paths: ["M 0 0 L 100 0 L 100 100 L 0 100 Z"],
        sketch: { mode: "sketch" },
        text: { content: [], align: "center" },
      });
      board.apply(
        [
          {
            type: "set_selection",
            properties: board.selection,
            newProperties: { selectArea: null, selectedElements: [board.children[0]] },
          },
        ],
        false
      );

      const applyAttributeChange = (mutate: (draft: BoardElement) => void) => {
        const selected = board.selection.selectedElements[0];
        const next = produce(selected, mutate);
        const path = PathUtil.getPathByElement(board, next)!;
        const current = PathUtil.getElementByPath(board, path)!;
        board.apply([
          ...BoardUtil.diffNodePatchOnly(current, next, path),
          {
            type: "set_selection",
            properties: board.selection,
            newProperties: { ...board.selection, selectedElements: [next] },
          },
        ]);
      };

      applyAttributeChange(draft => {
        draft.fillStyle = "hatch";
      });
      expect(board.children[0].fillStyle).toBe("hatch");
      expect(board.selection.selectedElements[0]).toBe(board.children[0]);

      applyAttributeChange(draft => {
        draft.sketch = { ...draft.sketch, level: "loose" };
      });
      expect(board.children[0].fillStyle).toBe("hatch");
      expect(board.children[0].sketch).toEqual({ mode: "sketch", level: "loose" });
      expect(board.selection.selectedElements[0]).toBe(board.children[0]);
    } finally {
      fixture.dispose();
    }
  });
});
