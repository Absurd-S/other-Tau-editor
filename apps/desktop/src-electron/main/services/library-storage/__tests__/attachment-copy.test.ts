// @vitest-environment node
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  cleanupAttachmentCopies,
  copyNameForOpen,
  createAttachmentCopy,
  htmlContentType,
} from "../attachment-copy";

let root: string;
let source: string;
let copies: string;
const valid = () => undefined;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "tau-attachment-"));
  source = path.join(root, "original.bin");
  copies = path.join(root, "copies");
  await fs.writeFile(source, "%PDF-1.7\n");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it("同一原件的两个副本互相隔离，修改过的副本不会被回收", async () => {
  const name = await copyNameForOpen(source, "C:\\folder\\..\\合同.pdf");
  if (!name) throw new Error("PDF 没有可用文件名");
  const first = await createAttachmentCopy(copies, source, name, valid);
  const second = await createAttachmentCopy(copies, source, name, valid);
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
  expect(await copyNameForOpen(source, "demo.html")).toBeNull();
  expect(await copyNameForOpen(source, "report.pdf.exe")).toBeNull();
  await expect(htmlContentType(source)).rejects.toThrow("RESOURCE_INVALID_FORMAT");
  await fs.writeFile(source, "<main>中文</main>");
  expect(await htmlContentType(source)).toMatch(/charset=utf-8/i);
  await fs.writeFile(source, '<meta charset="gbk"><main>demo</main>');
  expect(await htmlContentType(source)).not.toMatch(/charset=utf-8/i);
  expect(await copyNameForOpen(source, "demo.cmd")).toBeNull();
});
