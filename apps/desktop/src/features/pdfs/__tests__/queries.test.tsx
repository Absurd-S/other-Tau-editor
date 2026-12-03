import { File as NodeFile } from "node:buffer";
import { posix } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import useSettingStore, { EImageBed } from "@/stores/useSettingStore";
import type { Pdf, PdfFileIdentity } from "@/types";
import { toEntry } from "../model";
import { resolvePdfPath, usePdfActions } from "../queries";

const boundary = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  reads: [] as string[],
  thumbnails: new Map<number, { image: Uint8Array; pageCount: number; source: PdfFileIdentity }>(),
  create: vi.fn<(input: Omit<Pdf, "id" | "createTime" | "updateTime">) => Promise<Pdf>>(),
  update: vi.fn(),
  upload: vi.fn(),
}));
vi.mock("@/commands", () => ({
  getEditorDir: async () => "/home/test/.editor",
  getSep: async () => "/",
  pathExists: async () => true,
  writeBinaryFile: async (path: string, bytes: Uint8Array) => {
    boundary.files.set(path, bytes);
  },
  readBinaryFile: async (path: string) => {
    boundary.reads.push(path);
    const bytes = boundary.files.get(path);
    if (!bytes) throw new Error(`文件不存在：${path}`);
    return bytes;
  },
  savePdfThumbnail: async (
    id: number,
    image: Uint8Array,
    pageCount: number,
    source: PdfFileIdentity
  ) => {
    boundary.thumbnails.set(id, { image, pageCount, source });
  },
  createPdf: boundary.create,
  updatePdf: boundary.update,
  getFileBaseName: async (value: string) => posix.basename(value),
}));
vi.mock("@/electron", async importOriginal => ({
  ...(await importOriginal<typeof import("@/electron")>()),
  invoke: async (channel: string, ...args: unknown[]) => {
    if (channel === "module-init:init-module") return { success: true };
    if (channel === "sync:file-write") {
      const [path, offset, bytes] = args as [string, number, Uint8Array];
      const existing =
          offset === 0 ? new Uint8Array() : (boundary.files.get(path) ?? new Uint8Array()),
        written = new Uint8Array(Math.max(existing.length, offset + bytes.length));
      written.set(existing);
      written.set(bytes, offset);
      boundary.files.set(path, written);
      return;
    }
    if (channel === "remove-file") {
      boundary.files.delete(String(args[0]));
      return;
    }
    throw new Error(`unexpected IPC: ${channel}`);
  },
}));
vi.mock("@/commands/file", () => ({
  getHomeDir: async () => "/home/test",
  getSep: async () => "/",
  pathExists: async () => true,
  createDir: vi.fn(),
  writeBinaryFile: async (path: string, bytes: Uint8Array) => {
    boundary.files.set(path, bytes);
  },
  readBinaryFile: async (path: string) => {
    const bytes = boundary.files.get(path);
    if (!bytes) throw new Error(`文件不存在：${path}`);
    return bytes;
  },
}));
vi.mock("@/commands/library-storage", () => ({
  readLibraryFileContext: async () => ({
    directory: "/home/test/.editor",
    home: "/home/test",
    locationId: "fixture-location",
    databaseName: "fixture.db",
    connectionId: "fixture-connection",
    historicalDirectories: [],
  }),
  getRemoteResourceMapping: async () => null,
  rememberRemoteResource: vi.fn(),
  resolveLibraryResource: async (reference: string) => {
    const path = `/home/test/.editor/resources/blobs/${reference.slice("tau-resource:".length)}.bin`;
    if (!boundary.files.has(path)) throw new Error("资源尚未就绪");
    return path;
  },
}));
vi.mock("@/commands/extra", () => ({
  resolvePath: async (value: string) => posix.normalize(value),
}));
vi.mock("@/commands/plugin-local", () => ({ uploadPluginResource: boundary.upload }));
vi.mock("../thumbnails", () => ({ saveThumbnailFromBytes: async () => undefined }));
vi.mock("@tau/ui", () => ({
  toast: { loading: vi.fn(), resolve: vi.fn(), dismiss: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 2,
      getPage: async () => ({
        getViewport: () => ({ width: 100, height: 200 }),
        render: () => ({ promise: Promise.resolve() }),
      }),
      destroy: () => undefined,
    }),
  }),
}));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "worker" }));

const initial = structuredClone(useSettingStore.getState().setting);
const bytes = Uint8Array.of(37, 80, 68, 70);
let actions: ReturnType<typeof usePdfActions>;
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;

function Probe() {
  actions = usePdfActions();
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("File", NodeFile);
  boundary.files.clear();
  boundary.reads.length = 0;
  boundary.thumbnails.clear();
  boundary.create.mockImplementation(async input => ({
    ...input,
    id: 14,
    createTime: 1,
    updateTime: 1,
  }));
  boundary.upload.mockResolvedValue("https://files.test/paper.pdf");
  useSettingStore.setState({ setting: structuredClone(initial) });
  client = new QueryClient();
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  useSettingStore.setState({ setting: initial });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function configureRemoteUpload() {
  useSettingStore.setState({
    setting: {
      ...initial,
      imageBed: {
        ...initial.imageBed,
        active: EImageBed.Plugin,
        plugin: { id: "test.upload", configurations: { "test.upload": { bucket: "papers" } } },
      },
    },
  });
}

// 已记住的上传偏好不能让未配置远程存储的用户再次创建“远程地址为本地路径”的记录。
it.each([EImageBed.Local, EImageBed.Plugin])(
  "未配置远程上传时，即使请求上传也保存可读取的本地 PDF：%s",
  async active => {
    useSettingStore.setState({
      setting: {
        ...initial,
        imageBed: {
          ...initial.imageBed,
          active,
          plugin: { id: "test.upload", configurations: {} },
        },
      },
    });
    await actions.importFiles([new File([bytes], "paper.pdf", { type: "application/pdf" })], true);
    const pdf = await boundary.create.mock.results[0]?.value;
    if (!pdf) throw new Error("PDF 未创建");
    expect(pdf).toMatchObject({ isLocal: true, remoteUrl: "" });
    expect(boundary.files.get(await resolvePdfPath(pdf))).toEqual(bytes);
    expect(boundary.upload).not.toHaveBeenCalled();
  }
);

it("选用已配置的远程存储后，将上传结果保存为远程 PDF", async () => {
  configureRemoteUpload();
  await actions.importFiles([new File([bytes], "paper.pdf", { type: "application/pdf" })], true);
  const pdf = await boundary.create.mock.results[0]?.value;
  expect(pdf).toMatchObject({
    isLocal: false,
    filePath: "",
    remoteUrl: "https://files.test/paper.pdf",
  });
  expect(boundary.upload).toHaveBeenCalledWith(
    expect.objectContaining({
      pluginId: "test.upload",
      config: { bucket: "papers" },
      file: expect.objectContaining({ content: bytes, mimeType: "application/pdf" }),
    }),
    expect.any(AbortSignal)
  );
});

it("旧记录把本地路径标成远程时，仍能定位原 PDF 文件", async () => {
  const path = "/home/test/.editor/resources/paper.pdf";
  boundary.files.set(path, bytes);
  const resolved = await resolvePdfPath({
    id: 14,
    fileName: "paper.pdf",
    filePath: "",
    isLocal: false,
    remoteUrl: "~/.editor/resources/paper.pdf",
    tags: [],
    category: "",
    createTime: 1,
    updateTime: 1,
  });
  expect(resolved).toBe(path);
  expect(boundary.files.get(resolved)).toEqual(bytes);
});

it("规范 PDF 文件引用优先读取已校验本机原件，不回退到远程来源地址", async () => {
  const reference = `tau-resource:${"a".repeat(64)}`,
    path = `/home/test/.editor/resources/blobs/${"a".repeat(64)}.bin`;
  boundary.files.set(path, bytes);
  const resolved = await resolvePdfPath({
    id: 14,
    fileName: "paper.pdf",
    filePath: reference,
    isLocal: false,
    remoteUrl: "https://example.test/original.pdf",
    tags: [],
    category: "",
    createTime: 1,
    updateTime: 1,
  });
  expect(resolved).toBe(path);
  expect(boundary.files.get(resolved)).toEqual(bytes);
});

it("上传结果是本地路径时，保留原 PDF 记录与文件", async () => {
  configureRemoteUpload();
  const pdf: Pdf = {
    id: 14,
    fileName: "paper.pdf",
    filePath: "/home/test/.editor/resources/paper.pdf",
    isLocal: true,
    remoteUrl: "",
    tags: [],
    category: "",
    createTime: 1,
    updateTime: 1,
  };
  boundary.files.set(pdf.filePath, bytes);
  boundary.upload.mockResolvedValue("~/.editor/resources/paper.pdf");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await actions.uploadToCloud(
    toEntry({
      ...pdf,
      annotationCount: 0,
      fileMissing: false,
      thumbnailPath: null,
      thumbnailVersion: null,
    })
  );
  expect(boundary.update).not.toHaveBeenCalled();
  expect(boundary.files.get(pdf.filePath)).toEqual(bytes);
});

it("PDF原件暂不可读时，原件到齐后仍可生成缩略图", async () => {
  const { enqueueThumbnail } =
    await vi.importActual<typeof import("../thumbnails")>("../thumbnails");
  const path = "/home/test/.editor/resources/arriving.pdf";
  const source = { filePath: path, isLocal: true, remoteUrl: "" };
  const target = { id: 907, ...source };
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({} as CanvasRenderingContext2D);
  const blob = vi
    .spyOn(HTMLCanvasElement.prototype, "toBlob")
    .mockImplementation(callback =>
      callback({ arrayBuffer: async () => Uint8Array.of(9, 8, 7).buffer } as Blob)
    );
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    enqueueThumbnail(target);
    await vi.waitFor(() => expect(boundary.reads).toEqual([path]));
    boundary.files.set(path, bytes);
    enqueueThumbnail(target);
    await vi.waitFor(() =>
      expect(boundary.thumbnails.get(907)).toEqual({
        image: Uint8Array.of(9, 8, 7),
        pageCount: 2,
        source,
      })
    );
    expect(boundary.reads).toEqual([path, path]);
  } finally {
    context.mockRestore();
    blob.mockRestore();
    warning.mockRestore();
  }
});
