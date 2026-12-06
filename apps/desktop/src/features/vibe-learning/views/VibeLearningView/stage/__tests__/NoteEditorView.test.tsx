import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Descendant } from "slate";
import type { VLNote } from "@/types/vibe-learning";

const state = vi.hoisted(() => ({ read: vi.fn(), create: vi.fn(), save: vi.fn() }));
vi.mock("@/commands", () => ({ getContentById: state.read, createContent: async () => 41 }));
vi.mock("@/commands/card", () => ({
  isContentIsCard: async () => false,
  buildCardFromContent: vi.fn(),
}));
vi.mock("@/commands/article", () => ({
  isContentIsArticle: async () => false,
  buildArticleFromContent: vi.fn(),
}));
vi.mock("@/commands/vibe-learning", () => ({
  createVLNote: state.create,
  updateVLNote: state.save,
  deleteVLNote: vi.fn(),
  ensureVLNoteResource: vi.fn(),
}));
vi.mock("@/page/PageProvider", () => ({ usePage: () => ({ navigator: { push: vi.fn() } }) }));
vi.mock("@/components/InsertNoteToTreeModal", () => ({ default: () => null }));
vi.mock("@/components/StageHeader", () => ({
  StageHeader: ({ title }: { title: ReactNode }) => <header>{title}</header>,
}));
vi.mock("@tau/ui", () => ({
  Button: () => null,
  IconButton: () => null,
  ConfirmDialog: () => null,
  Menu: Object.assign(() => null, { Item: () => null }),
  Spinner: () => null,
  ErrorBoundary: ({ children }: { children: ReactNode }) => children,
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("../outputs/MindMapNoteStage", () => ({ MindMapNoteStage: () => null }));
vi.mock("../outputs/PPTNoteStage", () => ({ PPTNoteStage: () => null }));
vi.mock("../outputs/ReportNoteStage", () => ({ ReportNoteStage: () => null }));
vi.mock("../outputs/noteExport", () => ({
  exportMindMapElementToPng: vi.fn(),
  exportNoteEpub: vi.fn(),
  exportNoteMarkdown: vi.fn(),
  exportNotePdf: vi.fn(),
  exportNotePptHtml: vi.fn(),
  exportNoteReportHtml: vi.fn(),
}));
vi.mock("../outputs/DocumentNoteStage", () => ({
  DocumentNoteStage: ({
    content,
    onChange,
    onBlur,
  }: {
    content: Descendant[];
    onChange: (value: Descendant[]) => void;
    onBlur: () => void;
  }) => {
    const [draft, setDraft] = useState(() => JSON.stringify(content));
    return (
      <textarea
        value={draft}
        onBlur={onBlur}
        onChange={event => {
          setDraft(event.target.value);
          onChange(JSON.parse(event.target.value));
        }}
      />
    );
  },
}));

import NoteEditorView from "../NoteEditorView";
import { updateDatabaseConnection } from "@/services/command-context";

const content = (text: string): Descendant[] => [
  { type: "paragraph", children: [{ type: "formatted", text }] },
];
const existing: VLNote = {
  id: 7,
  projectId: 3,
  contentId: 41,
  title: "original",
  type: "note",
  createTime: 100,
  updateTime: 100,
};
let root: Root;
let container: HTMLDivElement;
const saved = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.read.mockReset().mockResolvedValue({ content: content("persisted") });
  state.create.mockReset().mockResolvedValue(existing);
  state.save.mockReset().mockImplementation(async changes => ({ ...existing, ...changes }));
  saved.mockReset();
  updateDatabaseConnection({ databaseName: "editor-test", connectionId: "editor-test-1" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
async function render(note: VLNote | null) {
  await act(async () =>
    root.render(
      <NoteEditorView
        mainDbName="editor-test"
        projectId={3}
        note={note}
        onBack={() => undefined}
        onNoteSaved={saved}
        onResourcesChange={() => undefined}
        chatOpen={false}
        onToggleChat={() => undefined}
      />
    )
  );
}
async function input(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function editor() {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("编辑会话没有打开");
  return element;
}

// 合并后的首次加载不能把已有实体误当作刚保存的草稿，刷新元信息也不能重置编辑器。
it("首次打开加载正文，同一出生的远端刷新保留本机输入与编辑会话", async () => {
  await render(existing);
  expect(JSON.parse(editor().value)).toEqual(content("persisted"));
  const session = editor();
  await input(session, JSON.stringify(content("local unsaved")));
  await render({ ...existing, title: "remote title", updateTime: 101 });
  expect(editor()).toBe(session);
  expect(JSON.parse(editor().value)).toEqual(content("local unsaved"));
  expect(container.querySelector("header button")?.textContent).toBe("remote title");
  expect(state.read).toHaveBeenCalledTimes(1);
});

it("远端标题刷新不覆盖正在输入的本机标题", async () => {
  await render(existing);
  await act(async () => (container.querySelector("header button") as HTMLButtonElement).click());
  const title = container.querySelector("input")!;
  await input(title, "local title");
  await render({ ...existing, title: "remote title", updateTime: 101 });
  expect(title.value).toBe("local title");
  await act(async () => title.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(state.save).toHaveBeenCalledWith({ id: 7, title: "local title" });
});

it("新草稿首次保存后接收实体身份，保持同一个编辑会话且不重新读取正文", async () => {
  await render(null);
  const session = editor();
  await input(session, JSON.stringify(content("new local draft")));
  await act(async () => session.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(saved).toHaveBeenCalledWith(existing);
  await render(existing);
  expect(editor()).toBe(session);
  expect(JSON.parse(editor().value)).toEqual(content("new local draft"));
  expect(state.read).not.toHaveBeenCalled();
});
