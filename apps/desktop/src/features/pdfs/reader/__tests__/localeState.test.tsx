import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Descendant } from "slate";
import type { PluginBatchRegistrations } from "@embedpdf/core";
import type { Note, Pdf, PdfAnnotation, PdfBookmark } from "@/types";
import { desktopLocaleSource } from "@/app/i18n/runtime";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  resolve: vi.fn(),
  statuses: vi.fn(),
  ensure: vi.fn(),
  engine: {},
  bookmarks: vi.fn(),
  addBookmark: vi.fn(),
  removeBookmark: vi.fn(),
}));
vi.mock("@/commands", () => ({
  readBinaryFile: boundary.read,
  getPdfIndexStatuses: boundary.statuses,
  ensurePdfIndex: boundary.ensure,
  rebuildPdfIndex: vi.fn(),
  addPdfAnnotation: vi.fn(),
  addPdfBookmark: boundary.addBookmark,
  getPdfAnnotations: vi.fn(),
  getPdfBookmarks: boundary.bookmarks,
  removePdfAnnotation: vi.fn(),
  removePdfBookmark: boundary.removeBookmark,
  updatePdfAnnotation: vi.fn(),
}));
vi.mock("../../queries", () => ({
  useDatabaseReady: () => ({ database: "original.db", ready: true }),
  resolvePdfPath: boundary.resolve,
}));
vi.mock("@embedpdf/engines/react", () => ({
  usePdfiumEngine: () => ({ engine: boundary.engine, error: null }),
}));
let registrations: PluginBatchRegistrations | undefined;
vi.mock("@embedpdf/core/react", () => ({
  // Simulate only the foreign engine host; PdfReader, file/query/index hooks, and plugin registration are real.
  EmbedPDF: ({
    plugins,
    children,
  }: {
    plugins: PluginBatchRegistrations;
    children: (state: { pluginsReady: boolean }) => ReactNode;
  }) => {
    registrations = plugins;
    const [page, setPage] = useState(7);
    return (
      <section>
        <button type="button" onClick={() => setPage(page + 1)} />
        <output>{page}</output>
        {children({ pluginsReady: true })}
      </section>
    );
  },
}));
vi.mock("../ReaderLayout", () => ({ ReaderLayout: () => null }));
vi.mock("@/services/editorKit", () => ({ getDescriptionKit: () => ({}) }));
vi.mock("@/page/PageProvider", () => ({ useOverlayDismiss: () => undefined }));
vi.mock("@tau/editor", () => ({
  Editor: ({
    initValue,
    onChange,
  }: {
    initValue: Descendant[];
    onChange: (value: Descendant[]) => void;
  }) => (
    <textarea
      value={JSON.stringify(initValue)}
      onChange={event => onChange(JSON.parse(event.target.value))}
    />
  ),
}));

import { PdfReader } from "../PdfReader";
import { NoteCard } from "../components/NoteCard";
import { useReaderBookmarks } from "../data";
import {
  currentCommandScope,
  rememberDatabaseConnection,
  updateDatabaseConnection,
} from "@/services/command-context";
import { refreshDatabaseQueries } from "@/services/database-query";

const pdf: Pdf = {
  id: 24,
  updateTime: 1,
  createTime: 1,
  fileName: "原始文件.pdf",
  filePath: "/raw/original.pdf",
  remoteUrl: "",
  isLocal: true,
  category: "",
  tags: [],
};
const status = { pdfId: pdf.id, state: "ready", pageCount: 12, updatedAt: 1 };
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let original: string;
beforeEach(() => {
  vi.useFakeTimers();
  original = desktopLocaleSource.getSnapshot();
  registrations = undefined;
  boundary.read.mockResolvedValue(Uint8Array.of(1, 2));
  boundary.resolve.mockResolvedValue(pdf.filePath);
  boundary.statuses.mockResolvedValue([status]);
  boundary.ensure.mockResolvedValue(status);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  desktopLocaleSource.setLocale(original);
  vi.clearAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("换语不重读文件、重建注册或重启索引，保留外部阅读实例的页码", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PdfReader pdf={pdf} />
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await vi.waitFor(() => expect(boundary.ensure).toHaveBeenCalledTimes(1));
  });
  const button = host.querySelector("button");
  if (!button || !registrations) throw new Error("阅读器尚未就绪");
  act(() => button.click());
  const instance = host.querySelector("output");
  const plugins = registrations;
  const queries = client
    .getQueryCache()
    .getAll()
    .map(query => query.queryKey);
  for (const locale of ["zh-TW", "en-US"]) {
    await act(async () => desktopLocaleSource.setLocale(locale));
    expect(host.querySelector("output")).toBe(instance);
    expect(instance?.textContent).toBe("8");
    expect(registrations).toBe(plugins);
    expect(boundary.read).toHaveBeenCalledExactlyOnceWith(pdf.filePath);
    expect(boundary.resolve).toHaveBeenCalledExactlyOnceWith(pdf);
    expect(boundary.ensure).toHaveBeenCalledTimes(1);
    expect(
      client
        .getQueryCache()
        .getAll()
        .map(query => query.queryKey)
    ).toEqual(queries);
  }
});

it("换语保留未保存批注树与编辑器实例，进行中的保存不重放", async () => {
  let finish: (() => void) | undefined;
  const save = vi.fn<(notes: Note[]) => Promise<void>>(
    () =>
      new Promise<void>(resolve => {
        finish = resolve;
      })
  );
  const cancel = vi.fn();
  await act(async () =>
    root.render(<NoteCard record={null} draftPage={7} onSave={save} onCancel={cancel} />)
  );
  const editor = host.querySelector("textarea");
  if (!editor) throw new Error("批注编辑器未挂载");
  const draft = [
    { type: "paragraph", children: [{ type: "formatted", text: "用户原始笔记", bold: true }] },
  ];
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor,
      JSON.stringify(draft)
    );
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    editor.focus();
  });
  for (const locale of ["zh-TW", "en-US"]) {
    await act(async () => desktopLocaleSource.setLocale(locale));
    expect(host.querySelector("textarea")).toBe(editor);
    expect(JSON.parse(editor.value)).toEqual(draft);
    expect(document.activeElement).toBe(editor);
    expect(save).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  }
  await act(async () =>
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })
    )
  );
  await act(async () => desktopLocaleSource.setLocale("zh-CN"));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0][0].note).toEqual(draft);
  expect(save.mock.calls[0][0][0].id).toEqual(expect.any(String));
  expect(host.querySelector("textarea")).toBe(editor);
  expect(JSON.parse(editor.value)).toEqual(draft);
  if (!finish) throw new Error("保存未进入命令边界");
  await act(async () => finish?.());
  expect(save).toHaveBeenCalledTimes(1);
});

it("编辑中的笔记按原 id 保存，接收端新增或重排的其他笔记不会被覆盖", async () => {
  const body = (text: string): Descendant[] => [
      { type: "paragraph", children: [{ type: "formatted", text }] },
    ],
    first = { id: "original-note", note: body("original") },
    incoming = { id: "received-note", note: body("received") },
    record: PdfAnnotation = {
      id: 1,
      pdfId: pdf.id,
      createTime: 1,
      updateTime: 1,
      annotation: { id: "object", pageIndex: 0 } as never,
      notes: [first],
    },
    saved: Note[][] = [],
    save = async (notes: Note[]) => {
      saved.push(notes);
    },
    render = (value: PdfAnnotation) =>
      root.render(<NoteCard record={value} onSave={save} onCancel={() => undefined} />);
  await act(async () => render(record));
  const editor = host.querySelector("textarea");
  if (!editor) throw new Error("批注编辑器未挂载");
  const edited = body("local draft");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor,
      JSON.stringify(edited)
    );
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => render({ ...record, notes: [incoming, first] }));
  expect(host.querySelector("textarea")).toBe(editor);
  await act(async () =>
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })
    )
  );
  expect(saved).toEqual([[incoming, { ...first, note: edited }]]);
});

it("书签接收通知刷新原阅读器并保留输入，旧写入的迟到回执只更新原连接缓存", async () => {
  const connection = { databaseName: "original.db", connectionId: "bookmarks-original" },
    replacement = { ...connection, connectionId: "bookmarks-reopened" },
    bookmark = (id: number, title: string): PdfBookmark => ({
      id,
      pdfId: pdf.id,
      createTime: 1,
      updateTime: 1,
      bookmark: { title, children: [] },
    }),
    first = bookmark(1, "original"),
    remote = bookmark(2, "received"),
    late = bookmark(3, "late"),
    reopened = bookmark(4, "reopened"),
    snapshots = new Map([
      [connection.connectionId, [first]],
      [replacement.connectionId, [reopened]],
    ]);
  rememberDatabaseConnection(connection);
  boundary.bookmarks.mockImplementation(async () => {
    const scope = currentCommandScope();
    if (!scope?.databaseName || !scope.connectionId) throw new Error("书签读取未绑定原连接");
    scope.onDatabaseRead?.({
      databaseName: scope.databaseName,
      connectionId: scope.connectionId,
      tables: ["main.pdf_bookmarks"],
    });
    return structuredClone(snapshots.get(scope.connectionId) ?? []);
  });
  let finish: ((value: PdfBookmark) => void) | undefined,
    view: ReturnType<typeof useReaderBookmarks> | undefined;
  boundary.addBookmark.mockImplementation(
    () =>
      new Promise<PdfBookmark>(resolve => {
        finish = resolve;
      })
  );
  function Probe() {
    view = useReaderBookmarks(pdf.id);
    return <textarea defaultValue="draft" />;
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(view?.bookmarks).toEqual([first]);
  const editor = host.querySelector("textarea");
  if (!editor || !view) throw new Error("阅读器尚未准备");
  editor.value = "local draft";
  editor.focus();
  editor.setSelectionRange(2, 5);
  snapshots.set(connection.connectionId, [first, remote]);
  await act(async () =>
    refreshDatabaseQueries(client, { ...connection, tables: ["pdf_bookmarks"], revision: "1" })
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(view.bookmarks).toEqual([first, remote]);
  expect(host.querySelector("textarea")).toBe(editor);
  expect(editor.value).toBe("local draft");
  expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
  const originalQuery = client
    .getQueryCache()
    .getAll()
    .find(query => query.state.data === view?.bookmarks);
  if (!originalQuery) throw new Error("原书签查询未登记");
  const saving = view.add(3, "late");
  await act(async () => updateDatabaseConnection(replacement));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(view.bookmarks).toEqual([reopened]);
  if (!finish) throw new Error("原连接写入尚未发出");
  await act(async () => {
    finish?.(late);
    await saving;
  });
  expect(view.bookmarks).toEqual([reopened]);
  expect(originalQuery.state.data).toEqual([first, remote, late]);
});
