/**
 * PDF 首页缩略图：渲染端复用共享 EmbedPDF 引擎（PDFium WASM worker）画第 1 页 → webp，交主进程落盘并顺带记录页数。
 * 生成时机：导入时（手里已有字节）、打开详情时（文件已就位）、列表页为缺图的本地文件补生成。
 * 远程文件在列表页不补（会触发下载），打开过一次后才有图。
 */

import { readBinaryFile, savePdfThumbnail } from "@/commands";
import { queryClient } from "@/queryClient";
import type { Pdf, PdfFileIdentity } from "@/types";
import type { CommandScope } from "@/services/command-context";
import { bindDatabaseCommands, currentCommandScope } from "@/services/command-context";

/** 缩略图宽度（像素）：封面格约 140–180 CSS 像素，按 2 倍图出 */
const THUMB_WIDTH = 360;

// 引擎模块按需加载，不进入主窗口冷启动包
async function loadEngine() {
  const { getPdfEngine } = await import("./reader/engine");
  return getPdfEngine();
}

async function renderThumbnail(
  bytes: Uint8Array
): Promise<{ image: Uint8Array; pageCount: number }> {
  const engine = await loadEngine();
  // 传独立拷贝，避免调用方持有的字节缓冲被引擎转移
  const doc = await engine.open({ kind: "bytes", bytes: bytes.slice() });
  try {
    const { pages, pageCount } = await doc.pages.list();
    const first = pages[0];
    if (!first) throw new Error("PDF 不包含页面");
    const rendered = await doc.page(first.ref).render.image({
      viewport: { kind: "width", width: THUMB_WIDTH },
      rotation: first.rotation,
      format: "webp",
      quality: 0.82,
    });
    const blob = await rendered.blob();
    return { image: new Uint8Array(await blob.arrayBuffer()), pageCount };
  } finally {
    await doc.close().catch(() => undefined);
  }
}

type ThumbnailTarget = Pick<Pdf, "id"> & PdfFileIdentity;
const fileIdentity = (pdf: PdfFileIdentity): PdfFileIdentity => ({
  filePath: pdf.filePath || "",
  isLocal: pdf.isLocal,
  remoteUrl: pdf.remoteUrl || "",
});

/** 渲染并保存；失败只记日志（缩略图缺失时列表回落文字封面） */
export async function saveThumbnailFromBytes(
  pdf: ThumbnailTarget,
  bytes: Uint8Array,
  input?: CommandScope
): Promise<void> {
  const { id: pdfId } = pdf;
  const source = fileIdentity(pdf);
  const commands = bindDatabaseCommands({ savePdfThumbnail }, input ?? currentCommandScope());
  try {
    const { image, pageCount } = await renderThumbnail(bytes);
    await commands.savePdfThumbnail(pdfId, image, pageCount, source);
  } catch (error) {
    console.warn(`[pdfs] 生成缩略图失败: id=${pdfId}`, error);
  }
}

/* ───────── 串行队列：同一时刻只渲染一个，队列清空后统一刷新列表 ───────── */

const queued = new Set<string>();
/** 已读取但无法渲染的同一文件不重复运行；原件未到齐仍可重试。 */
const failed = new Set<string>();
let running: Promise<void> = Promise.resolve();

export function enqueueThumbnail(pdf: ThumbnailTarget): void {
  const { id: pdfId, filePath } = pdf;
  const source = fileIdentity(pdf);
  const scope = currentCommandScope();
  const key = JSON.stringify([scope?.databaseName, scope?.connectionId, pdfId, source]);
  const commands = bindDatabaseCommands({ readBinaryFile, savePdfThumbnail }, scope);
  if (queued.has(key) || failed.has(key)) return;
  queued.add(key);
  running = running.then(async () => {
    let fileRead = false;
    try {
      const bytes = await commands.readBinaryFile(filePath);
      fileRead = true;
      const { image, pageCount } = await renderThumbnail(bytes);
      await commands.savePdfThumbnail(pdfId, image, pageCount, source);
    } catch (error) {
      if (fileRead) failed.add(key);
      console.warn(`[pdfs] 生成缩略图失败: id=${pdfId}`, error);
    } finally {
      queued.delete(key);
      if (queued.size === 0) void queryClient.invalidateQueries({ queryKey: ["pdfs", "library"] });
    }
  });
}
