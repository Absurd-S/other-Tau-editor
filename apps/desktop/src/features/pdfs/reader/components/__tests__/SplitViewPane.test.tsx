import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AnnotationLayer, AnnotationToken } from "@embedpdf/react/annotation";
import { renderPlugin } from "@embedpdf/react/render";
import { DocumentScope, KernelProvider } from "@embedpdf/react/runtime";
import { Stage, StageToken, stagePlugin } from "@embedpdf/react/stage";
import { openLinkPdf } from "../../__tests__/pdfLinkFixture";
import { SPLIT_STAGE_TOKEN } from "../../readerContext";
import { SplitViewPane } from "../SplitViewPane";

let fixture: Awaited<ReturnType<typeof openLinkPdf>>;
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("Worker", undefined);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = () => undefined;
      disconnect = () => undefined;
    }
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(816);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  fixture = await openLinkPdf([
    stagePlugin({
      id: "stage-split",
      token: SPLIT_STAGE_TOKEN,
      zoom: { mode: "fit-width" },
      interaction: false,
      responsive: [],
    }),
    renderPlugin(),
  ]);
  await fixture.kernel.capability(AnnotationToken).refresh();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  await fixture.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["highlight", "free-text"] as const)(
  "同页的 %s 标注在分屏中保持独立翻页和缩放，选择与更新不触发循环",
  async subtype => {
    const annotation = fixture.kernel.capability(AnnotationToken);
    if (subtype === "free-text") {
      await annotation.create(0, {
        subtype,
        rect: { x: 72, y: 200, width: 200, height: 50 },
        contents: "shared annotation",
      });
    }
    const record = annotation.list().find(item => item.subtype === subtype);
    if (!record) throw new Error("测试文档缺少目标标注");
    const mount = (split: boolean) =>
      act(async () =>
        root.render(
          <KernelProvider kernel={fixture.kernel}>
            <DocumentScope id={fixture.documentId}>
              <Stage>{() => <AnnotationLayer />}</Stage>
              {split && (
                <SplitViewPane
                  initialPageIndex={0}
                  primaryPage={1}
                  totalPages={fixture.pages.length}
                  night={false}
                  records={[]}
                  direction="vertical"
                  onToggleDirection={() => undefined}
                  onClose={() => undefined}
                />
              )}
            </DocumentScope>
          </KernelProvider>
        )
      );

    await mount(false);
    // 同页的两个标注层曾在分屏挂载后相互触发更新，耗尽 React 更新深度。
    await mount(true);
    const primary = fixture.kernel.capability(StageToken);
    const split = fixture.kernel.capability(SPLIT_STAGE_TOKEN);
    expect(split.getZoomLevel()).not.toBe(primary.getZoomLevel());
    await act(async () => {
      annotation.selection.select([record.ref]);
      await annotation.update(record.ref, { color: "#00ff00" });
      primary.rotateViewBy(90);
    });
    expect(split.getViewRotation()).toBe(0);
    await act(async () => split.goToPage(1, { behavior: "instant" }));
    expect(split.getCurrentPageIndex()).toBe(1);
    expect(primary.getCurrentPageIndex()).toBe(0);
    await act(async () => {
      split.goToPage(0, { behavior: "instant" });
      split.zoomIn();
    });
    expect(primary.getZoomLevel()).toBe(1);
    await mount(false);
    await mount(true);
    expect(split.getCurrentPageIndex()).toBe(primary.getCurrentPageIndex());
  }
);
