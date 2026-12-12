import { act, createRef } from "react";
import { webcrypto } from "node:crypto";
import { createRoot } from "react-dom/client";
import { Editor as SlateEditor, Node, Text, Transforms, type Descendant } from "slate";
import * as Y from "yjs";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { describe, expect, it, vi } from "vitest";
import { Editor, createEditorKit, type EditorRef } from "@tau/editor";
import { IExtensionErrorReporter, type ExtensionErrorEvent } from "@tau/editor/core";
import { standardExtensions } from "@tau/editor/presets/standard";
import codeBlock from "@tau/editor/extensions/code-block";
import { mathExtensions } from "@tau/editor/extensions/math";
import { textFormattingExtension } from "@tau/editor/extensions/text-formatting";
import { createDefaultEditorSlots } from "@tau/editor/extensions/media/slots";
import { IEditorSlots } from "@tau/editor/extensions/media/services";
import { NodeTree, validateNodeTree, type ContentNode } from "@tau/collaboration";
import { ElementContractCatalog } from "../../../plugins/src/editor-contracts";
import type { NodeTreeEditor } from "../withNodeTree";
import { createNodeTreeDocument } from "../nodeTreeDocument";
import { createLocalYjsDocument } from "../localDocument";

const paragraph = (text = "") => ({
  type: "paragraph" as const,
  children: [{ type: "formatted" as const, text }],
});

// Slate 的空文本落点不写入共享正文，比较时保留实际文字与行内节点的位置。
const contentNodes = (nodes: readonly (Node | ContentNode)[]): unknown[] =>
  nodes
    .filter(node => !Text.isText(node) || node.text !== "")
    .map(node =>
      Text.isText(node) ? node : { ...node, children: contentNodes(node.children ?? []) }
    );

async function checkNodeShortcut(
  run: (editor: NodeTreeEditor, tree: NodeTree) => Promise<void>,
  content: Descendant[] = [paragraph(), paragraph("后文")]
) {
  vi.stubGlobal("crypto", webcrypto);
  vi.useFakeTimers();
  const tree = new NodeTree(new Y.Doc());
  const peer = new NodeTree(new Y.Doc());
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let editor: NodeTreeEditor | undefined;
  try {
    const errors: ExtensionErrorEvent[] = [];
    const kit = createEditorKit({
      extensions: [...standardExtensions, codeBlock, ...mathExtensions],
      services: [
        register => register(IEditorSlots, createDefaultEditorSlots()),
        register => register(IExtensionErrorReporter, { report: event => errors.push(event) }),
      ],
    });
    const catalog = await ElementContractCatalog.prepare(
      kit.extensions.map(({ id, elements }) => ({ owner: id, elements: elements ?? [] }))
    );
    await tree.installContracts(catalog.dictionary, null);
    const initial = await catalog.createDocument(content);
    initial.content.forEach((node, index) =>
      tree.insertNode(node as ContentNode, null, index, null, true)
    );
    const source = createNodeTreeDocument(tree, { versions: catalog, normalizeOnConnect: false });
    await act(async () =>
      root.render(
        <DndProvider backend={HTML5Backend}>
          <Editor
            kit={kit}
            document={source}
            readonly={false}
            onInit={value => (editor = value as NodeTreeEditor)}
          />
        </DndProvider>
      )
    );
    if (!editor) throw new Error("正文编辑器未初始化");
    const bound = editor;
    await act(async () => run(bound, tree));
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(errors).toEqual([]);
    expect(contentNodes(editor.children)).toEqual(contentNodes(tree.read()));
    Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(tree.doc));
    expect(peer.read()).toEqual(tree.read());
    await validateNodeTree(tree.doc, "content");
  } finally {
    await act(async () => root.unmount());
    editor?.disposeNodeTree();
    tree.dispose();
    peer.dispose();
    tree.doc.destroy();
    peer.doc.destroy();
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

async function type(editor: NodeTreeEditor, text: string) {
  for (const char of text) {
    editor.insertText(char);
    await Promise.resolve();
  }
}

describe("Y.Doc 文档上的行内输入规则", () => {
  it("转换单独成一个撤销步，撤销回到原始符号", async () => {
    const session = createLocalYjsDocument([
      { type: "paragraph", children: [{ type: "formatted", text: "" }] } as Descendant,
    ]);
    const kit = createEditorKit({ extensions: [textFormattingExtension] });
    const ref = createRef<EditorRef>();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <DndProvider backend={HTML5Backend}>
            <Editor ref={ref} kit={kit} document={session.document} />
          </DndProvider>
        )
      );
      const editor = ref.current?.getEditor();
      if (!editor) throw new Error("编辑器未挂载");
      await act(async () => {
        Transforms.select(editor, SlateEditor.end(editor, []));
        for (const char of "**粗**") editor.insertText(char);
      });
      expect(session.getContent()).toEqual([
        { type: "paragraph", children: [{ type: "formatted", text: "粗", bold: true }] },
      ]);
      await act(async () => session.undo());
      expect(session.getContent()).toEqual([
        { type: "paragraph", children: [{ type: "formatted", text: "**粗**" }] },
      ]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      session.dispose();
    }
  });
});

describe("节点正文上的 Markdown 快捷语法", () => {
  it.each([
    ["# ", "header", { level: 1 }],
    ["## ", "header", { level: 2 }],
    ["### ", "header", { level: 3 }],
    ["#### ", "header", { level: 4 }],
    ["##### ", "header", { level: 5 }],
    ["###### ", "header", { level: 6 }],
    ["- ", "bulleted-list", {}],
    ["* ", "bulleted-list", {}],
    ["+ ", "bulleted-list", {}],
    ["1. ", "numbered-list", {}],
    ["12. ", "numbered-list", {}],
    ["> ", "blockquote", {}],
  ] as const)("输入 %s 后能继续写入 %s，保留后文", async (input, target, properties) => {
    await checkNodeShortcut(async (editor, tree) => {
      Transforms.select(editor, SlateEditor.end(editor, [0]));
      await type(editor, input);
      expect(tree.read()[0]).toMatchObject({ type: target, ...properties });
      await type(editor, "正文");
      expect(tree.read().map(node => Node.string(node as Node))).toEqual(["正文", "后文"]);
    });
  });

  it.each([
    ["```", "code-block"],
    ["```python", "code-block"],
    ["$$", "block-math"],
  ] as const)("输入 %s 回车创建 %s，并绑定独立源码字段", async (input, target) => {
    await checkNodeShortcut(async (editor, tree) => {
      Transforms.select(editor, SlateEditor.end(editor, [0]));
      await type(editor, input);
      editor.insertBreak();
      const block = tree.read()[0];
      expect(block.type).toBe(target);
      if (target === "code-block") {
        expect(block.children).toMatchObject([{ type: "code-step", code: "" }]);
        if (input === "```python") expect(block.language).toBe("python");
      } else expect(block.tex).toBe("");
      expect(Node.string(tree.read()[1] as Node)).toBe("后文");
    });
  });

  it.each([
    ["**正文**", { bold: true }],
    ["__正文__", { bold: true }],
    ["*正文*", { italic: true }],
    ["_正文_", { italic: true }],
    ["***正文***", { bold: true, italic: true }],
    ["~~正文~~", { strikethrough: true }],
    ["==正文==", { highlight: "yellow" }],
    ["`正文`", { code: true }],
  ] as const)("输入 %s 正确生成格式并能撤销回原符号", async (input, marks) => {
    await checkNodeShortcut(async (editor, tree) => {
      Transforms.select(editor, SlateEditor.end(editor, [0]));
      await type(editor, input);
      expect(tree.read()[0].children).toMatchObject([{ text: "正文", ...marks }]);
      editor.undo();
      expect(tree.read()[0].children).toEqual(paragraph(input).children);
      editor.redo();
      await type(editor, "后");
      expect(tree.read()[0].children).toEqual([
        { type: "formatted", text: "正文", ...marks },
        { type: "formatted", text: "后" },
      ]);
    });
  });

  it.each(["$x^2$", "$$x^2$$"])("输入 %s 创建行内公式并能撤销回原符号", async input => {
    // 重做曾生成只存在于编辑器的占位字符，使后续输入与保存正文的位置不同。
    await checkNodeShortcut(async (editor, tree) => {
      Transforms.select(editor, SlateEditor.end(editor, [0]));
      await type(editor, input);
      expect(tree.read()[0].children).toContainEqual(
        expect.objectContaining({ type: "inline-math", tex: "x^2" })
      );
      expect(contentNodes(editor.children), "公式转换后的投影与正文一致").toEqual(
        contentNodes(tree.read())
      );
      editor.undo();
      expect(Node.string(tree.read()[0] as Node)).toBe(input);
      expect(contentNodes(editor.children), "撤销公式后的投影与正文一致").toEqual(
        contentNodes(tree.read())
      );
      editor.redo();
      expect(contentNodes(editor.children), "重做公式后的投影与正文一致").toEqual(
        contentNodes(tree.read())
      );
      await type(editor, "后");
      expect(Node.string(tree.read()[0] as Node)).toBe("后");
    });
  });

  it.each([
    ["# ", false],
    ["- ", false],
    ["1. ", false],
    ["> ", false],
    ["```python", true],
    ["$$", true],
    ["---", true],
  ] as const)("任务正文中的 %s 保留为文字，不因块插入受限而丢失", async (input, enter) => {
    // 任务项只允许固定正文段落；快捷语法曾先删符号，再被块插入规则拒绝。
    await checkNodeShortcut(
      async (editor, tree) => {
        Transforms.select(editor, SlateEditor.end(editor, [0, 0, 0]));
        await type(editor, input);
        if (enter) editor.insertBreak();
        expect(tree.read()[0].children?.[0]).toMatchObject({
          type: "check-list-item",
          taskId: "task",
          children: [paragraph(input)],
        });
        expect(Node.string(tree.read()[1] as Node)).toBe("后文");
      },
      [
        {
          type: "check-list",
          children: [
            { type: "check-list-item", checked: false, taskId: "task", children: [paragraph()] },
          ],
        },
        paragraph("后文"),
      ]
    );
  });
});
