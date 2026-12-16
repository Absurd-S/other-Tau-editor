// @vitest-environment node
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import ExcelJS from "exceljs";
import type { WebContents } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notebookFileName } from "../../../../../shared/attachment-format";
import {
  cleanupAttachmentCopies,
  planAttachmentCopy,
  createAttachmentCopy,
  htmlContentType,
} from "../attachment-copy";
import { openAttachmentCopy } from "../open-attachment";

const openPath = vi.fn<(filename: string) => Promise<string>>().mockResolvedValue("");
const context = () => ({
  databaseName: "test.db",
  connectionId: "active",
  locationId: "local",
  directory: root,
  home: root,
});
vi.mock("electron", () => ({
  app: { getPath: () => root },
  shell: { openPath: (file: string) => openPath(file) },
}));
vi.mock("../request", () => ({ fileContextForEvent: () => context() }));

let root: string;
let source: string;
let copies: string;
const valid = () => undefined;

beforeEach(async () => {
  openPath.mockClear();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "tau-attachment-"));
  source = path.join(root, "original.bin");
  copies = path.join(root, "copies");
  await fs.writeFile(source, "%PDF-1.7\n");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it("同一原件的两个副本互相隔离，修改过的副本不会被回收", async () => {
  const plan = await planAttachmentCopy(source, "C:\\folder\\..\\合同.pdf");
  if (!plan) throw new Error("PDF 没有可用文件名");
  const { name } = plan;
  const first = await (await createAttachmentCopy(copies, source, name, valid))?.publish();
  const second = await (await createAttachmentCopy(copies, source, name, valid))?.publish();
  if (!first || !second) throw new Error("无法创建 PDF 副本");
  expect(path.basename(first)).toBe("合同.pdf");
  expect(path.dirname(path.dirname(first))).toBe(copies);
  await fs.writeFile(first, "edited");
  expect(await fs.readFile(second, "utf8")).toBe("%PDF-1.7\n");
  expect(await fs.readFile(source, "utf8")).toBe("%PDF-1.7\n");
  await fs.utimes(first, 1, 1);
  await cleanupAttachmentCopies(copies, async file => {
    await fs.unlink(file);
  });
  expect(await fs.readFile(first, "utf8")).toBe("edited");
});

it("复制中途所属库失效，不发布残缺副本也不删除原件", async () => {
  let active = true;
  await expect(
    createAttachmentCopy(copies, source, "合同.pdf", () => {
      if (!active) throw new Error("DATABASE_REPLACED");
      active = false;
    })
  ).rejects.toThrow("DATABASE_REPLACED");
  expect(await fs.readdir(copies)).toEqual([]);
  expect(await fs.readFile(source, "utf8")).toBe("%PDF-1.7\n");
});

it("禁止按伪装后缀打开原件，网页原字节按文档编码预览", async () => {
  expect(await planAttachmentCopy(source, "demo.html")).toBeNull();
  expect(await planAttachmentCopy(source, "report.pdf.exe")).toBeNull();
  await expect(htmlContentType(source)).rejects.toThrow("RESOURCE_INVALID_FORMAT");
  await fs.writeFile(source, "<main>中文</main>");
  expect(await htmlContentType(source)).toMatch(/charset=utf-8/i);
  await fs.writeFile(source, '<meta charset="gbk"><main>demo</main>');
  expect(await htmlContentType(source)).not.toMatch(/charset=utf-8/i);
  expect(await planAttachmentCopy(source, "demo.cmd")).toBeNull();
});

// 托管附件在磁盘上共享 .bin 后缀，不能据此丢弃业务文件名或选错默认程序。
it("保留标题中的版本号和原始复合后缀，移除存储用后缀", async () => {
  for (const title of ["合同.v2", "合同.v2.pdf", "合同.v2.bin"]) {
    expect(await planAttachmentCopy(source, notebookFileName(title, "pdf"))).toEqual({
      name: "合同.v2.pdf",
    });
  }
  await fs.writeFile(source, gzipSync("data"));
  expect(await planAttachmentCopy(source, "项目.2026.tar.gz")).toEqual({
    name: "项目.2026.tar.gz",
  });
});

it("普通文本可直接打开，网页和不能核验的专业格式要确认，程序和伪装文件始终拦截", async () => {
  await fs.writeFile(source, "name: demo");
  expect(await planAttachmentCopy(source, "配置.yaml")).toEqual({ name: "配置.yaml" });
  expect(await planAttachmentCopy(source, "假文档.pdf")).toBeNull();
  await fs.writeFile(source, "<svg xmlns='http://www.w3.org/2000/svg'/>");
  expect(await planAttachmentCopy(source, "图.svg")).toEqual({ name: "图.svg", warning: "web" });
  await fs.writeFile(source, Buffer.from([0, 1, 2]));
  expect(await planAttachmentCopy(source, "模型.custom")).toEqual({
    name: "模型.custom",
    warning: "unknown",
  });
  expect(await planAttachmentCopy(source, "附件.lnk")).toBeNull();
  await fs.writeFile(source, "MZ\0\0");
  expect(await planAttachmentCopy(source, "模型.custom")).toBeNull();
});

function windowSender() {
  return Object.assign(new EventEmitter(), { isDestroyed: () => false }) as WebContents;
}

it("确认仅适用于原窗口、原库和原附件，消费一次后不能重放", async () => {
  const sender = windowSender();
  const stored = path.join(root, "resources", "blobs", "original.bin");
  await fs.mkdir(path.dirname(stored), { recursive: true });
  const data = Buffer.from([1, 0, 2]);
  await fs.writeFile(stored, data);
  const name = "草图.v2.custom";
  const args = [sender, stored, name, context()] as const;
  const revealed = await openAttachmentCopy(...args, "reveal");
  if (typeof revealed === "string" || !("path" in revealed)) throw new Error("未定位副本");
  expect(path.basename(revealed.path)).toBe(name);
  expect(await fs.readFile(revealed.path)).toEqual(data);
  const warning = await openAttachmentCopy(...args, "open");
  if (typeof warning === "string" || !("requestId" in warning)) throw new Error("缺少确认请求");
  const confirm = { requestId: warning.requestId, accept: true };
  expect(await openAttachmentCopy(windowSender(), stored, name, context(), confirm)).toBe(
    "expired"
  );
  expect(
    await openAttachmentCopy(sender, stored, name, { ...context(), connectionId: "other" }, confirm)
  ).toBe("expired");
  expect(await openAttachmentCopy(sender, stored, "另一份.custom", context(), confirm)).toBe(
    "expired"
  );
  expect(openPath).not.toHaveBeenCalled();
  await Promise.all([openAttachmentCopy(...args, confirm), openAttachmentCopy(...args, confirm)]);
  expect(openPath).toHaveBeenCalledTimes(1);
  const [[opened]] = openPath.mock.calls;
  expect(path.basename(opened)).toBe(name);
  expect(opened).not.toBe(revealed.path);
  expect(await fs.readFile(opened)).toEqual(data);
});

it.each(["source", "copy", "cancel", "navigate", "missing"])(
  "确认过程中发生 %s，原请求失效且不能打开副本",
  async change => {
    const sender = windowSender();
    const stored = path.join(root, "resources", "original.bin");
    await fs.mkdir(path.dirname(stored));
    await fs.writeFile(stored, "old");
    const args = [sender, stored, "草图.custom", context()] as const;
    const warning = await openAttachmentCopy(...args, "open");
    if (typeof warning === "string" || !("requestId" in warning)) throw new Error("缺少确认请求");
    const { requestId } = warning;
    const dir = path.join(root, "attachment-copies");
    const [folder] = await fs.readdir(dir);
    const [file] = await fs.readdir(path.join(dir, folder));
    if (change === "source") await fs.writeFile(stored, "new");
    if (change === "missing") await fs.unlink(stored);
    if (change === "copy") await fs.writeFile(path.join(dir, folder, file), "new");
    if (change === "cancel")
      expect(await openAttachmentCopy(...args, { requestId, accept: false })).toBe("cancelled");
    if (change === "navigate") sender.emit("did-navigate");
    expect(await openAttachmentCopy(...args, { requestId, accept: true })).toBe("expired");
    expect(openPath).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await fs.readdir(dir)).toEqual([]));
  }
);

it("Office 原件缺少后缀时核对包内声明，拒绝冲突的文件名和普通 ZIP", async () => {
  const zip = new AdmZip();
  zip.addFile("word/document.xml", Buffer.from("<document/>"));
  await fs.writeFile(source, zip.toBuffer());
  expect(await planAttachmentCopy(source, "资料.bin")).toBeNull();
  zip.addFile(
    "[Content_Types].xml",
    Buffer.from(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`)
  );
  await fs.writeFile(source, zip.toBuffer());
  expect(await planAttachmentCopy(source, "资料.bin")).toEqual({ name: "资料.docx" });
  expect(await planAttachmentCopy(source, "资料.xlsx")).toBeNull();
});

it("UTF-16 文本和以 BM 开头的日志不按媒体文件打开", async () => {
  await fs.writeFile(source, Buffer.from("\ufeff会议记录", "utf16le"));
  expect(await planAttachmentCopy(source, "说明.txt")).toEqual({ name: "说明.txt" });
  await fs.writeFile(source, "BM Test text 2026-12-16 line 42");
  expect(await planAttachmentCopy(source, "记录.log")).toEqual({ name: "记录.log" });
  expect(await planAttachmentCopy(source, "记录.bmp")).toBeNull();
});

// 使用命名空间前缀并不改变 Office 格式，原先按标签字面值匹配会拒绝有效工作簿。
it("能识别带命名空间前缀的工作簿，不能借用其他 ZIP 格式的后缀打开", async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("摘要").addRow(["文本", 42]);
  const zip = new AdmZip(Buffer.from(await workbook.xlsx.writeBuffer()));
  const types = "[Content_Types].xml";
  const xml = zip
    .readAsText(types)
    .replace("xmlns=", "xmlns:ct=")
    .replace(/<(\/?)(Types|Default|Override)\b/g, "<$1ct:$2");
  zip.updateFile(types, Buffer.from(xml));
  await fs.writeFile(source, zip.toBuffer());
  expect(await planAttachmentCopy(source, "清单.xlsx")).toEqual({ name: "清单.xlsx" });
  expect(await planAttachmentCopy(source, "清单.bin")).toEqual({ name: "清单.xlsx" });
  for (const ext of ["epub", "pages", "key", "odt", "pptx", "docx", "zip"]) {
    expect(await planAttachmentCopy(source, "清单." + ext)).toBeNull();
  }
});
