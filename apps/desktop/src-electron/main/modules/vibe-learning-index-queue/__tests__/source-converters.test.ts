// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { processOnlineVideo } from "../source-converters";
import { convertResourceToMarkdown } from "../source-registry";

const wire = vi.hoisted(() => ({
  ensure: vi.fn(),
  release: vi.fn(),
  resolve: vi.fn(),
  complete: vi.fn(),
  download: vi.fn(),
}));
vi.mock("../media-download", () => ({
  downloadRemoteFile: wire.download,
  buildSourceStableId: async () => "source",
}));
vi.mock("../../database", () => ({ default: { resolveReplicaResource: wire.resolve } }));
vi.mock("../../transcription", () => ({ transcriptionService: {} }));
vi.mock("../../pi-ai-runtime", () => ({ default: { complete: wire.complete } }));
vi.mock("../../../utils/MediaUtil", () => ({ default: {} }));
vi.mock("../../../services/transcription-settings", () => ({}));
vi.mock("../../tables/content", () => ({ default: {} }));
vi.mock("../../../services/content-conversion", () => ({ getMarkdownText: vi.fn() }));
vi.mock("../../vl-material-resource", () => ({ buildMaterialResourceMarkdown: vi.fn() }));
vi.mock("../../../services/library-storage/host", () => ({
  libraryRegistry: { location: () => ({ name: "test", locationId: "test" }) },
  libraryExecution: { run: (_name: string, _id: string, run: () => unknown) => run() },
}));
vi.mock("../../online-video-cache", () => ({
  ensureOnlineVideoMedia: wire.ensure,
  getOnlineVideoCacheStatus: async () => null,
  onlineVideoCacheId: async () => "stable-quality-identity",
  releaseOnlineVideoMedia: wire.release,
}));
vi.mock("electron-log", () => ({ default: { info: vi.fn() } }));

let directory: string;
beforeEach(async () => {
  vi.clearAllMocks();
  directory = await mkdtemp(join(tmpdir(), "tau-stream-index-"));
  wire.release.mockImplementation((id: string) => rm(join(directory, id), { force: true }));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function textPdf() {
  const content = "BT /F1 16 Tf 20 200 Td (Notebook text) Tj ET";
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Count 1/Kids[3 0 R]>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>",
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  objects.forEach((object, index) => {
    offsets.push(`${String(body.length).padStart(10, "0")} 00000 n `);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  return `${body}xref\n0 ${offsets.length}\n${offsets.join("\n")}\ntrailer\n<</Size ${offsets.length}/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF\n`;
}

function convertStoredFile(
  file: string,
  resourceType: string,
  resourceName: string,
  remoteUrl?: string
) {
  if (remoteUrl) wire.download.mockResolvedValueOnce(file);
  else wire.resolve.mockResolvedValueOnce(file);
  return convertResourceToMarkdown({
    manager: {
      processingStatus: new Map(),
      emit: vi.fn(),
      processNoteResource: vi.fn(),
      processMaterialResource: vi.fn(),
      processOnlineVideo: vi.fn(),
      processMediaResource: async (_file, _id, _name, _db, _identity, kind) => kind,
      getImageDescriptionConfig: async () => ({ providerId: "test", modelId: "vision" }),
    },
    resourceId: 1,
    resourceName,
    resourceType,
    originalPath: remoteUrl ?? `tau-resource:${"a".repeat(64)}`,
    mainDbName: "test",
    sourceType: remoteUrl ? "remote" : "local",
    sourceMetaInfo: null,
  });
}

// 受管原件统一落为 .bin，曾导致 Notebook 在解析前拒绝全部文档。
it.each([
  ["pdf", "改名后的资料", textPdf(), "Notebook text"],
  ["md", "讲义.MD", "\ufeff    print(1)\n\n# 示例", "    print(1)\n\n# 示例"],
  ["md", "讲义.markdown", "    # 代码示例\n", "    # 代码示例"],
  ["html", "网页.html", "<h1>正文</h1>", "# 正文"],
  ["other", "清单.csv", "name,age\nAlice,30", "| Alice | 30 |"],
])(
  "受管原件按资料格式提取 %s 正文并保留原件",
  async (resourceType, resourceName, data, expected) => {
    const file = join(directory, "source.bin");
    await writeFile(file, data);
    const markdown = await convertStoredFile(file, resourceType, resourceName);
    expect(markdown).toContain(expected);
    expect(await readFile(file, "utf8")).toBe(data);
  }
);

it("图片资料改名后仍按原件内容识别格式", async () => {
  const file = join(directory, "source.bin");
  const jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } })
    .jpeg()
    .toBuffer();
  await writeFile(file, jpeg);
  wire.complete.mockResolvedValueOnce({ ok: true, text: "一张白图" });
  expect(await convertStoredFile(file, "image", "封面")).toContain("一张白图");
  expect(wire.complete.mock.calls[0][0].messages[0].images[0]).toEqual({
    data: jpeg.toString("base64"),
    mimeType: "image/jpeg",
  });
});

it("相同音频在不同临时路径和提取时间下复用身份，内容改变时作废身份", async () => {
  const identities: string[] = [];
  const manager = {
    processingStatus: new Map(),
    emit: vi.fn(),
    processMediaResource: vi.fn(async (_path, _id, _title, _db, identity) => {
      identities.push(identity);
      return "transcript";
    }),
  };
  for (const [id, content, modified] of [
    ["one.mp3", "same audio", 1],
    ["two.mp3", "same audio", 2],
    ["three.mp3", "changed audio", 3],
  ] as const) {
    const localPath = join(directory, id);
    await writeFile(localPath, content);
    await utimes(localPath, modified, modified);
    wire.ensure.mockResolvedValueOnce({
      localPath,
      mediaKind: "audio",
      temporary: true,
      temporaryId: id,
    });
    await processOnlineVideo(manager, 1, "provider", '{"id":"video"}', "Video", "test");
    expect(existsSync(localPath)).toBe(false);
  }
  expect(identities[0]).toBe(identities[1]);
  expect(identities[2]).not.toBe(identities[0]);
});

it("索引处理失败时仍释放临时音频", async () => {
  const localPath = join(directory, "failed.mp3");
  await writeFile(localPath, "audio");
  wire.ensure.mockResolvedValueOnce({
    localPath,
    mediaKind: "audio",
    temporary: true,
    temporaryId: "failed.mp3",
  });
  const manager = {
    processingStatus: new Map(),
    emit: vi.fn(),
    processMediaResource: vi.fn(async () => {
      throw new Error("index unavailable");
    }),
  };
  await expect(
    processOnlineVideo(manager, 1, "provider", '{"id":"video"}', "Video", "test")
  ).rejects.toThrow("index unavailable");
  expect(existsSync(localPath)).toBe(false);
});

it("下载地址的接口后缀不能覆盖文档类型或误触发媒体处理", async () => {
  for (const suffix of ["php", "ts"]) {
    const file = join(directory, "download." + suffix);
    await writeFile(file, textPdf());
    expect(
      await convertStoredFile(file, "pdf", "报告.v2", "https://test.invalid/download." + suffix)
    ).toContain("Notebook text");
    expect(existsSync(file)).toBe(false);
  }
});

it("受管音频即使丢失原名也按音频转录，拒绝与记录冲突的媒体", async () => {
  const file = join(directory, "source.bin");
  const wav = Buffer.alloc(44);
  wav.write("RIFF");
  wav.write("WAVEfmt ", 8);
  await writeFile(file, wav);
  expect(await convertStoredFile(file, "audio", "录音")).toBe("audio");
  await expect(convertStoredFile(file, "video", "片段.mp4")).rejects.toThrow();
  await expect(convertStoredFile(file, "txt", "错误.txt")).rejects.toThrow();
});
