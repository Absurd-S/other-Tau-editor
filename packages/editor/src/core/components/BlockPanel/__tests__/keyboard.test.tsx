import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { Editor as SlateEditor, Node, Transforms } from "slate";
import { afterEach, expect, it } from "vitest";
import { Editor, createEditorKit, type EditorRef } from "@tau/editor";
import { createHeaderExtension } from "../../../../extensions/header/src";

let dispose: () => Promise<void>;
afterEach(async () => dispose());

async function mount(text = "") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ref = createRef<EditorRef>();
  const kit = createEditorKit({ extensions: [createHeaderExtension()] });
  dispose = async () => {
    await act(async () => root.unmount());
    window.getSelection()?.removeAllRanges();
    host.remove();
  };
  await act(async () =>
    root.render(
      <DndProvider backend={HTML5Backend}>
        <Editor
          ref={ref}
          kit={kit}
          readonly={false}
          initValue={[{ type: "paragraph", children: [{ type: "formatted", text }] }]}
        />
      </DndProvider>
    )
  );
  const editor = ref.current?.getEditor();
  const target = ref.current?.getEditableElement();
  if (!editor || !target) throw new Error("编辑器未挂载");
  // jsdom 不计算可编辑性和光标位置，斜杠菜单需要原生选区定位。
  Object.defineProperty(target, "isContentEditable", { value: true });
  await act(async () => Transforms.select(editor, SlateEditor.end(editor, [])));
  const range = document.createRange();
  range.getBoundingClientRect = () => new DOMRect();
  range.selectNodeContents(target);
  range.collapse(false);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  const type = (value: string) => act(async () => editor.insertText(value));
  const press = async (key: string, keyCode: number) => {
    const event = new KeyboardEvent("keydown", {
      key,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  await type("/");
  return { editor, type, press };
}

// 视频笔记中普通的半角斜杠触发搜索，零匹配时曾持续吞掉回车和方向键。
it("斜杠后没有匹配项时，方向键放行，回车保留原文并换段", async () => {
  const { editor, type, press } = await mount("3.屏蔽");
  await type("非屏蔽");
  expect(await press("ArrowDown", 40)).toBe(false);
  expect(await press("ArrowUp", 38)).toBe(false);
  await press("Enter", 13);
  expect(editor.children.map(node => Node.string(node))).toEqual(["3.屏蔽/非屏蔽", ""]);
  expect(editor.selection?.anchor).toEqual(SlateEditor.start(editor, [1]));
});

it("退格重新匹配后，回车仍能执行命令", async () => {
  const { editor, type, press } = await mount();
  await type("h2无");
  await press("Backspace", 8);
  await press("Enter", 13);
  expect(editor.children[0]).toMatchObject({ type: "header", level: 2 });
  expect(Node.string(editor)).toBe("");
});

it("移动光标离开命令后，回车不会误执行新位置的同名命令", async () => {
  const { editor, type, press } = await mount("/h2正文");
  await type("h2");
  await act(async () => Transforms.select(editor, { path: [0, 0], offset: 3 }));
  await press("Enter", 13);
  expect(editor.children.map(node => Node.string(node))).toEqual(["/h2", "正文/h2"]);
});

it("搜索无结果时点击外部会退出，退格不会重新打开菜单", async () => {
  const { editor, type, press } = await mount();
  await type("h2无");
  await act(async () => {
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  await press("Backspace", 8);
  await press("Enter", 13);
  expect(editor.children.map(node => Node.string(node))).toEqual(["/h2", ""]);
});
